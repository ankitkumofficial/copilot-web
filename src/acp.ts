import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { access, constants, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { SerialTaskQueue } from "./persistence.js";

export type JsonRpcId = number | string;
export type JsonObject = Record<string, unknown>;
export type ContextTier = "default" | "long_context";

export const contextTiers: readonly ContextTier[] = ["default", "long_context"];

export type PromptContentBlock =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "image";
      data: string;
      mimeType: string;
    }
  | {
      type: "resource";
      resource: {
        uri: string;
        blob: string;
        mimeType: string;
      };
    };

export interface SessionInfo {
  sessionId: string;
  cwd: string;
  title?: string;
  customTitle?: string;
  updatedAt?: string;
  branchOf?: { sessionId: string; createdAt: string; inheritedNanoAiu?: number };
}

export interface SessionSetup {
  sessionId: string;
  configOptions: JsonObject[];
  models?: JsonObject;
  modes?: JsonObject;
}

export interface AgentCapabilities {
  loadSession: boolean;
  promptCapabilities: {
    image: boolean;
    audio: boolean;
    embeddedContext: boolean;
  };
  sessionCapabilities: {
    close: boolean;
    delete: boolean;
    list: boolean;
  };
  agentInfo?: JsonObject;
}

export interface PermissionRequestEvent {
  requestId: JsonRpcId;
  params: JsonObject;
}

export interface ManagedPermissionRequestEvent extends PermissionRequestEvent {
  context: ContextTier;
}

interface ManagedSessionUpdateEvent {
  context: ContextTier;
  params: JsonObject;
}

type SessionReplayEvent = { sessionId: string } & (
  | { phase: "start"; preserveReplay?: boolean }
  | { phase: "complete"; succeeded: boolean }
);

export type ManagedSessionReplayEvent = SessionReplayEvent & { context: ContextTier };

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

interface PromptWatch {
  stalled: Promise<never>;
  stall: (error: PromptStalledError) => void;
  lastActivityAt: number;
  toolCalls: Set<string>;
  unreachableChecks: number;
  checking: boolean;
  timer: NodeJS.Timeout;
}

const defaultRequestTimeoutMs = 120_000;
const processShutdownTimeoutMs = 2_000;
const commandAdvertisementTimeoutMs = 5_000;
const copilotSessionEventMethod = "github.com/copilot/sessionEvent";
const copilotEndpointUrl = "https://api.githubcopilot.com/";
const rememberedConfigIds = ["model", "reasoning_effort", "agent"];
// Two failed checks in a row, so a Wi-Fi reconnect after sleep does not stop a prompt.
const unreachableChecksBeforeStop = 2;
const unreachableMessage = "Copilot can't reach GitHub Copilot, so this prompt was stopped. Check your internet connection, then send your message again.";
const silentMessage = "Copilot stopped responding, so this prompt was stopped. Send your message again to retry.";

export class AcpError extends Error {
  public readonly code: number | undefined;
  public readonly data: unknown;

  public constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.name = "AcpError";
    this.code = code;
    this.data = data;
  }
}

/** Thrown when a prompt is stopped because Copilot stopped responding. */
export class PromptStalledError extends Error {}

export interface PromptStallOptions {
  /** Silence after which the prompt checks whether GitHub Copilot is reachable. */
  checkAfterMs: number;
  checkIntervalMs: number;
  /** Silence after which the prompt is stopped without checking. */
  stopAfterMs: number;
  reachable: () => Promise<boolean>;
}

const defaultPromptStallOptions: PromptStallOptions = {
  checkAfterMs: 60_000,
  checkIntervalMs: 10_000,
  stopAfterMs: 10 * 60_000,
  reachable: isCopilotEndpointReachable
};

/** Any HTTP response shows the network works; only a failed connection counts as unreachable. */
async function isCopilotEndpointReachable(): Promise<boolean> {
  try {
    await fetch(copilotEndpointUrl, { method: "HEAD", signal: AbortSignal.timeout(5_000) });
    return true;
  } catch {
    return false;
  }
}

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function hasOwn(value: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function supportsCapability(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

export const repositoryAgentFolder = ".github/agents";

export async function listRepositoryAgentFiles(cwd: string): Promise<string[]> {
  const directory = path.join(cwd, repositoryAgentFolder);
  try {
    const entries = await readdir(directory, { recursive: true, withFileTypes: true });
    return entries
      .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".md"))
      .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)))
      .sort();
  } catch (error) {
    if (isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      return [];
    }
    throw error;
  }
}

