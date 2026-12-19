import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFile, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, statSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import {
  access,
  appendFile,
  constants,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  writeFile
} from "node:fs/promises";
import { TextDecoder } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";

import {
  AcpConnectionManager,
  AcpError,
  contextTiers,
  isRecord,
  type ContextTier,
  type AgentCapabilities,
  type JsonRpcId,
  type JsonObject,
  type ManagedPermissionRequestEvent,
  type ManagedSessionReplayEvent,
  type PromptContentBlock,
  type SessionSetup,
  type SessionInfo
} from "./acp.js";
import { readRepositoryAgentMetadata } from "./agent-hints.js";
import {
  applyNativeMessageEvent,
  branchPointAtMessage,
  CopilotHistoryReader,
  createNativeMessageCollection,
  findPersistedReply,
  forkMarkerIndex,
  forkMarkerText,
  HistoryCursorExpiredError,
  HistoryPager,
  historyPageMaximumBytes,
  historyPageMaximumMessages,
  historyReplayUpdates,
  isNativeMessageEvent,
  isRootAgentMessageEvent,
  mergePagedHistoryReplayUpdates,
  mergeNativeMessages,
  nativeMessagesFromEvents,
  replyToolCallIds,
  sessionUsageTotals,
  thoughtChunkText,
  type BranchTarget,
  type HistoryPage,
  type NativeMessage,
  type NativeMessageCollection
} from "./history.js";
import { CopilotModelCatalog, fallbackReasoningEffort } from "./copilot-models.js";
import { fileEditEventFilter, latestEditedRepository, observeToolUpdate, RecentFileEdits } from "./file-edits.js";
import {
  AttachmentStore,
  attachmentId,
  attachmentUri,
  hydrateAttachmentEvent,
  type StoredAttachment
} from "./attachments.js";
import { SerialTaskQueue } from "./persistence.js";
import {
  currentDaysOff,
  DailyQuotaTracker,
  loadQuotaSettings,
  localDate,
  monthlyPace,
  parseDaysOff,
  type QuotaSettings,
  saveQuotaSettings
} from "./quota.js";
import {
  computeStatus,
  GitChangesError,
  isPreviewableInRepository,
  isWithinOrEqual,
  listProjectRepositories,
  listRepositoryFolder,
  maximumStatusFiles,
  readFileDiff,
  readStatus,
  resetChangedFile,
  resolveToplevel,
  setChangeStaged,
  stageChangedFiles,
  unstageChangedFiles,
  validateRelativePath,
  type RepositoryEntry
} from "./git-changes.js";
import { createTerminalHttp, sameToken, type TerminalHttp } from "./terminal-http.js";
import { loadTerminalRuntime } from "./terminal-runtime.js";
import { readTerminalMaximum, TerminalManager } from "./terminal.js";
import {
  createGoogleSpeech,
  isSpeechLanguage,
  loadSpeechCredentials,
  maximumSpeechStyleLength,
  maximumSpeechTextBytes,
  parseSpeechSettings,
  speechDefaults,
  speechVoiceOptions,
  SpeechSettingsError,
  SpeechUpstreamError,
  type GoogleSpeech,
  type SpeechSettings
} from "./google-speech.js";

const applicationVersion = "0.1.0";
// Only this origin supplies scripts, so injected inline script cannot run. Inline styles stay allowed because
// xterm.js writes its colour rules into <style> elements; CSS cannot run script, and img-src still blocks
// external requests from styles. Other sites cannot frame the app.
const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "frame-src 'self' blob:",
  "object-src 'self' blob:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ");
const defaultBrandName = "Copilot Web";
const defaultBrandInitial = "C";
const maximumBodyBytes = 25 * 1024 * 1024;
const maximumPromptAttachments = 10;
const maximumPromptAttachmentBytes = 8 * 1024 * 1024;
const maximumPromptAttachmentTotalBytes = 16 * 1024 * 1024;
const maximumPreviewFileBytes = 2 * 1024 * 1024;
const maximumSessionTitleLength = 100;
// Copilot independently enforces the same 100-character limit for sessions.fork names.
const maximumCopilotSessionNameLength = 100;
const nativeSessionDeleteTimeoutMs = 60_000;
const githubQuotaCommandTimeoutMs = 10_000;
const githubQuotaOutputLimitBytes = 16 * 1024;
const githubQuotaUnavailableMessage =
  "GitHub CLI (gh) not available or not authenticated; quota could not be retrieved.";
const githubQuotaJq =
  "(.quota_snapshots.premium_models // .quota_snapshots.premium_interactions) as $q | {used: ($q.entitlement - $q.remaining), total: $q.entitlement, resetDate: .quota_reset_date_utc}";
const sdkSessionDeleteScript = `
import { pathToFileURL } from "node:url";

const [sdkPath, command, cwd, sessionId, allowAll] = process.argv.slice(1);
process.chdir(cwd);
const { CopilotClient, RuntimeConnection } = await import(pathToFileURL(sdkPath).href);
const runtimeOptions = { path: command, args: allowAll === "true" ? ["--allow-all"] : [] };
// CLI 1.0.114+ SDKs use forSpawnedStdio/runtime; older SDKs use forStdio/connection.
const clientOptions = typeof RuntimeConnection.forSpawnedStdio === "function"
  ? {
    mode: "coding-agent",
    runtime: RuntimeConnection.forSpawnedStdio({ ...runtimeOptions, workingDirectory: cwd }),
    observability: { logLevel: "error" }
  }
  : { connection: RuntimeConnection.forStdio(runtimeOptions), logLevel: "error" };
const client = new CopilotClient(clientOptions);

try {
  await client.start();
  await client.deleteSession(sessionId);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await client.stop().catch(() => {});
}
`;
const publicDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");
const contextOptions = [
  {
    value: "default",
    name: "Default",
    description: "Use Copilot's default context tier."
  },
  {
    value: "long_context",
    name: "Long",
    description: "Use Copilot's long_context profile."
  }
] as const;

interface NewSessionDefaults {
  model?: string;
  context: ContextTier;
  reasoningEffort?: string;
}

interface SseClient {
  response: ServerResponse;
  sessionId?: string;
}

interface BusyPrompt {
  promptId: string;
  clientPromptId?: string;
  userMessageId?: string;
  nativeUserMessageId?: string;
  lastVisibleNativeMessageId?: string;
  nativeAssistantHasContent?: boolean;
  acpAssistantUpdates?: JsonObject[];
  attachments?: Map<string, StoredAttachment>;
  messageAttachments?: StoredAttachment[];
  attachmentLink?: Promise<void>;
  cancelController: AbortController;
  creditLimitCancellation?: Promise<string | undefined>;
  reloadingMcp: boolean;
  dispatched?: boolean;
  pauseOperation?: Promise<void>;
}

interface MissingNativeReply {
  event: JsonObject;
  streamedMessageId: string | undefined;
  toolCallIds: string[];
}

interface NativeReplyRecovery {
  prompt: BusyPrompt;
  replies: Set<MissingNativeReply>;
  timer: NodeJS.Timeout | undefined;
  reading: boolean;
  remainingReads: number;
  finished: boolean;
}

const nativeReplyDebounceMs = 40;
const nativeReplyRecoveryDelays = [500, 150, nativeReplyDebounceMs];
const maximumMissingNativeReplies = 16;

interface NativeHistoryRead {
  promise: Promise<JsonObject[]>;
  bufferedEvents: JsonObject[];
  consumers: number;
}

interface NativeHistoryReadHandle {
  promise: Promise<JsonObject[]>;
  bufferedEvents: JsonObject[];
  release(): void;
}

interface PagedHistoryReplayBuffer {
  updates: JsonObject[];
  bytes: number;
  truncated: boolean;
}

interface SessionUsage {
  aicNano: number | null;
  aicLimit: number | null;
  creditLimit?: number;
}

const nanoAiuPerCredit = 1_000_000_000;
const creditLimitReached = "credit_limit_reached";
const creditLimitReachedMessage =
  "Session credit limit reached. Raise or remove the limit before sending another prompt.";

interface GitHubQuota {
  used: number;
  total: number;
  resetDate: string | null;
}

type SessionTitleOverrides = Map<string, string>;
type SessionActivityCache = Map<string, string | null>;
type SessionTimestamps = Map<string, string>;
interface SessionBranch {
  parentSessionId: string;
  createdAt: string;
  // Credits the copied history already carried. Absent for branches recorded before this was tracked.
  inheritedNanoAiu?: number;
}
type SessionBranches = Map<string, SessionBranch>;

function branchOfView(branch: SessionBranch): NonNullable<SessionInfo["branchOf"]> {
  return {
    sessionId: branch.parentSessionId,
    createdAt: branch.createdAt,
    ...(branch.inheritedNanoAiu === undefined ? {} : { inheritedNanoAiu: branch.inheritedNanoAiu })
  };
}

const branchUsageEventTypes = new Set([
  "assistant.usage",
  "session.usage_checkpoint",
  "session.session_limits_changed"
]);

class HttpError extends Error {
  public readonly status: number;
  public readonly code: string | undefined;

  public constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

function expandHome(value: string): string {
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function readBranding(): { brandName: string; brandInitial: string } {
  const configured = process.env.COPILOT_WEB_USER
    ?.replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!configured) {
    return {
      brandName: defaultBrandName,
      brandInitial: defaultBrandInitial
    };
  }

  const firstCharacter = Array.from(configured)[0] ?? defaultBrandInitial;
  return {
    brandName: `${configured}'s Copilot Web`,
    brandInitial: Array.from(firstCharacter.toUpperCase())[0] ?? defaultBrandInitial
  };
}

function readPort(): number {
  const value = Number.parseInt(process.env.PORT ?? "8765", 10);
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  return value;
}

async function readGoogleSpeech(): Promise<GoogleSpeech | undefined> {
  const credentialsPath = process.env.COPILOT_WEB_GOOGLE_TTS_CREDENTIALS?.trim();
  delete process.env.COPILOT_WEB_GOOGLE_TTS_CREDENTIALS;
  if (!credentialsPath) {
    return undefined;
  }
  const { credentials, readableByOthers } = await loadSpeechCredentials(credentialsPath);
  if (readableByOthers) {
    console.warn("[speech] The credentials file is readable by other users; run chmod 600 on it.");
  }
  return createGoogleSpeech(credentials);
}

function readBooleanEnvironment(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value || value === "0" || value === "false" || value === "no") {
    return false;
  }
  if (value === "1" || value === "true" || value === "yes") {
    return true;
  }
  throw new Error(`${name} must be true or false`);
}

const editorUrlSchemes = new Set(["idea:", "vscode:", "vscode-insiders:", "cursor:", "zed:"]);

function readEditorUrlTemplate(): string | null {
  const value = process.env.COPILOT_WEB_EDITOR_URL?.trim();
  if (!value) {
    return null;
  }
  let scheme: string;
  try {
    scheme = new URL(value.replaceAll("{path}", "path").replaceAll("{line}", "1")).protocol;
  } catch {
    throw new Error("COPILOT_WEB_EDITOR_URL must be a URL template such as vscode://file/{path}:{line}");
  }
  if (!editorUrlSchemes.has(scheme) || !value.includes("{path}")) {
    throw new Error(
      `COPILOT_WEB_EDITOR_URL must contain {path} and use one of: ${[...editorUrlSchemes].join(", ")}`
    );
  }
  return value;
}

async function runChildProcess(
  command: string,
  args: string[],
  cwd: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: {
        ...process.env,
        PWD: cwd
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("Timed out while deleting the Copilot session"));
    }, nativeSessionDeleteTimeoutMs);
    timer.unref();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      const detail = (stderr || stdout).trim();
      reject(new Error(
        detail || `Copilot session deletion exited with ${signal ?? `code ${code ?? "unknown"}`}`
      ));
    });
  });
}

async function findCopilotSdkPath(): Promise<string | undefined> {
  const configured = process.env.COPILOT_SDK_PATH;
  if (configured) {
    const candidate = path.basename(configured) === "index.js"
      ? configured
      : path.join(configured, "index.js");
    const fileStats = await stat(candidate).catch(() => undefined);
    if (fileStats?.isFile()) {
      return candidate;
    }
  }

  const roots = [
    path.join(os.homedir(), "Library", "Caches", "copilot", "pkg"),
    path.join(os.homedir(), ".cache", "copilot", "pkg")
  ];
  for (const root of roots) {
    const platforms = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const platform of platforms.filter((entry) => entry.isDirectory())) {
      const platformPath = path.join(root, platform.name);
      const versions = await readdir(platformPath, { withFileTypes: true }).catch(() => []);
      const sortedVersions = versions
        .filter((entry) => entry.isDirectory())
        .sort((left, right) => right.name.localeCompare(left.name));
      for (const version of sortedVersions) {
        const candidate = path.join(
          platformPath,
          version.name,
          "copilot-sdk",
          "index.js"
        );
        const fileStats = await stat(candidate).catch(() => undefined);
        if (fileStats?.isFile()) {
          return candidate;
        }
      }
    }
  }
  return undefined;
}

async function resolveExecutable(command: string): Promise<string> {
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    return command;
  }
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) {
      continue;
    }
    const candidate = path.join(directory, command);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue searching PATH entries.
    }
  }
  return command;
}

const cpwUnavailableMessage =
  "Stop and restart use cpw, which isn't installed. Install cpw first (see cpw-installer/macOS/README.md), then reload this page.";
const cpwNotManagedMessage =
  "This copilot-web isn't running as a cpw service, so cpw can't stop or restart it. Stop it in the terminal where it runs.";
const cpwStatusTimeoutMs = 10_000;

type CpwAction = "stop" | "restart";

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    await access(candidate, constants.X_OK);
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

async function findCpwCommand(): Promise<string | undefined> {
  const configured = process.env.CPW_BIN?.trim();
  const candidates = configured
    ? [await resolveExecutable(configured)]
    : [await resolveExecutable("cpw"), path.join(os.homedir(), ".local", "bin", "cpw")];
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function cpwStatusLine(cpwPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cpwPath, ["status"], { encoding: "utf8", timeout: cpwStatusTimeoutMs }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error((stderr || stdout || error.message).trim()));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

async function requireCpwManagedCopilotWeb(cpwPath: string): Promise<void> {
  let status: string;
  try {
    status = await cpwStatusLine(cpwPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n")[0] : "unknown error";
    throw new HttpError(409, `cpw could not check copilot-web: ${detail}`, "cpw_failed");
  }
  if (!status.startsWith("copilot-web is running on ")) {
    throw new HttpError(409, cpwNotManagedMessage, "not_managed");
  }
}

// Detached so the child outlives this server: launchctl bootout also kills children that share its process group.
function startCpwAction(cpwPath: string, action: CpwAction): void {
  const logDirectory = path.join(os.homedir(), "Library", "Logs", "copilot-web");
  const logPath = path.join(logDirectory, "cpw.log");
  mkdirSync(logDirectory, { recursive: true });
  const log = openSync(logPath, "a");
  try {
    writeSync(log, `${new Date().toISOString()} cpw ${action}\n`);
    const child = spawn(cpwPath, [action], { detached: true, stdio: ["ignore", log, log] });
    child.once("error", (error) => {
      void appendFile(logPath, `Could not run cpw ${action}: ${error.message}\n`).catch(() => undefined);
    });
    child.unref();
  } finally {
    closeSync(log);
  }
}

async function readGitHubQuota(command: string, cwd: string): Promise<GitHubQuota> {
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(command, [
      "api",
      "-H",
      "X-GitHub-Api-Version: 2025-04-01",
      "/copilot_internal/user",
      "--jq",
      githubQuotaJq
    ], {
      cwd,
      env: {
        ...process.env,
        GH_PROMPT_DISABLED: "1"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout;
    const finish = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      callback();
    };
    timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(() => reject(new Error("Timed out while retrieving GitHub quota")));
    }, githubQuotaCommandTimeoutMs);
    timer.unref();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (Buffer.byteLength(stdout) + Buffer.byteLength(chunk) > githubQuotaOutputLimitBytes) {
        child.kill("SIGTERM");
        finish(() => reject(new Error("GitHub CLI returned too much quota data")));
        return;
      }
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.once("error", (error) => {
      finish(() => reject(error));
    });
    child.once("close", (code, signal) => {
      if (code !== 0) {
        const detail = stderr.trim();
        finish(() => reject(new Error(
          detail || `GitHub CLI exited with ${signal ?? `code ${code ?? "unknown"}`}`
        )));
        return;
      }
      finish(() => resolve(stdout.trim()));
    });
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error("GitHub CLI returned invalid quota JSON");
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.used !== "number" ||
    !Number.isFinite(parsed.used) ||
    parsed.used < 0 ||
    typeof parsed.total !== "number" ||
    !Number.isFinite(parsed.total) ||
    parsed.total < 0
  ) {
    throw new Error("GitHub CLI returned invalid quota values");
  }
  return {
    used: parsed.used,
    total: parsed.total,
    resetDate: typeof parsed.resetDate === "string" && !Number.isNaN(Date.parse(parsed.resetDate))
      ? parsed.resetDate
      : null
  };
}

async function deleteSessionWithCopilotSdk(
  sdkPath: string,
  command: string,
  cwd: string,
  sessionId: string,
  allowAll: boolean
): Promise<void> {
  await runChildProcess(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      sdkSessionDeleteScript,
      sdkPath,
      command,
      cwd,
      sessionId,
      String(allowAll)
    ],
    cwd
  );
}

async function deleteSessionWithNativeCli(
  command: string,
  cwd: string,
  sessionId: string,
  allowAll: boolean
): Promise<void> {
  await runChildProcess(
    command,
    [
      "--silent",
      "--no-color",
      ...(allowAll ? ["--allow-all"] : []),
      "-i",
      `/session delete ${sessionId} --yes --local-only`
    ],
    cwd
  );
}

async function deleteSessionWithCopilotSdkOrNativeCli(
  sdkPath: string | undefined,
  copilotCommand: string,
  copilotExecutable: string,
  cwd: string,
  sessionId: string,
  allowAll: boolean
): Promise<void> {
  if (!sdkPath) {
    await deleteSessionWithNativeCli(copilotCommand, cwd, sessionId, allowAll);
    return;
  }

  try {
    await deleteSessionWithCopilotSdk(
      sdkPath,
      copilotExecutable,
      cwd,
      sessionId,
      allowAll
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (!detail.includes("ERR_MODULE_NOT_FOUND") || !detail.includes(sdkPath)) {
      throw error;
    }
    await deleteSessionWithNativeCli(copilotCommand, cwd, sessionId, allowAll);
  }
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) {
    return cookies;
  }

  for (const item of header.split(";")) {
    const separator = item.indexOf("=");
    if (separator < 0) {
      continue;
    }
    const name = item.slice(0, separator).trim();
    const value = item.slice(separator + 1).trim();
    if (name) {
      cookies.set(name, value);
    }
  }
  return cookies;
}

function jsonResponse(response: ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(encoded);
}

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function replayUpdateSignature(params: JsonObject): string {
  const update = isRecord(params.update) ? params.update : {};
  const isChatMessage = update.sessionUpdate === "user_message_chunk" ||
    update.sessionUpdate === "agent_message_chunk";
  return JSON.stringify([
    update.sessionUpdate,
    isChatMessage ? null : update.messageId,
    update.toolCallId,
    update.status,
    update.content,
    params.nativeCommand === true
  ]);
}

// Bulk stage and unstage requests name the files to change; each must be a valid path inside the repository.
async function validateChangedPaths(repo: string, value: unknown): Promise<string[]> {
  if (!Array.isArray(value) || value.length > maximumStatusFiles) {
    throw new HttpError(400, "Paths must be a list of changed files", "invalid_paths");
  }
  const paths: string[] = [];
  for (const entry of value) {
    paths.push(await validateRelativePath(repo, entry));
  }
  return paths;
}

async function readJsonBody(request: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maximumBodyBytes) {
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(buffer);
  }

  if (chunks.length === 0) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "Request body must contain valid JSON");
  }
  if (!isRecord(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  return parsed;
}

function contentType(filePath: string): string {
  switch (path.extname(filePath)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

function sessionIdFromPath(pathname: string): string | undefined {
  const match = /^\/api\/sessions\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

function subrouteFromPath(pathname: string): string | undefined {
  const match = /^\/api\/sessions\/([^/]+)\/([^/]+)$/.exec(pathname);
  return match?.[2];
}

function validSessionId(sessionId: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(sessionId) && sessionId.length <= 200;
}

function normalizeSessionTitle(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseSessionTitle(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "Conversation title must be a string");
  }
  const title = normalizeSessionTitle(value);
  if (title.length === 0) {
    throw new HttpError(400, "Conversation title cannot be empty");
  }
  if (title.length > maximumSessionTitleLength) {
    throw new HttpError(
      413,
      `Conversation title must be ${maximumSessionTitleLength} characters or fewer`
    );
  }
  return title;
}

async function loadSessionTitleOverrides(filePath: string): Promise<SessionTitleOverrides> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return new Map();
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read conversation titles at ${filePath}: ${message}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Conversation titles at ${filePath} are not a JSON object`);
  }

  const titles: SessionTitleOverrides = new Map();
  for (const [sessionId, value] of Object.entries(parsed)) {
    if (!validSessionId(sessionId) || typeof value !== "string") {
      throw new Error(`Conversation titles at ${filePath} contain an invalid entry`);
    }
    const title = normalizeSessionTitle(value);
    if (title.length === 0 || title.length > maximumSessionTitleLength) {
      throw new Error(`Conversation titles at ${filePath} contain an invalid title`);
    }
    titles.set(sessionId, title);
  }
  return titles;
}

async function saveSessionTitleOverrides(
  filePath: string,
  titles: SessionTitleOverrides
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(Object.fromEntries(titles), null, 2) + "\n";
  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temporaryPath, serialized, "utf8");
  await rename(temporaryPath, filePath);
}

function parsePersistedUsage(value: unknown, filePath: string, sessionId: string): SessionUsage {
  if (!isRecord(value)) {
    throw new Error(`Session usage at ${filePath} contains an invalid entry for ${sessionId}`);
  }
  const aicNano = value.aicNano;
  const { aicLimit, creditLimit } = value;
  if (
    (aicNano !== null && (typeof aicNano !== "number" || !Number.isFinite(aicNano))) ||
    (aicLimit !== null && (typeof aicLimit !== "number" || !Number.isFinite(aicLimit))) ||
    (creditLimit !== undefined && !validCreditLimit(creditLimit))
  ) {
    throw new Error(`Session usage at ${filePath} contains an invalid entry for ${sessionId}`);
  }
  return {
    aicNano,
    aicLimit,
    ...(creditLimit === undefined ? {} : { creditLimit })
  };
}

async function loadSessionUsage(filePath: string): Promise<Map<string, SessionUsage>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return new Map();
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read session usage at ${filePath}: ${message}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Session usage at ${filePath} is not a JSON object`);
  }

  const usage = new Map<string, SessionUsage>();
  for (const [sessionId, value] of Object.entries(parsed)) {
    if (!validSessionId(sessionId)) {
      throw new Error(`Session usage at ${filePath} contains an invalid session id`);
    }
    usage.set(sessionId, parsePersistedUsage(value, filePath, sessionId));
  }
  return usage;
}

async function saveSessionUsage(
  filePath: string,
  usage: Map<string, SessionUsage>
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(Object.fromEntries(usage), null, 2) + "\n";
  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temporaryPath, serialized, "utf8");
  await rename(temporaryPath, filePath);
}

function timestampValue(value: string | undefined): number {
  if (typeof value !== "string") {
    return Number.NaN;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : Number.NaN;
}

function latestTimestamp(...values: Array<string | undefined>): string | undefined {
  const validValues = values
    .filter((value): value is string => typeof value === "string")
    .map((value) => ({ value, timestamp: timestampValue(value) }))
    .filter((entry) => Number.isFinite(entry.timestamp));
  if (validValues.length === 0) {
    return undefined;
  }
  return validValues.reduce((latest, entry) => (
    entry.timestamp > latest.timestamp ? entry : latest
  )).value;
}

function parsePersistedSessionActivity(
  value: unknown,
  filePath: string,
  sessionId: string
): string {
  if (typeof value !== "string" || !Number.isFinite(timestampValue(value))) {
    throw new Error(`Session activity at ${filePath} contains an invalid entry for ${sessionId}`);
  }
  return value;
}

async function loadSessionActivity(filePath: string): Promise<SessionActivityCache> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return new Map();
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read session activity at ${filePath}: ${message}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Session activity at ${filePath} is not a JSON object`);
  }

  const activity: SessionActivityCache = new Map();
  for (const [sessionId, value] of Object.entries(parsed)) {
    if (!validSessionId(sessionId)) {
      throw new Error(`Session activity at ${filePath} contains an invalid session id`);
    }
    activity.set(
      sessionId,
      value === null ? null : parsePersistedSessionActivity(value, filePath, sessionId)
    );
  }
  return activity;
}

async function saveSessionActivity(
  filePath: string,
  activity: SessionActivityCache
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(Object.fromEntries(activity), null, 2) + "\n";
  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temporaryPath, serialized, "utf8");
  await rename(temporaryPath, filePath);
}

async function loadSessionTimestamps(filePath: string, label: string): Promise<SessionTimestamps> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return new Map();
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read ${label} at ${filePath}: ${message}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${label} at ${filePath} is not a JSON object`);
  }

  const timestamps: SessionTimestamps = new Map();
  for (const [sessionId, value] of Object.entries(parsed)) {
    if (!validSessionId(sessionId)) {
      throw new Error(`${label} at ${filePath} contains an invalid session id`);
    }
    timestamps.set(
      sessionId,
      parsePersistedSessionActivity(value, filePath, sessionId)
    );
  }
  return timestamps;
}

async function saveSessionTimestamps(filePath: string, timestamps: SessionTimestamps): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(Object.fromEntries(timestamps), null, 2) + "\n";
  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temporaryPath, serialized, "utf8");
  await rename(temporaryPath, filePath);
}

async function loadSessionBranches(filePath: string): Promise<SessionBranches> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return new Map();
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read session branches at ${filePath}: ${message}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Session branches at ${filePath} are not a JSON object`);
  }

  const branches: SessionBranches = new Map();
  for (const [sessionId, value] of Object.entries(parsed)) {
    if (
      !validSessionId(sessionId) ||
      !isRecord(value) ||
      typeof value.parentSessionId !== "string" ||
      !validSessionId(value.parentSessionId) ||
      typeof value.createdAt !== "string" ||
      !Number.isFinite(timestampValue(value.createdAt)) ||
      (value.inheritedNanoAiu !== undefined &&
        (typeof value.inheritedNanoAiu !== "number" ||
          !Number.isFinite(value.inheritedNanoAiu) ||
          value.inheritedNanoAiu < 0))
    ) {
      throw new Error(`Session branches at ${filePath} contain an invalid entry`);
    }
    branches.set(sessionId, {
      parentSessionId: value.parentSessionId,
      createdAt: value.createdAt,
      ...(typeof value.inheritedNanoAiu === "number" ? { inheritedNanoAiu: value.inheritedNanoAiu } : {})
    });
  }
  return branches;
}

async function saveSessionBranches(filePath: string, branches: SessionBranches): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(Object.fromEntries(branches), null, 2) + "\n";
  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temporaryPath, serialized, "utf8");
  await rename(temporaryPath, filePath);
}

const branchRefusalMessages = {
  missing: "This message is not saved yet. Try again in a moment.",
  "tool-pending": "Copilot is still running a tool for this reply. Try again when it finishes.",
  unfinished: "Wait for this reply to finish before starting a separate conversation.",
  untracked: "This point in the conversation history cannot be branched."
} as const;

function parseBranchTarget(body: JsonObject): BranchTarget {
  const validMessageId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 200;
  if (body.selection !== undefined) {
    if (!isRecord(body.selection) || body.messageId !== undefined) {
      throw new HttpError(400, "Provide one conversation branch target");
    }
    const anchor = body.selection.anchor;
    if (anchor === undefined) {
      return { kind: "selection" };
    }
    if (!isRecord(anchor) || !validMessageId(anchor.messageId) || (anchor.role !== "user" && anchor.role !== "assistant")) {
      throw new HttpError(400, "The selection anchor must identify a user message or Copilot reply");
    }
    return { kind: "selection", anchor: { messageId: anchor.messageId, role: anchor.role } };
  }
  if (!validMessageId(body.messageId)) {
    throw new HttpError(400, "Reply id must be a non-empty string");
  }
  return { kind: "reply", messageId: body.messageId };
}

function branchTitle(title: string): string {
  const name = `Branch of ${normalizeSessionTitle(title)}`;
  return truncateWithEllipsis(name, maximumSessionTitleLength);
}

function branchSessionName(title: string): string {
  return truncateWithEllipsis(
    branchTitle(title).replaceAll('"', "'"),
    maximumCopilotSessionNameLength
  );
}

function truncateWithEllipsis(value: string, maximumLength: number): string {
  if (value.length <= maximumLength) {
    return value;
  }
  let truncated = "";
  for (const character of value) {
    if (truncated.length + character.length > maximumLength - 1) {
      break;
    }
    truncated += character;
  }
  return `${truncated.trimEnd()}…`;
}

const repositoryRecordFields = ["choice", "automaticRoot", "suggestedRoot", "followRoot"] as const;
type RepositoryRecord = Partial<Record<(typeof repositoryRecordFields)[number], string | null>>;
type RepositoryRecords = Map<string, RepositoryRecord>;

function isRepositoryPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 4096 && path.isAbsolute(value);
}

// The explicit repository pick and any pending repository decision. A record without a pick or a pending move is not kept.
function repositoryRecordFrom(value: unknown): RepositoryRecord | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const record: RepositoryRecord = {};
  for (const field of repositoryRecordFields) {
    const fieldValue = value[field];
    if (fieldValue === undefined) {
      continue;
    }
    if (fieldValue !== null && !isRepositoryPath(fieldValue)) {
      return undefined;
    }
    record[field] = fieldValue;
  }
  return record.choice || record.suggestedRoot || record.followRoot ? record : undefined;
}

async function loadRepositoryRecords(filePath: string): Promise<RepositoryRecords> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return new Map();
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read repository records at ${filePath}: ${message}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Repository records at ${filePath} are not a JSON object`);
  }

  const records: RepositoryRecords = new Map();
  for (const [sessionId, value] of Object.entries(parsed)) {
    if (!validSessionId(sessionId)) {
      throw new Error(`Repository records at ${filePath} contain an invalid session id`);
    }
    const record = repositoryRecordFrom(value);
    if (!record) {
      throw new Error(`Repository records at ${filePath} contain an invalid entry for ${sessionId}`);
    }
    records.set(sessionId, record);
  }
  return records;
}

async function saveRepositoryRecords(filePath: string, records: RepositoryRecords): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(Object.fromEntries(records), null, 2) + "\n";
  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temporaryPath, serialized, "utf8");
  await rename(temporaryPath, filePath);
}

function parseOptionalPromptId(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !/^[A-Za-z0-9:_-]+$/.test(value) || value.length > 200) {
    throw new HttpError(400, `${fieldName} must be a valid prompt identifier`);
  }
  return value;
}

function validCreditLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 30;
}

function parseCreditLimit(value: unknown): number | null {
  if (value === null || validCreditLimit(value)) {
    return value;
  }
  throw new HttpError(400, "Session credit limit must be a whole number of at least 30, or null to remove it");
}

function updateSessionUsage(usage: SessionUsage, event: JsonObject): boolean {
  if (typeof event.type !== "string" || !isRecord(event.data)) {
    return false;
  }

  if (event.type === "assistant.usage") {
    const copilotUsage = isRecord(event.data.copilotUsage)
      ? event.data.copilotUsage
      : undefined;
    const totalNanoAiu = copilotUsage?.totalNanoAiu;
    if (typeof totalNanoAiu !== "number" || !Number.isFinite(totalNanoAiu)) {
      return false;
    }
    usage.aicNano = (usage.aicNano ?? 0) + totalNanoAiu;
    return true;
  }

  if (event.type === "session.usage_checkpoint") {
    const totalNanoAiu = event.data.totalNanoAiu;
    if (typeof totalNanoAiu !== "number" || !Number.isFinite(totalNanoAiu)) {
      return false;
    }
    usage.aicNano = totalNanoAiu;
    return true;
  }

  if (event.type === "session.session_limits_changed") {
    const sessionLimits = isRecord(event.data.sessionLimits)
      ? event.data.sessionLimits
      : undefined;
    const maxAiCredits = sessionLimits?.maxAiCredits;
    usage.aicLimit = typeof maxAiCredits === "number" && Number.isFinite(maxAiCredits)
      ? maxAiCredits * nanoAiuPerCredit
      : null;
    return true;
  }

  return false;
}

function parseContext(value: unknown): ContextTier {
  if (value === undefined || value === "default") {
    return "default";
  }
  if (value === "long_context") {
    return "long_context";
  }
  throw new HttpError(400, "Context must be default or long_context");
}

function inferredAttachmentMimeType(name: string): string {
  const extension = path.extname(name).toLowerCase();
  switch (extension) {
    case ".gif":
      return "image/gif";
    case ".jpeg":
    case ".jpg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".avif":
      return "image/avif";
    case ".svg":
      return "image/svg+xml";
    case ".pdf":
      return "application/pdf";
    default:
      return "application/octet-stream";
  }
}

function parseAttachmentMimeType(name: string, value: unknown): string {
  const declared = typeof value === "string"
    ? value.toLowerCase().split(";", 1)[0]?.trim() ?? ""
    : "";
  const mimeType = !declared || declared === "application/octet-stream"
    ? inferredAttachmentMimeType(name)
    : declared;
  if (!/^[a-z0-9!#$%&'+.^_`|~-]+\/[a-z0-9!#$%&'+.^_`|~-]+$/.test(mimeType)) {
    throw new HttpError(400, `Unsupported attachment type for ${name}`);
  }
  return mimeType;
}

function isWithinDirectory(directory: string, filePath: string): boolean {
  const relativePath = path.relative(directory, filePath);
  return relativePath !== "" &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativePath);
}