async function repositoryAgentFiles(cwd: string): Promise<string | undefined> {
  try {
    const files = await listRepositoryAgentFiles(cwd);
    // Detect permission changes without reopening the session for hint-only edits.
    const readable = await Promise.all(files.map((file) => (
      access(path.join(cwd, repositoryAgentFolder, file), constants.R_OK).then(() => true, () => false)
    )));
    return JSON.stringify([files, readable]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[agents] Unable to list profiles in ${cwd}: ${message}`);
    return undefined;
  }
}

export class AcpConnection {
  public readonly events = new EventEmitter();

  private readonly command: string;
  private readonly spawnCwd: string;
  private readonly clientVersion: string;
  private readonly clientTitle: string;
  private readonly allowAll: boolean;
  public readonly context: ContextTier;
  public readonly model: string | undefined;
  private readonly reasoningEffort: string | undefined;
  private child: ChildProcessWithoutNullStreams | undefined;
  private stdoutBuffer = "";
  private nextRequestId = 1;
  private startPromise: Promise<void> | undefined;
  private initialized = false;
  private stopping = false;
  private agentCapabilities: AgentCapabilities | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly permissionRequests = new Map<string, string | undefined>();
  private readonly activeSessions = new Set<string>();
  private readonly busySessions = new Set<string>();
  private readonly loadingSessions = new Map<string, Promise<SessionSetup>>();
  private readonly sessionConfigOptions = new Map<string, JsonObject[]>();
  private readonly sessionCommands = new Map<string, Set<string>>();
  private readonly promptWatches = new Map<string, PromptWatch>();
  private readonly promptStall: PromptStallOptions;

  public constructor(options: {
    command: string;
    cwd: string;
    clientVersion: string;
    clientTitle?: string;
    allowAll?: boolean;
    context?: ContextTier;
    model?: string;
    reasoningEffort?: string;
    promptStall?: Partial<PromptStallOptions>;
  }) {
    this.command = options.command;
    this.spawnCwd = options.cwd;
    this.clientVersion = options.clientVersion;
    this.clientTitle = options.clientTitle ?? "Copilot Web";
    this.allowAll = options.allowAll === true;
    this.context = options.context ?? "default";
    this.model = options.model;
    this.reasoningEffort = options.reasoningEffort;
    this.promptStall = { ...defaultPromptStallOptions, ...options.promptStall };
  }

  public async start(): Promise<void> {
    if (
      this.initialized &&
      this.child &&
      !this.child.killed &&
      !this.child.stdin.destroyed
    ) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.child) {
      await this.stop();
    }

    const startPromise = this.startInternal();
    this.startPromise = startPromise;
    try {
      await startPromise;
    } catch (error) {
      if (this.startPromise === startPromise) {
        this.startPromise = undefined;
      }
      throw error;
    }
  }

  public getCapabilities(): AgentCapabilities {
    if (!this.agentCapabilities) {
      throw new Error("ACP connection has not been initialized");
    }
    return this.agentCapabilities;
  }

  public async listSessions(): Promise<SessionInfo[]> {
    await this.start();

    const sessions: SessionInfo[] = [];
    let cursor: string | undefined;
    let pageCount = 0;

    do {
      const params: JsonObject = {};
      if (cursor) {
        params.cursor = cursor;
      }

      const result = await this.sendRequest<unknown>("session/list", params);
      if (!isRecord(result) || !Array.isArray(result.sessions)) {
        throw new Error("Copilot returned an invalid session/list response");
      }

      for (const session of result.sessions) {
        const parsed = this.parseSessionInfo(session);
        if (parsed) {
          sessions.push(parsed);
        }
      }

      cursor = typeof result.nextCursor === "string" && result.nextCursor.length > 0
        ? result.nextCursor
        : undefined;
      pageCount += 1;
      if (pageCount > 100) {
        throw new Error("Copilot returned too many session/list pages");
      }
    } while (cursor);

    return sessions;
  }

  public async newSession(cwd: string): Promise<SessionSetup> {
    await this.start();
    const result = await this.sendRequest<unknown>("session/new", {
      cwd,
      mcpServers: []
    });

    const setup = this.parseSessionSetup(result, "session/new");
    this.activeSessions.add(setup.sessionId);
    this.sessionConfigOptions.set(setup.sessionId, setup.configOptions);
    return setup;
  }

  public async loadSession(session: SessionInfo, preserveReplay = false): Promise<SessionSetup> {
    await this.start();
    if (!this.getCapabilities().loadSession) {
      throw new AcpError("This Copilot CLI does not support loading sessions");
    }
    if (this.activeSessions.has(session.sessionId)) {
      return {
        sessionId: session.sessionId,
        configOptions: this.sessionConfigOptions.get(session.sessionId) ?? []
      };
    }

    const existingLoad = this.loadingSessions.get(session.sessionId);
    if (existingLoad) {
      return existingLoad;
    }
    const load = this.loadSessionInternal(session, preserveReplay);
    this.loadingSessions.set(session.sessionId, load);
    try {
      return await load;
    } finally {
      if (this.loadingSessions.get(session.sessionId) === load) {
        this.loadingSessions.delete(session.sessionId);
      }
    }
  }

  public async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean
  ): Promise<JsonObject[]> {
    await this.start();
    const result = await this.sendRequest<unknown>("session/set_config_option", {
      sessionId,
      configId,
      value
    });
    if (!isRecord(result) || !Array.isArray(result.configOptions)) {
      throw new Error("Copilot returned an invalid session/set_config_option response");
    }
    const configOptions = result.configOptions.filter(isRecord);
    this.sessionConfigOptions.set(sessionId, configOptions);
    return configOptions;
  }

  public getConfigOptions(sessionId: string): JsonObject[] {
    return this.sessionConfigOptions.get(sessionId) ?? [];
  }

  public isSessionLoaded(sessionId: string): boolean {
    return this.activeSessions.has(sessionId);
  }

  public async waitForCommand(
    sessionId: string,
    name: string,
    signal?: AbortSignal
  ): Promise<boolean> {
    signal?.throwIfAborted();
    const commands = this.sessionCommands.get(sessionId);
    if (commands) {
      return commands.has(name);
    }

    return new Promise<boolean>((resolve, reject) => {
      const finish = (error?: unknown) => {
        clearTimeout(timer);
        this.events.off("commandsAvailable", onCommands);
        this.events.off("disconnected", onDisconnect);
        this.events.off("sessionClosed", onClose);
        signal?.removeEventListener("abort", onAbort);
        if (error !== undefined) {
          reject(error);
        } else {
          resolve(this.sessionCommands.get(sessionId)?.has(name) === true);
        }
      };
      const onCommands = (updatedSessionId: string) => {
        if (updatedSessionId === sessionId) {
          finish();
        }
      };
      const onDisconnect = () => finish(
        new AcpError("Copilot ACP disconnected before native command metadata was received")
      );
      const onClose = (closedSessionId: string) => {
        if (closedSessionId === sessionId) {
          finish(new AcpError("Conversation closed before native command metadata was received"));
        }
      };
      const onAbort = () => finish(signal?.reason);
      const timer = setTimeout(() => finish(
        new AcpError("Timed out waiting for Copilot's native command metadata")
      ), commandAdvertisementTimeoutMs);
      timer.unref();
      this.events.on("commandsAvailable", onCommands);
      this.events.on("disconnected", onDisconnect);
      this.events.on("sessionClosed", onClose);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  public async closeSession(sessionId: string): Promise<void> {
    await this.start();
    if (!this.activeSessions.has(sessionId)) {
      return;
    }
    if (!this.getCapabilities().sessionCapabilities.close) {
      throw new AcpError("This Copilot CLI does not support closing sessions");
    }

    await this.sendRequest("session/close", { sessionId });
    this.activeSessions.delete(sessionId);
    this.sessionConfigOptions.delete(sessionId);
    this.sessionCommands.delete(sessionId);
    this.events.emit("sessionClosed", sessionId);
  }

  public async prompt(
    session: SessionInfo,
    prompt: PromptContentBlock[],
    signal?: AbortSignal,
    onDispatch?: () => void
  ): Promise<string | undefined> {
    await this.start();
    if (this.busySessions.has(session.sessionId)) {
      throw new AcpError("This conversation is already processing a prompt");
    }

    this.busySessions.add(session.sessionId);
    try {
      if (!this.activeSessions.has(session.sessionId)) {
        await this.loadSession(session);
      }
      if (signal?.aborted) {
        return "cancelled";
      }

      const watch = this.watchPrompt(session.sessionId);
      let result: unknown;
      try {
        const request = this.sendRequest<unknown>(
          "session/prompt",
          {
            sessionId: session.sessionId,
            prompt
          },
          0
        );
        onDispatch?.();
        result = await Promise.race([request, watch.stalled]);
      } catch (error) {
        if (error instanceof PromptStalledError) {
          try {
            // The CLI may still be running the stopped turn, so ask it to stop.
            this.sendNotification("session/cancel", { sessionId: session.sessionId });
          } catch {
            // The process has already exited, so there is nothing left to cancel.
          }
        }
        throw error;
      } finally {
        this.unwatchPrompt(session.sessionId, watch);
      }

      if (!isRecord(result)) {
        throw new Error("Copilot returned an invalid session/prompt response");
      }
      return typeof result.stopReason === "string" ? result.stopReason : undefined;
    } finally {
      this.busySessions.delete(session.sessionId);
    }
  }

  public async cancel(sessionId: string): Promise<void> {
    await this.start();
    this.sendNotification("session/cancel", { sessionId });
  }

  public async deleteSession(sessionId: string): Promise<void> {
    await this.start();
    if (!this.getCapabilities().sessionCapabilities.delete) {
      throw new AcpError("This Copilot CLI does not support session deletion");
    }

    await this.closeSession(sessionId);
    await this.sendRequest("session/delete", { sessionId });
  }

  public async respondToPermission(
    requestId: JsonRpcId,
    outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" }
  ): Promise<void> {
    const key = String(requestId);
    if (!this.permissionRequests.has(key)) {
      throw new AcpError("That permission request is no longer pending");
    }

    const sessionId = this.permissionRequests.get(key);
    this.permissionRequests.delete(key);
    // Silence is counted from the answer, not from the wait for it.
    this.noteSessionActivity(sessionId);
    this.writeMessage({
      jsonrpc: "2.0",
      id: requestId,
      result: { outcome }
    });
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    for (const pending of this.pending.values()) {
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      pending.reject(new Error("ACP connection stopped"));
    }
    this.pending.clear();

    const child = this.child;
    this.child = undefined;
    this.resetProcessState();
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        resolve();
      };
      const timeout = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, processShutdownTimeoutMs);
      timeout.unref();
      child.once("close", finish);
      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }
      child.stdin.end();
      child.kill("SIGTERM");
    });
  }

  private async startInternal(): Promise<void> {
    this.stopping = false;
    const args = ["--context", this.context, "--acp", "--no-color"];
    if (this.model !== undefined) {
      args.push("--model", this.model);
    }
    if (this.reasoningEffort !== undefined) {
      args.push("--reasoning-effort", this.reasoningEffort);
    }
    if (this.allowAll) {
      args.push("--allow-all");
    }
    const child = spawn(this.command, args, {
      cwd: this.spawnCwd,
      env: {
        ...process.env,
        PWD: this.spawnCwd
      },
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.child = child;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child === child) {
        this.handleStdout(chunk);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (this.child === child) {
        this.events.emit("stderr", chunk);
      }
    });
    child.on("error", (error) => {
      if (this.child !== child) {
        return;
      }
      this.disconnectProcess(child);
      this.rejectPending(error);
      this.events.emit("processError", error);
    });
    child.on("exit", (code, signal) => {
      if (this.child !== child) {
        return;
      }
      const suffix = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      const error = new Error(`Copilot ACP process exited with ${suffix}`);
      const unexpected = !this.stopping;
      this.disconnectProcess(child);
      this.events.emit("processExit", { code, signal });
      if (unexpected) {
        this.rejectPending(error);
        this.events.emit("processError", error);
      }
    });

    const result = await this.sendRequest<unknown>("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        _meta: {
          "github.com/copilot": {
            events: [
              "assistant.usage",
              "session.usage_checkpoint",
              "session.session_limits_changed",
              "user.message",
              "assistant.message_start",
              "assistant.message_delta",
              "assistant.message",
              // With native message events enabled, the CLI streams ACP thought chunks
              // only when reasoning events are requested too.
              "assistant.reasoning_delta",
              "assistant.reasoning"
            ]
          }
        },
        fs: {
          readTextFile: false,
          writeTextFile: false
        },
        terminal: false,
        auth: {
          terminal: false
        }
      },
      clientInfo: {
        name: "copilot-web",
        title: this.clientTitle,
        version: this.clientVersion
      }
    });

    if (!isRecord(result) || result.protocolVersion !== 1) {
      throw new Error("Copilot did not negotiate ACP protocol version 1");
    }

    const capabilities = isRecord(result.agentCapabilities)
      ? result.agentCapabilities
      : {};
    const sessionCapabilities = isRecord(capabilities.sessionCapabilities)
      ? capabilities.sessionCapabilities
      : {};

    this.agentCapabilities = {
      loadSession: capabilities.loadSession === true,
      promptCapabilities: {
        image: isRecord(capabilities.promptCapabilities) &&
          capabilities.promptCapabilities.image === true,
        audio: isRecord(capabilities.promptCapabilities) &&
          capabilities.promptCapabilities.audio === true,
        embeddedContext: isRecord(capabilities.promptCapabilities) &&
          capabilities.promptCapabilities.embeddedContext === true
      },
      sessionCapabilities: {
        close: supportsCapability(sessionCapabilities.close),
        delete: supportsCapability(sessionCapabilities.delete),
        list: supportsCapability(sessionCapabilities.list)
      }
    };
    if (isRecord(result.agentInfo)) {
      this.agentCapabilities.agentInfo = result.agentInfo;
    }
    this.initialized = true;
    this.events.emit("initialized", this.agentCapabilities);
  }

  private disconnectProcess(child: ChildProcessWithoutNullStreams): void {
    if (this.child !== child) {
      return;
    }
    this.child = undefined;
    this.resetProcessState();
  }

  private async loadSessionInternal(session: SessionInfo, preserveReplay: boolean): Promise<SessionSetup> {
    this.events.emit("sessionReplay", {
      sessionId: session.sessionId,
      phase: "start",
      ...(preserveReplay ? { preserveReplay } : {})
    });
    let succeeded = false;
    try {
      const result = await this.sendRequest<unknown>("session/load", {
        sessionId: session.sessionId,
        cwd: session.cwd,
        mcpServers: []
      });
      const setup = this.parseSessionSetup(result, "session/load", session.sessionId);
      this.activeSessions.add(setup.sessionId);
      this.sessionConfigOptions.set(setup.sessionId, setup.configOptions);
      succeeded = true;
      return setup;
    } finally {
      this.events.emit("sessionReplay", {
        sessionId: session.sessionId,
        phase: "complete",
        succeeded
      });
    }
  }

  private resetProcessState(): void {
    this.initialized = false;
    this.startPromise = undefined;
    this.agentCapabilities = undefined;
    this.stdoutBuffer = "";
    this.permissionRequests.clear();
    this.activeSessions.clear();
    this.busySessions.clear();
    this.loadingSessions.clear();
    this.sessionConfigOptions.clear();
    this.sessionCommands.clear();
    this.events.emit("disconnected");
  }

  private parseSessionSetup(
    value: unknown,
    operation: string,
    fallbackSessionId?: string
  ): SessionSetup {
    if (!isRecord(value)) {
      throw new Error(`Copilot returned an invalid ${operation} response`);
    }
    const sessionId = typeof value.sessionId === "string" ? value.sessionId : fallbackSessionId;
    if (!sessionId) {
      throw new Error("Copilot returned an invalid session/new response");
    }

    const setup: SessionSetup = {
      sessionId,
      configOptions: Array.isArray(value.configOptions)
        ? value.configOptions.filter(isRecord)
        : []
    };
    if (isRecord(value.models)) {
      setup.models = value.models;
    }
    if (isRecord(value.modes)) {
      setup.modes = value.modes;
    }
    return setup;
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        this.handleLine(line);
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line) as unknown;
    } catch (error) {
      const parseError = error instanceof Error ? error : new Error(String(error));
      this.events.emit("protocolError", new Error(`Invalid ACP JSON: ${parseError.message}`));
      return;
    }

    if (!isRecord(message)) {
      this.events.emit("protocolError", new Error("ACP message was not a JSON object"));
      return;
    }

    if (typeof message.method === "string") {
      this.handleMethodMessage(message);
      return;
    }

    if (isJsonRpcId(message.id) && (hasOwn(message, "result") || hasOwn(message, "error"))) {
      this.handleResponse(message.id, message);
      return;
    }

    this.events.emit("protocolError", new Error("Unrecognized ACP message"));
  }

  private handleMethodMessage(message: JsonObject): void {
    const method = message.method;
    if (method === copilotSessionEventMethod) {
      if (isRecord(message.params)) {
        this.noteSessionActivity(message.params.sessionId);
        this.events.emit("sessionEvent", message.params);
      } else {
        this.events.emit("protocolError", new Error("Copilot session event omitted params"));
      }
      return;
    }

    if (method === "session/update") {
      if (isRecord(message.params)) {
        const { sessionId, update } = message.params;
        if (
          typeof sessionId === "string" &&
          isRecord(update) &&
          update.sessionUpdate === "config_option_update" &&
          Array.isArray(update.configOptions)
        ) {
          this.sessionConfigOptions.set(sessionId, update.configOptions.filter(isRecord));
        }
        if (
          typeof sessionId === "string" &&
          isRecord(update) &&
          update.sessionUpdate === "available_commands_update" &&
          Array.isArray(update.availableCommands)
        ) {
          this.sessionCommands.set(sessionId, new Set(
            update.availableCommands
              .filter(isRecord)
              .map((command) => command.name)
              .filter((name): name is string => typeof name === "string")
          ));
          this.events.emit("commandsAvailable", sessionId);
        }
        this.noteSessionActivity(sessionId, update);
        this.events.emit("sessionUpdate", message.params);
      } else {
        this.events.emit("protocolError", new Error("ACP session/update omitted params"));
      }
      return;
    }

    if (method === "session/request_permission") {
      if (!isJsonRpcId(message.id) || !isRecord(message.params)) {
        this.events.emit("protocolError", new Error("Invalid ACP permission request"));
        return;
      }

      this.permissionRequests.set(
        String(message.id),
        typeof message.params.sessionId === "string" ? message.params.sessionId : undefined
      );
      const event: PermissionRequestEvent = {
        requestId: message.id,
        params: message.params
      };
      this.events.emit("permissionRequest", event);
      return;
    }

    if (isJsonRpcId(message.id)) {
      this.writeMessage({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32601,
          message: `Unsupported ACP client method: ${method}`
        }
      });
      return;
    }

    this.events.emit("protocolError", new Error(`Unsupported ACP notification: ${method}`));
  }

  private handleResponse(id: JsonRpcId, message: JsonObject): void {
    const key = String(id);
    const pending = this.pending.get(key);
    if (!pending) {
      this.events.emit("protocolError", new Error(`ACP response ${key} has no pending request`));
      return;
    }

    this.pending.delete(key);
    if (pending.timer) {
      clearTimeout(pending.timer);
    }

    if (isRecord(message.error)) {
      const code = typeof message.error.code === "number" ? message.error.code : undefined;
      const errorMessage = typeof message.error.message === "string"
        ? message.error.message
        : "Copilot returned an ACP error";
      pending.reject(new AcpError(errorMessage, code, message.error.data));
      return;
    }

    pending.resolve(message.result);
  }

  private async sendRequest<T>(
    method: string,
    params: JsonObject,
    timeoutMs = defaultRequestTimeoutMs
  ): Promise<T> {
    const child = this.child;
    if (!child || child.stdin.destroyed) {
      throw new Error("Copilot ACP process is not running");
    }

    const id = this.nextRequestId;
    this.nextRequestId += 1;

    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(String(id));
          reject(new Error(`ACP request timed out: ${method}`));
        }, timeoutMs);
        timer.unref();
      }
      const pendingRequest: PendingRequest = {
        resolve: (value) => resolve(value as T),
        reject
      };
      if (timer) {
        pendingRequest.timer = timer;
      }
      this.pending.set(String(id), pendingRequest);

      try {
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          method,
          params
        });
      } catch (error) {
        if (timer) {
          clearTimeout(timer);
        }
        this.pending.delete(String(id));
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private sendNotification(method: string, params: JsonObject): void {
    this.writeMessage({
      jsonrpc: "2.0",
      method,
      params
    });
  }

  private writeMessage(message: JsonObject): void {
    const child = this.child;
    if (!child || child.stdin.destroyed) {
      throw new Error("Copilot ACP process is not running");
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      pending.reject(error);
    }
    this.pending.clear();
  }

  private watchPrompt(sessionId: string): PromptWatch {
    let stall!: (error: PromptStalledError) => void;
    const stalled = new Promise<never>((_resolve, reject) => {
      stall = reject;
    });
    const watch: PromptWatch = {
      stalled,
      stall,
      lastActivityAt: Date.now(),
      toolCalls: new Set(),
      unreachableChecks: 0,
      checking: false,
      timer: setInterval(() => {
        void this.checkPromptStall(sessionId, watch);
      }, this.promptStall.checkIntervalMs)
    };
    watch.timer.unref();
    this.promptWatches.set(sessionId, watch);
    return watch;
  }

  private unwatchPrompt(sessionId: string, watch: PromptWatch): void {
    clearInterval(watch.timer);
    this.promptWatches.delete(sessionId);
    // A turn that has ended cannot still be waiting on a permission answer.
    for (const [requestKey, requestSessionId] of this.permissionRequests) {
      if (requestSessionId === sessionId) {
        this.permissionRequests.delete(requestKey);
      }
    }
  }

  private noteSessionActivity(sessionId: unknown, update?: unknown): void {
    const watch = typeof sessionId === "string" ? this.promptWatches.get(sessionId) : undefined;
    if (!watch) {
      return;
    }
    watch.lastActivityAt = Date.now();
    if (
      isRecord(update) &&
      (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
      typeof update.toolCallId === "string"
    ) {
      if (update.status === "completed" || update.status === "failed") {
        watch.toolCalls.delete(update.toolCallId);
      } else {
        watch.toolCalls.add(update.toolCallId);
      }
    }
  }

  /** Milliseconds since the agent last spoke; 0 while a tool call or permission request holds the prompt, or once it has ended. */
  private silentFor(sessionId: string, watch: PromptWatch): number {
    if (
      this.promptWatches.get(sessionId) !== watch ||
      watch.toolCalls.size > 0 ||
      [...this.permissionRequests.values()].includes(sessionId)
    ) {
      return 0;
    }
    return Date.now() - watch.lastActivityAt;
  }

  private async checkPromptStall(sessionId: string, watch: PromptWatch): Promise<void> {
    if (watch.checking) {
      return;
    }
    const silentMs = this.silentFor(sessionId, watch);
    if (silentMs < this.promptStall.checkAfterMs) {
      watch.unreachableChecks = 0;
      return;
    }
    if (silentMs >= this.promptStall.stopAfterMs) {
      watch.stall(new PromptStalledError(silentMessage));
      return;
    }

    watch.checking = true;
    const reachable = await this.promptStall.reachable().catch(() => false);
    watch.checking = false;
    if (this.silentFor(sessionId, watch) < this.promptStall.checkAfterMs) {
      // The agent spoke, or the prompt ended, while the check was running.
      watch.unreachableChecks = 0;
      return;
    }
    watch.unreachableChecks = reachable ? 0 : watch.unreachableChecks + 1;
    if (watch.unreachableChecks >= unreachableChecksBeforeStop) {
      watch.stall(new PromptStalledError(unreachableMessage));
    }
  }

  private parseSessionInfo(value: unknown): SessionInfo | undefined {
    if (!isRecord(value) || typeof value.sessionId !== "string" || typeof value.cwd !== "string") {
      return undefined;
    }

    const session: SessionInfo = {
      sessionId: value.sessionId,
      cwd: value.cwd
    };
    if (typeof value.title === "string") {
      session.title = value.title;
    }
    if (typeof value.updatedAt === "string") {
      session.updatedAt = value.updatedAt;
    }
    return session;
  }
}

export class AcpConnectionManager {
  public readonly events = new EventEmitter();

  private readonly command: string;
  private readonly cwd: string;
  private readonly clientVersion: string;
  private readonly clientTitle: string;
  private readonly allowAll: boolean;
  private readonly connections = new Map<string, AcpConnection>();
  private readonly sessionConnections = new Map<string, AcpConnection>();
  private readonly sessionAgentFiles = new Map<string, string | undefined>();
  private readonly sessionConfigPreferences = new Map<string, Map<string, string | boolean>>();
  private readonly sessionContextPreferences = new Map<string, ContextTier>();
  private readonly preferencesPath: string | undefined;
  private readonly startupReasoningEffort:
    ((model: string) => Promise<string | undefined> | undefined) | undefined;
  private readonly preferenceWrites = new SerialTaskQueue();
  private preferencesLoad: Promise<void> | undefined;
  private readonly profileDefaults = new Map<string, { setup: SessionSetup; agentFiles: string }>();
  private readonly unpromptedSessions = new Set<string>();
  private readonly replacedSessions = new Set<string>();
  private readonly promptingSessions = new Set<string>();
  private readonly sessionOperations = new Map<string, {
    queue: SerialTaskQueue;
    pending: number;
  }>();
  private stopping = false;

  public constructor(options: {
    command: string;
    cwd: string;
    clientVersion: string;
    clientTitle?: string;
    allowAll?: boolean;
    preferencesPath?: string;
    startupReasoningEffort?: (model: string) => Promise<string | undefined> | undefined;
  }) {
    this.command = options.command;
    this.cwd = options.cwd;
    this.clientVersion = options.clientVersion;
    this.clientTitle = options.clientTitle ?? "Copilot Web";
    this.allowAll = options.allowAll === true;
    this.preferencesPath = options.preferencesPath;
    this.startupReasoningEffort = options.startupReasoningEffort;
  }

  public async start(context: ContextTier = "default"): Promise<void> {
    await this.loadPersistedPreferences();
    await this.getConnection(context);
  }

  /** The context last used by a conversation, including one recorded before a restart. */
  public getPreferredSessionContext(sessionId: string): ContextTier | undefined {
    return this.sessionConnections.get(sessionId)?.context ??
      this.sessionContextPreferences.get(sessionId);
  }

  public getCapabilities(context: ContextTier = "default"): AgentCapabilities {
    const connection = this.connections.get(this.connectionKey(context)) ??
      [...this.connections.values()].find((candidate) => candidate.context === context);
    if (!connection) {
      throw new Error(`ACP ${context} connection has not been initialized`);
    }
    return connection.getCapabilities();
  }

  public getSessionContext(sessionId: string): ContextTier | undefined {
    return this.sessionConnections.get(sessionId)?.context;
  }

  // A branch starts with the model, effort, and context its source used.
  public copySessionPreferences(sourceSessionId: string, targetSessionId: string): void {
    const context = this.sessionContextPreferences.get(sourceSessionId);
    const configPreferences = this.sessionConfigPreferences.get(sourceSessionId);
    if (context) {
      this.sessionContextPreferences.set(targetSessionId, context);
    }
    if (configPreferences) {
      this.sessionConfigPreferences.set(targetSessionId, new Map(configPreferences));
    }
    if (context || configPreferences) {
      this.schedulePreferencesSave();
    }
  }

  public isSessionUnprompted(sessionId: string): boolean {
    return this.unpromptedSessions.has(sessionId);
  }

  public async listSessions(): Promise<SessionInfo[]> {
    const connection = await this.getConnection("default");
    return connection.listSessions();
  }

  public async discoverConfig(
    context: ContextTier,
    model?: string,
    cwd = this.cwd
  ): Promise<SessionSetup> {
    // Repository previews already use a fresh session; cache only the default folder's options.
    const agentFiles = cwd === this.cwd ? await repositoryAgentFiles(cwd) : undefined;
    const key = this.connectionKey(context, model);
    const cached = this.profileDefaults.get(key);
    if (cached && cached.agentFiles === agentFiles) {
      return cached.setup;
    }

    const connection = await this.getConnection(context, model);
    const canCloseSession = connection.getCapabilities().sessionCapabilities.close;
    const setup = await connection.newSession(cwd);
    try {
      const configuredSetup = await this.applySessionConfig(
        connection,
        setup,
        model === undefined ? undefined : { model }
      );
      if (agentFiles !== undefined) {
        this.profileDefaults.set(key, { setup: configuredSetup, agentFiles });
      }
      return configuredSetup;
    } finally {
      if (!this.stopping && canCloseSession) {
        await connection.closeSession(setup.sessionId);
      }
    }
  }

  public async newSession(
    cwd: string,
    context: ContextTier,
    configOverrides?: Readonly<Record<string, string | boolean>>,
    fallbackConfigIds: ReadonlySet<string> = new Set()
  ): Promise<SessionSetup> {
    const model = configOverrides?.model;
    if (model !== undefined && typeof model !== "string") {
      throw new AcpError("Model must be a string");
    }
    const agentFiles = await repositoryAgentFiles(cwd);
    const connection = await this.getConnection(context, model);
    const setup = await connection.newSession(cwd);
    try {
      const configuredSetup = await this.applySessionConfig(
        connection,
        setup,
        configOverrides,
        fallbackConfigIds
      );
      this.unpromptedSessions.add(configuredSetup.sessionId);
      this.rememberSessionConfig(
        configuredSetup.sessionId,
        configuredSetup.configOptions,
        connection.context
      );
      this.sessionConnections.set(configuredSetup.sessionId, connection);
      this.sessionAgentFiles.set(configuredSetup.sessionId, agentFiles);
      return configuredSetup;
    } catch (error) {
      if (!this.stopping && connection.getCapabilities().sessionCapabilities.close) {
        await connection.closeSession(setup.sessionId);
      }
      throw error;
    }
  }

  public async loadSession(
    session: SessionInfo,
    context: ContextTier,
    model?: string
  ): Promise<SessionSetup> {
    return this.withSessionOperation(session.sessionId, () => (
      this.loadSessionInternal(session, context, model)
    ));
  }

  private async loadSessionInternal(
    session: SessionInfo,
    context: ContextTier,
    model?: string
  ): Promise<SessionSetup> {
    await this.loadPersistedPreferences();
    const preferredModel = model ??
      this.sessionConfigPreferences.get(session.sessionId)?.get("model");
    const connection = await this.getConnection(
      context,
      typeof preferredModel === "string" ? preferredModel : undefined
    );
    const previousConnection = this.sessionConnections.get(session.sessionId);
    const alreadyLoaded = connection.isSessionLoaded(session.sessionId);
    const agentFiles = await repositoryAgentFiles(session.cwd);
    const reopenForAgents = agentFiles !== undefined && alreadyLoaded &&
      connection.getCapabilities().sessionCapabilities.close &&
      this.sessionAgentFiles.get(session.sessionId) !== agentFiles;
    // An unprompted session has no persisted history to reopen.
    const replaceSession = this.unpromptedSessions.has(session.sessionId) &&
      (previousConnection !== connection || reopenForAgents);
    if (reopenForAgents && !replaceSession) {
      await connection.closeSession(session.sessionId);
    }
    const setup = replaceSession
      ? await connection.newSession(session.cwd)
      : await connection.loadSession(session, reopenForAgents);
    try {
      const configuredSetup = await this.applySessionConfig(
        connection,
        setup,
        connection.model === undefined ? undefined : { model: connection.model }
      );
      const restoredSetup = await this.restoreConfigOptions(
        connection,
        configuredSetup,
        this.sessionConfigPreferences.get(session.sessionId)
      );
      if (this.stopping) {
        throw new AcpError("ACP connection manager stopped");
      }
      if (previousConnection && (previousConnection !== connection || replaceSession)) {
        await previousConnection.closeSession(session.sessionId);
      }
      if (replaceSession) {
        this.forgetSession(session.sessionId);
        this.replacedSessions.add(session.sessionId);
        this.unpromptedSessions.add(restoredSetup.sessionId);
      }
      this.sessionConnections.set(restoredSetup.sessionId, connection);
      if (!alreadyLoaded || reopenForAgents) {
        this.sessionAgentFiles.set(restoredSetup.sessionId, agentFiles);
      }
      this.rememberSessionConfig(
        restoredSetup.sessionId,
        restoredSetup.configOptions,
        connection.context
      );
      return restoredSetup;
    } catch (error) {
      if (!this.stopping && (replaceSession || (previousConnection && previousConnection !== connection))) {
        await connection.closeSession(setup.sessionId);
      }
      throw error;
    }
  }

  public async reloadMcpServers(
    session: SessionInfo,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    return this.withSessionPrompt(session.sessionId, async () => {
      const connection = await this.getSessionConnection(session);
      if (signal?.aborted) {
        return "cancelled";
      }
      let supported: boolean;
      try {
        supported = await connection.waitForCommand(session.sessionId, "mcp", signal);
      } catch (error) {
        if (signal?.aborted && error === signal.reason) {
          return "cancelled";
        }
        throw error;
      }
      if (signal?.aborted) {
        return "cancelled";
      }
      if (!supported) {
        throw new AcpError("This Copilot CLI does not advertise the native /mcp command through ACP");
      }
      // /mcp reload leaves no persisted history, so the session stays unprompted.
      return connection.prompt(session, [{ type: "text", text: "/mcp reload" }], signal);
    });
  }

  public async setConfigOption(
    session: SessionInfo,
    configId: string,
    value: string | boolean
  ): Promise<SessionSetup> {
    return this.withSessionOperation(session.sessionId, async () => {
      const connection = await this.getSessionConnection(session);
      const option = connection.getConfigOptions(session.sessionId)
        .find((candidate) => candidate.id === configId);
      if (option?.currentValue === value) {
        return {
          sessionId: session.sessionId,
          configOptions: connection.getConfigOptions(session.sessionId)
        };
      }
      if (configId === "model") {
        if (typeof value !== "string" || !option || !configOptionAcceptsValue(option, value)) {
          throw new AcpError(`Copilot does not support model=${String(value)}`);
        }
        // ACP model setters clear the tier, so load with both startup flags instead.
        return this.loadSessionInternal(session, connection.context, value);
      }
      const configOptions = await connection.setConfigOption(session.sessionId, configId, value);
      const preferences = this.sessionConfigPreferences.get(session.sessionId) ?? new Map();
      preferences.set(configId, value);
      this.sessionConfigPreferences.set(session.sessionId, preferences);
      this.schedulePreferencesSave();
      return { sessionId: session.sessionId, configOptions };
    });
  }

  public getConfigOptions(sessionId: string): JsonObject[] {
    return this.sessionConnections.get(sessionId)?.getConfigOptions(sessionId) ?? [];
  }

  public async prompt(
    session: SessionInfo,
    prompt: PromptContentBlock[],
    signal?: AbortSignal,
    onDispatch?: () => void
  ): Promise<string | undefined> {
    return this.withSessionPrompt(session.sessionId, async () => {
      if (signal?.aborted) {
        return "cancelled";
      }
      const connection = await this.getSessionConnection(session);
      if (signal?.aborted) {
        return "cancelled";
      }
      if (this.unpromptedSessions.delete(session.sessionId)) {
        this.schedulePreferencesSave();
      }
      const result = await connection.prompt(session, prompt, signal, onDispatch);
      this.rememberSessionConfig(
        session.sessionId,
        connection.getConfigOptions(session.sessionId),
        connection.context
      );
      return result;
    });
  }

  public async cancel(sessionId: string): Promise<void> {
    const connection = this.sessionConnections.get(sessionId) ??
      await this.getConnection("default");
    await connection.cancel(sessionId);
  }

  public async closeSession(sessionId: string): Promise<void> {
    await this.withSessionOperation(sessionId, async () => {
      const connection = this.sessionConnections.get(sessionId) ??
        await this.getConnection("default");
      await connection.closeSession(sessionId);
    });
  }

  // Reloads the conversation so Copilot works from another directory; the reload is queued like any other session operation.
  public async changeSessionDirectory(session: SessionInfo, cwd: string): Promise<void> {
    await this.withSessionOperation(session.sessionId, async () => {
      await this.sessionConnections.get(session.sessionId)?.closeSession(session.sessionId);
      await this.loadSessionInternal(
        { ...session, cwd },
        this.getSessionContext(session.sessionId) ?? "default"
      );
    });
  }

  public forgetSession(sessionId: string): void {
    this.sessionConnections.delete(sessionId);
    this.sessionAgentFiles.delete(sessionId);
    const hadPreferences = this.sessionConfigPreferences.delete(sessionId);
    const hadContext = this.sessionContextPreferences.delete(sessionId);
    this.unpromptedSessions.delete(sessionId);
    if (hadPreferences || hadContext) {
      this.schedulePreferencesSave();
    }
  }

  public async deleteSession(sessionId: string): Promise<void> {
    await this.withSessionOperation(sessionId, async () => {
      const connection = this.sessionConnections.get(sessionId) ??
        await this.getConnection("default");
      await connection.deleteSession(sessionId);
      this.forgetSession(sessionId);
    });
  }

  public async respondToPermission(
    context: ContextTier,
    requestId: JsonRpcId,
    outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" },
    sessionId: string
  ): Promise<void> {
    const connection = this.sessionConnections.get(sessionId);
    if (!connection || connection.context !== context) {
      throw new AcpError("That permission request is no longer pending for this conversation");
    }
    await connection.respondToPermission(requestId, outcome);
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    await Promise.all([...this.connections.values()].map((connection) => connection.stop()));
    await Promise.all([...this.sessionOperations.values()].map(({ queue }) => queue.flush()));
    await this.preferenceWrites.flush();
    this.connections.clear();
    this.sessionConnections.clear();
    this.sessionAgentFiles.clear();
    this.sessionConfigPreferences.clear();
    this.sessionContextPreferences.clear();
    this.profileDefaults.clear();
    this.unpromptedSessions.clear();
    this.replacedSessions.clear();
    this.promptingSessions.clear();
    this.sessionOperations.clear();
  }

  private async withSessionOperation<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    let entry = this.sessionOperations.get(sessionId);
    if (!entry) {
      entry = { queue: new SerialTaskQueue(), pending: 0 };
      this.sessionOperations.set(sessionId, entry);
    }
    entry.pending += 1;
    try {
      return await entry.queue.enqueue(() => {
        if (this.stopping) {
          throw new AcpError("ACP connection manager stopped");
        }
        if (this.replacedSessions.has(sessionId)) {
          throw new AcpError("This empty conversation was replaced; reload its new session before continuing");
        }
        return operation();
      });
    } finally {
      entry.pending -= 1;
      if (entry.pending === 0 && this.sessionOperations.get(sessionId) === entry) {
        this.sessionOperations.delete(sessionId);
      }
    }
  }

  private async withSessionPrompt(
    sessionId: string,
    operation: () => Promise<string | undefined>
  ): Promise<string | undefined> {
    if (this.promptingSessions.has(sessionId)) {
      throw new AcpError("This conversation is already processing a prompt");
    }
    this.promptingSessions.add(sessionId);
    try {
      return await this.withSessionOperation(sessionId, operation);
    } finally {
      this.promptingSessions.delete(sessionId);
    }
  }

  private connectionKey(context: ContextTier, model?: string): string {
    return JSON.stringify([context, model ?? null]);
  }

  private async getSessionConnection(session: SessionInfo): Promise<AcpConnection> {
    const previous = this.sessionConnections.get(session.sessionId);
    if (previous) {
      await previous.start();
    }
    if (!previous?.isSessionLoaded(session.sessionId)) {
      const setup = await this.loadSessionInternal(
        session,
        previous?.context ?? this.sessionContextPreferences.get(session.sessionId) ?? "default"
      );
      if (setup.sessionId !== session.sessionId) {
        throw new AcpError("This empty conversation was replaced; reload its new session before continuing");
      }
    }
    const connection = this.sessionConnections.get(session.sessionId);
    if (!connection) {
      throw new AcpError("Conversation has no ACP connection");
    }
    return connection;
  }

  private async getConnection(context: ContextTier, model?: string): Promise<AcpConnection> {
    if (this.stopping) {
      throw new AcpError("ACP connection manager stopped");
    }
    const existing = this.connections.get(this.connectionKey(context, model));
    if (existing) {
      await existing.start();
      return existing;
    }

    return this.createConnection(context, model);
  }

  private async createConnection(context: ContextTier, model?: string): Promise<AcpConnection> {
    const key = this.connectionKey(context, model);
    // Only a model that needs a lookup waits here, so other connections start without yielding.
    const pendingEffort = model === undefined ? undefined : this.startupReasoningEffort?.(model);
    const reasoningEffort = pendingEffort === undefined ? undefined : await pendingEffort;
    // Another request may have created this connection while the effort was resolved.
    const existing = this.connections.get(key);
    if (existing) {
      await existing.start();
      return existing;
    }
    const connection = new AcpConnection({
      command: this.command,
      cwd: this.cwd,
      clientVersion: this.clientVersion,
      clientTitle: this.clientTitle,
      allowAll: this.allowAll,
      context,
      ...(model === undefined ? {} : { model }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort })
    });
    this.forwardEvents(context, connection);
    this.connections.set(key, connection);
    try {
      await connection.start();
      return connection;
    } catch (error) {
      if (this.connections.get(key) === connection) {
        this.connections.delete(key);
      }
      throw error;
    }
  }

  private forwardEvents(context: ContextTier, connection: AcpConnection): void {
    connection.events.on("sessionReplay", (event: SessionReplayEvent) => {
      const managedEvent: ManagedSessionReplayEvent = { ...event, context };
      this.events.emit("sessionReplay", managedEvent);
    });
    connection.events.on("sessionUpdate", (params: unknown) => {
      if (isRecord(params)) {
        const event: ManagedSessionUpdateEvent = { context, params };
        this.events.emit("sessionUpdate", event);
      }
    });
    connection.events.on("permissionRequest", (event: PermissionRequestEvent) => {
      const managedEvent: ManagedPermissionRequestEvent = { ...event, context };
      this.events.emit("permissionRequest", managedEvent);
    });
    connection.events.on("processError", (error: Error) => {
      this.profileDefaults.delete(this.connectionKey(context, connection.model));
      this.events.emit("processError", error);
    });
    connection.events.on("protocolError", (error: Error) => {
      this.events.emit("protocolError", error);
    });
    connection.events.on("stderr", (chunk: string) => {
      this.events.emit("stderr", chunk);
    });
    connection.events.on("sessionEvent", (params: unknown) => {
      if (isRecord(params)) {
        const event: ManagedSessionUpdateEvent = { context, params };
        this.events.emit("sessionEvent", event);
      }
    });
  }

  private async applySessionConfig(
    connection: AcpConnection,
    setup: SessionSetup,
    configOverrides?: Readonly<Record<string, string | boolean>>,
    fallbackConfigIds: ReadonlySet<string> = new Set()
  ): Promise<SessionSetup> {
    let configOptions = setup.configOptions;
    const requestedValues = configOverrides
      ? Object.entries(configOverrides)
      : ["model", "reasoning_effort"]
        .map((configId) => {
          const option = configOptions.find((candidate) => candidate.id === configId);
          return option &&
            (typeof option.currentValue === "string" || typeof option.currentValue === "boolean")
            ? [configId, option.currentValue] as const
            : undefined;
        })
        .filter((entry): entry is readonly [string, string | boolean] => entry !== undefined);

    requestedValues.sort(([leftId], [rightId]) => (
      leftId === "model" ? -1 : rightId === "model" ? 1 : 0
    ));
    for (const [configId, value] of requestedValues) {
      const option = configOptions.find((candidate) => candidate.id === configId);
      if (!option) {
        if (fallbackConfigIds.has(configId)) {
          continue;
        }
        if (configOverrides) {
          throw new AcpError(`Copilot does not expose the ${configId} session option`);
        }
        continue;
      }
      if (!configOptionAcceptsValue(option, value)) {
        if (fallbackConfigIds.has(configId)) {
          continue;
        }
        throw new AcpError(`Copilot does not support ${configId}=${String(value)}`);
      }
      if (option.currentValue === value) {
        continue;
      }
      if (configId === "model") {
        throw new AcpError(`Copilot did not apply model=${String(value)} at startup`);
      }
      configOptions = await connection.setConfigOption(
        setup.sessionId,
        configId,
        value
      );
    }
    return {
      ...setup,
      configOptions
    };
  }

  private rememberSessionConfig(
    sessionId: string,
    configOptions: JsonObject[],
    context: ContextTier
  ): void {
    let changed = this.sessionContextPreferences.get(sessionId) !== context;
    this.sessionContextPreferences.set(sessionId, context);
    const preferences = this.sessionConfigPreferences.get(sessionId) ??
      new Map<string, string | boolean>();
    for (const configId of rememberedConfigIds) {
      const option = configOptions.find((candidate) => candidate.id === configId);
      if (
        option &&
        (typeof option.currentValue === "string" || typeof option.currentValue === "boolean")
      ) {
        changed ||= preferences.get(configId) !== option.currentValue;
        preferences.set(configId, option.currentValue);
      }
    }
    if (preferences.size > 0) {
      this.sessionConfigPreferences.set(sessionId, preferences);
    }
    if (changed) {
      this.schedulePreferencesSave();
    }
  }

  private loadPersistedPreferences(): Promise<void> {
    this.preferencesLoad ??= this.readPersistedPreferences();
    return this.preferencesLoad;
  }

  private async readPersistedPreferences(): Promise<void> {
    if (!this.preferencesPath) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(this.preferencesPath, "utf8")) as unknown;
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Unable to read conversation preferences at ${this.preferencesPath}: ${message}`
      );
    }
    if (!isRecord(parsed)) {
      throw new Error(`Conversation preferences at ${this.preferencesPath} are not a JSON object`);
    }
    for (const [sessionId, entry] of Object.entries(parsed)) {
      if (!isRecord(entry)) {
        continue;
      }
      // Preferences recorded by this process are newer than the persisted copy.
      if (
        (entry.context === "default" || entry.context === "long_context") &&
        !this.sessionContextPreferences.has(sessionId)
      ) {
        this.sessionContextPreferences.set(sessionId, entry.context);
      }
      if (this.sessionConfigPreferences.has(sessionId)) {
        continue;
      }
      const preferences = new Map<string, string | boolean>();
      for (const configId of rememberedConfigIds) {
        const value = entry[configId];
        if (typeof value === "string" || typeof value === "boolean") {
          preferences.set(configId, value);
        }
      }
      if (preferences.size > 0) {
        this.sessionConfigPreferences.set(sessionId, preferences);
      }
    }
  }

  private schedulePreferencesSave(): void {
    const filePath = this.preferencesPath;
    if (!filePath || this.stopping) {
      return;
    }
    void this.preferenceWrites.enqueue(async () => {
      try {
        await this.loadPersistedPreferences();
      } catch {
        // Keep an unreadable preferences file intact rather than replacing it.
        return;
      }
      const sessionIds = new Set([
        ...this.sessionContextPreferences.keys(),
        ...this.sessionConfigPreferences.keys()
      ]);
      const snapshot: Record<string, Record<string, string | boolean>> = {};
      for (const sessionId of [...sessionIds].sort()) {
        // Empty sessions have no native history to reload after a restart.
        if (this.unpromptedSessions.has(sessionId)) {
          continue;
        }
        const entry: Record<string, string | boolean> = {};
        const context = this.sessionContextPreferences.get(sessionId);
        if (context) {
          entry.context = context;
        }
        for (const [configId, value] of this.sessionConfigPreferences.get(sessionId) ?? []) {
          entry[configId] = value;
        }
        snapshot[sessionId] = entry;
      }
      try {
        await mkdir(path.dirname(filePath), { recursive: true });
        const temporaryPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
        await writeFile(temporaryPath, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
        await rename(temporaryPath, filePath);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[acp] Unable to persist conversation preferences: ${message}`);
      }
    });
  }

  private async restoreConfigOptions(
    connection: AcpConnection,
    setup: SessionSetup,
    preferences = this.sessionConfigPreferences.get(setup.sessionId)
  ): Promise<SessionSetup> {
    if (!preferences || preferences.size === 0) {
      return setup;
    }

    let configOptions = setup.configOptions;
    const entries = [...preferences.entries()].sort(([leftId], [rightId]) => (
      leftId === "model" ? -1 : rightId === "model" ? 1 : 0
    ));
    for (const [configId, value] of entries) {
      const option = configOptions.find((candidate) => candidate.id === configId);
      if (
        configId === "model" ||
        !option ||
        option.currentValue === value ||
        !configOptionAcceptsValue(option, value)
      ) {
        continue;
      }
      configOptions = await connection.setConfigOption(setup.sessionId, configId, value);
    }
    return {
      ...setup,
      configOptions
    };
  }
}

function configOptionAcceptsValue(option: JsonObject, value: string | boolean): boolean {
  if (option.type === "boolean") {
    return typeof value === "boolean";
  }
  if (!Array.isArray(option.options)) {
    return false;
  }
  return option.options.some((candidate) => {
    if (!isRecord(candidate)) {
      return false;
    }
    if (candidate.value === value) {
      return true;
    }
    return Array.isArray(candidate.options) &&
      candidate.options.some((nested) => isRecord(nested) && nested.value === value);
  });
}