function decodePreviewText(content: Buffer): string | undefined {
  if (content.includes(0)) {
    return undefined;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch (error) {
    if (error instanceof TypeError) {
      return undefined;
    }
    throw error;
  }
}

// A text preview carries a version, so a save can tell whether the file changed after it was opened.
function filePreviewVersion(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function previewText(filePath: string, content: Buffer): string | undefined {
  const mimeType = inferredAttachmentMimeType(filePath);
  return mimeType.startsWith("image/") || mimeType === "application/pdf"
    ? undefined
    : decodePreviewText(content);
}

function localFilePreview(filePath: string, content: Buffer): JsonObject {
  const name = path.basename(filePath);
  const text = previewText(filePath, content);
  if (text === undefined) {
    return {
      name,
      mimeType: inferredAttachmentMimeType(filePath),
      data: content.toString("base64")
    };
  }
  return {
    name,
    mimeType: "text/plain",
    text,
    version: filePreviewVersion(content)
  };
}

async function resolveLocalFile(projectsDirectory: string, reference: string): Promise<string> {
  if (reference.length === 0 || reference.length > 4096) {
    throw new HttpError(400, "Invalid local file reference");
  }

  let requestedPath: string;
  try {
    if (/^file:/i.test(reference)) {
      const fileUrl = new URL(reference);
      if (fileUrl.protocol !== "file:" || (fileUrl.hostname && fileUrl.hostname !== "localhost")) {
        throw new Error("Non-local file URL");
      }
      requestedPath = fileURLToPath(fileUrl);
    } else {
      const pathReference = decodeURIComponent(reference.split(/[?#]/, 1)[0] ?? "");
      if (!pathReference) {
        throw new Error("Empty local file path");
      }
      requestedPath = path.resolve(projectsDirectory, expandHome(pathReference));
    }
  } catch {
    throw new HttpError(400, "Invalid local file reference");
  }

  try {
    return await realpath(requestedPath);
  } catch (error) {
    if (isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      throw new HttpError(404, "Local file not found");
    }
    if (isRecord(error) && error.code === "EACCES") {
      throw new HttpError(403, "Local file is not accessible");
    }
    throw error;
  }
}

async function readPreviewableFile(filePath: string): Promise<Buffer> {
  const fileStats = await stat(filePath);
  if (!fileStats.isFile()) {
    throw new HttpError(400, "Only files can be previewed");
  }
  if (fileStats.size > maximumPreviewFileBytes) {
    throw new HttpError(413, "File is too large to preview (maximum size is 2 MB)");
  }

  const content = await readFile(filePath);
  if (content.length > maximumPreviewFileBytes) {
    throw new HttpError(413, "File is too large to preview (maximum size is 2 MB)");
  }
  return content;
}

async function readLocalFilePreview(
  projectsDirectory: string,
  reference: string,
  isAllowed: (filePath: string) => boolean
): Promise<JsonObject> {
  const filePath = await resolveLocalFile(projectsDirectory, reference);
  if (!isAllowed(filePath)) {
    throw new HttpError(403, "File previews are limited to the projects directory and to repository files");
  }
  return localFilePreview(filePath, await readPreviewableFile(filePath));
}

// The editor works with LF line endings. A file that uses CRLF keeps them, so saving does not rewrite every line.
function withLineEndingsOf(original: string, text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  const crlfCount = original.split("\r\n").length - 1;
  const bareLfCount = original.split("\n").length - 1 - crlfCount;
  return crlfCount > bareLfCount ? normalized.replace(/\n/g, "\r\n") : normalized;
}

async function saveLocalFilePreview(
  projectsDirectory: string,
  isAllowed: (filePath: string) => boolean,
  body: JsonObject
): Promise<JsonObject> {
  const reference = body.path;
  const content = body.content;
  const version = body.version;
  if (typeof reference !== "string") {
    throw new HttpError(400, "A local file path is required");
  }
  if (typeof content !== "string") {
    throw new HttpError(400, "File content must be a string");
  }
  if (typeof version !== "string") {
    throw new HttpError(400, "A file version is required");
  }

  const filePath = await resolveLocalFile(projectsDirectory, reference);
  if (!isAllowed(filePath)) {
    throw new HttpError(403, "File edits are limited to the projects directory and to repository files");
  }
  const current = await readPreviewableFile(filePath);
  const originalText = previewText(filePath, current);
  if (originalText === undefined) {
    throw new HttpError(400, "Only text files can be edited");
  }
  if (filePreviewVersion(current) !== version) {
    throw new HttpError(409, "The file changed after it was opened. Reload the preview before saving.", "file_changed");
  }
  if (content.includes("\0")) {
    throw new HttpError(400, "Text files cannot contain NUL characters");
  }
  // Previews leave out the byte-order mark, so saving restores the one that the file starts with.
  const byteOrderMark = Buffer.from([0xef, 0xbb, 0xbf]);
  const hasByteOrderMark = current.subarray(0, byteOrderMark.length).equals(byteOrderMark);
  const text = withLineEndingsOf(originalText, content);
  const data = Buffer.concat([hasByteOrderMark ? byteOrderMark : Buffer.alloc(0), Buffer.from(text, "utf8")]);
  if (data.length > maximumPreviewFileBytes) {
    throw new HttpError(413, "File is too large to save (maximum size is 2 MB)");
  }
  try {
    await writeFile(filePath, data);
  } catch (error) {
    if (isRecord(error) && ["EACCES", "EPERM", "EROFS"].includes(String(error.code))) {
      throw new HttpError(403, "Local file is not writable");
    }
    throw error;
  }
  return localFilePreview(filePath, data);
}

function decodeAttachmentData(name: string, value: unknown): { data: string; size: number } {
  if (typeof value !== "string" || value.length === 0) {
    throw new HttpError(400, `Attachment ${name} does not contain data`);
  }
  if (
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    throw new HttpError(400, `Attachment ${name} contains invalid base64 data`);
  }

  const decoded = Buffer.from(value, "base64");
  if (decoded.length === 0) {
    throw new HttpError(400, `Attachment ${name} is empty`);
  }
  if (decoded.length > maximumPromptAttachmentBytes) {
    throw new HttpError(
      413,
      `Attachment ${name} is too large; files must be 8 MB or smaller`
    );
  }
  return { data: value, size: decoded.length };
}

function attachmentName(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HttpError(400, "Every attachment must have a file name");
  }
  const name = value
    .replace(/[\u0000-\u001f\u007f/\\]/g, "_")
    .trim();
  if (name.length === 0 || name.length > 255) {
    throw new HttpError(400, "Attachment file names must be between 1 and 255 characters");
  }
  return name;
}

function parsePrompt(
  body: JsonObject,
  capabilities: AgentCapabilities
): { prompt: PromptContentBlock[]; storedAttachments: StoredAttachment[] } {
  if (body.text !== undefined && typeof body.text !== "string") {
    throw new HttpError(400, "Message text must be a string");
  }
  const text = typeof body.text === "string" ? body.text : "";
  if (text.length > 50_000) {
    throw new HttpError(413, "Message text is too long");
  }

  const rawAttachments = body.attachments;
  if (rawAttachments !== undefined && !Array.isArray(rawAttachments)) {
    throw new HttpError(400, "Attachments must be an array");
  }
  const attachments = Array.isArray(rawAttachments) ? rawAttachments : [];
  if (attachments.length > maximumPromptAttachments) {
    throw new HttpError(413, `A message can include at most ${maximumPromptAttachments} attachments`);
  }

  const prompt: PromptContentBlock[] = [];
  const storedAttachments: StoredAttachment[] = [];
  if (text.trim().length > 0) {
    prompt.push({ type: "text", text });
  }

  let totalAttachmentBytes = 0;
  for (const [index, rawAttachment] of attachments.entries()) {
    if (!isRecord(rawAttachment)) {
      throw new HttpError(400, `Attachment ${index + 1} must be an object`);
    }
    const name = attachmentName(rawAttachment.name);
    const mimeType = parseAttachmentMimeType(name, rawAttachment.mimeType);
    const attachment = decodeAttachmentData(name, rawAttachment.data);
    totalAttachmentBytes += attachment.size;
    if (totalAttachmentBytes > maximumPromptAttachmentTotalBytes) {
      throw new HttpError(413, "Attachments exceed the 16 MB total size limit");
    }
    const storedAttachment = { name, mimeType, data: attachment.data };
    storedAttachments.push(storedAttachment);

    if (mimeType.startsWith("image/")) {
      if (!capabilities.promptCapabilities.image) {
        throw new HttpError(409, "This Copilot agent does not support image attachments");
      }
      prompt.push({
        type: "image",
        data: attachment.data,
        mimeType
      });
      continue;
    }

    if (!capabilities.promptCapabilities.embeddedContext) {
      throw new HttpError(409, "This Copilot agent does not support file attachments");
    }
    prompt.push({
      type: "resource",
      resource: {
        uri: attachmentUri(storedAttachment),
        blob: attachment.data,
        mimeType
      }
    });
  }

  if (prompt.length === 0) {
    throw new HttpError(400, "Message text or at least one attachment is required");
  }
  return { prompt, storedAttachments };
}

function isModelConfigOption(option: JsonObject): boolean {
  return option.id === "model" ||
    option.id === "reasoning_effort" ||
    option.category === "model" ||
    option.category === "model_config" ||
    option.category === "thought_level";
}

let latestCopilotDefaults: NewSessionDefaults | undefined;

async function readCopilotDefaults(): Promise<NewSessionDefaults> {
  const defaults = await readCopilotSettingsDefaults();
  latestCopilotDefaults = defaults;
  return defaults;
}

async function readCopilotSettingsDefaults(): Promise<NewSessionDefaults> {
  const copilotHome = process.env.COPILOT_HOME
    ? expandHome(process.env.COPILOT_HOME)
    : path.join(os.homedir(), ".copilot");
  const settingsPath = path.join(path.resolve(copilotHome), "settings.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(settingsPath, "utf8")) as unknown;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return { context: "default" };
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read Copilot settings at ${settingsPath}: ${message}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Copilot settings at ${settingsPath} are not a JSON object`);
  }

  const defaults: NewSessionDefaults = {
    context: parsed.contextTier === "long_context" ? "long_context" : "default"
  };
  if (typeof parsed.model === "string" && parsed.model.trim().length > 0) {
    defaults.model = parsed.model.trim();
  }
  if (typeof parsed.effortLevel === "string" && parsed.effortLevel.trim().length > 0) {
    defaults.reasoningEffort = parsed.effortLevel.trim();
  }
  return defaults;
}

async function main(): Promise<void> {
  const port = readPort();
  const branding = readBranding();
  const googleSpeech = await readGoogleSpeech();
  const projectsDirectory = path.resolve(
    expandHome(process.env.COPILOT_PROJECTS_DIR ?? path.join(os.homedir(), "projects"))
  );
  const copilotCommand = process.env.COPILOT_BIN ?? "copilot";
  const githubCommand = process.env.GH_BIN?.trim() || "gh";
  const copilotExecutable = await resolveExecutable(copilotCommand);
  const allowAll = readBooleanEnvironment("COPILOT_ALLOW_ALL");
  const nativeSessionDelete = process.env.COPILOT_NATIVE_SESSION_DELETE === undefined
    ? true
    : readBooleanEnvironment("COPILOT_NATIVE_SESSION_DELETE");
  const copilotSdkPath = await findCopilotSdkPath();
  await readCopilotDefaults();

  const projectsStats = await stat(projectsDirectory).catch(() => undefined);
  if (!projectsStats?.isDirectory()) {
    throw new Error(`COPILOT_PROJECTS_DIR is not a directory: ${projectsDirectory}`);
  }
  const projectsRoot = await realpath(projectsDirectory);
  const editorUrlTemplate = readEditorUrlTemplate();
  const sessionTitlesPath = path.join(
    os.homedir(),
    ".copilot-web",
    "session-titles.json"
  );
  const sessionUsagePath = path.join(
    os.homedir(),
    ".copilot-web",
    "session-usage.json"
  );
  const sessionActivityPath = path.join(
    os.homedir(),
    ".copilot-web",
    "session-activity.json"
  );
  const sessionArchivePath = path.join(
    os.homedir(),
    ".copilot-web",
    "session-archive.json"
  );
  const sessionPausesPath = path.join(os.homedir(), ".copilot-web", "session-pauses.json");
  const sessionBranchesPath = path.join(
    os.homedir(),
    ".copilot-web",
    "session-branches.json"
  );
  const sessionPreferencesPath = path.join(
    os.homedir(),
    ".copilot-web",
    "session-preferences.json"
  );
  const sessionTitleOverrides = await loadSessionTitleOverrides(sessionTitlesPath);
  const sessionUsageCache = await loadSessionUsage(sessionUsagePath);
  const sessionActivityCache = await loadSessionActivity(sessionActivityPath);
  const sessionArchive = await loadSessionTimestamps(sessionArchivePath, "Session archive");
  const sessionPauses = await loadSessionTimestamps(sessionPausesPath, "Session pauses");
  const sessionBranches = await loadSessionBranches(sessionBranchesPath);
  const dailyQuota = new DailyQuotaTracker(path.join(os.homedir(), ".copilot-web", "quota-daily.json"));
  const quotaSettingsPath = path.join(os.homedir(), ".copilot-web", "quota-settings.json");
  let quotaSettings: QuotaSettings | undefined = await loadQuotaSettings(quotaSettingsPath);
  const quotaSettingsWrites = new SerialTaskQueue();
  const repositoryRecordsPath = path.join(os.homedir(), ".copilot-web", "repository-records.json");
  const repositoryRecords = await loadRepositoryRecords(repositoryRecordsPath);
  const attachmentStore = new AttachmentStore(
    path.join(os.homedir(), ".copilot-web", "attachments")
  );

  const modelCatalog = new CopilotModelCatalog({
    ...(copilotSdkPath === undefined ? {} : { sdkPath: copilotSdkPath }),
    command: copilotExecutable,
    cwd: projectsDirectory
  });
  modelCatalog.preload();
  // The CLI applies its saved effort to the model it starts, so another model may need its own default.
  const resolveStartupReasoningEffort = (model: string): Promise<string | undefined> | undefined => {
    // Read from the cache that settings requests fill, so connection creation does not wait on the disk.
    const defaults = latestCopilotDefaults;
    const savedEffort = defaults?.reasoningEffort;
    // The settings model keeps the CLI's own startup.
    if (savedEffort === undefined || model === defaults?.model) {
      return undefined;
    }
    return modelCatalog.reasoningEffortSupport(model).then((support) => (
      support && fallbackReasoningEffort(support, savedEffort)
    ));
  };
  const acp = new AcpConnectionManager({
    command: copilotCommand,
    cwd: projectsDirectory,
    clientVersion: applicationVersion,
    allowAll,
    preferencesPath: sessionPreferencesPath,
    startupReasoningEffort: resolveStartupReasoningEffort
  });
  await acp.start();
  const copilotHistory = new CopilotHistoryReader({
    ...(copilotSdkPath === undefined ? {} : { sdkPath: copilotSdkPath }),
    command: copilotExecutable,
    cwd: projectsDirectory,
    allowAll
  });
  await copilotHistory.initialize();

  // Set by the terminal block below; stays disabled if the terminal cannot start.
  let terminalCapability: { enabled: boolean; reason?: string; max?: number; defaultDirectory?: string } = { enabled: false };
  const browserCapabilities = () => {
    const capabilities = acp.getCapabilities();
    return {
      ...capabilities,
      sessionCapabilities: {
        ...capabilities.sessionCapabilities,
        delete: capabilities.sessionCapabilities.delete || nativeSessionDelete,
        creditLimit: true
      },
      terminal: terminalCapability,
      speech: {
        provider: googleSpeech ? "google" : "browser",
        voices: speechVoiceOptions,
        defaults: speechDefaults,
        styleMaxLength: maximumSpeechStyleLength
      }
    };
  };

  const sessionCache = new Map<string, SessionInfo>();
  const sessionReplayCache = new Map<string, JsonObject[]>();
  const sessionTitleWrites = new SerialTaskQueue();
  const sessionUsageWrites = new SerialTaskQueue();
  const sessionActivityWrites = new SerialTaskQueue();
  const sessionArchiveWrites = new SerialTaskQueue();
  const sessionPauseWrites = new SerialTaskQueue();
  const sessionBranchWrites = new SerialTaskQueue();
  const repositoryRecordWrites = new SerialTaskQueue();
  const gitIndexWrites = new SerialTaskQueue();
  const filePreviewWrites = new SerialTaskQueue();
  const replayingSessions = new Map<string, JsonObject[] | null>();
  const fallbackReplayTails = new Map<string, JsonObject[]>();
  const busySessions = new Map<string, BusyPrompt>();
  const historyPager = new HistoryPager(async (request) => {
    const page = await copilotHistory.readPage(request);
    await busySessions.get(request.sessionId)?.attachmentLink;
    return attachmentStore.hydratePage(request.sessionId, page);
  });
  const sessionPromptState = (sessionId: string) => {
    const prompt = busySessions.get(sessionId);
    return {
      busy: prompt !== undefined,
      ...(prompt ? { promptId: prompt.promptId } : {}),
      paused: sessionPauses.has(sessionId),
      pauseAvailable: prompt?.dispatched === true && !prompt.reloadingMcp &&
        !prompt.cancelController.signal.aborted && prompt.pauseOperation === undefined
    };
  };
  const nativeMessageStates = new Map<string, NativeMessageCollection>();
  const nativeReplyRecoveries = new Map<string, NativeReplyRecovery>();
  const nativePipelineModes = new Map<string, boolean>();
  const nativeHistoryReads = new Map<string, NativeHistoryRead>();
  const pagedHistoryBuffers = new Map<string, Set<Map<string, NativeMessage>>>();
  const pagedHistoryReplayBuffers = new Map<string, Set<PagedHistoryReplayBuffer>>();
  const deletingSessions = new Set<string>();
  const deletedSessions = new Set<string>();
  const branchesInFlight = new Set<string>();
  const tailForksInFlight = new Map<string, Promise<void>>();
  const activeSessionOperations = new Map<string, number>();
  const configuringSessions = new Map<string, number>();
  const sessionOperationWaiters = new Map<string, Set<() => void>>();
  const sseClients = new Set<SseClient>();
  const browserToken = randomBytes(32).toString("hex");
  const requestScope = randomBytes(12).toString("hex");
  let updateSequence = 0;
  const toplevelCache = new Map<string, Promise<string | undefined>>();
  const maximumToplevelCacheEntries = 2_000;
  const knownRepositoryRoots = new Set<string>();
  let projectRepositoriesCache: { expiresAt: number; promise: Promise<RepositoryEntry[]> } | undefined;

  const cachedToplevel = (directory: string): Promise<string | undefined> => {
    let pending = toplevelCache.get(directory);
    if (!pending) {
      // A directory can become a repository later, so only found roots stay cached.
      const resolving = resolveToplevel(directory).then((root) => {
        if (root === undefined) {
          toplevelCache.delete(directory);
        }
        return root;
      }, (error: unknown) => {
        toplevelCache.delete(directory);
        if (error instanceof GitChangesError && error.code === "git_unavailable") {
          throw error;
        }
        return undefined;
      });
      pending = resolving;
      toplevelCache.set(directory, resolving);
      if (toplevelCache.size > maximumToplevelCacheEntries) {
        const oldest = toplevelCache.keys().next().value;
        if (oldest !== undefined) {
          toplevelCache.delete(oldest);
        }
      }
    }
    return pending;
  };

  const resolveAllowedRepository = async (value: string | null): Promise<string> => {
    if (!value || value.length > 4096 || value.includes("\0") || !path.isAbsolute(value)) {
      throw new HttpError(400, "An absolute repository path is required", "invalid_repository");
    }
    const notAllowed = new HttpError(
      403,
      "This repository is outside the allowed roots",
      "repository_not_allowed"
    );
    const resolved = await realpath(value).catch(() => undefined);
    if (resolved === undefined) {
      throw notAllowed;
    }
    if (!isWithinOrEqual(projectsRoot, resolved) && !knownRepositoryRoots.has(resolved)) {
      throw notAllowed;
    }
    const repositoryStats = await stat(resolved).catch(() => undefined);
    if (!repositoryStats?.isDirectory() || await resolveToplevel(resolved) !== resolved) {
      throw notAllowed;
    }
    return resolved;
  };

  // Previews and edits cover the projects folder and every file of a repository the server already uses, hidden files included.
  const filePreviewAllowed = (filePath: string): boolean => {
    if (allowAll || isWithinDirectory(projectsRoot, filePath)) {
      return true;
    }
    const repository = [...knownRepositoryRoots]
      .filter((root) => isWithinOrEqual(root, filePath))
      .sort((left, right) => right.length - left.length)[0];
    return repository !== undefined && isPreviewableInRepository(repository, filePath);
  };

  // Live edits are queued until the persisted history has been replayed, so older replayed edits never override newer live ones.
  interface SessionFileEdits {
    edits: RecentFileEdits;
    queued: Array<(edits: RecentFileEdits) => void> | undefined;
    replayed: Promise<void>;
  }
  const sessionFileEdits = new Map<string, SessionFileEdits>();
  const fileEditsFor = (sessionId: string): SessionFileEdits => {
    let state = sessionFileEdits.get(sessionId);
    if (!state) {
      const queued: Array<(edits: RecentFileEdits) => void> = [];
      const current: SessionFileEdits = { edits: new RecentFileEdits(), queued, replayed: Promise.resolve() };
      current.replayed = copilotHistory.readEvents(sessionId, fileEditEventFilter())
        // Without persisted history, only live edits can be seen.
        .catch((): JsonObject[] => [])
        .then((events) => {
          for (const event of events) {
            current.edits.observe(event);
          }
          for (const apply of queued) {
            apply(current.edits);
          }
          current.queued = undefined;
        });
      sessionFileEdits.set(sessionId, current);
      state = current;
    }
    return state;
  };
  const observeFileEdit = (sessionId: string, apply: (edits: RecentFileEdits) => void): void => {
    // Without a replayed state, the persisted history read by the first replay already contains this update.
    const state = sessionFileEdits.get(sessionId);
    if (!state) {
      return;
    }
    if (state.queued) {
      state.queued.push(apply);
    } else {
      apply(state.edits);
    }
  };
  const readEditedRepository = async (sessionId: string): Promise<string | null> => {
    const state = fileEditsFor(sessionId);
    await state.replayed;
    const root = await latestEditedRepository(
      state.edits.newestFirst(),
      (directory) => cachedToplevel(directory).catch(() => undefined)
    );
    if (root) {
      knownRepositoryRoots.add(root);
    }
    return root ?? null;
  };

  // Files the conversation has edited, relative to the repository, for the Current changes view.
  const conversationFilesIn = async (sessionId: string, repo: string): Promise<Set<string>> => {
    const state = fileEditsFor(sessionId);
    await state.replayed;
    const files = new Set<string>();
    for (const filePath of state.edits.allFiles()) {
      // The repository root is resolved, so resolve the edited path's directory the same way (/var is /private/var on macOS).
      const directory = await realpath(path.dirname(filePath)).catch(() => path.dirname(filePath));
      const relative = path.relative(repo, path.join(directory, path.basename(filePath)));
      if (relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..") {
        files.add(relative.split(path.sep).join("/"));
      }
    }
    return files;
  };

  // Without a conversation, the request covers every changed file in the repository.
  const conversationScope = async (sessionId: unknown, repo: string): Promise<Set<string> | undefined> => {
    if (sessionId === undefined || sessionId === null || sessionId === "") {
      return undefined;
    }
    if (typeof sessionId !== "string" || !validSessionId(sessionId)) {
      throw new HttpError(400, "Session identifier is invalid", "invalid_session");
    }
    return conversationFilesIn(sessionId, repo);
  };

  const readSessionRepository = async (session: SessionInfo): Promise<JsonObject> => {
    const root = session.cwd ? await cachedToplevel(session.cwd) : undefined;
    if (root) {
      knownRepositoryRoots.add(root);
    }
    return {
      root: root ?? null,
      name: root ? path.basename(root) : null,
      editedRoot: await readEditedRepository(session.sessionId),
      record: repositoryRecords.get(session.sessionId) ?? null
    };
  };

  const projectRepositories = (): Promise<RepositoryEntry[]> => {
    const now = Date.now();
    if (!projectRepositoriesCache || projectRepositoriesCache.expiresAt <= now) {
      const promise = listProjectRepositories(projectsRoot);
      projectRepositoriesCache = { expiresAt: now + 30_000, promise };
      promise.catch(() => {
        if (projectRepositoriesCache?.promise === promise) {
          projectRepositoriesCache = undefined;
        }
      });
    }
    return projectRepositoriesCache.promise;
  };
  // Settled results stay long enough for refresh retries without growing for the server's lifetime.
  const maximumSettledSubmissions = 256;
  const submittedRequests = new Map<string, {
    fingerprint: string;
    result: Promise<JsonObject>;
  }>();
  const settledSubmissions = new Set<string>();
  const runRequestOnce = (
    request: IncomingMessage,
    body: JsonObject,
    operation: () => Promise<JsonObject>
  ): Promise<JsonObject> => {
    const requestId = request.headers["x-copilot-request-id"];
    if (requestId === undefined) {
      return operation();
    }
    if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(requestId)) {
      throw new HttpError(400, "Invalid submission identifier");
    }
    if (request.headers["x-copilot-request-scope"] !== requestScope) {
      throw new HttpError(
        409,
        "The server restarted; the pending message was not resent automatically",
        "server-restarted"
      );
    }
    const key = `${request.url}:${requestId}`;
    const fingerprint = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const previous = submittedRequests.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        throw new HttpError(409, "Submission identifier was already used for a different request");
      }
      return previous.result;
    }
    const result = Promise.resolve().then(operation);
    submittedRequests.set(key, { fingerprint, result });
    const settle = (): void => {
      settledSubmissions.add(key);
      for (const oldest of settledSubmissions) {
        if (settledSubmissions.size <= maximumSettledSubmissions) {
          break;
        }
        settledSubmissions.delete(oldest);
        submittedRequests.delete(oldest);
      }
    };
    void result.then(settle, settle);
    return result;
  };
  const truncatedReplays = new Set<string>();
  const completeLiveHistories = new Set<string>();
  const legacyReplaySessions = new Set<string>();
  const maximumReplayBytes = 512 * 1024;
  const maximumReplaySessions = 8;
  const replaySizes = new WeakMap<JsonObject[], { sizes: number[]; bytes: number }>();

  const retainReplay = (sessionId: string, replay: JsonObject[], cache = true): void => {
    // Legacy ACP-only history cannot be read back independently, so retain its compatibility path.
    if (copilotHistory.available && !legacyReplaySessions.has(sessionId)) {
      let measured = replaySizes.get(replay);
      if (!measured) {
        measured = { sizes: [], bytes: 0 };
        replaySizes.set(replay, measured);
      }
      for (let index = measured.sizes.length; index < replay.length; index += 1) {
        const entry = replay[index];
        if (!entry) {
          continue;
        }
        const size = Buffer.byteLength(JSON.stringify(entry));
        measured.sizes.push(size);
        measured.bytes += size;
      }
      let start = 0;
      while (start < measured.sizes.length && (
        measured.bytes > maximumReplayBytes || measured.sizes.length - start > 1000
      )) {
        measured.bytes -= measured.sizes[start] ?? 0;
        start += 1;
      }
      if (start > 0) {
        replay.splice(0, start);
        measured.sizes.splice(0, start);
        truncatedReplays.add(sessionId);
        completeLiveHistories.delete(sessionId);
      }
      if (!cache) {
        return;
      }
      sessionReplayCache.delete(sessionId);
      while (sessionReplayCache.size >= maximumReplaySessions) {
        const oldest = [...sessionReplayCache.keys()].find((id) => (
          !busySessions.has(id) && !legacyReplaySessions.has(id)
        ));
        if (oldest === undefined) {
          break;
        }
        sessionReplayCache.delete(oldest);
        truncatedReplays.add(oldest);
        completeLiveHistories.delete(oldest);
      }
    }
    if (cache) {
      sessionReplayCache.set(sessionId, replay);
    }
  };

  // Thoughts stream almost per token; caching each fragment would evict the turn's earlier activity.
  const appendReplayUpdate = (replay: JsonObject[], params: JsonObject): void => {
    const previous = replay.at(-1);
    const previousText = thoughtChunkText(previous);
    const text = thoughtChunkText(params);
    if (
      !previous || previousText === undefined || text === undefined ||
      !isRecord(previous.update) || !isRecord(params.update) ||
      previous.sessionId !== params.sessionId ||
      previous.afterMessageId !== params.afterMessageId ||
      previous.clientPromptId !== params.clientPromptId ||
      previous.updateScope !== params.updateScope ||
      previous.update.messageId !== params.update.messageId
    ) {
      replay.push(params);
      return;
    }
    // Published updates may be buffered by identity, so the cached entry is replaced rather than mutated.
    const merged = {
      ...params,
      update: { ...params.update, content: { type: "text", text: previousText + text } }
    };
    replay[replay.length - 1] = merged;
    const measured = replaySizes.get(replay);
    if (measured && measured.sizes.length === replay.length) {
      const size = Buffer.byteLength(JSON.stringify(merged));
      measured.bytes += size - (measured.sizes.at(-1) ?? 0);
      measured.sizes[measured.sizes.length - 1] = size;
    }
  };

  const trimNativeState = (sessionId: string): void => {
    const state = nativeMessageStates.get(sessionId);
    if (!state) {
      return;
    }
    let bytes = 0;
    for (let index = state.order.length - 1; index >= 0; index -= 1) {
      const key = state.order[index];
      const message = key ? state.messages.get(key) : undefined;
      if (!message) {
        continue;
      }
      bytes += Buffer.byteLength(JSON.stringify(message));
      if (index < state.order.length - 1 && (
        bytes > maximumReplayBytes || state.order.length - index > 64
      )) {
        for (const oldKey of state.order.splice(0, index + 1)) {
          state.messages.delete(oldKey);
        }
        completeLiveHistories.delete(sessionId);
        break;
      }
    }
    while (state.eventIds.size > 1000) {
      const first = state.eventIds.values().next().value;
      if (first === undefined) {
        break;
      }
      state.eventIds.delete(first);
    }
    nativeMessageStates.delete(sessionId);
    nativeMessageStates.set(sessionId, state);
    for (const id of nativeMessageStates.keys()) {
      if (nativeMessageStates.size <= maximumReplaySessions) {
        break;
      }
      if (id !== sessionId && !busySessions.has(id)) {
        nativeMessageStates.delete(id);
        completeLiveHistories.delete(id);
      }
    }
  };

  const displayHistory = (
    sessionId: string,
    page: HistoryPage,
    includeReplay = false,
    liveReplay: readonly JsonObject[] = [],
    liveNativeMessages?: NativeMessage[],
    activityNativeMessages: NativeMessage[] = []
  ) => {
    const nativeMessages = liveNativeMessages ?? nativeMessagesFromEvents(page.events);
    const replayMessages = activityNativeMessages.length > 0
      ? mergeNativeMessages([], [], [...nativeMessages, ...activityNativeMessages])
      : nativeMessages;
    const forkMarkers = new Set(page.events.map(forkMarkerText).filter((text) => text !== undefined));
    const replay = sessionReplayCache.get(sessionId) ?? [];
    // ACP replays the journal's fork notice as an assistant message; the branch banner already shows the origin.
    const cachedReplay = forkMarkers.size === 0 ? replay : replay.filter(({ update }) => (
      !isRecord(update) || update.sessionUpdate !== "agent_message_chunk" ||
      !isRecord(update.content) || typeof update.content.text !== "string" || !forkMarkers.has(update.content.text)
    ));
    const useCompleteReplay = includeReplay && cachedReplay.length > 0 &&
      !page.hasMore && !truncatedReplays.has(sessionId) &&
      Buffer.byteLength(JSON.stringify({ cachedReplay, nativeMessages: replayMessages })) <= historyPageMaximumBytes;
    let activityTruncated = false;
    const replayUpdates = useCompleteReplay
      ? [...cachedReplay]
      : mergePagedHistoryReplayUpdates(
        sessionId,
        page.events,
        replayMessages,
        cachedReplay,
        [],
        () => { activityTruncated = true; }
      );
    const included = new Set(replayUpdates);
    const includedTools = new Set(replayUpdates.flatMap((params) => (
      typeof params.afterMessageId === "string" && isRecord(params.update) &&
      typeof params.update.toolCallId === "string"
        ? [params.update.toolCallId] : []
    )));
    // Cached thoughts are coalesced, so live fragments are matched by sequence instead of identity.
    const includedThoughtSequences = new Map<string, number>();
    const thoughtAnchor = (params: JsonObject): string => (
      typeof params.afterMessageId === "string" ? params.afterMessageId : ""
    );
    for (const params of replayUpdates) {
      if (isRecord(params.update) && params.update.sessionUpdate === "agent_thought_chunk" &&
          typeof params.updateSequence === "number") {
        includedThoughtSequences.set(thoughtAnchor(params), Math.max(
          includedThoughtSequences.get(thoughtAnchor(params)) ?? 0, params.updateSequence
        ));
      }
    }
    const liveReplayUpdates = liveReplay.filter((params) => !included.has(params) && !(
      typeof params.afterMessageId === "string" && isRecord(params.update) &&
      includedTools.has(String(params.update.toolCallId))
    ) && !(
      isRecord(params.update) &&
      params.update.sessionUpdate === "agent_thought_chunk" &&
      typeof params.updateSequence === "number" &&
      params.updateSequence <= (includedThoughtSequences.get(thoughtAnchor(params)) ?? 0)
    ));
    return {
      nativeMessages,
      replayUpdates,
      ...(liveReplayUpdates.length > 0 ? { liveReplayUpdates } : {}),
      ...(activityTruncated ? {
        historyWarning: "Some cached reasoning or tool output exceeded the activity display budget and could not be restored."
      } : {}),
      history: {
        hasMore: page.hasMore,
        cursor: page.cursor ?? null,
        oversized: page.oversized,
        maxMessages: historyPageMaximumMessages,
        maxBytes: historyPageMaximumBytes,
        replayMode: useCompleteReplay ? "acp" : "native"
      }
    };
  };

  const nativeMessageState = (sessionId: string): NativeMessageCollection => {
    let state = nativeMessageStates.get(sessionId);
    if (!state) {
      state = createNativeMessageCollection();
      nativeMessageStates.set(sessionId, state);
    }
    return state;
  };

  const publishNativeMessageEvent = (
    sessionId: string,
    event: JsonObject,
    prompt: BusyPrompt | undefined,
    historyRecovered = false
  ): void => {
    // Live ACP session events omit the event id; persisted history keeps it.
    const liveEventId = typeof event.id === "string" && event.id
      ? undefined
      : `live:${randomBytes(12).toString("hex")}`;
    const messageAttachments = event.type === "user.message" && prompt?.dispatched && (
      prompt.nativeUserMessageId === undefined ||
      (isRecord(event.data) && event.data.messageId === prompt.nativeUserMessageId)
    ) ? prompt.messageAttachments : undefined;
    const nativeEvent = hydrateAttachmentEvent(event, (id) => prompt?.attachments?.get(id), messageAttachments);
    const message = applyNativeMessageEvent(nativeMessageState(sessionId), nativeEvent, {
      ...(prompt?.clientPromptId ? { clientPromptId: prompt.clientPromptId } : {}),
      ...(liveEventId ? { liveEventId } : {})
    });
    if (!message) {
      return;
    }
    trimNativeState(sessionId);
    for (const buffer of pagedHistoryBuffers.get(sessionId) ?? []) {
      buffer.set(`${message.role}:${message.messageId}`, message);
    }
    if (prompt && (!historyRecovered || busySessions.get(sessionId) === prompt)) {
      if (message.role === "user") {
        prompt.nativeUserMessageId = message.messageId;
        prompt.lastVisibleNativeMessageId = message.messageId;
        if (messageAttachments && !prompt.attachmentLink) {
          prompt.attachmentLink = attachmentStore.linkMessage(
            sessionId, message.messageId, messageAttachments
          ).catch((error: unknown) => {
            console.warn(`[attachments] Unable to link attachments for ${sessionId}/${message.messageId}: ${
              error instanceof Error ? error.message : String(error)
            }`);
          });
        }
      } else if (message.content.trim().length > 0) {
        prompt.nativeAssistantHasContent = true;
        if (!historyRecovered) {
          prompt.lastVisibleNativeMessageId = message.messageId;
        }
        prompt.acpAssistantUpdates = [];
      }
    }
    // Loads merge buffered events with their snapshot; other clients still need the live update.
    nativeHistoryReads.get(sessionId)?.bufferedEvents.push(
      liveEventId ? { ...nativeEvent, id: liveEventId } : nativeEvent
    );
    nativePipelineModes.set(sessionId, true);
    publish("native-message", {
      ...message, sessionId, updateSequence: ++updateSequence,
      ...(historyRecovered ? { historyRecovered } : {})
    }, sessionId);
  };

  const discardNativeReplyRecovery = (sessionId: string): void => {
    clearTimeout(nativeReplyRecoveries.get(sessionId)?.timer);
    nativeReplyRecoveries.delete(sessionId);
  };

  function scheduleNativeReplyRecovery(sessionId: string, recovery: NativeReplyRecovery, reads = 0): void {
    recovery.remainingReads = Math.max(reads, recovery.remainingReads);
    const delay = nativeReplyRecoveryDelays[recovery.remainingReads - 1];
    if (recovery.reading || recovery.timer || delay === undefined) {
      return;
    }
    recovery.timer = setTimeout(() => {
      recovery.timer = undefined;
      recovery.remainingReads -= 1;
      recovery.reading = true;
      const replies = [...recovery.replies];
      void copilotHistory.readRecentEvents(sessionId).then((events) => {
        if (nativeReplyRecoveries.get(sessionId) !== recovery || deletedSessions.has(sessionId)) {
          return;
        }
        for (const reply of replies) {
          const saved = findPersistedReply(events, reply.event, reply.streamedMessageId);
          if (!saved) {
            continue;
          }
          const current = nativeMessageStates.get(sessionId)?.messages.get(`assistant:${saved.messageId}`);
          if (current?.completion !== "completed") {
            reply.toolCallIds = replyToolCallIds(saved.event);
            if (!branchPointAtMessage(events, { kind: "reply", messageId: saved.messageId }).ok) {
              continue;
            }
            publishNativeMessageEvent(sessionId, saved.event, recovery.prompt, true);
          }
          recovery.replies.delete(reply);
        }
      }).catch((error: unknown) => {
        console.warn(`[history] Unable to reconcile live replies for ${sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`);
      }).finally(() => {
        recovery.reading = false;
        if (nativeReplyRecoveries.get(sessionId) !== recovery) {
          return;
        }
        if (recovery.replies.size === 0) {
          discardNativeReplyRecovery(sessionId);
        } else if (recovery.finished && recovery.remainingReads === 0) {
          console.warn(`[history] Could not verify ${recovery.replies.size} live reply event(s) in recent history for ${sessionId}`);
          discardNativeReplyRecovery(sessionId);
        } else {
          scheduleNativeReplyRecovery(sessionId, recovery);
        }
      });
    }, recovery.finished ? nativeReplyDebounceMs : delay);
    recovery.timer.unref();
  }

  const recoverNativeReply = (sessionId: string, event: JsonObject, prompt: BusyPrompt): void => {
    let recovery = nativeReplyRecoveries.get(sessionId);
    if (recovery?.prompt !== prompt) {
      discardNativeReplyRecovery(sessionId);
      recovery = { prompt, replies: new Set(), timer: undefined, reading: false, remainingReads: 0, finished: false };
      nativeReplyRecoveries.set(sessionId, recovery);
    }
    const first = recovery.replies.values().next().value;
    if (recovery.replies.size >= maximumMissingNativeReplies && first) {
      recovery.replies.delete(first);
    }
    const visibleId = prompt.lastVisibleNativeMessageId;
    const streamed = visibleId === undefined ? undefined
      : nativeMessageStates.get(sessionId)?.messages.get(`assistant:${visibleId}`);
    recovery.replies.add({
      event,
      streamedMessageId: streamed?.completion === "streaming" ? visibleId : undefined,
      toolCallIds: replyToolCallIds(event)
    });
    scheduleNativeReplyRecovery(sessionId, recovery, nativeReplyRecoveryDelays.length);
  };

  const startNativeHistoryRead = (sessionId: string): NativeHistoryReadHandle | undefined => {
    if (!copilotHistory.available || acp.isSessionUnprompted(sessionId)) {
      return undefined;
    }
    let read = nativeHistoryReads.get(sessionId);
    if (!read) {
      read = {
        promise: copilotHistory.read(sessionId).then(async (events) => {
          await busySessions.get(sessionId)?.attachmentLink;
          return attachmentStore.hydrateEvents(sessionId, events);
        }),
        bufferedEvents: [],
        consumers: 0
      };
      nativeHistoryReads.set(sessionId, read);
    }
    read.consumers += 1;
    let released = false;
    return {
      promise: read.promise,
      bufferedEvents: read.bufferedEvents,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        read.consumers -= 1;
        if (read.consumers === 0 && nativeHistoryReads.get(sessionId) === read) {
          nativeHistoryReads.delete(sessionId);
        }
      }
    };
  };

  const nativeMessagesForState = (state: NativeMessageCollection): NativeMessage[] => (
    state.order.flatMap((key) => {
      const message = state.messages.get(key);
      return message
        ? [{ ...message, attachments: message.attachments.map((attachment) => ({ ...attachment })) }]
        : [];
    })
  );

  const ensureSessionAvailable = (sessionId: string): void => {
    if (deletedSessions.has(sessionId)) {
      throw new HttpError(404, "Conversation not found");
    }
    if (deletingSessions.has(sessionId)) {
      throw new HttpError(409, "Conversation is being deleted");
    }
  };

  const withSessionOperation = async <T>(
    sessionId: string,
    operation: () => Promise<T>,
    configuring = false
  ): Promise<T> => {
    ensureSessionAvailable(sessionId);
    activeSessionOperations.set(
      sessionId,
      (activeSessionOperations.get(sessionId) ?? 0) + 1
    );
    if (configuring) {
      configuringSessions.set(sessionId, (configuringSessions.get(sessionId) ?? 0) + 1);
    }
    try {
      return await operation();
    } finally {
      if (configuring) {
        const configuringCount = (configuringSessions.get(sessionId) ?? 1) - 1;
        if (configuringCount === 0) {
          configuringSessions.delete(sessionId);
        } else {
          configuringSessions.set(sessionId, configuringCount);
        }
      }
      const activeCount = (activeSessionOperations.get(sessionId) ?? 1) - 1;
      if (activeCount > 0) {
        activeSessionOperations.set(sessionId, activeCount);
      } else {
        activeSessionOperations.delete(sessionId);
        const waiters = sessionOperationWaiters.get(sessionId);
        if (waiters) {
          sessionOperationWaiters.delete(sessionId);
          for (const resolve of waiters) {
            resolve();
          }
        }
      }
    }
  };

  const waitForSessionOperations = (sessionId: string): Promise<void> => {
    if (!activeSessionOperations.has(sessionId)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const waiters = sessionOperationWaiters.get(sessionId) ?? new Set();
      waiters.add(resolve);
      sessionOperationWaiters.set(sessionId, waiters);
    });
  };

  const queueSessionUsageSave = (): Promise<void> => {
    const snapshot = new Map(
      [...sessionUsageCache].map(([sessionId, usage]) => [
        sessionId,
        { ...usage }
      ])
    );
    return sessionUsageWrites.enqueue(() => saveSessionUsage(sessionUsagePath, snapshot))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[server] Unable to persist session usage: ${message}`);
        throw error;
      });
  };

  const queueSessionActivitySave = (): Promise<void> => {
    const snapshot = new Map(sessionActivityCache);
    return sessionActivityWrites.enqueue(() => (
      saveSessionActivity(sessionActivityPath, snapshot)
    )).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[server] Unable to persist session activity: ${message}`);
      throw error;
    });
  };

  const persistSessionArchive = (
    sessionId: string,
    archivedAt: string | undefined
  ): Promise<void> => sessionArchiveWrites.enqueue(async () => {
    const snapshot = new Map(sessionArchive);
    if (archivedAt === undefined) {
      snapshot.delete(sessionId);
    } else {
      snapshot.set(sessionId, archivedAt);
    }
    await saveSessionTimestamps(sessionArchivePath, snapshot);
    if (archivedAt === undefined) {
      sessionArchive.delete(sessionId);
    } else {
      sessionArchive.set(sessionId, archivedAt);
    }
  });

  const persistSessionPause = (sessionId: string, pausedAt: string | undefined): Promise<void> =>
    sessionPauseWrites.enqueue(async () => {
      if (sessionPauses.get(sessionId) === pausedAt) {
        return;
      }
      const snapshot = new Map(sessionPauses);
      if (pausedAt === undefined) {
        snapshot.delete(sessionId);
      } else {
        snapshot.set(sessionId, pausedAt);
      }
      await saveSessionTimestamps(sessionPausesPath, snapshot);
      if (pausedAt === undefined) {
        sessionPauses.delete(sessionId);
      } else {
        sessionPauses.set(sessionId, pausedAt);
      }
      if (!deletedSessions.has(sessionId)) {
        publish("session-pause-state", { sessionId, ...sessionPromptState(sessionId) }, sessionId);
      }
    });

  const persistSessionBranch = (
    sessionId: string,
    branch: SessionBranch | undefined
  ): Promise<void> => sessionBranchWrites.enqueue(async () => {
    if (branch === undefined && !sessionBranches.has(sessionId)) {
      return;
    }
    const snapshot = new Map(sessionBranches);
    if (branch === undefined) {
      snapshot.delete(sessionId);
    } else {
      snapshot.set(sessionId, branch);
    }
    await saveSessionBranches(sessionBranchesPath, snapshot);
    if (branch === undefined) {
      sessionBranches.delete(sessionId);
    } else {
      sessionBranches.set(sessionId, branch);
    }
  });

  const persistRepositoryRecord = (
    sessionId: string,
    record: RepositoryRecord | undefined
  ): Promise<void> => repositoryRecordWrites.enqueue(async () => {
    if (record === undefined && !repositoryRecords.has(sessionId)) {
      return;
    }
    const snapshot = new Map(repositoryRecords);
    if (record === undefined) {
      snapshot.delete(sessionId);
    } else {
      snapshot.set(sessionId, record);
    }
    await saveRepositoryRecords(repositoryRecordsPath, snapshot);
    if (record === undefined) {
      repositoryRecords.delete(sessionId);
    } else {
      repositoryRecords.set(sessionId, record);
    }
  });

  // The picked repository is the conversation's working directory, so it replaces the directory the CLI reports for it.
  const recordedDirectory = (sessionId: string): string | undefined => {
    const choice = repositoryRecords.get(sessionId)?.choice;
    return choice && statSync(choice, { throwIfNoEntry: false })?.isDirectory() ? choice : undefined;
  };

  const persistSessionTitleOverride = (
    sessionId: string,
    title: string | undefined,
    rollbackOnFailure = true,
    forceSave = false
  ): Promise<void> => sessionTitleWrites.enqueue(async () => {
    const snapshot = new Map(sessionTitleOverrides);
    const previousTitle = snapshot.get(sessionId);
    const hadPreviousTitle = snapshot.has(sessionId);
    if (title === undefined) {
      snapshot.delete(sessionId);
    } else {
      snapshot.set(sessionId, title);
    }
    if (!forceSave && hadPreviousTitle === (title !== undefined) && previousTitle === title) {
      return;
    }

    try {
      await saveSessionTitleOverrides(sessionTitlesPath, snapshot);
    } catch (error) {
      if (!rollbackOnFailure) {
        sessionTitleOverrides.delete(sessionId);
      }
      throw error;
    }
    sessionTitleOverrides.clear();
    for (const [id, value] of snapshot) {
      sessionTitleOverrides.set(id, value);
    }
  });

  const publish = (event: string, data: unknown, sessionId?: string): void => {
    const encoded = sseEvent(event, data);
    for (const client of sseClients) {
      if (client.sessionId && client.sessionId !== sessionId) {
        continue;
      }
      client.response.write(encoded);
    }
  };

  // The terminal is on by default. If its packages or PTY cannot load, the server still runs without it.
  console.warn(
    `[terminal] Interactive terminal enabled: browser sessions have shell access as ${os.userInfo().username}.`
  );
  let terminalManager: TerminalManager | undefined;
  let terminalHttp: TerminalHttp | undefined;
  const maximum = readTerminalMaximum(process.env);
  try {
    const runtime = await loadTerminalRuntime((message) => console.warn(message));
    const manager = new TerminalManager({
      spawn: runtime.spawn,
      createMirror: runtime.createMirror,
      environment: process.env,
      version: applicationVersion,
      maximum,
      onEvent: (event) => publish(
        `terminal-${event.type}`,
        event.type === "removed" ? { id: event.id } : { terminal: event.terminal }
      ),
      log: (message) => console.log(message)
    });
    terminalManager = manager;
    terminalHttp = createTerminalHttp({
      runtime,
      manager,
      port,
      projectsDirectory,
      browserToken,
      readJsonBody
    });
    terminalCapability = { enabled: true, max: maximum, defaultDirectory: projectsRoot };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[terminal] disabled: ${reason}`);
    terminalCapability = { enabled: false, reason };
  }

  // Advance activity on prompt start and completion, not on notifications that a load may replay.
  const touchSessionActivity = (sessionId: string): void => {
    if (deletedSessions.has(sessionId)) {
      return;
    }
    const previous = sessionActivityCache.get(sessionId);
    const latest = latestTimestamp(previous ?? undefined, new Date().toISOString());
    if (!latest || latest === previous) {
      return;
    }
    sessionActivityCache.set(sessionId, latest);
    void queueSessionActivitySave().catch(() => {});
    publish("session-activity", {
      sessionId,
      lastActivityAt: latest
    }, sessionId);
  };

  const withSessionActivity = (session: SessionInfo) => ({
    ...session,
    lastActivityAt: sessionActivityCache.get(session.sessionId) ?? null
  });

  const cacheSessions = (sessions: SessionInfo[]): void => {
    let activityChanged = false;
    for (const session of sessions) {
      if (deletedSessions.has(session.sessionId)) {
        continue;
      }
      // Remember missing times too: the next CLI listing may reflect a resume rather than a prompt.
      if (!sessionActivityCache.has(session.sessionId)) {
        sessionActivityCache.set(session.sessionId, session.updatedAt || null);
        activityChanged = true;
      }
      const customTitle = sessionTitleOverrides.get(session.sessionId);
      const recorded = recordedDirectory(session.sessionId);
      const listed = recorded === undefined || recorded === session.cwd ? session : { ...session, cwd: recorded };
      const titled = customTitle === undefined
        ? listed
        : { ...listed, title: customTitle, customTitle };
      const branch = sessionBranches.get(session.sessionId);
      sessionCache.set(
        session.sessionId,
        branch === undefined
          ? titled
          : { ...titled, branchOf: branchOfView(branch) }
      );
    }
    if (activityChanged) {
      void queueSessionActivitySave().catch(() => {});
    }
  };

  const findSession = async (
    sessionId: string,
    allowKnownContextFallback = false
  ): Promise<SessionInfo> => {
    const cached = sessionCache.get(sessionId);
    if (cached) {
      return cached;
    }

    if (allowKnownContextFallback && acp.getSessionContext(sessionId)) {
      const customTitle = sessionTitleOverrides.get(sessionId);
      const knownSession: SessionInfo = {
        sessionId,
        cwd: projectsDirectory,
        title: customTitle ?? "New conversation",
        ...(customTitle ? { customTitle } : {})
      };
      sessionCache.set(sessionId, knownSession);
      return knownSession;
    }

    const sessions = await acp.listSessions();
    cacheSessions(sessions);
    const session = sessionCache.get(sessionId);
    if (!session) {
      throw new HttpError(404, "Conversation not found");
    }
    return session;
  };

  // A branch's own spend is the CLI's running total minus the credits its copied history already carried.
  const sessionSpend = (sessionId: string, usage: SessionUsage): number | null => {
    const inherited = sessionBranches.get(sessionId)?.inheritedNanoAiu ?? 0;
    return usage.aicNano === null ? null : Math.max(0, usage.aicNano - inherited);
  };

  const sessionUsageView = (sessionId: string): JsonObject | null => {
    const usage = sessionUsageCache.get(sessionId);
    const branch = sessionBranches.get(sessionId);
    if (branch === undefined) {
      return usage === undefined ? null : { ...usage };
    }
    const inheritedNanoAiu = branch.inheritedNanoAiu ?? 0;
    const sessionNanoAiu = usage?.aicNano ?? null;
    return {
      aicNano: usage ? sessionSpend(sessionId, usage) : null,
      aicLimit: usage?.aicLimit ?? null,
      ...(usage?.creditLimit === undefined ? {} : { creditLimit: usage.creditLimit }),
      sessionAicNano: sessionNanoAiu,
      inheritedAicNano: inheritedNanoAiu
    };
  };

  const hasReachedCreditLimit = (sessionId: string, usage = sessionUsageCache.get(sessionId)): boolean => {
    if (usage?.creditLimit === undefined) {
      return false;
    }
    const spent = sessionSpend(sessionId, usage);
    return spent !== null && spent / nanoAiuPerCredit >= usage.creditLimit;
  };

  const persistCreditLimit = async (sessionId: string, creditLimit: number | null): Promise<void> => {
    const usage = sessionUsageCache.get(sessionId) ?? { aicNano: null, aicLimit: null };
    const previous = usage.creditLimit;
    if (creditLimit === null) {
      delete usage.creditLimit;
    } else {
      usage.creditLimit = creditLimit;
    }
    sessionUsageCache.set(sessionId, usage);
    try {
      await queueSessionUsageSave();
    } catch (error) {
      if (previous === undefined) {
        delete usage.creditLimit;
      } else {
        usage.creditLimit = previous;
      }
      throw error;
    }
  };

  const createSessionBranch = async (source: SessionInfo, target: BranchTarget) => {
    const sourceId = source.sessionId;
    const detail = (error: unknown): string => error instanceof Error ? error.message : String(error);
    const readBranchPoint = async () => {
      const events = await copilotHistory.readEvents(sourceId, () => true).catch((error: unknown) => {
        throw new HttpError(502, `Unable to read conversation history: ${detail(error)}`);
      });
      const point = branchPointAtMessage(events, target);
      if (!point.ok) {
        throw new HttpError(409, branchRefusalMessages[point.reason]);
      }
      return { events: events.slice(0, point.eventCount), toEventId: point.toEventId };
    };
    const title = branchTitle(source.title ?? "Conversation");
    const name = branchSessionName(source.title ?? "Conversation");
    const forkAt = async ({ events, toEventId }: Awaited<ReturnType<typeof readBranchPoint>>) => {
      const fork = await copilotHistory.forkSession({
        sessionId: sourceId,
        ...(toEventId === undefined ? {} : { toEventId }),
        name
      }).catch((error: unknown) => {
        throw new HttpError(502, `Unable to create the conversation branch: ${detail(error)}`);
      });
      if (!validSessionId(fork.sessionId) || fork.sessionId === sourceId) {
        throw new HttpError(502, "Copilot returned an invalid conversation branch id");
      }
      if (toEventId === undefined) {
        // A separate CLI process can still append to an unlocked tail. Check the actual copy before publishing it.
        try {
          const copied = await copilotHistory.readEvents(fork.sessionId, () => true);
          const extra = copied.slice(events.length);
          if (!events.every((event, index) => event.id === copied[index]?.id && event.type === copied[index]?.type) ||
              (extra.length > 0 && (extra.length !== 1 || forkMarkerIndex(extra) !== 0))) {
            throw new HttpError(409, "Conversation history changed while it was being branched. Try again.");
          }
        } catch (error) {
          try {
            await deleteSessionWithCopilotSdkOrNativeCli(
              await findCopilotSdkPath(), copilotCommand, copilotExecutable, projectsDirectory, fork.sessionId, allowAll
            );
          } catch (cleanupError) {
            throw new HttpError(502, `Unable to verify the branch (${detail(error)}) or discard it: ${detail(cleanupError)}`);
          }
          throw error instanceof HttpError
            ? error
            : new HttpError(502, `Unable to verify the conversation branch: ${detail(error)}`);
        }
      }
      return { fork, events };
    };
    const forkTail = async () => {
      if (tailForksInFlight.has(sourceId)) {
        throw new HttpError(409, "This conversation is already being branched. Try again in a moment.");
      }
      // Re-read under the prompt-start guard; a prompt may have finished during the first read.
      const pending = readBranchPoint().then(forkAt);
      tailForksInFlight.set(sourceId, pending.then(() => undefined, () => undefined));
      try {
        return await pending;
      } finally {
        tailForksInFlight.delete(sourceId);
      }
    };
    const initial = await readBranchPoint();
    const { fork, events } = await (initial.toEventId === undefined ? forkTail() : forkAt(initial));
    // The CLI carries this total into the branch, so the branch's own spend is measured from it.
    const copiedUsage = sessionUsageTotals(events);
    const inheritedNanoAiu = copiedUsage.totalNanoAiu ?? 0;
    const branchId = fork.sessionId;

    const createdAt = new Date().toISOString();
    const persistenceWarnings: string[] = [];
    const copyState = (label: string, copy: () => Promise<void>): Promise<void> => copy().catch((error: unknown) => {
      persistenceWarnings.push(`${label}: ${detail(error)}`);
    });
    await copyState("conversation title", () => persistSessionTitleOverride(branchId, title));
    await copyState("attachments", async () => {
      await busySessions.get(source.sessionId)?.attachmentLink;
      await attachmentStore.copySession(source.sessionId, branchId);
    });
    const record = repositoryRecords.get(source.sessionId);
    if (record !== undefined) {
      await copyState("repository records", () => persistRepositoryRecord(branchId, { ...record }));
    }
    acp.copySessionPreferences(source.sessionId, branchId);
    const branch: SessionBranch = { parentSessionId: source.sessionId, createdAt, inheritedNanoAiu };
    await copyState("session branches", () => persistSessionBranch(branchId, branch));
    sessionUsageCache.set(branchId, { aicNano: copiedUsage.totalNanoAiu, aicLimit: copiedUsage.limitNano });
    await copyState("session usage", () => queueSessionUsageSave());

    const branchSession: SessionInfo = {
      sessionId: branchId,
      cwd: source.cwd,
      title,
      customTitle: title,
      branchOf: branchOfView(branch)
    };
    deletedSessions.delete(branchId);
    sessionCache.set(branchId, branchSession);
    sessionActivityCache.set(branchId, createdAt);
    nativePipelineModes.set(branchId, copilotHistory.available);
    completeLiveHistories.add(branchId);
    void queueSessionActivitySave().catch(() => {});
    const sessionView = {
      ...branchSession,
      lastActivityAt: createdAt
    };
    publish("session-created", {
      ...sessionView,
      nativeMessageHistoryAvailable: copilotHistory.available
    }, branchId);
    return {
      session: sessionView,
      ...(persistenceWarnings.length > 0 ? { persistenceWarnings } : {})
    };
  };

  const replaceEmptySession = async (
    session: SessionInfo,
    setup: SessionSetup
  ): Promise<{ session: SessionInfo; persistenceWarnings: string[] }> => {
    if (session.sessionId === setup.sessionId) {
      return { session, persistenceWarnings: [] };
    }
    const previousSessionId = session.sessionId;
    const replacement = { ...session, sessionId: setup.sessionId };
    sessionCache.set(setup.sessionId, replacement);
    sessionCache.delete(previousSessionId);
    sessionReplayCache.delete(previousSessionId);
    fallbackReplayTails.delete(previousSessionId);
    historyPager.forget(previousSessionId);
    truncatedReplays.delete(previousSessionId);
    legacyReplaySessions.delete(previousSessionId);
    nativeMessageStates.delete(previousSessionId);
    discardNativeReplyRecovery(previousSessionId);
    nativePipelineModes.delete(previousSessionId);
    nativePipelineModes.set(setup.sessionId, copilotHistory.available);
    completeLiveHistories.delete(previousSessionId);
    completeLiveHistories.add(setup.sessionId);
    const creditLimit = sessionUsageCache.get(previousSessionId)?.creditLimit;
    if (creditLimit !== undefined) {
      sessionUsageCache.set(setup.sessionId, {
        aicNano: null,
        aicLimit: null,
        ...sessionUsageCache.get(setup.sessionId),
        creditLimit
      });
    }
    sessionUsageCache.delete(previousSessionId);
    const activity = sessionActivityCache.get(previousSessionId);
    sessionActivityCache.delete(previousSessionId);
    if (activity !== undefined) {
      sessionActivityCache.set(setup.sessionId, activity);
    }
    deletedSessions.add(previousSessionId);

    const titleSave = sessionTitleWrites.enqueue(async () => {
      const snapshot = new Map(sessionTitleOverrides);
      const title = snapshot.get(previousSessionId);
      snapshot.delete(previousSessionId);
      if (title !== undefined) {
        snapshot.set(setup.sessionId, title);
        replacement.title = title;
        replacement.customTitle = title;
      }
      await saveSessionTitleOverrides(sessionTitlesPath, snapshot);
      sessionTitleOverrides.delete(previousSessionId);
      if (title !== undefined) {
        sessionTitleOverrides.set(setup.sessionId, title);
      }
    });
    const archiveSave = sessionArchiveWrites.enqueue(async () => {
      const snapshot = new Map(sessionArchive);
      const archivedAt = snapshot.get(previousSessionId);
      if (archivedAt === undefined) {
        return;
      }
      snapshot.delete(previousSessionId);
      snapshot.set(setup.sessionId, archivedAt);
      await saveSessionTimestamps(sessionArchivePath, snapshot);
      sessionArchive.delete(previousSessionId);
      sessionArchive.set(setup.sessionId, archivedAt);
    });
    const labels = ["session titles", "session usage", "session activity", "session archive"];
    const saved = await Promise.allSettled([
      titleSave, queueSessionUsageSave(), queueSessionActivitySave(), archiveSave
    ]);
    const persistenceWarnings: string[] = [];
    saved.forEach((result, index) => {
      if (result.status === "rejected") {
        const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
        persistenceWarnings.push(`${labels[index]}: ${message}`);
        console.error(`[server] Unable to persist replaced conversation metadata: ${message}`);
      }
    });
    publish("session-replaced", {
      previousSessionId,
      session: withSessionActivity(replacement),
      context: acp.getSessionContext(setup.sessionId),
      configOptions: setup.configOptions,
      nativeMessageHistoryAvailable: copilotHistory.available,
      ...(persistenceWarnings.length > 0 ? { persistenceWarnings } : {})
    }, previousSessionId);
    for (const client of sseClients) {
      if (client.sessionId === previousSessionId) {
        client.sessionId = setup.sessionId;
      }
    }
    return { session: replacement, persistenceWarnings };
  };

  acp.events.on("sessionReplay", (event: ManagedSessionReplayEvent) => {
    const { sessionId } = event;
    if (deletedSessions.has(sessionId)) {
      return;
    }
    if (event.phase === "start") {
      // Reloading just the agent list must not discard live activity already in the cache.
      replayingSessions.set(sessionId, event.preserveReplay ? null : []);
      return;
    }
    const replay = replayingSessions.get(sessionId);
    replayingSessions.delete(sessionId);
    if (event.succeeded && replay) {
      const pendingMessageId = busySessions.get(sessionId)?.userMessageId;
      const pendingUpdates = pendingMessageId
        ? (sessionReplayCache.get(sessionId) ?? []).filter((params) => (
          isRecord(params.update) && params.update.messageId === pendingMessageId
        ))
        : [];
      const completeReplay = [...replay, ...pendingUpdates];
      const fallbackTail = fallbackReplayTails.get(sessionId);
      if (fallbackTail) {
        const signatures = new Map<string, number>();
        for (const update of completeReplay) {
          const signature = replayUpdateSignature(update);
          signatures.set(signature, (signatures.get(signature) ?? 0) + 1);
        }
        for (const update of fallbackTail) {
          const signature = replayUpdateSignature(update);
          const count = signatures.get(signature) ?? 0;
          if (count > 0) {
            signatures.set(signature, count - 1);
          } else {
            completeReplay.push(update);
            signatures.set(signature, 1);
          }
        }
        fallbackReplayTails.delete(sessionId);
      }
      if (legacyReplaySessions.has(sessionId)) {
        truncatedReplays.delete(sessionId);
      }
      retainReplay(sessionId, completeReplay);
    }
  });
  acp.events.on("sessionUpdate", (event: { context: ContextTier; params: JsonObject }) => {
    if (!isRecord(event.params)) {
      return;
    }
    const sessionId = typeof event.params.sessionId === "string" ? event.params.sessionId : undefined;
    if (sessionId && deletedSessions.has(sessionId)) {
      return;
    }
    const replaying = replayingSessions.has(sessionId ?? "");
    const activePrompt = !replaying && sessionId
      ? busySessions.get(sessionId)
      : undefined;
    const update = isRecord(event.params.update) ? event.params.update : undefined;
    const updateParams = replaying ? event.params : {
      ...event.params,
      updateScope: requestScope,
      updateSequence: ++updateSequence,
      ...(activePrompt?.clientPromptId ? { clientPromptId: activePrompt.clientPromptId } : {}),
      ...(activePrompt?.lastVisibleNativeMessageId
        ? { afterMessageId: activePrompt.lastVisibleNativeMessageId }
        : {})
    };
    if (sessionId && update?.sessionUpdate !== "config_option_update") {
      const replay = replaying
        ? replayingSessions.get(sessionId)
        : sessionReplayCache.get(sessionId) ?? [];
      if (replay) {
        appendReplayUpdate(replay, updateParams);
        retainReplay(sessionId, replay, !replaying);
      }
    }
    if (replaying) {
      return;
    }
    if (sessionId && update && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
      observeFileEdit(sessionId, (edits) => observeToolUpdate(edits, update));
      if (update.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
        const recovery = nativeReplyRecoveries.get(sessionId);
        const toolCallId = update.toolCallId;
        if (recovery && typeof toolCallId === "string" &&
            [...recovery.replies].some((reply) => reply.toolCallIds.includes(toolCallId))) {
          scheduleNativeReplyRecovery(sessionId, recovery, nativeReplyRecoveryDelays.length);
        }
      }
    }
    if (
      sessionId &&
      activePrompt &&
      !activePrompt.nativeAssistantHasContent &&
      nativePipelineModes.get(sessionId) === true &&
      update?.sessionUpdate === "agent_message_chunk"
    ) {
      activePrompt.acpAssistantUpdates ??= [];
      activePrompt.acpAssistantUpdates.push(updateParams);
    }
    const updateBytes = Buffer.byteLength(JSON.stringify(updateParams));
    for (const buffer of pagedHistoryReplayBuffers.get(sessionId ?? "") ?? []) {
      if (buffer.bytes + updateBytes <= Math.floor(historyPageMaximumBytes / 2) &&
          buffer.updates.length < 1000) {
        buffer.updates.push(updateParams);
        buffer.bytes += updateBytes;
      } else {
        buffer.truncated = true;
      }
    }
    publish(
      "session-update",
      updateParams,
      sessionId
    );
  });
  acp.events.on("sessionEvent", (event: { context: ContextTier; params: JsonObject }) => {
    if (!isRecord(event.params)) {
      return;
    }
    const sessionId = typeof event.params.sessionId === "string" ? event.params.sessionId : undefined;
    if (sessionId && deletedSessions.has(sessionId)) {
      return;
    }
    if (sessionId && replayingSessions.has(sessionId)) {
      return;
    }
    if (sessionId) {
      const usage = sessionUsageCache.get(sessionId) ?? {
        aicNano: null,
        aicLimit: null
      };
      if (updateSessionUsage(usage, event.params)) {
        sessionUsageCache.set(sessionId, usage);
        void queueSessionUsageSave().catch(() => {});
        const prompt = busySessions.get(sessionId);
        if (prompt && !prompt.cancelController.signal.aborted && hasReachedCreditLimit(sessionId, usage)) {
          prompt.cancelController.abort();
          prompt.creditLimitCancellation = acp.cancel(sessionId).then(
            () => undefined,
            (error: unknown) => {
              const message = error instanceof Error ? error.message : String(error);
              console.error(`[server] Unable to stop conversation ${sessionId} at its credit limit: ${message}`);
              return message;
            }
          );
        }
        if (sessionBranches.has(sessionId)) {
          publish("session-usage", { sessionId, usage: sessionUsageView(sessionId) }, sessionId);
        }
      }
    }
    if (isNativeMessageEvent(event.params)) {
      if (
        !sessionId ||
        !copilotHistory.available ||
        nativePipelineModes.get(sessionId) === false ||
        !isRootAgentMessageEvent(event.params)
      ) {
        return;
      }
      const busyPrompt = busySessions.get(sessionId);
      const eventData = isRecord(event.params.data) ? event.params.data : undefined;
      if (typeof eventData?.messageId !== "string" || !eventData.messageId) {
        if (event.params.type === "assistant.message" && busyPrompt && copilotHistory.branchingAvailable) {
          console.warn(`[history] Reconciling assistant.message for ${sessionId}: native message id is missing`);
          recoverNativeReply(sessionId, event.params, busyPrompt);
        } else {
          console.warn(
            `[history] Ignoring ${String(event.params.type)} event for ${sessionId}: native message id is missing`
          );
        }
        return;
      }
      publishNativeMessageEvent(sessionId, event.params, busyPrompt);
      return;
    }
    // ACP thought chunks drive the Reasoning panel; the raw native reasoning events are redundant.
    if (event.params.type === "assistant.reasoning_delta" || event.params.type === "assistant.reasoning") {
      return;
    }
    // A branch's usage reaches the browser only as session-usage, net of the history it inherited.
    if (sessionId && sessionBranches.has(sessionId) && branchUsageEventTypes.has(String(event.params.type))) {
      return;
    }
    publish("session-event", event.params, sessionId);
  });
  acp.events.on("permissionRequest", (event: ManagedPermissionRequestEvent) => {
    const sessionId = typeof event.params.sessionId === "string"
      ? event.params.sessionId
      : undefined;
    if (sessionId && deletedSessions.has(sessionId)) {
      return;
    }
    publish("permission-request", {
      requestId: event.requestId,
      context: event.context,
      params: event.params
    }, sessionId);
  });
  acp.events.on("processError", (error: Error) => {
    console.error(`[copilot] ${error.message}`);
    publish("server-error", { message: error.message });
  });
  acp.events.on("protocolError", (error: Error) => {
    console.error(`[acp] ${error.message}`);
    publish("server-error", { message: error.message });
  });
  acp.events.on("stderr", (chunk: string) => {
    const text = chunk.trim();
    if (text) {
      console.error(`[copilot] ${text}`);
    }
  });

  const authorized = (request: IncomingMessage): boolean => {
    const origin = request.headers.origin;
    const allowedOrigins = new Set([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`
    ]);
    if (origin && !allowedOrigins.has(origin)) {
      return false;
    }

    const authorization = request.headers.authorization;
    if (authorization !== undefined && sameToken(authorization, `Bearer ${browserToken}`)) {
      return true;
    }
    const cookie = parseCookies(request.headers.cookie).get("copilot_web_token");
    return cookie !== undefined && sameToken(cookie, browserToken);
  };

  const requireAuthorization = (request: IncomingMessage): void => {
    if (!authorized(request)) {
      throw new HttpError(401, "This local API requires the browser session cookie");
    }
  };

  const serveStatic = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestUrl = new URL(request.url ?? "/", "http://localhost");
    const requestedPath = decodeURIComponent(requestUrl.pathname);
    const relativePath = requestedPath === "/" ? "index.html" : requestedPath.slice(1);
    const filePath = path.resolve(publicDirectory, relativePath);
    if (filePath !== publicDirectory && !filePath.startsWith(`${publicDirectory}${path.sep}`)) {
      throw new HttpError(403, "Invalid static file path");
    }

    try {
      const content = await readFile(filePath);
      response.statusCode = 200;
      response.setHeader("Content-Type", contentType(filePath));
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Content-Security-Policy", contentSecurityPolicy);
      response.setHeader("X-Content-Type-Options", "nosniff");
      if (requestedPath === "/") {
        response.setHeader(
          "Set-Cookie",
          `copilot_web_token=${browserToken}; Path=/; HttpOnly; SameSite=Strict`
        );
      }
      response.end(content);
    } catch (error) {
      const code = isRecord(error) && error.code === "ENOENT" ? 404 : 500;
      throw new HttpError(code, code === 404 ? "Static file not found" : "Unable to read static file");
    }
  };

  const handleApi = async (
    request: IncomingMessage,
    response: ServerResponse,
    requestUrl: URL
  ): Promise<boolean> => {
    if (!requestUrl.pathname.startsWith("/api/")) {
      return false;
    }
    requireAuthorization(request);

    if (requestUrl.pathname === "/api/terminals" || requestUrl.pathname.startsWith("/api/terminals/")) {
      if (!terminalHttp) {
        throw new HttpError(404, "Interactive terminal is disabled", "terminal_disabled");
      }
      return terminalHttp.handleApi(request, response, requestUrl);
    }

    if (request.method === "POST" && requestUrl.pathname === "/api/speech") {
      if (!googleSpeech) {
        throw new HttpError(404, "Google Cloud speech is not configured", "speech_not_configured");
      }
      const body = await readJsonBody(request);
      const { language, text, voice, style } = body;
      if (!isSpeechLanguage(language)) {
        throw new HttpError(400, "Language must be en or de", "invalid_language");
      }
      if (typeof text !== "string" || text.trim() === "") {
        throw new HttpError(400, "Text must be a non-empty string", "invalid_text");
      }
      if (Buffer.byteLength(text, "utf8") > maximumSpeechTextBytes) {
        throw new HttpError(413, "Selected text is too long to read aloud", "speech_text_too_long");
      }
      let settings: SpeechSettings;
      try {
        settings = parseSpeechSettings({ voice, style });
      } catch (error) {
        if (error instanceof SpeechSettingsError) {
          throw new HttpError(400, error.message, error.code);
        }
        throw error;
      }
      let audio: Buffer;
      try {
        audio = await googleSpeech.synthesize(language, text, settings);
      } catch (error) {
        const upstream = error instanceof SpeechUpstreamError ? error : undefined;
        const summary = [`status ${upstream?.status ?? "unknown"}`, upstream?.reason].filter(Boolean).join(", ");
        console.error(`[speech] Google Cloud synthesis failed (${summary})${upstream?.detail ? `: ${upstream.detail}` : ""}`);
        throw new HttpError(502, "Google Cloud speech request failed", "speech_upstream_error");
      }
      response.statusCode = 200;
      response.setHeader("Content-Type", "audio/wav");
      response.setHeader("Cache-Control", "no-store");
      response.end(audio);
      return true;
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/health") {
      await acp.start();
      const newSessionDefaults = await readCopilotDefaults();
      jsonResponse(response, 200, {
        ok: true,
        brandName: branding.brandName,
        brandInitial: branding.brandInitial,
        projectsDirectory,
        capabilities: browserCapabilities(),
        contexts: contextOptions,
        nativeMessageHistoryAvailable: copilotHistory.available,
        editorUrlTemplate,
        newSessionDefaults
      });
      return true;
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/cpw") {
      const cpwPath = await findCpwCommand();
      jsonResponse(response, 200, cpwPath
        ? { available: true }
        : { available: false, message: cpwUnavailableMessage });
      return true;
    }

    if (request.method === "POST" && (requestUrl.pathname === "/api/cpw/stop" || requestUrl.pathname === "/api/cpw/restart")) {
      const action: CpwAction = requestUrl.pathname === "/api/cpw/stop" ? "stop" : "restart";
      const cpwPath = await findCpwCommand();
      if (!cpwPath) {
        throw new HttpError(409, cpwUnavailableMessage, "cpw_unavailable");
      }
      await requireCpwManagedCopilotWeb(cpwPath);
      jsonResponse(response, 202, { action });
      // cpw ends this server, so it starts only after the response has been written.
      response.once("close", () => {
        try {
          startCpwAction(cpwPath, action);
        } catch (error) {
          console.error(`[server] Could not run cpw ${action}: ${error instanceof Error ? error.message : error}`);
        }
      });
      return true;
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/file-preview") {
      const reference = requestUrl.searchParams.get("path");
      if (reference === null) {
        throw new HttpError(400, "A local file path is required");
      }
      jsonResponse(response, 200, await readLocalFilePreview(projectsRoot, reference, filePreviewAllowed));
      return true;
    }

    if (request.method === "PUT" && requestUrl.pathname === "/api/file-preview") {
      const body = await readJsonBody(request);
      jsonResponse(response, 200, await filePreviewWrites.enqueue(() => saveLocalFilePreview(projectsRoot, filePreviewAllowed, body)));
      return true;
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/quota") {
      let quota: GitHubQuota;
      try {
        quota = await readGitHubQuota(githubCommand, projectsDirectory);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[quota] Unable to retrieve quota with gh: ${detail}`);
        throw new HttpError(503, githubQuotaUnavailableMessage);
      }
      let today: { used: number; since: string | null } | undefined;
      try {
        const daily = await dailyQuota.observe(quota.used, quota.resetDate);
        today = { used: daily.used, since: daily.since };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[quota] Unable to track daily quota usage: ${detail}`);
      }
      const now = new Date();
      jsonResponse(response, 200, {
        used: quota.used,
        total: quota.total,
        ...(today === undefined ? {} : { today }),
        pace: monthlyPace(quota.total, now, currentDaysOff(quotaSettings, now))
      });
      return true;
    }

    if (request.method === "PUT" && requestUrl.pathname === "/api/quota/settings") {
      const body = await readJsonBody(request);
      const now = new Date();
      const month = localDate(now).slice(0, 7);
      const daysOff = parseDaysOff(body.daysOff);
      if (daysOff === undefined || !daysOff.every((day) => day.date.startsWith(`${month}-`))) {
        throw new HttpError(400, "Days off must be weekdays of the current month, each once, as 1 or 0.5 days", "invalid_days_off");
      }
      const settings: QuotaSettings = { daysOff, savedOn: localDate(now) };
      await quotaSettingsWrites.enqueue(() => saveQuotaSettings(quotaSettingsPath, settings));
      quotaSettings = settings;
      jsonResponse(response, 200, { daysOff });
      return true;
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/config") {
      const newSessionDefaults = await readCopilotDefaults();
      const context = parseContext(
        requestUrl.searchParams.get("context") ?? newSessionDefaults.context
      );
      const requestedModel = requestUrl.searchParams.get("model");
      if (requestedModel !== null && requestedModel.trim().length === 0) {
        throw new HttpError(400, "Model must be a non-empty string");
      }
      const model = requestedModel?.trim() ?? newSessionDefaults.model;
      const requestedRepository = requestUrl.searchParams.get("repository");
      const directory = requestedRepository === null
        ? projectsDirectory
        : await resolveAllowedRepository(requestedRepository);
      const setup = await acp.discoverConfig(context, model, directory);
      jsonResponse(response, 200, {
        brandName: branding.brandName,
        brandInitial: branding.brandInitial,
        context,
        configOptions: setup.configOptions,
        ...await readRepositoryAgentMetadata(directory, setup.configOptions),
        models: setup.models,
        modes: setup.modes,
        newSessionDefaults
      });
      return true;
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/events") {
      await acp.start();
      const requestedSessionId = requestUrl.searchParams.get("sessionId") ?? undefined;
      const client: SseClient = requestedSessionId
        ? { response, sessionId: requestedSessionId }
        : { response };
      const newSessionDefaults = await readCopilotDefaults();
      response.statusCode = 200;
      response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      response.setHeader("Cache-Control", "no-cache, no-store");
      response.setHeader("Connection", "keep-alive");
      response.flushHeaders();
      response.write(sseEvent("ready", {
        requestScope,
        capabilities: browserCapabilities(),
        brandName: branding.brandName,
        brandInitial: branding.brandInitial,
        projectsDirectory,
        contexts: contextOptions,
        nativeMessageHistoryAvailable: copilotHistory.available,
        editorUrlTemplate,
        newSessionDefaults
      }));
      sseClients.add(client);
      request.on("close", () => {
        sseClients.delete(client);
      });
      return true;
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/sessions") {
      const sessions = await acp.listSessions();
      const listed = new Set(sessions.map((session) => session.sessionId));
      for (const session of sessionCache.values()) {
        // The listing connection may not see a new session's persisted index yet; a branch is known from its lineage.
        if (
          (acp.getSessionContext(session.sessionId) || sessionBranches.has(session.sessionId)) &&
          !listed.has(session.sessionId)
        ) {
          sessions.push(session);
        }
      }
      const newSessionDefaults = await readCopilotDefaults();
      cacheSessions(sessions);
      jsonResponse(response, 200, {
        sessions: sessions
          .filter((session) => (
            !deletingSessions.has(session.sessionId) &&
            !deletedSessions.has(session.sessionId)
          ))
          .map((session) => {
            const cachedSession = sessionCache.get(session.sessionId) ?? session;
            const context = acp.getSessionContext(session.sessionId);
            const archivedAt = sessionArchive.get(session.sessionId);
            return {
              ...withSessionActivity(cachedSession),
              ...(archivedAt ? { archivedAt } : {}),
              ...(context ? { context } : {}),
              ...sessionPromptState(session.sessionId)
            };
          }),
        capabilities: browserCapabilities(),
        contexts: contextOptions,
        nativeMessageHistoryAvailable: copilotHistory.available,
        branchingAvailable: copilotHistory.branchingAvailable,
        newSessionDefaults
      });
      return true;
    }

    if (request.method === "POST" && requestUrl.pathname === "/api/sessions") {
      const body = await readJsonBody(request);
      const result = await runRequestOnce(request, body, async () => {
        const newSessionDefaults = await readCopilotDefaults();
        const context = parseContext(body.context ?? newSessionDefaults.context);
        const creditLimit = parseCreditLimit(body.creditLimit ?? null);
        const configOverrides: Record<string, string | boolean> = {};
        const fallbackConfigIds = new Set<string>();
        if (newSessionDefaults.model) {
          configOverrides.model = newSessionDefaults.model;
        }
        if (newSessionDefaults.reasoningEffort) {
          configOverrides.reasoning_effort = newSessionDefaults.reasoningEffort;
          fallbackConfigIds.add("reasoning_effort");
        }
        if (body.configOverrides !== undefined) {
          if (!isRecord(body.configOverrides)) {
            throw new HttpError(400, "Configuration overrides must be an object");
          }
          for (const [configId, value] of Object.entries(body.configOverrides)) {
            if (configId !== "model" && configId !== "reasoning_effort" && configId !== "agent") {
              throw new HttpError(400, `Unsupported new conversation setting: ${configId}`);
            }
            if (typeof value !== "string" && typeof value !== "boolean") {
              throw new HttpError(400, `Invalid value for new conversation setting: ${configId}`);
            }
            configOverrides[configId] = value;
            fallbackConfigIds.delete(configId);
          }
        }
        // A repository chosen before the first message becomes the conversation's working directory.
        const directory = body.repository === undefined || body.repository === null
          ? projectsDirectory
          : await resolveAllowedRepository(typeof body.repository === "string" ? body.repository : null);
        const createdAt = new Date().toISOString();
        const setup = await acp.newSession(
          directory,
          context,
          Object.keys(configOverrides).length > 0 ? configOverrides : undefined,
          fallbackConfigIds
        );
        if (creditLimit !== null) {
          try {
            await persistCreditLimit(setup.sessionId, creditLimit);
          } catch (error) {
            try {
              await acp.closeSession(setup.sessionId);
            } catch (closeError) {
              console.error("[server] Unable to close conversation after failing to save its credit limit:", closeError);
            }
            acp.forgetSession(setup.sessionId);
            sessionUsageCache.delete(setup.sessionId);
            throw error;
          }
        }
        const agentMetadata = await readRepositoryAgentMetadata(directory, setup.configOptions);
        const session: SessionInfo = {
          sessionId: setup.sessionId,
          cwd: directory,
          title: "New conversation",
          updatedAt: createdAt
        };
        deletedSessions.delete(setup.sessionId);
        sessionCache.set(setup.sessionId, session);
        sessionActivityCache.set(setup.sessionId, createdAt);
        nativePipelineModes.set(setup.sessionId, copilotHistory.available);
        completeLiveHistories.add(setup.sessionId);
        void queueSessionActivitySave().catch(() => {});
        const sessionView = {
          ...session,
          context,
          lastActivityAt: createdAt
        };
        publish("session-created", {
          ...sessionView,
          nativeMessageHistoryAvailable: copilotHistory.available
        }, setup.sessionId);
        return {
          session: sessionView,
          context,
          ...(creditLimit === null ? {} : { usage: sessionUsageView(setup.sessionId) }),
          configOptions: setup.configOptions,
          ...agentMetadata,
          models: setup.models,
          modes: setup.modes,
          nativeMessageHistoryAvailable: copilotHistory.available,
          newSessionDefaults
        };
      });
      jsonResponse(response, 201, result);
      return true;
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/git/repositories") {
      jsonResponse(response, 200, { repositories: await projectRepositories() });
      return true;
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/git/status") {
      const repo = await resolveAllowedRepository(requestUrl.searchParams.get("repo"));
      const scope = await conversationScope(requestUrl.searchParams.get("sessionId"), repo);
      jsonResponse(response, 200, await readStatus(repo, scope));
      return true;
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/git/diff") {
      const repo = await resolveAllowedRepository(requestUrl.searchParams.get("repo"));
      const filePath = await validateRelativePath(repo, requestUrl.searchParams.get("path") ?? "");
      const requestedOldPath = requestUrl.searchParams.get("oldPath");
      const oldPath = requestedOldPath ? await validateRelativePath(repo, requestedOldPath) : undefined;
      const requestedContext = requestUrl.searchParams.get("context") ?? "3";
      if (requestedContext !== "full" && !/^\d{1,3}$/.test(requestedContext)) {
        throw new HttpError(400, "Context must be full or a number of lines", "invalid_context");
      }
      const requestedSection = requestUrl.searchParams.get("section");
      if (requestedSection !== "staged" && requestedSection !== "unstaged") {
        throw new HttpError(400, "Section must be staged or unstaged", "invalid_section");
      }
      jsonResponse(response, 200, await readFileDiff(repo, filePath, {
        oldPath,
        section: requestedSection,
        context: requestedContext === "full" ? "full" : Number(requestedContext)
      }));
      return true;
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/git/files") {
      const repo = await resolveAllowedRepository(requestUrl.searchParams.get("repo"));
      const requestedFolder = requestUrl.searchParams.get("path");
      const folder = requestedFolder ? await validateRelativePath(repo, requestedFolder, { allowGitMetadata: true }) : "";
      const hidden = requestUrl.searchParams.get("hidden");
      if (hidden !== null && hidden !== "0" && hidden !== "1") {
        throw new HttpError(400, "The hidden parameter must be 0 or 1", "invalid_hidden");
      }
      jsonResponse(response, 200, await listRepositoryFolder(repo, folder, { showHidden: hidden === "1" }));
      return true;
    }

    if (request.method === "POST" && requestUrl.pathname === "/api/git/stage") {
      const body = await readJsonBody(request);
      const repo = await resolveAllowedRepository(typeof body.repo === "string" ? body.repo : null);
      const filePath = await validateRelativePath(repo, body.path);
      if (body.action !== "stage" && body.action !== "unstage") {
        throw new HttpError(400, "Action must be stage or unstage", "invalid_action");
      }
      const action = body.action;
      const scope = await conversationScope(body.sessionId, repo);
      await gitIndexWrites.enqueue(() => setChangeStaged(repo, filePath, action));
      jsonResponse(response, 200, await computeStatus(repo, scope));
      return true;
    }

    if (request.method === "POST" && requestUrl.pathname === "/api/git/stage-all") {
      const body = await readJsonBody(request);
      const repo = await resolveAllowedRepository(typeof body.repo === "string" ? body.repo : null);
      const filePaths = await validateChangedPaths(repo, body.paths);
      const scope = await conversationScope(body.sessionId, repo);
      await gitIndexWrites.enqueue(() => stageChangedFiles(repo, filePaths));
      jsonResponse(response, 200, await computeStatus(repo, scope));
      return true;
    }

    if (request.method === "POST" && requestUrl.pathname === "/api/git/unstage-all") {
      const body = await readJsonBody(request);
      const repo = await resolveAllowedRepository(typeof body.repo === "string" ? body.repo : null);
      const filePaths = await validateChangedPaths(repo, body.paths);
      const scope = await conversationScope(body.sessionId, repo);
      await gitIndexWrites.enqueue(() => unstageChangedFiles(repo, filePaths));
      jsonResponse(response, 200, await computeStatus(repo, scope));
      return true;
    }

    if (request.method === "POST" && requestUrl.pathname === "/api/git/reset") {
      const body = await readJsonBody(request);
      const repo = await resolveAllowedRepository(typeof body.repo === "string" ? body.repo : null);
      const filePath = await validateRelativePath(repo, body.path);
      const scope = await conversationScope(body.sessionId, repo);
      await gitIndexWrites.enqueue(() => resetChangedFile(repo, filePath));
      jsonResponse(response, 200, await computeStatus(repo, scope));
      return true;
    }

    const sessionId = sessionIdFromPath(requestUrl.pathname);
    if (!sessionId || !validSessionId(sessionId)) {
      throw new HttpError(404, "API route not found");
    }
    const subroute = subrouteFromPath(requestUrl.pathname);
    const deleteRequest = request.method === "DELETE" && subroute === undefined;
    if (deletedSessions.has(sessionId)) {
      throw new HttpError(404, "Conversation not found");
    }
    if (deletingSessions.has(sessionId)) {
      throw new HttpError(409, "Conversation is being deleted");
    }
    if (deleteRequest && busySessions.has(sessionId)) {
      throw new HttpError(409, "Cannot delete a conversation while it is processing a prompt");
    }
    if (deleteRequest) {
      deletingSessions.add(sessionId);
    }

    let session: SessionInfo;
    try {
      session = await findSession(sessionId, subroute === "config" || subroute === "credit-limit");
    } catch (error) {
      if (deleteRequest) {
        deletingSessions.delete(sessionId);
      }
      throw error;
    }
    if (!deleteRequest) {
      ensureSessionAvailable(sessionId);
    }

    if (deleteRequest) {
      try {
        await waitForSessionOperations(sessionId);
        await acp.start(acp.getSessionContext(sessionId) ?? "default");
        const acpSupportsDelete = acp.getCapabilities().sessionCapabilities.delete;
        if (!acpSupportsDelete && !nativeSessionDelete) {
          throw new HttpError(409, "This Copilot CLI does not support session deletion");
        }
        if (acpSupportsDelete) {
          await acp.deleteSession(sessionId);
        } else {
          if (acp.getSessionContext(sessionId)) {
            await acp.closeSession(sessionId);
          }
          await deleteSessionWithCopilotSdkOrNativeCli(
            await findCopilotSdkPath(),
            copilotCommand,
            copilotExecutable,
            projectsDirectory,
            sessionId,
            allowAll
          );
          acp.forgetSession(sessionId);
        }
        deletedSessions.add(sessionId);
        sessionCache.delete(sessionId);
        sessionReplayCache.delete(sessionId);
        nativeMessageStates.delete(sessionId);
        discardNativeReplyRecovery(sessionId);
        sessionFileEdits.delete(sessionId);
        historyPager.forget(sessionId);
        truncatedReplays.delete(sessionId);
        legacyReplaySessions.delete(sessionId);
        fallbackReplayTails.delete(sessionId);
        nativePipelineModes.delete(sessionId);
        completeLiveHistories.delete(sessionId);
        busySessions.delete(sessionId);
        replayingSessions.delete(sessionId);
        sessionActivityCache.delete(sessionId);
        sessionUsageCache.delete(sessionId);

        const cleanupLabels = ["session usage", "session activity", "custom titles", "attachments", "session archive", "repository records", "session branches", "session pause"];
        const cleanupResults = await Promise.allSettled([
          queueSessionUsageSave(),
          queueSessionActivitySave(),
          persistSessionTitleOverride(sessionId, undefined, false, true),
          attachmentStore.deleteSession(sessionId),
          persistSessionArchive(sessionId, undefined),
          persistRepositoryRecord(sessionId, undefined),
          persistSessionBranch(sessionId, undefined),
          persistSessionPause(sessionId, undefined)
        ]);
        const persistenceWarnings: string[] = [];
        cleanupResults.forEach((result, index) => {
          if (result.status === "rejected") {
            const message = result.reason instanceof Error
              ? result.reason.message
              : String(result.reason);
            persistenceWarnings.push(`${cleanupLabels[index]}: ${message}`);
            if (index === 2) {
              console.error(`[server] Unable to clean deleted conversation title: ${message}`);
            }
          }
        });
        sessionCache.delete(sessionId);
        sessionReplayCache.delete(sessionId);
        publish("session-deleted", { sessionId }, sessionId);
        jsonResponse(response, 200, {
          deleted: true,
          ...(persistenceWarnings.length > 0 ? { persistenceWarnings } : {})
        });
        return true;
      } finally {
        deletingSessions.delete(sessionId);
      }
    }

    if (request.method === "PUT" && subroute === "repository-record") {
      const body = await readJsonBody(request);
      for (const field of repositoryRecordFields) {
        const value = body[field];
        if (value !== undefined && value !== null && !isRepositoryPath(value)) {
          throw new HttpError(400, `${field} must be an absolute repository path`);
        }
      }
      await persistRepositoryRecord(sessionId, repositoryRecordFrom(body));
      jsonResponse(response, 200, { record: repositoryRecords.get(sessionId) ?? null });
      return true;
    }

    if (request.method === "POST" && (subroute === "archive" || subroute === "restore")) {
      if (subroute === "archive" && busySessions.has(sessionId)) {
        throw new HttpError(409, "Cannot archive a conversation while it is processing a prompt");
      }
      if (configuringSessions.has(sessionId)) {
        throw new HttpError(409, "Conversation is currently updating its settings");
      }
      const archivedAt = subroute === "archive"
        ? sessionArchive.get(sessionId) ?? new Date().toISOString()
        : undefined;
      // Do not admit a prompt while the archive change is being saved.
      await withSessionOperation(sessionId, () => persistSessionArchive(sessionId, archivedAt), true);
      publish("session-archive-updated", { sessionId, archivedAt: archivedAt ?? null }, sessionId);
      jsonResponse(response, 200, { sessionId, archivedAt: archivedAt ?? null });
      return true;
    }

    if (request.method === "POST" && subroute === "title") {
      const body = await readJsonBody(request);
      const title = parseSessionTitle(body.title);
      await withSessionOperation(sessionId, () => (
        persistSessionTitleOverride(sessionId, title)
      ));

      const renamedSession: SessionInfo = {
        ...session,
        title,
        customTitle: title
      };
      ensureSessionAvailable(sessionId);
      sessionCache.set(sessionId, renamedSession);
      publish("session-renamed", {
        sessionId,
        title
      }, sessionId);
      jsonResponse(response, 200, {
        session: renamedSession,
        title
      });
      return true;
    }

    if (request.method === "POST" && subroute === "branch") {
      const body = await readJsonBody(request);
      const target = parseBranchTarget(body);
      if (!copilotHistory.branchingAvailable) {
        throw new HttpError(409, "This Copilot CLI does not support branching conversations");
      }
      const inFlightKey = `${sessionId}\n${JSON.stringify(target)}`;
      if (branchesInFlight.has(inFlightKey)) {
        throw new HttpError(409, "This point in the conversation is already being branched");
      }
      branchesInFlight.add(inFlightKey);
      try {
        const result = await withSessionOperation(sessionId, () => createSessionBranch(session, target));
        jsonResponse(response, 201, result);
      } finally {
        branchesInFlight.delete(inFlightKey);
      }
      return true;
    }

    if (!subroute) {
      throw new HttpError(404, "API route not found");
    }

    if (request.method === "GET" && subroute === "repository") {
      jsonResponse(response, 200, await readSessionRepository(session));
      return true;
    }

    if (request.method === "GET" && subroute === "history") {
      if (!copilotHistory.available) {
        throw new HttpError(409, "Paged history requires the Copilot persisted-history API");
      }
      const cursor = requestUrl.searchParams.get("cursor");
      const before = requestUrl.searchParams.get("before");
      const around = requestUrl.searchParams.get("around");
      const position = cursor ?? before ?? around;
      if (!position || position.length > 200 || [cursor, before, around].filter(Boolean).length !== 1) {
        throw new HttpError(400, "One valid conversation history position is required");
      }
      try {
        const page = cursor !== null
          ? await historyPager.read(sessionId, cursor)
          : await historyPager.seek(sessionId, position, around !== null);
        ensureSessionAvailable(sessionId);
        jsonResponse(response, 200, displayHistory(sessionId, page));
      } catch (error) {
        if (error instanceof HistoryCursorExpiredError) {
          throw new HttpError(410, error.message);
        }
        throw error;
      }
      return true;
    }

    if (request.method === "POST" && subroute === "load") {
      const body = await readJsonBody(request);
      if (body.historyPaging !== undefined && typeof body.historyPaging !== "boolean") {
        throw new HttpError(400, "historyPaging must be a boolean");
      }
      const sessionWasUnprompted = acp.isSessionUnprompted(sessionId);
      const liveState = nativeMessageStates.get(sessionId);
      // A new conversation's journal may not exist yet. Its complete live snapshot
      // is authoritative while the first reply is being saved.
      const useLiveHistory = body.historyPaging === true && copilotHistory.available &&
        busySessions.has(sessionId) && completeLiveHistories.has(sessionId) &&
        (liveState?.messages.size ?? 0) <= historyPageMaximumMessages &&
        Buffer.byteLength(JSON.stringify({
          replay: sessionReplayCache.get(sessionId) ?? [],
          messages: liveState ? nativeMessagesForState(liveState) : []
        })) <= historyPageMaximumBytes;
      const liveHistoryMessages = new Map<string, NativeMessage>();
      const historyPagingRequested = body.historyPaging === true;
      const liveHistoryReplay: PagedHistoryReplayBuffer = {
        updates: [],
        bytes: 0,
        truncated: false
      };
      if (historyPagingRequested) {
        const buffers = pagedHistoryBuffers.get(sessionId) ?? new Set();
        buffers.add(liveHistoryMessages);
        pagedHistoryBuffers.set(sessionId, buffers);
        const replayBuffers = pagedHistoryReplayBuffers.get(sessionId) ?? new Set();
        replayBuffers.add(liveHistoryReplay);
        pagedHistoryReplayBuffers.set(sessionId, replayBuffers);
      }
      let historyPage: HistoryPage | undefined;
      let historyWarning: string | undefined;
      if (historyPagingRequested && (sessionWasUnprompted || useLiveHistory)) {
        historyPage = { events: [], hasMore: false, oversized: false };
      } else if (historyPagingRequested && !copilotHistory.available) {
        historyWarning = "This Copilot CLI cannot page stored history; using compatible ACP replay.";
      }
      if (
        historyPagingRequested &&
        !sessionWasUnprompted && !useLiveHistory &&
        copilotHistory.available
      ) {
        try {
          // Pin the persisted generation before ACP activation can compact or rewrite it.
          historyPage = await historyPager.read(sessionId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(`[history] Paged history unavailable for ${sessionId}: ${message}`);
          historyWarning = `Paged history unavailable; using ACP history: ${message}`;
        }
      }
      const nativeHistoryRead = historyPage ? undefined : startNativeHistoryRead(sessionId);
      let persistedNativeEvents: JsonObject[] = [];
      let nativeHistoryReadSucceeded = historyPage !== undefined ||
        (sessionWasUnprompted && copilotHistory.available);
      if (historyPage) {
        persistedNativeEvents = historyPage.events;
      }
      try {
        if (nativeHistoryRead) {
          persistedNativeEvents = await nativeHistoryRead.promise;
          nativeHistoryReadSucceeded = true;
        } else if (!historyPage && !sessionWasUnprompted && copilotHistory.available) {
          console.warn(
            `[history] Unable to start persisted-message read for ${sessionId}`
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          `[history] Unable to read persisted messages for ${sessionId}: ${message}`
        );
      }
      if (historyPagingRequested && !historyPage && nativeHistoryReadSucceeded) {
        historyPage = {
          events: persistedNativeEvents,
          hasMore: false,
          oversized: persistedNativeEvents.some((event) => (
            Buffer.byteLength(JSON.stringify(event)) > historyPageMaximumBytes
          ))
        };
        historyWarning = "Paged history was unavailable; the complete native transcript was loaded.";
      }
      if (nativeHistoryReadSucceeded) {
        legacyReplaySessions.delete(sessionId);
      } else {
        legacyReplaySessions.add(sessionId);
      }

      try {
        ensureSessionAvailable(sessionId);
        const previousContext = acp.getSessionContext(sessionId);
        const busyPrompt = busySessions.get(sessionId);
        const busy = busyPrompt !== undefined;
        // An explicit context switches profiles; otherwise reuse the conversation's last context.
        const requestedContext = parseContext(
          body.context ??
          acp.getPreferredSessionContext(sessionId) ??
          body.fallbackContext
        );
        const context = busy
          ? previousContext ?? requestedContext
          : requestedContext;
        const acpFallbackReplay = historyPagingRequested &&
          !historyPage &&
          !nativeHistoryReadSucceeded;
        const replayCompleteAcpHistory = acpFallbackReplay &&
          previousContext !== undefined;
        if (acpFallbackReplay && busy) {
          throw new HttpError(
            503,
            "History could not be read safely while this conversation is active. Wait for the current reply to finish and retry."
          );
        }
        if (
          replayCompleteAcpHistory &&
          !acp.getCapabilities(previousContext ?? context).sessionCapabilities.close
        ) {
          throw new HttpError(
            503,
            "History could not be read safely, and this Copilot CLI cannot replay the active session. The existing transcript was left unchanged."
          );
        }
        let setup: SessionSetup;
        let persistenceWarnings: string[] = [];
        if (acpFallbackReplay) {
          fallbackReplayTails.set(
            sessionId,
            [...(sessionReplayCache.get(sessionId) ?? [])]
          );
          sessionReplayCache.delete(sessionId);
          truncatedReplays.delete(sessionId);
        }
        if (busy) {
          setup = {
            sessionId,
            configOptions: acp.getConfigOptions(sessionId)
          };
        } else {
          setup = await withSessionOperation(sessionId, async () => {
            if (replayCompleteAcpHistory) {
              await acp.closeSession(sessionId);
            }
            const loaded = await acp.loadSession(session, context);
            const replacement = await replaceEmptySession(session, loaded);
            session = replacement.session;
            persistenceWarnings = replacement.persistenceWarnings;
            return loaded;
          }, true);
        }
        const agentMetadata = await readRepositoryAgentMetadata(session.cwd, setup.configOptions);
        ensureSessionAvailable(setup.sessionId);
        const sessionView = {
          ...withSessionActivity(session),
          context
        };
        if (!busy) {
          publish("session-loaded", {
            session: sessionView,
            context,
            configOptions: setup.configOptions
          }, setup.sessionId);
        }
        const state = nativeMessageState(setup.sessionId);
        const nativeMessagesActive = !acpFallbackReplay &&
          copilotHistory.available && (
            nativeHistoryReadSucceeded ||
            state.messages.size > 0
          );
        nativePipelineModes.set(setup.sessionId, copilotHistory.available);
        let nativeMessages: NativeMessage[] = [];
        if (nativeMessagesActive) {
          if (nativeHistoryReadSucceeded) {
            for (const event of persistedNativeEvents) {
              if (
                isNativeMessageEvent(event) &&
                isRootAgentMessageEvent(event) &&
                typeof event.id === "string"
              ) {
                state.eventIds.add(event.id);
              }
            }
            nativeMessages = mergeNativeMessages(
              persistedNativeEvents,
              nativeHistoryRead?.bufferedEvents ?? [],
              nativeMessagesForState(state)
            );
          } else {
            nativeMessages = nativeMessagesForState(state);
          }
          if (
            busyPrompt?.nativeUserMessageId &&
            busyPrompt.clientPromptId
          ) {
            for (const message of nativeMessages) {
              if (
                message.role === "user" &&
                message.messageId === busyPrompt.nativeUserMessageId
              ) {
                message.clientPromptId = busyPrompt.clientPromptId;
              }
            }
          }
        }
        trimNativeState(setup.sessionId);
        retainReplay(setup.sessionId, sessionReplayCache.get(setup.sessionId) ?? []);
        const pagedDisplay = historyPage
          ? displayHistory(
            setup.sessionId,
            historyPage,
            true,
            liveHistoryReplay.updates,
            useLiveHistory ? nativeMessages : undefined,
            [
              ...liveHistoryMessages.values(),
              ...nativeMessagesForState(state).filter((message) => (
                busyPrompt?.clientPromptId !== undefined &&
                message.clientPromptId === busyPrompt.clientPromptId
              ))
            ]
          )
          : undefined;
        if (historyPage && busyPrompt) {
          for (const message of nativeMessagesForState(state)) {
            if (message.clientPromptId === busyPrompt.clientPromptId) {
              liveHistoryMessages.set(`${message.role}:${message.messageId}`, message);
            }
          }
        }
        const loadWarnings = [
          historyWarning,
          pagedDisplay?.historyWarning,
          liveHistoryReplay.truncated
            ? "Some live activity arrived during history loading and could not fit in the page buffer."
            : undefined
        ].filter((warning): warning is string => warning !== undefined);
        jsonResponse(response, 200, {
          session: sessionView,
          updateSequence,
          context,
          configOptions: setup.configOptions,
          ...agentMetadata,
          models: setup.models,
          modes: setup.modes,
          ...sessionPromptState(setup.sessionId),
          usage: sessionUsageView(setup.sessionId),
          replayUpdates: pagedDisplay?.replayUpdates ??
            [...(sessionReplayCache.get(setup.sessionId) ?? [])],
          nativeMessagesActive,
          ...(nativeMessagesActive ? {
            nativeMessages: pagedDisplay?.nativeMessages ?? nativeMessages
          } : {}),
          ...(pagedDisplay ? {
            history: pagedDisplay.history,
            liveNativeMessages: [...liveHistoryMessages.values()],
            ...(pagedDisplay.liveReplayUpdates
              ? { liveReplayUpdates: pagedDisplay.liveReplayUpdates }
              : {})
          } : {}),
          ...(loadWarnings.length > 0 ? { historyWarning: loadWarnings.join(" ") } : {}),
          ...(persistenceWarnings.length > 0 ? { persistenceWarnings } : {})
        });
        if (acpFallbackReplay) {
          legacyReplaySessions.delete(sessionId);
          truncatedReplays.delete(sessionId);
          retainReplay(sessionId, sessionReplayCache.get(sessionId) ?? []);
        }
        return true;
      } finally {
        nativeHistoryRead?.release();
        const buffers = pagedHistoryBuffers.get(sessionId);
        buffers?.delete(liveHistoryMessages);
        if (buffers?.size === 0) {
          pagedHistoryBuffers.delete(sessionId);
        }
        const replayBuffers = pagedHistoryReplayBuffers.get(sessionId);
        replayBuffers?.delete(liveHistoryReplay);
        if (replayBuffers?.size === 0) {
          pagedHistoryReplayBuffers.delete(sessionId);
        }
      }
    }

    if (request.method === "GET" && subroute === "status") {
      jsonResponse(response, 200, {
        sessionId,
        ...sessionPromptState(sessionId)
      });
      return true;
    }

    if (request.method === "POST" && (subroute === "messages" || subroute === "resume")) {
      const body = await readJsonBody(request);
      const resuming = subroute === "resume";
      const result = await runRequestOnce(request, body, async () => {
        for (let fork = tailForksInFlight.get(sessionId); fork; fork = tailForksInFlight.get(sessionId)) {
          await fork;
        }
        if (sessionArchive.has(sessionId)) {
          throw new HttpError(409, "Restore this conversation before sending a message", "session_archived");
        }
        if (configuringSessions.has(sessionId)) {
          throw new HttpError(409, "Conversation is currently updating its settings");
        }
        if (busySessions.has(sessionId)) {
          throw new HttpError(409, "Conversation is already processing a prompt");
        }
        const pausedAt = sessionPauses.get(sessionId);
        if (resuming && pausedAt === undefined) {
          throw new HttpError(409, "This conversation is not paused");
        }
        if (!resuming && pausedAt !== undefined) {
          throw new HttpError(409, "Resume this conversation before sending another prompt", "session_paused");
        }
        if (hasReachedCreditLimit(sessionId)) {
          throw new HttpError(409, creditLimitReachedMessage, creditLimitReached);
        }
        ensureSessionAvailable(sessionId);
        if (configuringSessions.has(sessionId)) {
          throw new HttpError(409, "Conversation is currently updating its settings");
        }
        if (body.reconnect !== undefined && typeof body.reconnect !== "boolean") {
          throw new HttpError(400, "reconnect must be a boolean");
        }
        if (busySessions.has(sessionId)) {
          throw new HttpError(409, "Conversation is already processing a prompt");
        }
        const reconnect = !resuming && body.reconnect === true;
        const nativeMcpReload = !resuming && typeof body.text === "string" &&
          body.text.trim() === "/mcp reload";
        if (
          reconnect &&
          (!nativeMcpReload || (Array.isArray(body.attachments) && body.attachments.length > 0))
        ) {
          throw new HttpError(
            400,
            "reconnect can only be used with /mcp reload and no attachments"
          );
        }
        const reloadMcp = reconnect || nativeMcpReload;
        if ([...busySessions.values()].some((prompt) => prompt.reloadingMcp)) {
          throw new HttpError(409, "MCP connections are currently reloading");
        }
        if (reloadMcp && busySessions.size > 0) {
          throw new HttpError(
            409,
            "Cannot reload MCP connections while another conversation is processing a prompt"
          );
        }
        const clientPromptId = parseOptionalPromptId(body.clientPromptId, "Client prompt id");
        const promptId = randomBytes(12).toString("hex");
        const busyPrompt: BusyPrompt = {
          promptId,
          cancelController: new AbortController(),
          reloadingMcp: reloadMcp
        };
        if (clientPromptId !== undefined) {
          busyPrompt.clientPromptId = clientPromptId;
        }
        busySessions.set(sessionId, busyPrompt);
        const userReplayEntries: JsonObject[] = [];
        let stopReason: string | undefined;
        let errorMessage: string | undefined;
        try {
          publish("session-prompt-started", { sessionId, promptId }, sessionId);
          const context = acp.getSessionContext(sessionId) ?? "default";
          await acp.start(context);
          const { prompt, storedAttachments } = parsePrompt(
            resuming ? {
              text: "I paused the previous task. Please resume it from where you left off. Check what already completed before repeating any actions."
            } : body,
            acp.getCapabilities(context)
          );
          if (storedAttachments.length > 0) {
            busyPrompt.attachments = new Map(storedAttachments.map((attachment) => (
              [attachmentId(attachment), attachment]
            )));
            if (prompt.some((content) => content.type === "image")) {
              busyPrompt.messageAttachments = storedAttachments;
            }
            await attachmentStore.save(sessionId, storedAttachments).catch((error: unknown) => {
              console.warn(
                `[attachments] Unable to store attachments for ${sessionId}; they will not be restored after reload: ${
                  error instanceof Error ? error.message : String(error)
                }`
              );
            });
          }
          const replay = sessionReplayCache.get(sessionId) ?? [];
          const userMessageId = `web-${randomBytes(12).toString("hex")}`;
          busyPrompt.userMessageId = userMessageId;
          for (const content of prompt) {
            const entry: JsonObject = {
              sessionId,
              ...(reloadMcp ? { nativeCommand: true } : {}),
              ...(busyPrompt.clientPromptId
                ? { clientPromptId: busyPrompt.clientPromptId }
                : {}),
              update: {
                sessionUpdate: "user_message_chunk",
                messageId: userMessageId,
                content
              }
            };
            userReplayEntries.push(entry);
            replay.push(entry);
          }
          retainReplay(sessionId, replay);
          touchSessionActivity(sessionId);
          if (reconnect && !busyPrompt.cancelController.signal.aborted) {
            stopReason = await withSessionOperation(sessionId, () => (
              acp.reloadMcpServers(session, busyPrompt.cancelController.signal)
            ));
            ensureSessionAvailable(sessionId);
          }
          if (busyPrompt.cancelController.signal.aborted) {
            stopReason = "cancelled";
          } else if (!reconnect) {
            if (resuming) {
              await persistSessionPause(sessionId, undefined);
            }
            stopReason = await acp.prompt(session, prompt, busyPrompt.cancelController.signal, () => {
              // Keep Pause unavailable until Copilot has the original request in its conversation.
              busyPrompt.dispatched = true;
              publish("session-pause-state", { sessionId, ...sessionPromptState(sessionId) }, sessionId);
            });
          }
          if (busyPrompt.pauseOperation) {
            await busyPrompt.pauseOperation;
            stopReason = "paused";
          }
          if (busyPrompt.creditLimitCancellation) {
            const cancelError = await busyPrompt.creditLimitCancellation;
            if (cancelError !== undefined) {
              throw new HttpError(502, `Unable to stop Copilot at the session credit limit: ${cancelError}`);
            }
            stopReason = creditLimitReached;
            await queueSessionUsageSave();
          }
          return stopReason === undefined ? {} : { stopReason };
        } catch (error) {
          errorMessage = error instanceof Error ? error.message : String(error);
          if (resuming && !busyPrompt.dispatched && !busyPrompt.cancelController.signal.aborted) {
            await persistSessionPause(sessionId, pausedAt);
          }
          throw error;
        } finally {
          await busyPrompt.attachmentLink;
          if (busySessions.get(sessionId)?.promptId === promptId) {
            if (nativePipelineModes.get(sessionId) === true) {
              // Commands such as /mcp reload record no native messages, so their output has no
              // recorded time and is not a history mismatch.
              const commandPrompt = busyPrompt.nativeUserMessageId === undefined;
              if (commandPrompt) {
                for (const entry of userReplayEntries) {
                  entry.nativeCommand = true;
                }
              }
              if (!busyPrompt.nativeAssistantHasContent) {
                for (const update of busyPrompt.acpAssistantUpdates ?? []) {
                  if (commandPrompt) {
                    update.nativeCommand = true;
                  } else {
                    update.nativeFallback = true;
                  }
                  if (busyPrompt.clientPromptId) {
                    update.clientPromptId = busyPrompt.clientPromptId;
                  }
                  // Delivery advances, but history and fallback still represent the same text chunk.
                  update.sourceUpdateSequence ??= update.updateSequence;
                  update.updateSequence = ++updateSequence;
                  publish("session-update", {
                    ...update,
                    ...(busyPrompt.clientPromptId
                      ? { clientPromptId: busyPrompt.clientPromptId }
                      : {}),
                    ...(commandPrompt ? { nativeCommand: true } : { nativeFallback: true })
                  }, sessionId);
                }
              }
              if (commandPrompt && busyPrompt.clientPromptId) {
                for (const buffer of pagedHistoryReplayBuffers.get(sessionId) ?? []) {
                  for (const params of buffer.updates) {
                    if (params.clientPromptId === busyPrompt.clientPromptId) {
                      params.nativeCommand = true;
                    }
                  }
                }
              }
            }
            busySessions.delete(sessionId);
            const recovery = nativeReplyRecoveries.get(sessionId);
            if (recovery?.prompt === busyPrompt) {
              recovery.finished = true;
              scheduleNativeReplyRecovery(sessionId, recovery, 1);
            }
          }
          touchSessionActivity(sessionId);
          const completion: JsonObject = {
            sessionId,
            promptId,
            paused: sessionPauses.has(sessionId)
          };
          if (stopReason !== undefined) {
            completion.stopReason = stopReason;
          }
          if (errorMessage !== undefined) {
            completion.error = errorMessage;
          }
          publish("session-prompt-complete", completion, sessionId);
        }
      });
      jsonResponse(response, 200, result);
      return true;
    }

    if (request.method === "POST" && subroute === "pause") {
      const body = await readJsonBody(request);
      const promptId = parseOptionalPromptId(body.promptId, "Prompt id");
      const prompt = busySessions.get(sessionId);
      if (!promptId || !prompt || prompt.promptId !== promptId || !sessionPromptState(sessionId).pauseAvailable) {
        throw new HttpError(409, "There is no matching Copilot prompt available to pause");
      }
      prompt.pauseOperation = withSessionOperation(sessionId, async () => {
        await persistSessionPause(sessionId, new Date().toISOString());
        prompt.cancelController.abort();
        try {
          await acp.cancel(sessionId);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new HttpError(502, `The pause was saved, but Copilot could not be interrupted: ${reason}`);
        }
      });
      try {
        await prompt.pauseOperation;
      } catch (error) {
        if (!sessionPauses.has(sessionId)) {
          delete prompt.pauseOperation;
          publish("session-pause-state", { sessionId, ...sessionPromptState(sessionId) }, sessionId);
        }
        throw error;
      }
      jsonResponse(response, 202, { sessionId, ...sessionPromptState(sessionId) });
      return true;
    }

    if (request.method === "POST" && subroute === "cancel") {
      const body = await readJsonBody(request);
      const requestedPromptId = parseOptionalPromptId(body.promptId, "Prompt id");
      const busyPrompt = busySessions.get(sessionId);
      const promptMatches = busyPrompt !== undefined && (
        requestedPromptId === undefined ||
        requestedPromptId === busyPrompt.promptId ||
        requestedPromptId === busyPrompt.clientPromptId
      );
      if (!promptMatches) {
        jsonResponse(response, 202, { cancelled: false });
        return true;
      }
      if (busyPrompt.pauseOperation) {
        throw new HttpError(409, "This prompt is already pausing");
      }
      busyPrompt.cancelController.abort();
      await withSessionOperation(sessionId, () => acp.cancel(sessionId));
      ensureSessionAvailable(sessionId);
      jsonResponse(response, 202, {
        cancelled: true,
        promptId: busyPrompt.promptId
      });
      return true;
    }

    if (request.method === "POST" && subroute === "credit-limit") {
      const body = await readJsonBody(request);
      const creditLimit = parseCreditLimit(body.creditLimit);
      if (busySessions.has(sessionId) || configuringSessions.has(sessionId)) {
        throw new HttpError(409, "Wait for Copilot to finish before changing the session credit limit");
      }
      const usage = await withSessionOperation(sessionId, async () => {
        if (
          creditLimit !== null &&
          sessionUsageCache.get(sessionId)?.aicNano == null &&
          !acp.isSessionUnprompted(sessionId) &&
          copilotHistory.available
        ) {
          const events = await copilotHistory.readEvents(sessionId, (event) => (
            event.type === "session.usage_checkpoint" || event.type === "session.usage_record"
          ));
          const { totalNanoAiu } = sessionUsageTotals(events);
          if (totalNanoAiu !== null) {
            sessionUsageCache.set(sessionId, {
              aicLimit: null,
              ...sessionUsageCache.get(sessionId),
              aicNano: totalNanoAiu
            });
          }
        }
        await persistCreditLimit(sessionId, creditLimit);
        return sessionUsageView(sessionId);
      }, true);
      publish("session-usage", { sessionId, usage }, sessionId);
      jsonResponse(response, 200, { usage });
      return true;
    }

    if (request.method === "POST" && subroute === "config") {
      if (busySessions.has(sessionId)) {
        throw new HttpError(409, "Conversation is currently processing a prompt");
      }
      const body = await readJsonBody(request);
      if (typeof body.configId !== "string" || body.configId.length === 0) {
        throw new HttpError(400, "Configuration id is required");
      }
      if (typeof body.value !== "string" && typeof body.value !== "boolean") {
        throw new HttpError(400, "Configuration value must be a string or boolean");
      }
      const configId = body.configId;
      const configValue = body.value;

      const option = acp.getConfigOptions(sessionId)
        .find((candidate) => candidate.id === configId);
      if (!option || (!isModelConfigOption(option) && option.id !== "agent")) {
        throw new HttpError(400, "That configuration option cannot be changed here");
      }

      let persistenceWarnings: string[] = [];
      const setup = await withSessionOperation(sessionId, async () => {
        const configured = await acp.setConfigOption(session, configId, configValue);
        const replacement = await replaceEmptySession(session, configured);
        session = replacement.session;
        persistenceWarnings = replacement.persistenceWarnings;
        return configured;
      }, true);
      ensureSessionAvailable(setup.sessionId);
      jsonResponse(response, 200, {
        session: withSessionActivity(session),
        context: acp.getSessionContext(setup.sessionId) ?? "default",
        configOptions: setup.configOptions,
        nativeMessageHistoryAvailable: copilotHistory.available,
        ...(persistenceWarnings.length > 0 ? { persistenceWarnings } : {})
      });
      return true;
    }

    if (request.method === "POST" && subroute === "working-directory") {
      if (busySessions.has(sessionId)) {
        throw new HttpError(409, "Conversation is currently processing a prompt");
      }
      const body = await readJsonBody(request);
      const directory = await resolveAllowedRepository(
        typeof body.repository === "string" ? body.repository : null
      );
      if (directory !== session.cwd) {
        const current = session;
        session = await withSessionOperation(sessionId, async () => {
          if (busySessions.has(sessionId)) {
            throw new HttpError(409, "Conversation is currently processing a prompt");
          }
          await acp.changeSessionDirectory(current, directory);
          const moved: SessionInfo = { ...current, cwd: directory };
          sessionCache.set(sessionId, moved);
          return moved;
        });
      }
      ensureSessionAvailable(sessionId);
      await persistRepositoryRecord(
        sessionId,
        repositoryRecordFrom({ ...repositoryRecords.get(sessionId), choice: directory })
      );
      const configOptions = acp.getConfigOptions(sessionId);
      const agentMetadata = await readRepositoryAgentMetadata(directory, configOptions);
      ensureSessionAvailable(sessionId);
      jsonResponse(response, 200, {
        session: withSessionActivity(session),
        configOptions,
        ...agentMetadata
      });
      return true;
    }

    if (request.method === "POST" && subroute === "permissions") {
      const body = await readJsonBody(request);
      const requestId = body.requestId;
      if (!isJsonRpcId(requestId)) {
        throw new HttpError(400, "Permission requestId is required");
      }

      const context = parseContext(body.context);
      const optionId = body.optionId;
      if (body.cancelled === true) {
        await withSessionOperation(sessionId, () => acp.respondToPermission(
          context,
          requestId,
          { outcome: "cancelled" },
          sessionId
        ));
      } else if (typeof optionId === "string" && optionId.length > 0) {
        await withSessionOperation(sessionId, () => acp.respondToPermission(
          context,
          requestId,
          {
            outcome: "selected",
            optionId
          },
          sessionId
        ));
      } else {
        throw new HttpError(400, "Permission optionId or cancelled is required");
      }
      ensureSessionAvailable(sessionId);
      jsonResponse(response, 200, { accepted: true });
      return true;
    }

    throw new HttpError(404, "API route not found");
  };

  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  const server = createServer((request, response) => {
    void (async () => {
      try {
        if (!allowedHosts.has(request.headers.host ?? "")) {
          throw new HttpError(403, "Requests must use the local Copilot Web address");
        }
        const requestUrl = new URL(request.url ?? "/", "http://localhost");
        if (requestUrl.pathname.startsWith("/api/")) {
          await handleApi(request, response, requestUrl);
        } else if (request.method === "GET" || request.method === "HEAD") {
          if (!terminalHttp || !(await terminalHttp.serveVendorFile(request, response, requestUrl))) {
            await serveStatic(request, response);
          }
        } else {
          throw new HttpError(405, "Method not allowed");
        }
      } catch (error) {
        const status = error instanceof HttpError || error instanceof GitChangesError ? error.status : 500;
        const message = error instanceof Error ? error.message : "Unexpected server error";
        if (status >= 500) {
          console.error(`[server] ${message}`);
        }
        if (!response.headersSent) {
          jsonResponse(response, status, {
            error: message,
            ...((error instanceof HttpError || error instanceof GitChangesError) && error.code
              ? { code: error.code }
              : {})
          });
        } else {
          response.end();
        }
      }
    })();
  });

  server.on("upgrade", (request, socket, head) => {
    if (!allowedHosts.has(request.headers.host ?? "")) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }
    if (terminalHttp) {
      terminalHttp.handleUpgrade(request, socket, head);
      return;
    }
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    socket.destroy();
  });

  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      client.response.write(": heartbeat\n\n");
    }
  }, 15_000);
  heartbeat.unref();

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\nReceived ${signal}; stopping ${defaultBrandName}`);
    clearInterval(heartbeat);
    for (const sessionId of nativeReplyRecoveries.keys()) {
      discardNativeReplyRecovery(sessionId);
    }
    for (const client of sseClients) {
      client.response.end();
    }
    sseClients.clear();
    // Terminal shells end with the server, so no build or job outlives `cpw stop`.
    await terminalManager?.disposeAll();
    terminalHttp?.close();
    const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      await acp.stop();
    } finally {
      try {
        await copilotHistory.stop();
      } finally {
        await serverClosed;
        await Promise.all([
          sessionTitleWrites.flush(),
          sessionUsageWrites.flush(),
          sessionActivityWrites.flush(),
          sessionPauseWrites.flush()
        ]);
      }
    }
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT").finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM").finally(() => process.exit(0));
  });

  // Branches recorded before their inherited usage was tracked take it from their own copied history, once.
  if (copilotHistory.available) {
    let backfilled = false;
    for (const [branchId, branch] of sessionBranches) {
      if (branch.inheritedNanoAiu !== undefined) {
        continue;
      }
      try {
        const events = await copilotHistory.readEvents(branchId, () => true);
        const marker = forkMarkerIndex(events);
        const inheritedNanoAiu = sessionUsageTotals(marker < 0 ? events : events.slice(0, marker)).totalNanoAiu ?? 0;
        const whole = sessionUsageTotals(events);
        await persistSessionBranch(branchId, { ...branch, inheritedNanoAiu });
        sessionUsageCache.set(branchId, {
          ...sessionUsageCache.get(branchId),
          aicNano: whole.totalNanoAiu,
          aicLimit: whole.limitNano
        });
        backfilled = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[server] Unable to backfill usage for branch ${branchId}: ${message}`);
      }
    }
    if (backfilled) {
      await queueSessionUsageSave().catch(() => {});
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });

  console.log(`${defaultBrandName} is running at http://127.0.0.1:${port}`);
  console.log(`New conversations start in ${projectsDirectory}`);
  console.log(`Available context tiers: ${contextTiers.join(", ")}`);
  console.log(`Copilot allow-all permissions: ${allowAll ? "enabled" : "disabled"}`);
  console.log(`Session deletion supported: ${browserCapabilities().sessionCapabilities.delete}`);
  console.log(`Interactive terminal: ${terminalCapability.enabled ? "enabled" : "disabled"}`);
  console.log(
    `Session deletion fallback: ${
      !nativeSessionDelete
        ? "disabled"
        : copilotSdkPath
          ? "Copilot SDK"
          : "native CLI command"
    }`
  );
};

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});
