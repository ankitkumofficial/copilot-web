import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { describe, type TestContext } from "node:test";
import { WebSocket as TerminalSocket } from "ws";

import { isRecord, type JsonObject } from "./acp.js";
import { readRepositoryAgentMetadata } from "./agent-hints.js";

const fakeCopilot = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const startCountFile = path.join(process.cwd(), "copilot-start-count.txt");
const requestLogFile = path.join(process.cwd(), "copilot-requests.log");
const profiles = process.env.TEST_PROFILE_SESSIONS === "true";
const args = process.argv.slice(2);
const startupModel = args.includes("--model") ? args[args.indexOf("--model") + 1] : undefined;
const startupEffort = args.includes("--reasoning-effort") ? args[args.indexOf("--reasoning-effort") + 1] : undefined;
const context = args[args.indexOf("--context") + 1];
const neonModel = "gemini-4-neon";
const reasoningEfforts = (model) => model === neonModel ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "max"];
const unsupportedStartupEffort = profiles && startupModel === neonModel &&
  !reasoningEfforts(neonModel).includes(startupEffort ?? "max");
const sessions = new Map();
const nativeMessages = process.env.TEST_NATIVE_MESSAGES === "true";
const loadResumeNotifications = process.env.TEST_LOAD_RESUME_NOTIFICATIONS === "true";
let nativeSessionCounter = process.env.TEST_EXISTING_SESSION === "true" ? 1 : 0;
const nativeHistoryPath = path.join(process.cwd(), "native-history.json");
const nativeTimestamp = process.env.TEST_NATIVE_TIMESTAMP ?? "2026-10-14T10:00:00.000Z";
const pendingNativePrompts = new Map();
let streamThoughts = true;
const sessionFile = (id) => path.join(process.cwd(), "profile-session-" + id + ".json");
if (args.includes("-i")) {
  fs.appendFileSync(
    path.join(process.cwd(), "copilot-native-cli-requests.log"),
    JSON.stringify(args) + "\\n"
  );
  process.exit(0);
}
// Like the real CLI, agents come from profiles in the session's folder.
const unreadableAgentPath = (error) => ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(error.code);
const agentNames = (session) => {
  const directory = path.join(session.cwd ?? process.cwd(), ".github", "agents");
  try {
    return fs.readdirSync(directory).filter((name) => {
      if (!name.endsWith(".agent.md")) return false;
      try {
        fs.accessSync(path.join(directory, name), fs.constants.R_OK);
        return true;
      } catch (error) {
        if (unreadableAgentPath(error)) return false;
        throw error;
      }
    }).map((name) => name.slice(0, -".agent.md".length)).sort();
  } catch (error) {
    if (unreadableAgentPath(error)) return [];
    throw error;
  }
};
const agentConfigOption = (session) => ({
  id: "agent", type: "select", category: "_agent", currentValue: session.agent ?? "",
  options: [{ value: "", name: "Copilot" }, ...agentNames(session).map((name) => ({ value: name, name }))]
});
const configOptions = (session) => [...(profiles ? [
  {
    id: "model", type: "select", category: "model", currentValue: session.model,
    options: [
      { value: "gpt-6-luna", name: "GPT-6 Luna" },
      { value: "claude-opus-5.5", name: "Claude Opus 5.5" },
      { value: "claude-sonnet-5.5", name: "Claude Sonnet 5.5" },
      { value: neonModel, name: "Gemini 4 Neon" }
    ]
  },
  {
    id: "reasoning_effort", type: "select", category: "thought_level",
    currentValue: session.reasoningEffort,
    options: reasoningEfforts(session.model).map((value) => ({ value, name: value }))
  }
] : []), ...(agentNames(session).length > 0 ? [agentConfigOption(session)] : [])];
function createNativeEvent(type, messageId, data, offset = 0) {
  return {
    id: require("node:crypto").randomUUID(),
    type,
    timestamp: new Date(Date.parse(nativeTimestamp) + offset).toISOString(),
    parentId: null,
    data: { messageId, ...data }
  };
}
function persistNativeEvent(sessionId, event) {
  let history = {};
  try {
    history = JSON.parse(fs.readFileSync(nativeHistoryPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  history[sessionId] ??= [];
  history[sessionId].push(event);
  fs.writeFileSync(nativeHistoryPath, JSON.stringify(history));
}
function readNativeHistory(sessionId) {
  try {
    const history = JSON.parse(fs.readFileSync(nativeHistoryPath, "utf8"));
    return Array.isArray(history[sessionId]) ? history[sessionId] : [];
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [];
  }
}
function replayNativeHistoryThroughAcp(sessionId, update) {
  let firstUser = true;
  for (const event of readNativeHistory(sessionId)) {
    if (event.agentId || event.data?.testAcpHidden) continue;
    if (event.type === "user.message") {
      update(sessionId, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: event.data.content }
      });
      for (const attachment of event.data.attachments ?? []) {
        if (attachment.data && attachment.mimeType?.startsWith("image/")) {
          update(sessionId, {
            sessionUpdate: "user_message_chunk",
            content: { type: "image", data: attachment.data, mimeType: attachment.mimeType }
          });
        }
      }
      if (firstUser) {
        firstUser = false;
        update(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "history-tool",
          title: "History lookup",
          kind: "read",
          status: "completed"
        });
      }
    } else if (event.type === "assistant.message") {
      if (event.data.content) {
        update(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: event.data.content }
        });
      } else if (event.data.testAcpEmptyMessage) {
        update(sessionId, {
          sessionUpdate: "agent_message_chunk",
          messageId: event.data.messageId,
          content: { type: "text", text: "" }
        });
      }
      for (const toolRequest of event.data.toolRequests ?? []) {
        update(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: toolRequest.toolCallId,
          title: toolRequest.name,
          kind: "read",
          status: "completed"
        });
      }
    } else if (event.type === "session.info" && event.data.infoType === "fork") {
      // The CLI replays a branch's fork marker as ordinary text over ACP.
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: event.data.message }
      });
    }
  }
}
function emitNativeEvent(sessionId, event, persist = false, duplicate = false) {
  if (persist) persistNativeEvent(sessionId, event);
  // Like the CLI, live ACP session events omit the persisted event id and parent id.
  const { id: _id, parentId: _parentId, ...liveEvent } = event;
  const encoded = JSON.stringify({
    jsonrpc: "2.0",
    method: "github.com/copilot/sessionEvent",
    params: { sessionId, ...liveEvent }
  }) + "\\n";
  process.stdout.write(encoded);
  if (duplicate) process.stdout.write(encoded);
}
function emitNativePrompt(request, sessionId, reply) {
  const prompt = request.params.prompt;
  const promptText = prompt.find((block) => block.type === "text")?.text ?? "";
  const reasoningText = promptText === "stream-progress"
    ? "Live reasoning: checking the request."
    : promptText === "evicted-thinking"
      ? "First preserved reasoning. Last reasoning fragment."
    : undefined;
  const userMessageId = require("node:crypto").randomUUID();
  const assistantMessageId = require("node:crypto").randomUUID();
  const attachments = prompt.flatMap((block) => {
    if (block.type === "image") {
      // The SDK exposes the CLI's image as a temporary file reference with no image data.
      return [{
        type: "file",
        path: "/tmp/acp-resource-deleted.png",
        displayName: "acp-resource-deleted.png"
      }];
    }
    if (block.type === "resource") {
      // Like the CLI, persist embedded resources only as references to deleted temp files.
      return [{
        type: "file",
        path: "/tmp/acp-resource-test.bin",
        displayName: block.resource.uri.replace(/[^A-Za-z0-9.-]/g, "_")
      }];
    }
    return [];
  });
  emitNativeEvent(sessionId, createNativeEvent("user.message", userMessageId, {
    content: promptText,
    attachments
  }, 0), true);
  if (promptText.startsWith("edit-file:")) {
    // Like the CLI, the edit is persisted for replay and reported live as ACP tool updates, not as session events.
    const toolCallId = "live-edit-" + userMessageId;
    const filePath = promptText.slice("edit-file:".length);
    persistNativeEvent(sessionId, createNativeEvent("tool.execution_start", undefined, {
      toolCallId, toolName: "edit", arguments: { path: filePath }
    }, 50));
    persistNativeEvent(sessionId, createNativeEvent("tool.execution_complete", undefined, {
      toolCallId, success: true
    }, 60));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
      sessionUpdate: "tool_call", toolCallId, title: "Editing file", kind: "edit", status: "pending",
      rawInput: { path: filePath }, locations: [{ path: filePath }]
    } } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
      sessionUpdate: "tool_call_update", toolCallId, status: "completed",
      content: [{ type: "diff", path: filePath, oldText: "", newText: "edited" }]
    } } }) + "\\n");
  }
  emitNativeEvent(sessionId, createNativeEvent(
    "assistant.message_start",
    assistantMessageId,
    {},
    100
  ));
  return {
    assistantMessageId,
    delta: createNativeEvent("assistant.message_delta", assistantMessageId, {
      deltaContent: reply
    }, 200),
    final: createNativeEvent("assistant.message", assistantMessageId, {
      content: reply,
      ...(reasoningText === undefined ? {} : { reasoningText })
    }, 300)
  };
}
let startCount = 1;
try {
  startCount = Number(fs.readFileSync(startCountFile, "utf8")) + 1;
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
fs.writeFileSync(startCountFile, String(startCount));
if (nativeMessages && startCount > 1) {
  try {
    for (const id of Object.keys(JSON.parse(fs.readFileSync(nativeHistoryPath, "utf8")))) {
      const match = /^session-(\\d+)$/.exec(id);
      if (match) nativeSessionCounter = Math.max(nativeSessionCounter, Number(match[1]));
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  fs.appendFileSync(requestLogFile, JSON.stringify({
    method: request.method,
    text: request.params?.prompt?.[0]?.text,
    ...(profiles || nativeMessages ? { sessionId: request.params?.sessionId } : {}),
    ...(request.method === "session/new" || request.method === "session/load" ? { cwd: request.params?.cwd } : {}),
    ...(profiles ? { model: startupModel, context } : {}),
    ...(request.params?.prompt?.length > 1 ? { prompt: request.params.prompt } : {}),
    ...(request.method === "session/set_config_option" ? { configId: request.params?.configId, value: request.params?.value } : {})
  }) + "\\n");
  const respond = (result) => process.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n"
  );
  const rejectUnsupportedEffort = (operation) => process.stdout.write(JSON.stringify({
    jsonrpc: "2.0", id: request.id, error: {
      code: -32603,
      message: "Request session." + operation + " failed with message: session construction failed: Model '" +
        neonModel + "' does not support reasoning effort '" + (startupEffort ?? "max") +
        "'. Use models.list to check which efforts the model supports."
    }
  }) + "\\n");
  const update = (sessionId, value) => process.stdout.write(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: value }
  }) + "\\n");
  const commands = (sessionId) => {
    if (process.env.TEST_COMMAND_METADATA === "missing") return;
    const advertise = () => update(sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: process.env.TEST_MCP_COMMAND === "false"
        ? []
        : [{ name: "mcp", description: "Manage MCP servers" }]
    });
    const delay = Number(process.env.TEST_COMMAND_DELAY_MS ?? 0);
    if (delay > 0) setTimeout(advertise, delay);
    else advertise();
  };
  switch (request.method) {
    case "initialize": {
      const events = request.params?.clientCapabilities?._meta?.["github.com/copilot"]?.events ?? [];
      // Like the CLI, native message events suppress ACP thought chunks unless reasoning is requested.
      streamThoughts = !events.includes("assistant.message") ||
        events.includes("assistant.reasoning_delta");
      respond({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { close: true, delete: false, list: true }
        }
      });
      break;
    }
    case "session/new": {
      if (unsupportedStartupEffort) {
        rejectUnsupportedEffort("create");
        break;
      }
      const sessionId = profiles ? require("node:crypto").randomUUID()
        : nativeMessages ? "session-" + (++nativeSessionCounter) : "session-1";
      const session = {
        sessionId, model: startupModel ?? "gpt-6-luna", context, cwd: request.params.cwd,
        reasoningEffort: startupEffort ?? "max", messages: []
      };
      sessions.set(sessionId, session);
      commands(sessionId);
      setTimeout(() => respond({ sessionId, configOptions: configOptions(session) }),
        Number(process.env.TEST_CREATION_DELAY_MS ?? 0));
      break;
    }
    case "session/load":
      if (profiles) {
        if (unsupportedStartupEffort) {
          rejectUnsupportedEffort("resume");
          break;
        }
        if (!fs.existsSync(sessionFile(request.params.sessionId))) {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Session not found" }
          }) + "\\n");
          break;
        }
        const session = JSON.parse(fs.readFileSync(sessionFile(request.params.sessionId), "utf8"));
        session.model = startupModel ?? session.model;
        session.context = context;
        session.cwd = request.params.cwd;
        session.reasoningEffort = startupEffort ?? session.reasoningEffort;
        sessions.set(session.sessionId, session);
        for (const text of session.messages) {
          update(session.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text } });
        }
        commands(session.sessionId);
        setTimeout(() => respond({
          sessionId: session.sessionId, configOptions: configOptions(session)
        }), Number(process.env.TEST_LOAD_DELAY_MS ?? 0));
        break;
      }
      commands(request.params.sessionId);
      if (nativeMessages) {
        replayNativeHistoryThroughAcp(request.params.sessionId, update);
        if (process.env.TEST_NATIVE_REPLAY === "true") {
          for (const event of readNativeHistory(request.params.sessionId)) {
            emitNativeEvent(request.params.sessionId, event);
          }
        }
      } else {
        update(request.params.sessionId, {
          sessionUpdate: "user_message_chunk",
          messageId: "history-user",
          content: { type: "text", text: "Check GoCD pipelines" }
        });
        update(request.params.sessionId, {
          sessionUpdate: "agent_message_chunk",
          messageId: "history-assistant",
          content: { type: "text", text: process.env.TEST_HISTORY_TEXT ?? "GoCD tools are unavailable." }
        });
      }
      setTimeout(
        () => {
          if (process.env.TEST_FAIL_RECOVERY_LOADS === "true" && startCount > 1) {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              error: { code: -32603, message: "Session load failed" }
            }) + "\\n");
          } else {
            const { sessionId } = request.params;
            const updatedAt = loadResumeNotifications ? new Date().toISOString() : undefined;
            if (updatedAt) {
              persistNativeEvent(sessionId, { type: "session.resume", timestamp: updatedAt });
            }
            respond({ sessionId, configOptions: [] });
            if (updatedAt) {
              setTimeout(() => {
                update(sessionId, {
                  sessionUpdate: "tool_call_update", toolCallId: "history-tool", status: "completed"
                });
                for (const event of readNativeHistory(sessionId)) {
                  if (event.type === "assistant.message" && !event.agentId) {
                    emitNativeEvent(sessionId, event);
                  }
                }
                update(sessionId, {
                  sessionUpdate: "session_info_update", updatedAt
                });
                update(sessionId, { sessionUpdate: "usage_update", used: 5_000, size: 20_000 });
                emitNativeEvent(sessionId, {
                  type: "session.usage_checkpoint", data: { totalNanoAiu: 1_000_000_000 }
                });
              }, 100);
            }
          }
        },
        Number(process.env.TEST_LOAD_DELAY_MS ?? 0)
      );
      break;
    case "session/prompt": {
      if (request.params.prompt[0]?.text === "crash") {
        process.exit(17);
      }
      const toolFailure = {
        "mcp-failure": { title: "Search pipelines", detail: "MCP server connection closed" },
        "mcp-colon-failure": { title: "Search pipelines", detail: "MCP: connection closed" },
        "mcp-request-tool-failure": { title: "Search pipelines", detail: "MCP request failed" },
        "mcp-multiline-failure": { title: "Search pipelines", detail: "MCP server gocd\\nError: connection refused" },
        "tool-failure": { title: "Read mcp.json", detail: "ENOENT: no such file or directory, open mcp.json" },
        "shell-failure": { title: "Run npm test -- mcp.test.ts", detail: "Test assertion failed in mcp.test.ts" }
      }[request.params.prompt[0]?.text];
      if (toolFailure) {
        update(request.params.sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: toolFailure.title,
          title: toolFailure.title,
          kind: "execute",
          status: "in_progress"
        });
        update(request.params.sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: toolFailure.title,
          title: toolFailure.title,
          status: "failed",
          content: [{
            type: "content",
            content: { type: "text", text: toolFailure.detail }
          }]
        });
      }
      const requestError = {
        "file-request-failure": "ENOENT: no such file or directory, open mcp.json",
        "mcp-request-failure": "MCP transport error: connection refused",
        "mcp-colon-request-failure": "MCP: connection closed",
        "mcp-failed-request": "MCP request failed",
        "mcp-multiline-request-failure": "MCP server gocd\\nError: connection refused"
      }[request.params.prompt[0]?.text];
      if (requestError) {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32603, message: requestError }
        }) + "\\n");
        break;
      }
      const reload = request.params.prompt[0]?.text === "/mcp reload";
      if (reload && process.env.TEST_MCP_RELOAD_ERROR === "true") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32603, message: "MCP reload failed" }
        }) + "\\n");
        break;
      }
      const reply = reload
        ? "MCP configuration reloaded and servers restarted."
        : request.params.prompt[0]?.text === "acp-only-reply" ? "OKOK"
        : "Done.";
      // Like the CLI, commands such as /mcp reload record and emit no native messages.
      const nativeEvents = nativeMessages && !reload
        ? emitNativePrompt(request, request.params.sessionId, reply)
        : null;
      if (request.params.prompt[0]?.text?.startsWith("edit-file:")) {
        const editedPath = request.params.prompt[0].text.slice("edit-file:".length);
        update(request.params.sessionId, {
          sessionUpdate: "tool_call", toolCallId: "edit-tool", title: "Edit file",
          kind: "edit", status: "in_progress", locations: [{ path: editedPath }]
        });
        update(request.params.sessionId, {
          sessionUpdate: "tool_call_update", toolCallId: "edit-tool", status: "completed"
        });
      }
      if (request.params.prompt[0]?.text === "token-reasoning") {
        update(request.params.sessionId, {
          sessionUpdate: "tool_call", toolCallId: "early-tool", title: "Early tool", status: "in_progress"
        });
        for (let index = 0; index < 1_500; index += 1) {
          update(request.params.sessionId, {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "t" + index + " " }
          });
        }
      } else if (request.params.prompt[0]?.text === "evicted-thinking") {
        update(request.params.sessionId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "First preserved reasoning. " }
        });
        update(request.params.sessionId, {
          sessionUpdate: "tool_call", toolCallId: "eviction-tool",
          title: "Large tool result", status: "completed",
          content: { type: "text", text: "x".repeat(600_000) }
        });
        update(request.params.sessionId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Last reasoning fragment." }
        });
      } else if (request.params.prompt[0]?.text === "stream-progress") {
        const thought = (text) => {
          if (streamThoughts) {
            update(request.params.sessionId, {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text }
            });
          }
        };
        thought("Live reasoning: checking ");
        thought("the request.");
        update(request.params.sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "live-history-inspection",
          title: "Inspect live history",
          kind: "read",
          status: "in_progress"
        });
        setTimeout(() => {
          update(request.params.sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "live-history-inspection",
            title: "Inspect live history",
            status: "completed",
            content: [{
              type: "content",
              content: { type: "text", text: "Inspection complete" }
            }]
          });
          // An empty reply between tool rounds must not split continuous reasoning.
          update(request.params.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "" }
          });
          thought("Second round reasoning.");
        }, 500);
      } else if (request.params.prompt[0]?.text === "interleaved-rounds" ||
          request.params.prompt[0]?.text === "crossed-tool-update" ||
          request.params.prompt[0]?.text === "streaming-crossed-tool-update") {
        const crossedToolUpdate = request.params.prompt[0].text !== "interleaved-rounds";
        const streamingIntermediate = request.params.prompt[0].text === "streaming-crossed-tool-update";
        let secondRoundStarted = false;
        const thought = (text) => {
          if (streamThoughts) {
            update(request.params.sessionId, {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text }
            });
          }
        };
        const tool = (toolCallId, title, status) => update(request.params.sessionId, {
          sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
          toolCallId,
          title,
          kind: "read",
          status
        });
        thought("Round one: ");
        thought("inspect the code.");
        tool("round-one-tool", "Inspect code", "in_progress");
        const startSecondRound = () => {
          if (fs.existsSync(path.join(process.cwd(), "hold-tool-round"))) {
            setTimeout(startSecondRound, 20);
            return;
          }
          secondRoundStarted = true;
          if (!crossedToolUpdate) {
            tool("round-one-tool", "Inspect code", "completed");
          }
          if (nativeMessages) {
            if (streamingIntermediate) {
              emitNativeEvent(request.params.sessionId, createNativeEvent(
                "assistant.message_start", "intermediate-assistant", {}, 120
              ));
              for (const [index, character] of [..."Intermediate update."].entries()) {
                emitNativeEvent(request.params.sessionId, createNativeEvent(
                  "assistant.message_delta", "intermediate-assistant", { deltaContent: character }, 125 + index
                ));
              }
            }
            emitNativeEvent(request.params.sessionId, createNativeEvent(
              "assistant.message",
              "intermediate-assistant",
              {
                content: "Intermediate update.",
                reasoningText: "Round one: inspect the code.",
                toolRequests: [{ toolCallId: "round-two-tool", name: "Run tests" }]
              },
              150
            ), true);
          }
          update(request.params.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Intermediate update." }
          });
          thought("Round two: run the tests.");
          if (crossedToolUpdate) {
            tool("round-one-tool", "Inspect code", "completed");
          }
          tool("round-two-tool", "Run tests", "in_progress");
        };
        setTimeout(startSecondRound, 300);
        const completeSecondTool = () => {
          if (!secondRoundStarted || fs.existsSync(path.join(process.cwd(), "hold-tool-round")) ||
              fs.existsSync(path.join(process.cwd(), "hold-tool-completion"))) {
            setTimeout(completeSecondTool, 20);
            return;
          }
          tool("round-two-tool", "Run tests", "completed");
        };
        setTimeout(completeSecondTool, 700);
      }
      const delay = reload
        ? Number(process.env.TEST_MCP_RELOAD_DELAY_MS ?? 200)
        : Number(process.env.TEST_PROMPT_DELAY_MS ?? 20);
      const finishPrompt = () => {
        if (fs.existsSync(path.join(process.cwd(), "hold-prompt-completion"))) {
          const deferred = setTimeout(finishPrompt, 20);
          const pending = pendingNativePrompts.get(request.params.sessionId);
          if (pending) pending.timer = deferred;
          return;
        }
        pendingNativePrompts.delete(request.params.sessionId);
        const emitAicUsage = (totalNanoAiu) => emitNativeEvent(request.params.sessionId, {
          id: require("node:crypto").randomUUID(),
          parentId: null,
          type: "assistant.usage",
          timestamp: new Date().toISOString(),
          data: { copilotUsage: { totalNanoAiu } }
        });
        for (let index = 0; index < Number(process.env.TEST_AIC_USAGE_EVENTS ?? 0); index++) {
          emitAicUsage(1_000_000_000);
        }
        if (process.env.TEST_AIC_NOOP_USAGE_EVENT === "true") {
          emitAicUsage(0);
        }
        if (nativeEvents && request.params.prompt[0]?.text !== "acp-only-reply") {
          emitNativeEvent(request.params.sessionId, nativeEvents.delta);
          if (request.params.prompt[0]?.text === "recover-missing-reply") {
            const sessionId = request.params.sessionId;
            const toolCallId = "recovered-tool";
            const final = {
              ...nativeEvents.final,
              data: { ...nativeEvents.final.data, toolRequests: [{ toolCallId, name: "Run tests" }] }
            };
            emitNativeEvent(sessionId, { ...final, data: { ...final.data, messageId: undefined } }, false, true);
            update(sessionId, { sessionUpdate: "tool_call", toolCallId, title: "Run tests", status: "in_progress" });
            const saveReply = () => {
              if (fs.existsSync(path.join(process.cwd(), "hold-tool-round"))) {
                setTimeout(saveReply, 20);
                return;
              }
              persistNativeEvent(sessionId, final);
              const finishTool = () => {
                if (fs.existsSync(path.join(process.cwd(), "hold-tool-completion"))) {
                  setTimeout(finishTool, 20);
                  return;
                }
                persistNativeEvent(sessionId, createNativeEvent("tool.execution_complete", undefined, { toolCallId }, 400));
                update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
              };
              finishTool();
            };
            saveReply();
          } else {
            // A repeated final event must stay idempotent.
            emitNativeEvent(request.params.sessionId, nativeEvents.final, true, true);
          }
        }
        for (const text of request.params.prompt[0]?.text === "acp-only-reply" ? ["OK", "OK"] : [reply]) {
          update(request.params.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text }
          });
        }
        const respondWhenReady = () => {
          if (fs.existsSync(path.join(process.cwd(), "hold-prompt-response"))) {
            setTimeout(respondWhenReady, 20);
            return;
          }
          respond({ stopReason: "end_turn" });
        };
        respondWhenReady();
      };
      const timer = setTimeout(finishPrompt, delay);
      if (nativeEvents) {
        pendingNativePrompts.set(request.params.sessionId, {
          timer,
          requestId: request.id,
          assistantMessageId: nativeEvents.assistantMessageId
        });
      }
      if (process.env.TEST_EARLY_USAGE_CHECKPOINT_NANO !== undefined) {
        emitNativeEvent(request.params.sessionId, {
          type: "session.usage_checkpoint",
          data: { totalNanoAiu: Number(process.env.TEST_EARLY_USAGE_CHECKPOINT_NANO) }
        });
      }
      if (profiles) {
        const session = sessions.get(request.params.sessionId);
        session.messages.push(request.params.prompt[0].text);
        fs.writeFileSync(sessionFile(session.sessionId), JSON.stringify(session));
        update(session.sessionId, {
          sessionUpdate: "usage_update", used: Number(process.env.TEST_CONTEXT_TOKENS_USED ?? 100),
          size: session.context === "long_context"
            ? (session.model === "claude-opus-5.5" ? 968000 : 872000)
            : (session.model === "claude-opus-5.5" ? 200000 : 272000)
        });
      }
      break;
    }
    case "session/set_config_option": {
      const session = sessions.get(request.params.sessionId);
      if (request.params.configId === "model") {
        session.model = request.params.value;
        session.context = "default";
        if (!reasoningEfforts(session.model).includes(session.reasoningEffort)) {
          session.reasoningEffort = session.model === neonModel ? "medium" : "max";
        }
      } else if (request.params.configId === "agent") {
        session.agent = request.params.value;
        update(session.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
      } else {
        session.reasoningEffort = request.params.value;
      }
      respond({ configOptions: configOptions(session) });
      break;
    }
    case "session/close":
      sessions.delete(request.params.sessionId);
      respond({});
      break;
    case "session/cancel":
      if (nativeMessages) {
        const pendingPrompt = pendingNativePrompts.get(request.params.sessionId);
        if (pendingPrompt) {
          clearTimeout(pendingPrompt.timer);
          pendingNativePrompts.delete(request.params.sessionId);
          emitNativeEvent(
            request.params.sessionId,
            createNativeEvent(
              "assistant.message_delta",
              pendingPrompt.assistantMessageId,
              { deltaContent: "Partial response before cancellation." },
              200
            )
          );
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: pendingPrompt.requestId,
            result: { stopReason: "cancelled" }
          }) + "\\n");
        }
      }
      break;
    case "session/list":
      if (profiles) {
        respond({ sessions: fs.readdirSync(process.cwd())
          .filter((name) => name.startsWith("profile-session-") && name.endsWith(".json"))
          .map((name) => {
            const session = JSON.parse(fs.readFileSync(path.join(process.cwd(), name), "utf8"));
            return { sessionId: session.sessionId, cwd: session.cwd ?? process.cwd(), title: "Profile conversation" };
          })
          .filter((session) => !fs.existsSync(path.join(process.cwd(), "unlisted-" + session.sessionId))) });
        break;
      }
      if (nativeMessages) {
        let history = {};
        try {
          history = JSON.parse(fs.readFileSync(nativeHistoryPath, "utf8"));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        respond({ sessions: Object.entries(history).map(([sessionId, events]) => ({
          sessionId, cwd: process.cwd(), title: "Unavailable tools",
          updatedAt: events.findLast((event) => event.type === "session.resume")?.timestamp
        })) });
        break;
      }
      respond({ sessions: [{
        sessionId: "session-1",
        cwd: process.cwd(),
        title: "Unavailable tools"
      }] });
      break;
    default:
      respond({});
  }
});
`;

// Stands in for cpw. `stop` and `restart` end the server the way launchctl bootout does, by signalling its parent.
const fakeCpw = (statusLine: string, restart: string) => `#!/bin/sh
printf '%s\\n' "$1" >> "$(dirname "$0")/cpw-calls.log"
case "$1" in
  status) echo "${statusLine}" ;;
  stop) kill -TERM "$PPID" ;;
  restart)
    kill -TERM "$PPID"
    ${restart}
    ;;
esac
`;

const fakeGitHubCli = `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(
  process.env.TEST_GH_LOG,
  JSON.stringify(process.argv.slice(2)) + "\\n"
);
if (process.env.TEST_GH_MODE === "success") {
  process.stdout.write(JSON.stringify({ used: 12.06, total: 300, resetDate: "2027-01-01T00:00:00.000Z" }) + "\\n");
} else {
  process.stderr.write("gh auth login required\\n");
  process.exitCode = 1;
}
`;

const fakeCopilotSdk = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const modelEfforts = {
  "gpt-6-luna": { supportedReasoningEfforts: ["low", "medium", "max"], defaultReasoningEffort: "medium" },
  "claude-opus-5.5": { supportedReasoningEfforts: ["low", "medium", "max"], defaultReasoningEffort: "medium" },
  "claude-sonnet-5.5": { supportedReasoningEfforts: ["low", "medium", "max"], defaultReasoningEffort: "medium" },
  "gemini-4-neon": { supportedReasoningEfforts: ["low", "medium", "high", "xhigh"], defaultReasoningEffort: "medium" }
};

export const RuntimeConnection = {
  forSpawnedStdio(options) {
    return { kind: "spawned-stdio", ...options };
  }
};

export class CopilotClient {
  constructor(options) {
    if (options?.mode !== "coding-agent") {
      throw new Error("mode is required and must be 'coding-agent' or 'empty'");
    }
    if ("connection" in options || "workingDirectory" in options) {
      throw new Error("Configure workingDirectory on RuntimeConnection.forSpawnedStdio");
    }
    this.options = options;
    const workingDirectory = options.runtime.workingDirectory;
    writeFileSync(
      path.join(workingDirectory, "native-sdk-connection.json"),
      JSON.stringify({
        path: options.runtime.path,
        args: options.runtime.args,
        workingDirectory
      })
    );
    this.rpc = {
      models: {
        list: async () => ({
          models: Object.entries(modelEfforts).map(([id, efforts]) => ({ id, name: id, capabilities: {}, ...efforts }))
        })
      },
      sessions: {
        readPersistedEvents: async ({ sessionId, cursor, max, direction }) => {
          const requestPath = path.join(workingDirectory, "native-history-requests.jsonl");
          appendFileSync(requestPath, JSON.stringify({ sessionId, cursor, ...(direction ? { direction, max } : {}) }) + "\\n");
          if (process.env.TEST_HISTORY_UNSUPPORTED === "true") {
            const error = new Error("Method not found: sessions.readPersistedEvents");
            error.code = -32601;
            throw error;
          }
          let historyReadFailed = process.env.TEST_HISTORY_READ_ERROR === "true";
          try {
            readFileSync(path.join(workingDirectory, "native-history-failure.flag"), "utf8");
            historyReadFailed = true;
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          if (sessionId === "session-1" && historyReadFailed) {
            throw new Error("Persisted event journal is unavailable for session session-1");
          }
          const historyPath = path.join(workingDirectory, "native-history.json");
          let history = {};
          try {
            history = JSON.parse(readFileSync(historyPath, "utf8"));
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          const events = (history[sessionId] ?? []).filter((event) => !event.data?.testNativeHidden);
          const backwards = direction === "backward";
          const offset = cursor === undefined
            ? (backwards ? events.length : 0)
            : Number(cursor);
          if (cursor !== undefined && process.env.TEST_HISTORY_CURSOR_EXPIRED === "true") {
            return { events: [], cursor: "", cursorStatus: "expired", hasMore: false };
          }
          const pageSize = Math.min(max ?? 200, Number(process.env.TEST_HISTORY_PAGE_SIZE ?? 200));
          const pageEvents = backwards
            ? events.slice(Math.max(0, offset - pageSize), offset)
            : events.slice(offset, offset + pageSize);
          const nextOffset = backwards ? offset - pageEvents.length : offset + pageEvents.length;
          const hasMore = backwards ? nextOffset > 0 : nextOffset < events.length;
          if (sessionId === "session-1" && process.env.TEST_HISTORY_READ_DELAY_MS) {
            await new Promise((resolve) => setTimeout(
              resolve,
              Number(process.env.TEST_HISTORY_READ_DELAY_MS)
            ));
          }
          return {
            events: pageEvents,
            cursor: hasMore ? String(nextOffset) : "",
            cursorStatus: "ok",
            hasMore
          };
        },
        ...(process.env.TEST_FORK_UNSUPPORTED === "true" ? {} : {
          fork: async ({ sessionId, toEventId, name }) => {
            appendFileSync(
              path.join(workingDirectory, "native-sdk-forks.jsonl"),
              JSON.stringify({ sessionId, toEventId, name }) + "\\n"
            );
            if (process.env.TEST_HISTORY_FORK_DELAY_MS) {
              await new Promise((resolve) => setTimeout(resolve, Number(process.env.TEST_HISTORY_FORK_DELAY_MS)));
            }
            const historyPath = path.join(workingDirectory, "native-history.json");
            let history = {};
            try {
              history = JSON.parse(readFileSync(historyPath, "utf8"));
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
            const events = history[sessionId] ?? [];
            const end = toEventId === undefined
              ? events.length
              : events.findIndex((event) => event.id === toEventId);
            if (end < 0) {
              throw new Error("Event " + toEventId + " is not in conversation " + sessionId);
            }
            const branchId = "session-branch-" + (Object.keys(history).length + 1);
            // Like the CLI, the branch records a fork marker after the copied history.
            history[branchId] = [
              ...events.slice(0, end),
              {
                id: branchId + "-fork-info",
                type: "session.info",
                timestamp: new Date().toISOString(),
                parentId: null,
                data: { infoType: "fork", message: 'Forked from "' + (name ?? "") + '"' }
              }
            ];
            writeFileSync(historyPath, JSON.stringify(history));
            return { sessionId: branchId, ...(name === undefined ? {} : { name }) };
          }
        })
      }
    };
  }

  async start() {}
  async deleteSession(sessionId) {
    appendFileSync(
      path.join(this.options.runtime.workingDirectory, "native-sdk-deletions.jsonl"),
      JSON.stringify({ sessionId }) + "\\n"
    );
  }
  async stop() {}
}
`;

async function unusedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const address = probe.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not allocate a local test port");
  }
  await new Promise<void>((resolve, reject) => {
    probe.close((error) => error ? reject(error) : resolve());
  });
  return address.port;
}

async function waitForHomePage(
  baseUrl: string,
  child: ReturnType<typeof spawn>,
  getOutput: () => string
): Promise<Response> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Copilot Web exited before starting:\n${getOutput()}`);
    }
    try {
      const response = await fetch(baseUrl);
      if (response.ok) {
        return response;
      }
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`Copilot Web did not start:\n${getOutput()}`);
}

const resourceCleanups = new WeakMap<TestContext, Array<() => Promise<void>>>();

function registerResourceCleanup(t: TestContext, cleanup: () => Promise<void>) {
  let cleanups = resourceCleanups.get(t);
  if (!cleanups) {
    const stack: Array<() => Promise<void>> = [];
    cleanups = stack;
    resourceCleanups.set(t, cleanups);
    t.after(async () => {
      const errors: unknown[] = [];
      // Release dependent resources (the browser) before their server.
      for (const dispose of [...stack].reverse()) {
        try {
          await dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, "Test resource cleanup failed");
      }
    });
  }
  cleanups.push(cleanup);
}

async function startTestServer(t: TestContext, options: {
  advertiseMcp?: boolean;
  failReload?: boolean;
  existingSession?: boolean;
  commandDelayMs?: number;
  creationDelayMs?: number;
  missingCommandMetadata?: boolean;
  loadDelayMs?: number;
  loadResumeNotifications?: boolean;
  failRecoveryLoads?: boolean;
  profileSessions?: boolean;
  forkUnsupported?: boolean;
  agentOptions?: boolean;
  // Starts a restarted server on an earlier server's directory, keeping its home and projects.
  reuseDirectory?: string;
  promptDelayMs?: number;
  reloadDelayMs?: number;
  historyText?: string;
  context?: "default" | "long_context";
  contextTokensUsed?: number;
  allowAll?: boolean;
  webUser?: string;
  googleCredentials?: boolean;
  nativeSessionDelete?: boolean;
  quotaCommand?: "success" | "failure" | "missing";
  cpwCommand?: "running" | "not-running" | "missing" | "restarts";
  aicUsageEvents?: number;
  aicNoopUsageEvent?: boolean;
  earlyUsageCheckpointNano?: number;
  sessionActivity?: Record<string, string>;
  nativeMessages?: boolean;
  nativeReplay?: boolean;
  nativeHistory?: {
    events?: JsonObject[];
    pageSize?: number;
    readDelayMs?: number;
    forkDelayMs?: number;
    readError?: boolean;
    cursorExpired?: boolean;
    unsupported?: boolean;
    timestamp?: string;
  };
  terminalMaximum?: number;
} = {}) {
  const directory = options.reuseDirectory ?? await mkdtemp(path.join(tmpdir(), "copilot-web-server-reconnect-test-"));
  const home = path.join(directory, "home");
  const projects = path.join(directory, "projects");
  const copilotHome = path.join(home, ".copilot");
  const copilotSdk = path.join(directory, "copilot-sdk");
  const fakeCommand = path.join(directory, "copilot-fake");
  const fakeGitHubCommand = path.join(directory, "gh-fake");
  const fakeCpwCommand = path.join(directory, "cpw-fake");
  const githubCliLogPath = path.join(projects, "gh-requests.log");
  const port = await unusedPort();
  await mkdir(home, { recursive: true });
  await mkdir(projects, { recursive: true });
  if (options.agentOptions) {
    await writeTestAgent(projects, "reviewer");
  }
  await mkdir(copilotHome, { recursive: true });
  if (options.sessionActivity) {
    await mkdir(path.join(home, ".copilot-web"));
    await writeFile(path.join(home, ".copilot-web", "session-activity.json"),
      JSON.stringify(options.sessionActivity));
  }
  await writeFile(fakeCommand, fakeCopilot);
  await chmod(fakeCommand, 0o700);
  await writeFile(fakeGitHubCommand, fakeGitHubCli);
  await chmod(fakeGitHubCommand, 0o700);
  await writeFile(fakeCpwCommand, fakeCpw(
    options.cpwCommand === "not-running" ? "copilot-web is not running" : "copilot-web is running on 127.0.0.1:8765",
    options.cpwCommand === "restarts"
      ? `(sleep 2; exec "${process.execPath}" "${fileURLToPath(new URL("./server.js", import.meta.url))}") >/dev/null 2>&1 &
    echo $! > "$(dirname "$0")/restarted.pid"`
      : ""
  ));
  await chmod(fakeCpwCommand, 0o700);
  await mkdir(copilotSdk, { recursive: true });
  await writeFile(path.join(copilotSdk, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(path.join(copilotSdk, "index.js"), fakeCopilotSdk);
  if (options.nativeHistory) {
    await writeFile(
      path.join(projects, "native-history.json"),
      JSON.stringify({ "session-1": options.nativeHistory.events ?? [] })
    );
  }

  const googleCredentialsPath = path.join(directory, "google-tts-service-account.json");
  if (options.googleCredentials) {
    await writeFile(googleCredentialsPath, JSON.stringify({
      type: "service_account",
      project_id: "copilot-web-test",
      client_email: "copilot-web-tts@example.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----\n"
    }), { mode: 0o600 });
  }

  const serverEntry = fileURLToPath(new URL("./server.js", import.meta.url));
  const child = spawn(process.execPath, [serverEntry], {
    cwd: directory,
    env: {
      ...process.env,
      HOME: home,
      COPILOT_HOME: copilotHome,
      COPILOT_PROJECTS_DIR: projects,
      COPILOT_BIN: fakeCommand,
      GH_BIN: options.quotaCommand === "missing"
        ? path.join(directory, "gh-not-installed")
        : fakeGitHubCommand,
      CPW_BIN: options.cpwCommand === "missing"
        ? path.join(directory, "cpw-not-installed")
        : fakeCpwCommand,
      COPILOT_ALLOW_ALL: String(options.allowAll ?? false),
      COPILOT_WEB_USER: options.webUser ?? "",
      COPILOT_WEB_GOOGLE_TTS_CREDENTIALS: options.googleCredentials ? googleCredentialsPath : "",
      COPILOT_SDK_PATH: path.join(copilotSdk, "index.js"),
      COPILOT_NATIVE_SESSION_DELETE: String(options.nativeSessionDelete ?? false),
      TEST_MCP_COMMAND: String(options.advertiseMcp ?? true),
      TEST_MCP_RELOAD_ERROR: String(options.failReload ?? false),
      TEST_COMMAND_DELAY_MS: String(options.commandDelayMs ?? 0),
      TEST_CREATION_DELAY_MS: String(options.creationDelayMs ?? 0),
      TEST_COMMAND_METADATA: options.missingCommandMetadata ? "missing" : "available",
      TEST_LOAD_DELAY_MS: String(options.loadDelayMs ?? 0),
      TEST_LOAD_RESUME_NOTIFICATIONS: String(options.loadResumeNotifications ?? false),
      TEST_FAIL_RECOVERY_LOADS: String(options.failRecoveryLoads ?? false),
      TEST_PROFILE_SESSIONS: String(options.profileSessions ?? false),
      TEST_CONTEXT_TOKENS_USED: options.contextTokensUsed?.toString(),
      TEST_NATIVE_MESSAGES: String(options.nativeMessages ?? false),
      TEST_EXISTING_SESSION: String(options.existingSession ?? false),
      TEST_NATIVE_REPLAY: String(options.nativeReplay ?? false),
      TEST_NATIVE_TIMESTAMP: options.nativeHistory?.timestamp ?? "2026-10-14T10:00:00.000Z",
      TEST_HISTORY_PAGE_SIZE: String(options.nativeHistory?.pageSize ?? 200),
      TEST_GH_LOG: githubCliLogPath,
      TEST_GH_MODE: options.quotaCommand === "success" ? "success" : "failure",
      TEST_AIC_USAGE_EVENTS: String(options.aicUsageEvents ?? 0),
      TEST_AIC_NOOP_USAGE_EVENT: String(options.aicNoopUsageEvent ?? false),
      TEST_EARLY_USAGE_CHECKPOINT_NANO: options.earlyUsageCheckpointNano?.toString(),
      TEST_HISTORY_READ_DELAY_MS: String(options.nativeHistory?.readDelayMs ?? 0),
      TEST_HISTORY_FORK_DELAY_MS: options.nativeHistory?.forkDelayMs?.toString(),
      TEST_HISTORY_READ_ERROR: String(options.nativeHistory?.readError ?? false),
      TEST_HISTORY_CURSOR_EXPIRED: String(options.nativeHistory?.cursorExpired ?? false),
      TEST_HISTORY_UNSUPPORTED: String(options.nativeHistory?.unsupported ?? !options.nativeHistory),
      TEST_FORK_UNSUPPORTED: String(options.forkUnsupported ?? false),
      TEST_PROMPT_DELAY_MS: String(options.promptDelayMs ?? 20),
      TEST_MCP_RELOAD_DELAY_MS: String(options.reloadDelayMs ?? 200),
      SHELL: "/bin/sh",
      ...(options.terminalMaximum ? { COPILOT_WEB_TERMINAL_MAX: String(options.terminalMaximum) } : {}),
      ...(options.historyText ? { TEST_HISTORY_TEXT: options.historyText } : {}),
      PORT: String(port)
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    output += chunk;
  });

  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      child.kill("SIGTERM");
      await closed;
    }
  };
  registerResourceCleanup(t, async () => {
    await stop();
    await rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const homeResponse = await waitForHomePage(baseUrl, child, () => output);
  const cookie = homeResponse.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const headers = { Cookie: cookie, "Content-Type": "application/json" };
  const createSession = async (): Promise<string> => {
    const createResponse = await fetch(`${baseUrl}/api/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        context: options.context ?? "default",
        ...(options.profileSessions ? {
          configOverrides: { model: "gpt-6-luna", reasoning_effort: "low" }
        } : {})
      })
    });
    assert.equal(createResponse.status, 201);
    const created: unknown = await createResponse.json();
    assert.ok(isRecord(created) && isRecord(created.session));
    assert.equal(typeof created.session.sessionId, "string");
    const sessionId = String(created.session.sessionId);
    if (!options.profileSessions) {
      assert.equal(sessionId, "session-1");
    }
    return sessionId;
  };
  const sessionId = options.existingSession ? "session-1" : await createSession();

  return {
    baseUrl,
    headers,
    directory,
    projectsDirectory: projects,
    stop,
    exited: new Promise<void>((resolve) => child.once("exit", () => resolve())),
    sessionId,
    createSession,
    session: (id: string) => readFile(path.join(projects, `profile-session-${id}.json`), "utf8")
      .then((content) => JSON.parse(content) as unknown),
    sessionListed: async (id: string, listed: boolean) => {
      const marker = path.join(projects, `unlisted-${id}`);
      if (listed) {
        await rm(marker, { force: true });
      } else {
        await writeFile(marker, "");
      }
    },
    pausePromptCompletion: async (paused: boolean) => {
      const marker = path.join(projects, "hold-prompt-completion");
      if (paused) {
        await writeFile(marker, "");
      } else {
        await rm(marker, { force: true });
      }
    },
    pauseToolRound: async (paused: boolean) => {
      const marker = path.join(projects, "hold-tool-round");
      if (paused) {
        await writeFile(marker, "");
      } else {
        await rm(marker, { force: true });
      }
    },
    pauseToolCompletion: async (paused: boolean) => {
      const marker = path.join(projects, "hold-tool-completion");
      if (paused) {
        await writeFile(marker, "");
      } else {
        await rm(marker, { force: true });
      }
    },
    pausePromptResponse: async (paused: boolean) => {
      const marker = path.join(projects, "hold-prompt-response");
      if (paused) {
        await writeFile(marker, "");
      } else {
        await rm(marker, { force: true });
      }
    },
    copilotSettings: (settings: JsonObject) => writeFile(
      path.join(copilotHome, "settings.json"),
      JSON.stringify(settings)
    ),
    attachmentsDirectory: path.join(home, ".copilot-web", "attachments"),
    metadata: (name: string) => readFile(path.join(home, ".copilot-web", name), "utf8")
      .then((content) => JSON.parse(content) as unknown),
    nativeHistory: () => readFile(path.join(projects, "native-history.json"), "utf8")
      .then((content) => JSON.parse(content) as unknown),
    historyReads: () => readFile(path.join(projects, "native-history-requests.jsonl"), "utf8")
      .then((content) => content.trim().split("\n").map((line) => JSON.parse(line) as unknown))
      .catch((error: unknown) => {
        if (isRecord(error) && error.code === "ENOENT") return [];
        throw error;
      }),
    historyReadFailure: async (enabled: boolean) => {
      const failurePath = path.join(projects, "native-history-failure.flag");
      if (enabled) {
        await writeFile(failurePath, "unavailable");
      } else {
        await rm(failurePath, { force: true });
      }
    },
    sdkConnection: () => readFile(path.join(projects, "native-sdk-connection.json"), "utf8")
      .then((content) => JSON.parse(content) as unknown),
    sdkDeletions: () => readFile(path.join(projects, "native-sdk-deletions.jsonl"), "utf8")
      .then((content) => content.trim().split("\n").map((line) => JSON.parse(line) as unknown))
      .catch((error: unknown) => {
        if (isRecord(error) && error.code === "ENOENT") return [];
        throw error;
      }),
    removeSdk: () => rm(path.join(copilotSdk, "index.js"), { force: true }),
    async nativeCliRequests(): Promise<string[][]> {
      try {
        const log = await readFile(
          path.join(projects, "copilot-native-cli-requests.log"),
          "utf8"
        );
        return log.trim().split("\n").filter(Boolean).map((line) => {
          const request: unknown = JSON.parse(line);
          assert.ok(Array.isArray(request));
          return request.map((argument: unknown) => {
            assert.equal(typeof argument, "string");
            return String(argument);
          });
        });
      } catch (error) {
        if (isRecord(error) && error.code === "ENOENT") return [];
        throw error;
      }
    },
    async requests(): Promise<JsonObject[]> {
      const log = await readFile(path.join(projects, "copilot-requests.log"), "utf8");
      return log.trim().split("\n").map((line) => {
        const request: unknown = JSON.parse(line);
        assert.ok(isRecord(request));
        return request;
      });
    },
    async waitForPrompt(text: string): Promise<void> {
      const deadline = Date.now() + 5_000;
      while (!(await this.requests()).some((request) => request.text === text)) {
        assert.ok(Date.now() < deadline, `Prompt did not start: ${text}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    starts: () => readFile(path.join(projects, "copilot-start-count.txt"), "utf8"),
    async githubCliRequests(): Promise<string[][]> {
      try {
        const log = await readFile(githubCliLogPath, "utf8");
        return log.trim().split("\n").filter(Boolean).map((line) => {
          const request: unknown = JSON.parse(line);
          assert.ok(Array.isArray(request));
          return request.map((argument: unknown) => {
            assert.equal(typeof argument, "string");
            return String(argument);
          });
        });
      } catch (error) {
        if (isRecord(error) && error.code === "ENOENT") return [];
        throw error;
      }
    },
    post: (subroute: string, body: JsonObject, id = sessionId) => fetch(
      `${baseUrl}/api/sessions/${id}/${subroute}`,
      { method: "POST", headers, body: JSON.stringify(body) }
    )
  };
}

const gitAvailable = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function testGit(repo: string, ...args: string[]): void {
  execFileSync("git", [
    "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main",
    "-c", "commit.gpgsign=false", ...args
  ], { cwd: repo, stdio: "ignore" });
}

async function createTestRepository(repo: string, files: Record<string, string>): Promise<string> {
  await mkdir(repo, { recursive: true });
  testGit(repo, "init", "-q");
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
    await writeFile(path.join(repo, name), content);
  }
  testGit(repo, "add", ".");
  testGit(repo, "commit", "-qm", "initial");
  return realpath(repo);
}

async function writeTestAgent(directory: string, name: string, frontmatter = ""): Promise<void> {
  const agents = path.join(directory, ".github", "agents");
  await mkdir(agents, { recursive: true });
  await writeFile(path.join(agents, `${name}.agent.md`), `---\nname: ${name}\n${frontmatter}---\n`);
}

test("changes endpoints list staged and unstaged files, serve section diffs, and stage or unstage files", {
  skip: gitAvailable ? false : "git is not on PATH"
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const directory = path.dirname(server.projectsDirectory);
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), {
    "src/a.txt": "one\ntwo\n",
    "b.txt": "unchanged\n",
    "partial.txt": "base\n",
    "staged.txt": "before\n"
  });
  await writeFile(path.join(repo, "src", "a.txt"), "one\nTWO\nthree\n");
  await writeFile(path.join(repo, "c.txt"), "new\n");
  await writeFile(path.join(repo, "partial.txt"), "base\nstaged\n");
  await writeFile(path.join(repo, "staged.txt"), "after\n");
  testGit(repo, "add", "partial.txt", "staged.txt");
  await writeFile(path.join(repo, "partial.txt"), "base\nstaged\nunstaged\n");
  const outsideRepo = await createTestRepository(path.join(directory, "outside-repo"), { "x.txt": "x\n" });

  const get = (url: string, headers: Record<string, string> = server.headers) => fetch(`${server.baseUrl}${url}`, { headers });
  const post = (body: unknown, headers: Record<string, string> = server.headers) => fetch(`${server.baseUrl}/api/git/stage`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const repoQuery = `repo=${encodeURIComponent(repo)}`;
  const sectionKeys = (status: unknown): string[] => {
    assert.ok(isRecord(status) && Array.isArray(status.files));
    return status.files.filter(isRecord).map((file) => `${String(file.section)}:${String(file.path)}`).sort();
  };
  const expectedKeys = [
    "staged:partial.txt", "staged:staged.txt", "unstaged:c.txt", "unstaged:partial.txt", "unstaged:src/a.txt"
  ];

  const statusResponse = await get(`/api/git/status?${repoQuery}`);
  assert.equal(statusResponse.status, 200);
  const status: unknown = await statusResponse.json();
  assert.ok(isRecord(status));
  assert.equal(status.branch, "main");
  assert.deepEqual(sectionKeys(status), expectedKeys);
  assert.deepEqual(status.totals, { files: 4, additions: 6, deletions: 2 });
  const byKey = new Map((status.files as unknown[]).filter(isRecord).map((file) => [`${file.section}:${file.path}`, file]));
  assert.deepEqual([byKey.get("unstaged:src/a.txt")?.additions, byKey.get("unstaged:src/a.txt")?.deletions], [2, 1]);
  assert.equal(byKey.get("staged:staged.txt")?.status, "modified");
  assert.equal(byKey.get("unstaged:c.txt")?.status, "untracked");

  const diffOf = async (query: string) => {
    const response = await get(`/api/git/diff?${repoQuery}&${query}`);
    return { status: response.status, body: await response.json() as JsonObject };
  };
  const stagedDiff = await diffOf("path=partial.txt&section=staged");
  assert.equal(stagedDiff.status, 200);
  assert.equal(stagedDiff.body.section, "staged");
  assert.match(String(stagedDiff.body.diff), /^\+staged$/m);
  assert.doesNotMatch(String(stagedDiff.body.diff), /^\+unstaged$/m);
  const unstagedDiff = await diffOf(`path=${encodeURIComponent("src/a.txt")}&section=unstaged`);
  assert.equal(unstagedDiff.status, 200);
  assert.equal(unstagedDiff.body.status, "modified");
  assert.match(String(unstagedDiff.body.diff), /^\+TWO$/m);
  assert.equal((await diffOf("path=c.txt&section=unstaged&context=full")).status, 200);
  const unchanged = await diffOf("path=b.txt&section=unstaged");
  assert.equal(unchanged.status, 404);
  assert.equal(unchanged.body.code, "file_not_changed");
  assert.equal((await diffOf("path=src/a.txt&section=staged")).body.code, "file_not_changed");
  assert.equal((await diffOf("path=src/a.txt")).body.code, "invalid_section");
  assert.equal((await diffOf("path=src/a.txt&section=both")).body.code, "invalid_section");
  for (const invalidPath of ["../../etc/passwd", "/etc/passwd", ".git/config", ""]) {
    const response = await diffOf(`path=${encodeURIComponent(invalidPath)}&section=unstaged`);
    assert.equal(response.status, 400, invalidPath);
    assert.equal(response.body.code, "invalid_path");
  }
  assert.equal((await diffOf("path=c.txt&section=unstaged&context=lots")).status, 400);

  const stage = await post({ repo, path: "src/a.txt", action: "stage" });
  assert.equal(stage.status, 200);
  assert.ok(sectionKeys(await stage.json()).includes("staged:src/a.txt"));
  const stale = await post({ repo, path: "src/a.txt", action: "stage" });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as JsonObject).code, "file_not_changed");
  const unstage = await post({ repo, path: "src/a.txt", action: "unstage" });
  assert.equal(unstage.status, 200);
  assert.deepEqual(sectionKeys(await unstage.json()), expectedKeys);
  assert.equal((await post({ repo, path: "src/a.txt", action: "discard" })).status, 400);
  const invalidStageAll = await fetch(`${server.baseUrl}/api/git/stage-all`, {
    method: "POST",
    headers: { ...server.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ repo, paths: "src/a.txt" })
  });
  assert.equal(invalidStageAll.status, 400);
  assert.equal((await invalidStageAll.json() as JsonObject).code, "invalid_paths");
  assert.equal((await post({ repo, path: "../../etc/passwd", action: "stage" })).status, 400);
  assert.equal((await post({ path: "src/a.txt", action: "stage" })).status, 400);
  const outsideStage = await post({ repo: outsideRepo, path: "x.txt", action: "stage" });
  assert.equal(outsideStage.status, 403);
  assert.equal((await outsideStage.json() as JsonObject).code, "repository_not_allowed");
  assert.equal((await post({ repo, path: "src/a.txt", action: "stage" }, { ...server.headers, Origin: "http://evil.example" })).status, 401);
  assert.equal((await fetch(`${server.baseUrl}/api/git/stage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repo, path: "src/a.txt", action: "stage" })
  })).status, 401);
  assert.deepEqual(sectionKeys(await (await get(`/api/git/status?${repoQuery}`)).json()), expectedKeys);

  const subdirectory = await get(`/api/git/status?repo=${encodeURIComponent(path.join(repo, "src"))}`);
  assert.equal(subdirectory.status, 403);
  const outside = await get(`/api/git/status?repo=${encodeURIComponent(outsideRepo)}`);
  assert.equal(outside.status, 403);
  assert.equal((await outside.json() as JsonObject).code, "repository_not_allowed");
  assert.equal((await get("/api/git/status?repo=relative/path")).status, 400);
  assert.equal((await fetch(`${server.baseUrl}/api/git/status?${repoQuery}`)).status, 401);
  assert.equal((await get(`/api/git/status?${repoQuery}`, {
    ...server.headers, Origin: "http://evil.example"
  })).status, 401);
  assert.equal((await fetch(`${server.baseUrl}/api/sessions/session-1/repository`)).status, 401);

  const repositoriesResponse = await get("/api/git/repositories");
  assert.equal(repositoriesResponse.status, 200);
  assert.deepEqual(await repositoriesResponse.json(), { repositories: [{ root: repo, name: "app", relativePath: "app" }] });

  const methods = (await server.requests().catch(() => [])).map((request) => request.method);
  assert.ok(!methods.includes("session/load"), "the changes view must not load the conversation");
  assert.ok(!methods.includes("session/prompt"), "the changes view must not prompt the conversation");
});

test("changes reset endpoint discards unstaged edits, deletes new files, and refuses unchanged or foreign files", {
  skip: gitAvailable ? false : "git is not on PATH"
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const directory = path.dirname(server.projectsDirectory);
  const repo = await createTestRepository(path.join(server.projectsDirectory, "reset-app"), {
    "tracked.txt": "base\n",
    "keep.txt": "keep\n"
  });
  const outsideRepo = await createTestRepository(path.join(directory, "reset-outside"), { "x.txt": "x\n" });
  await writeFile(path.join(repo, "tracked.txt"), "changed\n");
  await writeFile(path.join(repo, "new.txt"), "new\n");
  const post = (body: unknown, headers: Record<string, string> = server.headers) => fetch(`${server.baseUrl}/api/git/reset`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const changedKeys = async (response: Response): Promise<string[]> => {
    const status: unknown = await response.json();
    assert.ok(isRecord(status) && Array.isArray(status.files));
    return status.files.filter(isRecord).map((file) => `${String(file.section)}:${String(file.path)}`);
  };

  const reset = await post({ repo, path: "tracked.txt" });
  assert.equal(reset.status, 200);
  assert.deepEqual(await changedKeys(reset), ["unstaged:new.txt"]);
  assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "base\n");

  const deleted = await post({ repo, path: "new.txt" });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await changedKeys(deleted), []);
  assert.equal(existsSync(path.join(repo, "new.txt")), false);

  const stale = await post({ repo, path: "tracked.txt" });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as JsonObject).code, "file_not_changed");
  assert.equal((await post({ repo, path: "keep.txt" })).status, 409);
  assert.equal((await post({ repo, path: "../../etc/passwd" })).status, 400);
  assert.equal((await post({ path: "tracked.txt" })).status, 400);
  const outside = await post({ repo: outsideRepo, path: "x.txt" });
  assert.equal(outside.status, 403);
  assert.equal((await outside.json() as JsonObject).code, "repository_not_allowed");
  assert.equal((await post({ repo, path: "keep.txt" }, { ...server.headers, Origin: "http://evil.example" })).status, 401);
  assert.equal((await fetch(`${server.baseUrl}/api/git/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repo, path: "tracked.txt" })
  })).status, 401);
  assert.equal(await readFile(path.join(repo, "keep.txt"), "utf8"), "keep\n");
});

test("session repository resolves the conversation's working-tree root once it is a repository", {
  skip: gitAvailable ? false : "git is not on PATH"
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repositoryUrl = `${server.baseUrl}/api/sessions/session-1/repository`;
  const readRepository = async () => (await fetch(repositoryUrl, { headers: server.headers })).json();

  // The fixture conversation runs in the projects directory, which is not a repository yet.
  assert.deepEqual(await readRepository(), { root: null, name: null, editedRoot: null, record: null });
  testGit(server.projectsDirectory, "init", "-q");
  const root = await realpath(server.projectsDirectory);
  assert.deepEqual(await readRepository(), { root, name: path.basename(root), editedRoot: null, record: null });
  const status = await fetch(`${server.baseUrl}/api/git/status?repo=${encodeURIComponent(root)}`, { headers: server.headers });
  assert.equal(status.status, 200);
  assert.equal((await status.json() as JsonObject).hasCommits, false);
  assert.equal((await fetch(repositoryUrl)).status, 401);
});

function fileEditHistory(toolCallId: string, filePath: string, success: boolean, toolName = "edit"): JsonObject[] {
  const timestamp = "2026-10-14T10:00:00.000Z";
  return [
    {
      id: `${toolCallId}-start`, type: "tool.execution_start", timestamp, parentId: null,
      data: { toolCallId, toolName, arguments: { path: filePath } }
    },
    {
      id: `${toolCallId}-complete`, type: "tool.execution_complete", timestamp, parentId: null,
      data: { toolCallId, success }
    }
  ];
}

test("session repository follows the newest successful edit inside a repository in the conversation history", {
  skip: gitAvailable ? false : "git is not on PATH"
}, async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "copilot-edits-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const edited = await createTestRepository(path.join(workspace, "edited"), { "a.txt": "a\n" });
  const other = await createTestRepository(path.join(workspace, "other"), { "b.txt": "b\n" });
  const scratchDirectory = path.join(workspace, "notes");
  await mkdir(scratchDirectory);
  const server = await startTestServer(t, {
    existingSession: true,
    nativeHistory: { events: [
      ...fileEditHistory("call-1", path.join(edited, "a.txt"), true),
      ...fileEditHistory("call-2", path.join(other, "b.txt"), true),
      ...fileEditHistory("call-3", path.join(other, "c.txt"), false),
      ...fileEditHistory("call-4", path.join(scratchDirectory, "scratch.md"), true, "create")
    ] }
  });

  // The newest successful edit inside a repository wins; the failed edit and the scratch file outside repositories are skipped.
  const response = await fetch(`${server.baseUrl}/api/sessions/session-1/repository`, { headers: server.headers });
  assert.deepEqual(await response.json(), { root: null, name: null, editedRoot: other, record: null });
  const status = await fetch(`${server.baseUrl}/api/git/status?repo=${encodeURIComponent(other)}`, { headers: server.headers });
  assert.equal(status.status, 200);
});

test("session repository follows live edits made while the conversation runs", {
  skip: gitAvailable ? false : "git is not on PATH"
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeMessages: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "live-app"), { "a.txt": "a\n" });
  const repositoryUrl = `${server.baseUrl}/api/sessions/session-1/repository`;
  const readRepository = async () => (await fetch(repositoryUrl, { headers: server.headers })).json();

  assert.equal((await readRepository()).editedRoot, null);
  const prompt = await server.post("messages", {
    text: `edit-file:${path.join(repo, "a.txt")}`,
    clientPromptId: "live-edit"
  });
  assert.equal(prompt.status, 200);
  assert.equal((await readRepository()).editedRoot, repo);
});

test("current changes lists only the files the conversation edited, rebuilt from history after a restart", {
  skip: gitAvailable ? false : "git is not on PATH"
}, async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "copilot-session-files-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const repo = await createTestRepository(path.join(workspace, "app"), {
    "edited.txt": "edited\n", "untouched.txt": "untouched\n", "src/a.txt": "a\n"
  });
  await writeFile(path.join(repo, "edited.txt"), "edited, changed\n");
  await writeFile(path.join(repo, "untouched.txt"), "untouched, changed\n");
  await writeFile(path.join(repo, "src", "a.txt"), "a, changed\n");
  const events = [
    ...fileEditHistory("call-1", path.join(repo, "edited.txt"), true),
    ...fileEditHistory("call-2", path.join(repo, "src", "a.txt"), true),
    ...fileEditHistory("call-3", path.join(repo, "untouched.txt"), false)
  ];
  const statusKeys = async (baseUrl: string, headers: Record<string, string>, sessionId?: string): Promise<string[]> => {
    const query = `repo=${encodeURIComponent(repo)}${sessionId ? `&sessionId=${sessionId}` : ""}`;
    const response = await fetch(`${baseUrl}/api/git/status?${query}`, { headers });
    assert.equal(response.status, 200);
    const body = await response.json() as { files: Array<{ section: string; path: string }> };
    return body.files.map((file) => `${file.section}:${file.path}`).sort();
  };
  const scopedKeys = ["unstaged:edited.txt", "unstaged:src/a.txt"];

  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events } });
  // Opening the conversation registers its edited repository as allowed, as the web client does.
  await fetch(`${server.baseUrl}/api/sessions/session-1/repository`, { headers: server.headers });
  assert.deepEqual(await statusKeys(server.baseUrl, server.headers), [
    "unstaged:edited.txt", "unstaged:src/a.txt", "unstaged:untouched.txt"
  ]);
  assert.deepEqual(await statusKeys(server.baseUrl, server.headers, "session-1"), scopedKeys);
  const scoped = await fetch(`${server.baseUrl}/api/git/status?repo=${encodeURIComponent(repo)}&sessionId=session-1`, {
    headers: server.headers
  });
  assert.deepEqual((await scoped.json() as JsonObject).repositoryTotals, { files: 3, truncated: false });
  assert.equal((await fetch(`${server.baseUrl}/api/git/status?repo=${encodeURIComponent(repo)}&sessionId=bad%20id`, {
    headers: server.headers
  })).status, 400);

  const staged = await fetch(`${server.baseUrl}/api/git/stage`, {
    method: "POST",
    headers: { ...server.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ repo, path: "edited.txt", action: "stage", sessionId: "session-1" })
  });
  assert.equal(staged.status, 200);
  assert.deepEqual((await staged.json() as { files: Array<{ section: string; path: string }> }).files
    .map((file) => `${file.section}:${file.path}`).sort(), ["staged:edited.txt", "unstaged:src/a.txt"]);

  // A restarted server has no in-memory state; it rebuilds the same list from the conversation's history.
  const restarted = await startTestServer(t, { existingSession: true, nativeHistory: { events } });
  await fetch(`${restarted.baseUrl}/api/sessions/session-1/repository`, { headers: restarted.headers });
  assert.deepEqual(await statusKeys(restarted.baseUrl, restarted.headers, "session-1"), [
    "staged:edited.txt", "unstaged:src/a.txt"
  ]);
});

test("lists repository folders for the Files tab from disk and previews its files in a known repository outside the projects directory", {
  skip: gitAvailable ? false : "git is not on PATH"
}, async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "copilot-files-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const repo = await createTestRepository(path.join(workspace, "edited"), {
    "src/app.ts": "export const app = 1;\n",
    ".gitignore": "build/\n"
  });
  await mkdir(path.join(repo, "build"));
  await writeFile(path.join(repo, "build", "out.js"), "ignored\n");
  await writeFile(path.join(repo, "notes.md"), "untracked\n");
  await writeFile(path.join(repo, ".env"), "TOKEN=1\n");
  const elsewhere = await createTestRepository(path.join(workspace, "elsewhere"), { "x.txt": "x\n" });
  const server = await startTestServer(t, {
    existingSession: true,
    nativeHistory: { events: fileEditHistory("call-1", path.join(repo, "src", "app.ts"), true) }
  });
  // Reading the conversation's repository records the edited repository as one the server uses.
  const sessionRepository = await fetch(`${server.baseUrl}/api/sessions/session-1/repository`, { headers: server.headers });
  assert.equal((await sessionRepository.json() as JsonObject).editedRoot, repo);

  const get = (url: string) => fetch(`${server.baseUrl}${url}`, { headers: server.headers });
  const repoQuery = `repo=${encodeURIComponent(repo)}`;
  // Ignored and untracked files are listed. Hidden names (.gitignore, .env, .git) wait for the Files tab to ask.
  const root = await get(`/api/git/files?${repoQuery}`);
  assert.equal(root.status, 200);
  assert.deepEqual(await root.json(), {
    path: "",
    entries: [
      { name: "build", path: "build", type: "directory" },
      { name: "src", path: "src", type: "directory" },
      { name: "notes.md", path: "notes.md", type: "file" }
    ],
    truncated: false
  });
  const src = await get(`/api/git/files?${repoQuery}&path=src`);
  assert.deepEqual(await src.json(), {
    path: "src",
    entries: [{ name: "app.ts", path: "src/app.ts", type: "file" }],
    truncated: false
  });
  const shown = await get(`/api/git/files?${repoQuery}&hidden=1`);
  assert.equal(shown.status, 200);
  assert.deepEqual(await shown.json(), {
    path: "",
    entries: [
      { name: ".git", path: ".git", type: "directory" },
      { name: "build", path: "build", type: "directory" },
      { name: "src", path: "src", type: "directory" },
      { name: ".env", path: ".env", type: "file" },
      { name: ".gitignore", path: ".gitignore", type: "file" },
      { name: "notes.md", path: "notes.md", type: "file" }
    ],
    truncated: false
  });
  assert.equal((await get(`/api/git/files?${repoQuery}&hidden=yes`)).status, 400);
  assert.equal((await get(`/api/git/files?${repoQuery}&path=.git`)).status, 400);
  const gitFolder = await get(`/api/git/files?${repoQuery}&hidden=1&path=.git`);
  assert.equal(gitFolder.status, 200);
  assert.ok((await gitFolder.json() as { entries: Array<{ path: string }> }).entries.some((entry) => entry.path === ".git/HEAD"));
  const build = await get(`/api/git/files?${repoQuery}&path=build`);
  assert.deepEqual(await build.json(), {
    path: "build",
    entries: [{ name: "out.js", path: "build/out.js", type: "file" }],
    truncated: false
  });
  assert.equal((await get(`/api/git/files?${repoQuery}&path=.hidden`)).status, 400);
  assert.equal((await get(`/api/git/files?${repoQuery}&path=../outside`)).status, 400);
  assert.equal((await get(`/api/git/files?repo=${encodeURIComponent(elsewhere)}`)).status, 403);

  // Previews and saves outside the projects directory cover every file of the repository, hidden ones included; other repositories stay closed.
  const versionOf = (content: string) => createHash("sha256").update(content).digest("hex");
  const previewRequest = (filePath: string) => get(`/api/file-preview?${new URLSearchParams({ path: pathToFileURL(filePath).href })}`);
  const listedPreview = await previewRequest(path.join(repo, "src", "app.ts"));
  assert.equal(listedPreview.status, 200);
  assert.equal((await listedPreview.json() as JsonObject).text, "export const app = 1;\n");
  assert.equal((await previewRequest(path.join(repo, "build", "out.js"))).status, 200);
  assert.equal((await previewRequest(path.join(repo, ".env"))).status, 200);
  assert.equal((await previewRequest(path.join(repo, ".git", "config"))).status, 200);
  assert.equal((await previewRequest(path.join(elsewhere, "x.txt"))).status, 403);
  const save = (filePath: string, content: string, version: string) => fetch(`${server.baseUrl}/api/file-preview`, {
    method: "PUT",
    headers: { ...server.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ path: pathToFileURL(filePath).href, content, version })
  });
  // A stale version stops the save after the policy check, so the repository's Git metadata is not written.
  assert.equal((await save(path.join(repo, ".git", "HEAD"), "ref: refs/heads/other\n", "stale-version")).status, 409);
  const saved = await save(path.join(repo, "src", "app.ts"), "export const app = 2;\n", versionOf("export const app = 1;\n"));
  assert.equal(saved.status, 200);
  assert.equal(await readFile(path.join(repo, "src", "app.ts"), "utf8"), "export const app = 2;\n");
});

test("rejects HTTP and WebSocket requests whose Host is not the local Copilot Web address", async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const statusWithHost = (host: string, requestPath: string, headers: Record<string, string> = {}) =>
    new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${server.baseUrl}${requestPath}`, { headers: { ...headers, Host: host } }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on("error", reject);
      request.end();
    });

  assert.equal(await statusWithHost("evil.example", "/"), 403);
  assert.equal(await statusWithHost("evil.example", "/api/health", server.headers), 403);
  assert.equal(await statusWithHost(new URL(server.baseUrl).host, "/api/health", server.headers), 200);

  const socketUrl = `ws://${new URL(server.baseUrl).host}/api/terminals/unknown/socket`;
  assert.equal((await upgradeOutcome(socketUrl, { Host: "evil.example", Cookie: server.headers.Cookie }, undefined)).status, 403);
});

test("keeps Google Cloud speech off without credentials and still lists the Gemini voices", async (t) => {
  const server = await startTestServer(t);
  const health = await fetch(`${server.baseUrl}/api/health`, { headers: server.headers });
  assert.equal(health.status, 200);
  const { capabilities } = await health.json() as { capabilities: { speech: { provider: string; voices: unknown[] } } };
  assert.equal(capabilities.speech.provider, "browser");
  assert.equal(capabilities.speech.voices.length, 30);

  const speech = await fetch(`${server.baseUrl}/api/speech`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ text: "Guten Morgen", language: "de" })
  });
  assert.equal(speech.status, 404);
  assert.equal((await speech.json() as { code?: string }).code, "speech_not_configured");
});

test("rejects unlisted voices and multi-line tones before calling Google", async (t) => {
  const server = await startTestServer(t, { googleCredentials: true });
  const speak = (body: object) => fetch(`${server.baseUrl}/api/speech`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ text: "Guten Morgen", language: "de", ...body })
  });
  const unknownVoice = await speak({ voice: "Unknown" });
  assert.equal(unknownVoice.status, 400);
  assert.equal((await unknownVoice.json() as { code?: string }).code, "invalid_voice");
  const multiLineTone = await speak({ style: "calm\nwarm" });
  assert.equal(multiLineTone.status, 400);
  assert.equal((await multiLineTone.json() as { code?: string }).code, "invalid_style");
});

interface QuotaResponse {
  used: number;
  total: number;
  today?: { used: number; since: string | null };
  pace: {
    offDays: number;
    daysOff: string[];
    workingDays: number;
    workingDay: number;
    dailyBudget: number;
    limitToDate: number;
  };
}

test("retrieves account quota through the authenticated GitHub CLI", async (t) => {
  const server = await startTestServer(t, { quotaCommand: "success" });
  const response = await fetch(`${server.baseUrl}/api/quota`, { headers: server.headers });
  assert.equal(response.status, 200);
  const quota = await response.json() as QuotaResponse;
  assert.equal(quota.used, 12.06);
  assert.equal(quota.total, 300);
  assert.equal(typeof quota.today?.since, "string");
  assert.equal(quota.pace.offDays, 0);
  assert.ok(quota.pace.workingDays >= 1 && quota.pace.workingDays <= 23);
  assert.ok(quota.pace.workingDay >= 0 && quota.pace.workingDay <= quota.pace.workingDays);
  assert.ok(Math.abs(quota.pace.dailyBudget - 300 / quota.pace.workingDays) < 1e-9);
  assert.ok(Math.abs(quota.pace.limitToDate - quota.pace.dailyBudget * quota.pace.workingDay) < 1e-9);
  assert.deepEqual(await server.githubCliRequests(), [[
    "api",
    "-H",
    "X-GitHub-Api-Version: 2025-04-01",
    "/copilot_internal/user",
    "--jq",
    "(.quota_snapshots.premium_models // .quota_snapshots.premium_interactions) as $q | {used: ($q.entitlement - $q.remaining), total: $q.entitlement, resetDate: .quota_reset_date_utc}"
  ]]);
  const persisted: unknown = JSON.parse(
    await readFile(path.join(server.directory, "home", ".copilot-web", "quota-daily.json"), "utf8")
  );
  assert.ok(isRecord(persisted));
  assert.equal(persisted.lastUsed, 12.06);
});

function isoDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function monthDays(year: number, monthIndex: number): Array<{ date: string; weekend: boolean }> {
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  return Array.from({ length: daysInMonth }, (_, index) => {
    const date = new Date(year, monthIndex, index + 1);
    return { date: isoDate(date), weekend: date.getDay() === 0 || date.getDay() === 6 };
  });
}

test("saves days off for the current month and keeps them across a restart", async (t) => {
  const server = await startTestServer(t, { quotaCommand: "success" });
  const now = new Date();
  const [first = "", second = ""] = monthDays(now.getFullYear(), now.getMonth())
    .filter((day) => !day.weekend)
    .map((day) => day.date);
  const daysOff = [{ date: first, amount: 1 }, { date: second, amount: 0.5 }];
  const saved = await fetch(`${server.baseUrl}/api/quota/settings`, {
    method: "PUT",
    headers: server.headers,
    body: JSON.stringify({ daysOff })
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { daysOff });

  const restarted = await startTestServer(t, { quotaCommand: "success", reuseDirectory: server.directory });
  const response = await fetch(`${restarted.baseUrl}/api/quota`, { headers: restarted.headers });
  const quota = await response.json() as QuotaResponse;
  assert.deepEqual(quota.pace.daysOff, daysOff);
  assert.equal(quota.pace.offDays, 1.5);
});

test("ignores days off saved in an earlier month", async (t) => {
  const server = await startTestServer(t, { quotaCommand: "success" });
  const now = new Date();
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const lastMonthWeekday = monthDays(lastMonth.getFullYear(), lastMonth.getMonth()).find((day) => !day.weekend);
  const savedOn = isoDate(new Date(now.getFullYear(), now.getMonth() - 1, 15));
  await mkdir(path.join(server.directory, "home", ".copilot-web"), { recursive: true });
  await writeFile(
    path.join(server.directory, "home", ".copilot-web", "quota-settings.json"),
    JSON.stringify({ daysOff: [{ date: lastMonthWeekday?.date, amount: 1 }], savedOn })
  );

  const restarted = await startTestServer(t, { quotaCommand: "success", reuseDirectory: server.directory });
  const response = await fetch(`${restarted.baseUrl}/api/quota`, { headers: restarted.headers });
  const quota = await response.json() as QuotaResponse;
  assert.deepEqual(quota.pace.daysOff, []);
  assert.equal(quota.pace.offDays, 0);
});

test("rejects days off that are weekends, outside the current month, duplicated, or malformed", async (t) => {
  const server = await startTestServer(t, { quotaCommand: "success" });
  const now = new Date();
  const days = monthDays(now.getFullYear(), now.getMonth());
  const weekday = days.find((day) => !day.weekend)?.date;
  const weekend = days.find((day) => day.weekend)?.date;
  for (const daysOff of [
    [{ date: weekend, amount: 1 }],
    [{ date: weekday, amount: 1 }, { date: weekday, amount: 0.5 }],
    [{ date: "2000-01-03", amount: 1 }],
    [{ date: weekday, amount: 0.3 }],
    ["not-a-date"],
    "2026-12-14"
  ]) {
    const response = await fetch(`${server.baseUrl}/api/quota/settings`, {
      method: "PUT",
      headers: server.headers,
      body: JSON.stringify({ daysOff })
    });
    assert.equal(response.status, 400, `${JSON.stringify(daysOff)} should be rejected`);
  }
});

for (const quotaCommand of ["failure", "missing"] as const) {
  test(`reports an unavailable quota when gh is ${quotaCommand}`, async (t) => {
    const server = await startTestServer(t, { quotaCommand });
    const response = await fetch(`${server.baseUrl}/api/quota`, { headers: server.headers });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: "GitHub CLI (gh) not available or not authenticated; quota could not be retrieved."
    });
    assert.equal(
      (await server.githubCliRequests()).length,
      quotaCommand === "missing" ? 0 : 1
    );
  });
}

test("uses native CLI deletion when the cached Copilot SDK disappears", async (t) => {
  const server = await startTestServer(t, {
    nativeHistory: {},
    nativeSessionDelete: true
  });
  await server.removeSdk();

  const response = await fetch(
    `${server.baseUrl}/api/sessions/${encodeURIComponent(server.sessionId)}`,
    { method: "DELETE", headers: server.headers }
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: true });
  assert.deepEqual(await server.nativeCliRequests(), [[
    "--silent",
    "--no-color",
    "-i",
    `/session delete ${server.sessionId} --yes --local-only`
  ]]);
});

test("deletes conversations through the Copilot SDK runtime without the native CLI fallback", async (t) => {
  const server = await startTestServer(t, {
    nativeHistory: {},
    nativeSessionDelete: true
  });

  const response = await fetch(
    `${server.baseUrl}/api/sessions/${encodeURIComponent(server.sessionId)}`,
    { method: "DELETE", headers: server.headers }
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: true });
  assert.deepEqual(await server.sdkDeletions(), [{ sessionId: server.sessionId }]);
  assert.deepEqual(await server.nativeCliRequests(), []);
});

test("updates empty-session IDs through the API and preserves metadata and selected context", async (t) => {
  const server = await startTestServer(t, { profileSessions: true, context: "long_context" });
  assert.equal((await server.post("title", { title: "Empty conversation title" })).status, 200);
  const configuredResponse = await server.post("config", { configId: "model", value: "claude-opus-5.5" });
  assert.equal(configuredResponse.status, 200);
  const configured: unknown = await configuredResponse.json();
  assert.ok(isRecord(configured) && isRecord(configured.session));
  assert.equal(typeof configured.session.sessionId, "string");
  const opusId = String(configured.session.sessionId);
  assert.notEqual(opusId, server.sessionId);
  assert.equal(configured.context, "long_context");
  assert.equal(configured.session.customTitle, "Empty conversation title");
  assert.equal((await server.post("load", { context: "long_context" })).status, 404);
  const titles = await server.metadata("session-titles.json");
  assert.ok(isRecord(titles));
  assert.equal(titles[opusId], "Empty conversation title");
  assert.equal(titles[server.sessionId], undefined);
  const listResponse = await fetch(`${server.baseUrl}/api/sessions`, { headers: server.headers });
  const list: unknown = await listResponse.json();
  assert.ok(isRecord(list) && Array.isArray(list.sessions));
  assert.deepEqual(list.sessions.filter(isRecord).map((session) => session.sessionId), [opusId]);

  const defaultResponse = await server.post("load", { context: "default" }, opusId);
  assert.equal(defaultResponse.status, 200);
  const loadedDefault: unknown = await defaultResponse.json();
  assert.ok(isRecord(loadedDefault) && isRecord(loadedDefault.session));
  const defaultId = String(loadedDefault.session.sessionId);
  assert.notEqual(defaultId, opusId);
  const longResponse = await server.post("load", { context: "long_context" }, defaultId);
  assert.equal(longResponse.status, 200);
  const loadedLong: unknown = await longResponse.json();
  assert.ok(isRecord(loadedLong) && isRecord(loadedLong.session));
  const longId = String(loadedLong.session.sessionId);
  assert.notEqual(longId, defaultId);
  assert.equal((await server.post("messages", { text: "first message" }, longId)).status, 200);
  const saved = await server.session(longId);
  assert.ok(isRecord(saved));
  assert.deepEqual(saved.messages, ["first message"]);
  assert.equal(saved.model, "claude-opus-5.5");
  assert.equal(saved.context, "long_context");
  assert.equal(saved.reasoningEffort, "low");
  const reloaded = await server.post("load", { context: "long_context" }, longId);
  assert.equal(reloaded.status, 200);
  const replay = replayUpdates(await reloaded.json());
  const usage = replay.map((params) => params.update).filter(isRecord)
    .find((update) => update.sessionUpdate === "usage_update");
  assert.equal(usage?.size, 968_000);
  assert.equal((await server.requests()).some((request) => request.method === "session/load"), false);
});

test("tells the user to install cpw before stop or restart can run", async (t) => {
  const server = await startTestServer(t, { cpwCommand: "missing" });
  const availability = await fetch(`${server.baseUrl}/api/cpw`, { headers: server.headers });
  const body = await availability.json() as JsonObject;
  assert.equal(body.available, false);
  assert.match(String(body.message), /Install cpw first/);
  for (const action of ["stop", "restart"]) {
    const response = await fetch(`${server.baseUrl}/api/cpw/${action}`, { method: "POST", headers: server.headers });
    assert.equal(response.status, 409);
    assert.equal((await response.json() as JsonObject).code, "cpw_unavailable");
  }
  assert.equal((await fetch(`${server.baseUrl}/api/cpw`, { headers: server.headers })).status, 200);
});

test("refuses cpw stop and restart for a copilot-web that cpw did not start", async (t) => {
  const server = await startTestServer(t, { cpwCommand: "not-running" });
  const response = await fetch(`${server.baseUrl}/api/cpw/restart`, { method: "POST", headers: server.headers });
  assert.equal(response.status, 409);
  assert.equal((await response.json() as JsonObject).code, "not_managed");
  assert.equal(await readFile(path.join(server.directory, "cpw-calls.log"), "utf8"), "status\n");
});

for (const action of ["stop", "restart"] as const) {
  test(`runs cpw ${action} after answering the request, which ends the server`, { timeout: 30_000 }, async (t) => {
    const server = await startTestServer(t);
    const response = await fetch(`${server.baseUrl}/api/cpw/${action}`, { method: "POST", headers: server.headers });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { action });
    await server.exited;
    assert.equal(await readFile(path.join(server.directory, "cpw-calls.log"), "utf8"), `status\n${action}\n`);
  });
}

test("archives and restores conversations through the API and persists the archive", async (t) => {
  const server = await startTestServer(t, { existingSession: true });
  const listedSession = async () => {
    const response = await fetch(`${server.baseUrl}/api/sessions`, { headers: server.headers });
    const list: unknown = await response.json();
    assert.ok(isRecord(list) && Array.isArray(list.sessions));
    const session = list.sessions.filter(isRecord).find((item) => item.sessionId === server.sessionId);
    assert.ok(session);
    return session;
  };

  const archiveResponse = await server.post("archive", {});
  assert.equal(archiveResponse.status, 200);
  const archived: unknown = await archiveResponse.json();
  assert.ok(isRecord(archived) && typeof archived.archivedAt === "string");
  assert.deepEqual(await server.metadata("session-archive.json"), {
    [server.sessionId]: archived.archivedAt
  });
  assert.equal((await listedSession()).archivedAt, archived.archivedAt);

  const repeated: unknown = await (await server.post("archive", {})).json();
  assert.ok(isRecord(repeated));
  assert.equal(repeated.archivedAt, archived.archivedAt);

  const blocked = await server.post("messages", { text: "Do not send while archived" });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json() as JsonObject).code, "session_archived");
  assert.ok(!(await server.requests()).some((request) => request.method === "session/prompt"));

  const restoreResponse = await server.post("restore", {});
  assert.equal(restoreResponse.status, 200);
  assert.deepEqual(await restoreResponse.json(), { sessionId: server.sessionId, archivedAt: null });
  assert.deepEqual(await server.metadata("session-archive.json"), {});
  assert.equal((await listedSession()).archivedAt, undefined);
  assert.equal((await server.post("restore", {})).status, 200);
  assert.equal((await server.post("messages", { text: "Continue after restoring" })).status, 200);
});

test("refuses to archive a conversation while it processes a prompt", async (t) => {
  const server = await startTestServer(t, { profileSessions: true, promptDelayMs: 1_000 });
  const working = server.post("messages", { text: "working" });
  await server.waitForPrompt("working");

  const response = await server.post("archive", {});
  assert.equal(response.status, 409);
  assert.equal(await server.metadata("session-archive.json").catch(() => undefined), undefined);
  assert.equal((await working).status, 200);
});

test("persists a paused turn across server restart and requires an explicit resume", async (t) => {
  const options = { profileSessions: true, nativeMessages: true };
  const server = await startTestServer(t, { ...options, nativeHistory: {} });
  const sessionId = server.sessionId;
  const status = async (target: typeof server): Promise<JsonObject> => {
    const response = await fetch(`${target.baseUrl}/api/sessions/${sessionId}/status`, { headers: target.headers });
    assert.equal(response.status, 200);
    const result: unknown = await response.json();
    assert.ok(isRecord(result));
    return result;
  };
  await server.pausePromptCompletion(true);
  const working = server.post("messages", { text: "Work that survives pausing" });
  await server.waitForPrompt("Work that survives pausing");
  const { promptId } = await status(server);
  assert.equal(typeof promptId, "string");
  const stale = await server.post("pause", { promptId: "obsolete-prompt" });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as JsonObject).error, "There is no matching Copilot prompt available to pause");
  const pause = await server.post("pause", { promptId });
  assert.equal(pause.status, 202);
  assert.equal((await pause.json() as JsonObject).paused, true);
  assert.deepEqual(await (await working).json(), { stopReason: "paused" });
  const paused: unknown = await server.metadata("session-pauses.json");
  assert.ok(isRecord(paused) && typeof paused[sessionId] === "string");
  assert.equal((await server.post("archive", {})).status, 200);
  await server.pausePromptCompletion(false);
  await server.stop();

  const restarted = await startTestServer(t, { ...options, existingSession: true, reuseDirectory: server.directory });
  const reopened = await status(restarted);
  assert.equal(reopened.paused, true);
  assert.equal(reopened.busy, false);
  const archivedResume = await restarted.post("resume", {}, sessionId);
  assert.equal(archivedResume.status, 409);
  assert.equal((await archivedResume.json() as JsonObject).code, "session_archived");
  assert.equal((await restarted.post("restore", {}, sessionId)).status, 200);
  const blocked = await restarted.post("messages", { text: "Do not run while paused" }, sessionId);
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json() as JsonObject).code, "session_paused");
  const resume = await restarted.post("resume", {}, sessionId);
  assert.equal(resume.status, 200);
  assert.deepEqual(await resume.json(), { stopReason: "end_turn" });
  assert.deepEqual(await restarted.metadata("session-pauses.json"), {});
  const prompts = (await restarted.requests()).filter((request) => request.method === "session/prompt");
  assert.deepEqual(prompts.map((prompt) => prompt.text), [
    "Work that survives pausing",
    "I paused the previous task. Please resume it from where you left off. Check what already completed before repeating any actions."
  ]);
});

test("cancels a capped prompt at its reported credit limit and blocks further prompts after restart", async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true,
    nativeMessages: true,
    earlyUsageCheckpointNano: 30_000_000_000,
    promptDelayMs: 1_000
  });
  assert.equal((await server.post("credit-limit", { creditLimit: 29 })).status, 400);
  assert.equal((await server.post("credit-limit", { creditLimit: 30 })).status, 200);

  const capped = await server.post("messages", { text: "Reach the credit cap" });
  assert.equal(capped.status, 200);
  assert.deepEqual(await capped.json(), { stopReason: "credit_limit_reached" });
  assert.equal((await server.requests()).filter((request) => (
    request.method === "session/cancel" && request.sessionId === server.sessionId
  )).length, 1);
  assert.deepEqual(await server.metadata("session-usage.json"), {
    [server.sessionId]: { aicNano: 30_000_000_000, aicLimit: null, creditLimit: 30 }
  });

  const restarted = await startTestServer(t, {
    profileSessions: true,
    existingSession: true,
    reuseDirectory: server.directory
  });
  const blocked = await restarted.post("messages", { text: "Do not send this" }, server.sessionId);
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json() as JsonObject).code, "credit_limit_reached");
  assert.equal((await restarted.requests()).some((request) => request.text === "Do not send this"), false);

  assert.equal((await restarted.post("credit-limit", { creditLimit: 31 }, server.sessionId)).status, 200);
  const continued = await restarted.post("messages", { text: "Continue under the raised limit" }, server.sessionId);
  assert.equal(continued.status, 200);
  assert.deepEqual(await continued.json(), { stopReason: "end_turn" });
});

test("branches a final Copilot reply into a nested conversation that keeps the history up to that reply", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeHistory: { events: branchingConversationEvents() }
  });
  const response = await server.post("branch", { messageId: "branch-final-reply" });
  assert.equal(response.status, 201);
  const created = await response.json() as JsonObject;
  assert.ok(isRecord(created.session));
  const branch = created.session;
  const branchId = String(branch.sessionId);
  assert.match(branchId, /^session-branch-/);
  assert.match(String(branch.title), /^Branch of /);
  assert.deepEqual(branch.branchOf, {
    sessionId: server.sessionId,
    createdAt: branch.lastActivityAt,
    inheritedNanoAiu: 1_750_000_000
  });
  assert.deepEqual(await server.metadata("session-branches.json"), {
    [branchId]: { parentSessionId: server.sessionId, createdAt: branch.lastActivityAt, inheritedNanoAiu: 1_750_000_000 }
  });
  assert.deepEqual(await server.metadata("session-usage.json"), {
    [branchId]: { aicNano: 1_750_000_000, aicLimit: 5_000_000_000 }
  });
  assert.deepEqual(
    (await server.nativeHistory() as Record<string, JsonObject[]>)[branchId]?.map((event) => event.id),
    [
      "branch-question-event", "turn-1-start", "branch-tool-reply-event", "branch-tool-done",
      "turn-1-end", "branch-limit", "branch-checkpoint", "branch-record", "turn-2-start",
      "branch-final-reply-event", "turn-2-end", `${branchId}-fork-info`
    ]
  );
  const forks = (await readFile(path.join(server.projectsDirectory, "native-sdk-forks.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line) as unknown);
  assert.deepEqual(forks, [{ sessionId: server.sessionId, toEventId: "branch-usage", name: branch.title }]);

  const loaded = await (await server.post("load", {}, branchId)).json() as JsonObject;
  assert.deepEqual(loaded.usage, {
    aicNano: 0,
    aicLimit: 5_000_000_000,
    sessionAicNano: 1_750_000_000,
    inheritedAicNano: 1_750_000_000
  });

  const list = await (await fetch(`${server.baseUrl}/api/sessions`, { headers: server.headers })).json() as JsonObject;
  assert.equal(list.branchingAvailable, true);
  const listed = Array.isArray(list.sessions)
    ? list.sessions.filter(isRecord).find((session) => session.sessionId === branchId)
    : undefined;
  assert.deepEqual(listed?.branchOf, {
    sessionId: server.sessionId,
    createdAt: branch.lastActivityAt,
    inheritedNanoAiu: 1_750_000_000
  });
});

test("a branch of a conversation without recorded usage shows no credit figure", async (t) => {
  const withoutUsage = branchingConversationEvents().filter((event) => ![
    "session.usage_record", "session.usage_checkpoint", "session.session_limits_changed"
  ].includes(String(event.type)));
  const server = await startTestServer(t, {
    existingSession: true,
    nativeHistory: { events: withoutUsage }
  });
  const response = await server.post("branch", { messageId: "branch-final-reply" });
  assert.equal(response.status, 201);
  const created = await response.json() as JsonObject;
  assert.ok(isRecord(created.session));
  const loaded = await (await server.post("load", {}, String(created.session.sessionId))).json() as JsonObject;
  assert.deepEqual(loaded.usage, {
    aicNano: null,
    aicLimit: null,
    sessionAicNano: null,
    inheritedAicNano: 0
  });
});

test("branches a reply that requested tools once its tool results are saved", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeHistory: { events: branchingConversationEvents() }
  });
  const response = await server.post("branch", { messageId: "branch-tool-reply" });
  assert.equal(response.status, 201);
  const created = await response.json() as JsonObject;
  assert.ok(isRecord(created.session));
  const branchId = String(created.session.sessionId);
  assert.deepEqual(
    (await server.nativeHistory() as Record<string, JsonObject[]>)[branchId]?.map((event) => event.id),
    [
      "branch-question-event", "turn-1-start", "branch-tool-reply-event", "branch-tool-done",
      "turn-1-end", `${branchId}-fork-info`
    ]
  );
});

test("refuses to branch a reply whose tool results are not saved yet", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeHistory: { events: branchingConversationEvents().filter((event) => event.id !== "branch-tool-done") }
  });
  const response = await server.post("branch", { messageId: "branch-tool-reply" });
  assert.equal(response.status, 409);
  assert.match(String((await response.json() as JsonObject).error), /still running a tool/);
  assert.equal(await server.metadata("session-branches.json").catch(() => undefined), undefined);
});

test("refuses to branch a reply that is still streaming", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeHistory: {
      events: [
        ...branchingConversationEvents().slice(0, 3),
        {
          id: "branch-open-reply-event", type: "assistant.message_delta", parentId: null,
          data: { messageId: "branch-open-reply", deltaContent: "Still working" }
        }
      ]
    }
  });
  const response = await server.post("branch", { messageId: "branch-open-reply" });
  assert.equal(response.status, 409);
  assert.match(String((await response.json() as JsonObject).error), /finish/);
  assert.equal(await server.metadata("session-branches.json").catch(() => undefined), undefined);
});

test("branches an earlier reply while a prompt runs, leaving that prompt out of the branch", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    promptDelayMs: 1_000,
    nativeHistory: { events: branchingConversationEvents({ runningPrompt: true }) }
  });
  const working = server.post("messages", { text: "working" });
  await server.waitForPrompt("working");
  const response = await server.post("branch", { messageId: "branch-final-reply" });
  assert.equal(response.status, 201);
  const created = await response.json() as JsonObject;
  assert.ok(isRecord(created.session));
  const branchId = String(created.session.sessionId);
  assert.deepEqual(
    (await server.nativeHistory() as Record<string, JsonObject[]>)[branchId]?.map((event) => event.id),
    [
      "branch-question-event", "turn-1-start", "branch-tool-reply-event", "branch-tool-done",
      "turn-1-end", "branch-limit", "branch-checkpoint", "branch-record", "turn-2-start",
      "branch-final-reply-event", "turn-2-end", `${branchId}-fork-info`
    ]
  );
  assert.equal((await working).status, 200);
});

test("branches a verified journal tail while a later prompt is still running", async (t) => {
  const initial = branchingConversationEvents().slice(0, -1);
  const server = await startTestServer(t, {
    existingSession: true,
    promptDelayMs: 1_000,
    nativeHistory: { events: initial }
  });
  const working = server.post("messages", { text: "working" });
  await server.waitForPrompt("working");
  const response = await server.post("branch", { messageId: "branch-final-reply" });
  assert.equal(response.status, 201);
  const created = await response.json() as { session: { sessionId: string } };
  const branch = (await server.nativeHistory() as Record<string, JsonObject[]>)[created.session.sessionId];
  assert.deepEqual(branch?.map((event) => event.id), [
    ...initial.map((event) => event.id), `${created.session.sessionId}-fork-info`
  ]);
  assert.equal((await working).status, 200);
});

test("rechecks a branch cutoff when a later prompt finishes during the history read", async (t) => {
  const initial = branchingConversationEvents().slice(0, -1);
  const server = await startTestServer(t, {
    existingSession: true,
    nativeHistory: { events: initial, readDelayMs: 700 }
  });
  await server.pausePromptCompletion(true);
  const working = server.post("messages", { text: "later prompt" });
  await server.waitForPrompt("later prompt");
  const reads = (await server.historyReads()).length;
  const branching = server.post("branch", { messageId: "branch-final-reply" });
  const deadline = Date.now() + 5_000;
  while ((await server.historyReads()).length === reads) {
    assert.ok(Date.now() < deadline, "Branch did not read the conversation history");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await writeFile(path.join(server.projectsDirectory, "native-history.json"), JSON.stringify({
    [server.sessionId]: [
      ...initial,
      nativeTranscriptEvent("user.message", "later-question", "Later prompt", 3),
      turnEvent("assistant.turn_start", "turn-later"),
      nativeTranscriptEvent("assistant.message", "later-reply", "Later answer", 4),
      turnEvent("assistant.turn_end", "turn-later")
    ]
  }));
  await server.pausePromptCompletion(false);
  assert.equal((await working).status, 200);
  const response = await branching;
  assert.equal(response.status, 201);
  const created = await response.json() as { session: { sessionId: string } };
  const branchId = created.session.sessionId;
  assert.deepEqual(
    (await server.nativeHistory() as Record<string, JsonObject[]>)[branchId]?.map((event) => event.id),
    [...initial.map((event) => event.id), `${branchId}-fork-info`]
  );
});

test("discards a tail fork if an external writer appends a later reply during the copy", async (t) => {
  const initial = branchingConversationEvents().slice(0, -1);
  const server = await startTestServer(t, {
    existingSession: true,
    nativeHistory: { events: initial, forkDelayMs: 700 }
  });
  const branching = server.post("branch", { messageId: "branch-final-reply" });
  const forkLog = path.join(server.projectsDirectory, "native-sdk-forks.jsonl");
  const deadline = Date.now() + 5_000;
  while (!existsSync(forkLog)) {
    assert.ok(Date.now() < deadline, "SDK did not start copying the branch");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await writeFile(path.join(server.projectsDirectory, "native-history.json"), JSON.stringify({
    [server.sessionId]: [...initial,
      nativeTranscriptEvent("user.message", "external-question", "Later prompt", 3),
      nativeTranscriptEvent("assistant.message", "external-reply", "Later answer", 4)
    ]
  }));
  const response = await branching;
  assert.equal(response.status, 409);
  assert.match(String((await response.json() as JsonObject).error), /history changed/);
  assert.deepEqual(await server.sdkDeletions(), [{ sessionId: "session-branch-2" }]);
  assert.equal(await server.metadata("session-branches.json").catch(() => undefined), undefined);
});

test("hides conversation branching when the Copilot SDK cannot fork sessions", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    forkUnsupported: true,
    nativeHistory: { events: branchingConversationEvents() }
  });
  const list = await (await fetch(`${server.baseUrl}/api/sessions`, { headers: server.headers })).json() as JsonObject;
  assert.equal(list.branchingAvailable, false);
  const response = await server.post("branch", { messageId: "branch-final-reply" });
  assert.equal(response.status, 409);
  assert.match(String((await response.json() as JsonObject).error), /does not support branching/);
});

test("forgets a branch's lineage when the branch is deleted", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeSessionDelete: true,
    nativeHistory: { events: branchingConversationEvents() }
  });
  const created = await (await server.post("branch", { messageId: "branch-final-reply" })).json() as JsonObject;
  assert.ok(isRecord(created.session));
  const deleted = await fetch(`${server.baseUrl}/api/sessions/${String(created.session.sessionId)}`, {
    method: "DELETE",
    headers: server.headers
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await server.metadata("session-branches.json"), {});
});

test("keeps archived state with replaced empty conversations and forgets it when deleted", async (t) => {
  const server = await startTestServer(t, { profileSessions: true, nativeSessionDelete: true });
  const archiveResponse = await server.post("archive", {});
  assert.equal(archiveResponse.status, 200);
  const archived: unknown = await archiveResponse.json();
  assert.ok(isRecord(archived) && typeof archived.archivedAt === "string");

  const configuredResponse = await server.post("config", { configId: "model", value: "claude-opus-5.5" });
  assert.equal(configuredResponse.status, 200);
   const configured: unknown = await configuredResponse.json();
   assert.ok(isRecord(configured) && isRecord(configured.session));
   const replacementId = String(configured.session.sessionId);
  assert.notEqual(replacementId, server.sessionId);
  assert.deepEqual(await server.metadata("session-archive.json"), {
    [replacementId]: archived.archivedAt
  });

  const deleteResponse = await fetch(`${server.baseUrl}/api/sessions/${replacementId}`, {
    method: "DELETE",
    headers: server.headers
  });
  assert.equal(deleteResponse.status, 200);
  assert.deepEqual(await server.metadata("session-archive.json"), {});
});

test("stores the repository record on the server, rejects relative paths, and forgets it when deleted", async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeSessionDelete: true });
  const putRecord = (body: JsonObject) => fetch(`${server.baseUrl}/api/sessions/session-1/repository-record`, {
    method: "PUT",
    headers: { ...server.headers, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const repositoryRecords = () => server.metadata("repository-records.json").catch(() => ({}));

  assert.equal((await putRecord({ choice: "relative/picked" })).status, 400);
  assert.deepEqual(await repositoryRecords(), {});

  const record = { choice: "/repos/picked", automaticRoot: "/repos/edited", suggestedRoot: "/repos/edited", followRoot: null };
  assert.equal((await putRecord(record)).status, 200);
  assert.deepEqual(await repositoryRecords(), { "session-1": record });
  const listed = await (await fetch(`${server.baseUrl}/api/sessions/session-1/repository`, { headers: server.headers })).json();
  assert.deepEqual((listed as JsonObject).record, record);

  // A record without a pick or a pending move is not kept.
  assert.equal((await putRecord({ choice: null, automaticRoot: "/repos/edited", suggestedRoot: null, followRoot: null })).status, 200);
  assert.deepEqual(await repositoryRecords(), {});

  assert.equal((await putRecord(record)).status, 200);
  const deleteResponse = await fetch(`${server.baseUrl}/api/sessions/session-1`, {
    method: "DELETE",
    headers: server.headers
  });
  assert.equal(deleteResponse.status, 200);
  assert.deepEqual(await repositoryRecords(), {});
});

test("a conversation keeps its picked repository as its working directory, including after a server restart", async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const picked = await createTestRepository(path.join(server.projectsDirectory, "picked"), { "c.txt": "c\n" });
  assert.equal((await server.post("working-directory", { repository: picked })).status, 200);
  const records = await server.metadata("repository-records.json") as JsonObject;
  assert.equal(isRecord(records["session-1"]) && records["session-1"].choice, picked);

  const restarted = await startTestServer(t, {
    existingSession: true,
    nativeHistory: { events: [] },
    reuseDirectory: server.directory
  });
  const list: unknown = await (await fetch(`${restarted.baseUrl}/api/sessions`, { headers: restarted.headers })).json();
  assert.ok(isRecord(list) && Array.isArray(list.sessions));
  const listed = list.sessions.filter(isRecord).find((item) => item.sessionId === "session-1");
  assert.equal(listed?.cwd, picked);

  assert.equal((await restarted.post("load", {})).status, 200);
  assert.ok((await restarted.requests()).some((request) => request.method === "session/load" && request.cwd === picked));
});

test("reloads a conversation with its own persisted context unless a context is requested", async (t) => {
  const server = await startTestServer(t, { profileSessions: true, context: "long_context" });
  assert.equal((await server.post("config", { configId: "reasoning_effort", value: "medium" })).status, 200);
  assert.equal((await server.post("messages", { text: "first message" })).status, 200);
  const waitForPreferences = async (expected: unknown): Promise<void> => {
    const deadline = Date.now() + 5_000;
    let actual: unknown;
    while (Date.now() < deadline) {
      actual = await server.metadata("session-preferences.json").catch(() => undefined);
      if (JSON.stringify(actual) === JSON.stringify(expected)) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(actual, expected);
  };
  await waitForPreferences({
    [server.sessionId]: { context: "long_context", model: "gpt-6-luna", reasoning_effort: "medium" }
  });

  const reloaded = await server.post("load", { fallbackContext: "default" });
  assert.equal(reloaded.status, 200);
  const reloadedBody: unknown = await reloaded.json();
  assert.ok(isRecord(reloadedBody) && Array.isArray(reloadedBody.configOptions));
  assert.equal(reloadedBody.context, "long_context");
  assert.equal(reloadedBody.configOptions.filter(isRecord)
    .find((option) => option.id === "reasoning_effort")?.currentValue, "medium");

  const switched = await server.post("load", { context: "default", fallbackContext: "long_context" });
  assert.equal(switched.status, 200);
  const switchedBody: unknown = await switched.json();
  assert.ok(isRecord(switchedBody));
  assert.equal(switchedBody.context, "default");
  await waitForPreferences({
    [server.sessionId]: { context: "default", model: "gpt-6-luna", reasoning_effort: "medium" }
  });
});

test("starts new conversations from Copilot CLI defaults, not a previous conversation's preferences", async (t) => {
  const server = await startTestServer(t, { profileSessions: true, context: "long_context" });
  assert.equal((await server.post("config", { configId: "reasoning_effort", value: "low" })).status, 200);
  assert.equal((await server.post("messages", { text: "first message" })).status, 200);
  await server.copilotSettings({
    model: "claude-sonnet-5.5", contextTier: "default", effortLevel: "medium"
  });

  const configResponse = await fetch(`${server.baseUrl}/api/config`, { headers: server.headers });
  assert.equal(configResponse.status, 200);
  const config: unknown = await configResponse.json();
  assert.ok(isRecord(config) && Array.isArray(config.configOptions));
  assert.equal(config.context, "default");
  assert.deepEqual(config.newSessionDefaults, {
    context: "default", model: "claude-sonnet-5.5", reasoningEffort: "medium"
  });
  assert.equal(config.configOptions.filter(isRecord)
    .find((option) => option.id === "model")?.currentValue, "claude-sonnet-5.5");

  const createResponse = await fetch(`${server.baseUrl}/api/sessions`, {
    method: "POST", headers: server.headers, body: JSON.stringify({})
  });
  assert.equal(createResponse.status, 201);
  const created: unknown = await createResponse.json();
  assert.ok(isRecord(created) && Array.isArray(created.configOptions));
  assert.equal(created.context, "default");
  const options = created.configOptions.filter(isRecord);
  assert.equal(options.find((option) => option.id === "model")?.currentValue, "claude-sonnet-5.5");
  assert.equal(options.find((option) => option.id === "reasoning_effort")?.currentValue, "medium");
});

test("serializes concurrent API model switches and rejects prompts until configuration finishes", async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, context: "long_context", loadDelayMs: 100
  });
  assert.equal((await server.post("messages", { text: "first" })).status, 200);
  const changes = Promise.all([
    server.post("config", { configId: "model", value: "claude-opus-5.5" }),
    server.post("config", { configId: "model", value: "gpt-6-luna" })
  ]);
  const deadline = Date.now() + 5_000;
  while (!(await server.requests()).some((request) => request.method === "session/load")) {
    assert.ok(Date.now() < deadline, "The profile switch did not start");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal((await server.post("messages", { text: "blocked during configuration" })).status, 409);
  for (const response of await changes) {
    assert.equal(response.status, 200);
  }
  assert.equal((await server.post("messages", { text: "after concurrent changes" })).status, 200);
  assert.equal((await server.post("config", { configId: "model", value: "claude-opus-5.5" })).status, 200);
  assert.equal((await server.post("messages", { text: "after returning to opus" })).status, 200);
  const saved = await server.session(server.sessionId);
  assert.ok(isRecord(saved));
  assert.deepEqual(saved.messages, ["first", "after concurrent changes", "after returning to opus"]);
  assert.equal(saved.context, "long_context");
});

test("routes agent selections through the configuration and new conversation APIs", async (t) => {
  const server = await startTestServer(t, { agentOptions: true });
  const response = await server.post("config", { configId: "agent", value: "reviewer" });
  assert.equal(response.status, 200);
  const body: unknown = await response.json();
  assert.ok(isRecord(body) && Array.isArray(body.configOptions));
  const agent = body.configOptions.find((option) => isRecord(option) && option.id === "agent");
  assert.equal(isRecord(agent) ? agent.currentValue : undefined, "reviewer");
  assert.equal((await server.post("config", { configId: "unsupported", value: "x" })).status, 400);

  const created = await fetch(`${server.baseUrl}/api/sessions`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ context: "default", configOverrides: { agent: "reviewer" } })
  });
  assert.equal(created.status, 201);
});

test("rejects reconnect requests that would replay an ordinary prompt", async (t) => {
  const server = await startTestServer(t);
  const before = await server.requests();
  const response = await server.post("messages", {
    text: "ordinary prompt",
    reconnect: true
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "reconnect can only be used with /mcp reload and no attachments"
  });
  assert.deepEqual(await server.requests(), before);
  assert.equal(await server.starts(), "1");
});

test("rejects invalid reconnect input before reloading tools", async (t) => {
  const server = await startTestServer(t);
  const before = await server.requests();
  for (const body of [
    { text: 42, reconnect: true },
    { text: "ordinary prompt", reconnect: "true" },
    { text: "/mcp reload", reconnect: true, attachments: false },
    { text: "", reconnect: true },
    {
      text: "/mcp reload",
      reconnect: true,
      attachments: [{ name: "image.png", mimeType: "image/png", data: "AA==" }]
    }
  ]) {
    const response = await server.post("messages", body);
    assert.equal(response.status, 400);
  }
  assert.equal(await server.starts(), "1");
  assert.deepEqual(await server.requests(), before);
});

test("reloads tools only once without replaying a previous prompt", async (t) => {
  const server = await startTestServer(t);
  const response = await server.post("messages", { text: "/mcp reload", reconnect: true });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { stopReason: "end_turn" });
  assert.deepEqual(
    (await server.requests()).filter((request) => request.method === "session/prompt"),
    [{ method: "session/prompt", text: "/mcp reload" }]
  );
  assert.equal(await server.starts(), "1");
});

test("rejects cross-conversation MCP reloads without blocking ordinary parallel prompts", async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, promptDelayMs: 1_000
  });
  const idleSessionId = await server.createSession();
  const working = server.post("messages", { text: "working" });
  await server.waitForPrompt("working");

  for (const body of [
    { text: "/mcp reload", reconnect: true },
    { text: "/mcp reload" }
  ]) {
    const response = await server.post("messages", body, idleSessionId);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      error: "Cannot reload MCP connections while another conversation is processing a prompt"
    });
  }
  assert.equal((await server.requests()).some((request) => request.text === "/mcp reload"), false);

  const parallel = server.post("messages", { text: "parallel prompt" }, idleSessionId);
  await server.waitForPrompt("parallel prompt");
  const statusResponse = await fetch(
    `${server.baseUrl}/api/sessions/${server.sessionId}/status`,
    { headers: server.headers }
  );
  const status: unknown = await statusResponse.json();
  assert.ok(isRecord(status) && status.busy === true);
  for (const response of await Promise.all([working, parallel])) {
    assert.equal(response.status, 200);
  }

  const reload = await server.post("messages", { text: "/mcp reload", reconnect: true }, idleSessionId);
  assert.equal(reload.status, 200);
  assert.deepEqual(
    (await server.requests()).filter((request) => request.method === "session/prompt")
      .map((request) => request.text),
    ["working", "parallel prompt", "/mcp reload"]
  );
});

test("blocks new prompts and reloads while another conversation reloads MCP", async (t) => {
  for (const reconnect of [true, false]) {
    await t.test(reconnect ? "Reconnect tools" : "native command", async (t) => {
      const server = await startTestServer(t, {
        profileSessions: true, reloadDelayMs: 1_000
      });
      const idleSessionId = await server.createSession();
      const reload = server.post("messages", { text: "/mcp reload", reconnect });
      await server.waitForPrompt("/mcp reload");

      for (const body of [
        { text: "blocked during reload" },
        { text: "/mcp reload", reconnect: true },
        { text: "/mcp reload" }
      ]) {
        const response = await server.post("messages", body, idleSessionId);
        assert.equal(response.status, 409);
        assert.deepEqual(await response.json(), {
          error: "MCP connections are currently reloading"
        });
      }
      assert.equal(
        (await server.requests()).filter((request) => request.method === "session/prompt").length,
        1
      );
      assert.equal((await reload).status, 200);
      assert.equal(
        (await server.post("messages", { text: "after reload" }, idleSessionId)).status,
        200
      );
    });
  }
});

test("releases cross-conversation MCP reload guards after failure and cancellation", async (t) => {
  for (const failReload of [true, false]) {
    await t.test(failReload ? "failure" : "cancellation", async (t) => {
      const server = await startTestServer(t, {
        profileSessions: true, failReload, reloadDelayMs: 500
      });
      const idleSessionId = await server.createSession();
      const reload = server.post("messages", { text: "/mcp reload", reconnect: true });
      if (!failReload) {
        await server.waitForPrompt("/mcp reload");
        assert.equal((await server.post("cancel", {})).status, 202);
      }
      const response = await reload;
      assert.equal(response.status, failReload ? 500 : 200);
      assert.deepEqual(
        await response.json(),
        failReload ? { error: "MCP reload failed" } : { stopReason: "cancelled" }
      );
      assert.equal(
        (await server.post("messages", { text: "after recovery" }, idleSessionId)).status,
        200
      );
    });
  }
});

test("preserves prompt text and attachments", async (t) => {
  const server = await startTestServer(t);
  const text = "prompt with attachments";
  const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=";
  const pdfData = Buffer.from("%PDF-1.4\n%%EOF").toString("base64");
  const textData = Buffer.from("attachment text").toString("base64");
  const binaryData = Buffer.from([0, 1, 2]).toString("base64");
  const response = await server.post("messages", {
    text,
    attachments: [
      { name: "image.png", mimeType: "image/png", data: imageData },
      { name: "document.pdf", mimeType: "application/pdf", data: pdfData },
      { name: "notes.txt", mimeType: "text/plain", data: textData },
      { name: "archive.bin", data: binaryData }
    ]
  });
  assert.equal(response.status, 200);
  assert.deepEqual(
    (await server.requests()).filter((request) => request.method === "session/prompt"),
    [
      {
        method: "session/prompt",
        text,
        prompt: [
          { type: "text", text },
          { type: "image", data: imageData, mimeType: "image/png" },
          {
            type: "resource",
            resource: {
              uri: attachmentUriFor("document.pdf", "application/pdf", pdfData),
              blob: pdfData,
              mimeType: "application/pdf"
            }
          },
          {
            type: "resource",
            resource: {
              uri: attachmentUriFor("notes.txt", "text/plain", textData),
              blob: textData,
              mimeType: "text/plain"
            }
          },
          {
            type: "resource",
            resource: {
              uri: attachmentUriFor("archive.bin", "application/octet-stream", binaryData),
              blob: binaryData,
              mimeType: "application/octet-stream"
            }
          }
        ]
      }
    ]
  );
});

function attachmentUriFor(name: string, mimeType: string, data: string): string {
  const id = createHash("sha256").update(JSON.stringify([name, mimeType, data])).digest("hex");
  return `urn:copilot-web:attachment:${id}:${encodeURIComponent(name)}`;
}

function persistedAttachmentReference(uri: string): JsonObject {
  return {
    type: "file",
    path: "/tmp/acp-resource-deleted.bin",
    displayName: uri.replace(/[^A-Za-z0-9.-]/g, "_")
  };
}

test("stores non-image attachments for history and removes them with the conversation", async (t) => {
  const server = await startTestServer(t, {
    nativeMessages: true,
    nativeHistory: {},
    nativeSessionDelete: true
  });
  const text = "prompt with restorable attachments";
  const expected = [
    {
      name: "Bericht (final) \u00fc.txt",
      mimeType: "text/plain",
      data: Buffer.from("attachment text").toString("base64")
    },
    {
      name: "archive.bin",
      mimeType: "application/octet-stream",
      data: Buffer.from([0, 1, 2]).toString("base64")
    }
  ];
  const response = await server.post("messages", {
    text,
    attachments: [expected[0], { name: "archive.bin", data: expected[1]?.data }]
  });
  assert.equal(response.status, 200);

  const sessionDirectory = path.join(server.attachmentsDirectory, server.sessionId);
  const stored = await Promise.all((await readdir(sessionDirectory)).sort().map(async (file) => (
    JSON.parse(await readFile(path.join(sessionDirectory, file), "utf8")) as unknown
  )));
  assert.deepEqual(
    stored.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    [...expected].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
  );

  const loadedResponse = await server.post("load", { historyPaging: true });
  assert.equal(loadedResponse.status, 200);
  const loaded: unknown = await loadedResponse.json();
  assert.ok(isRecord(loaded) && Array.isArray(loaded.nativeMessages));
  const user = loaded.nativeMessages.filter(isRecord)
    .find((message) => message.role === "user" && message.content === text);
  assert.deepEqual(user?.attachments, expected);

  await server.removeSdk();
  const deleted = await fetch(
    `${server.baseUrl}/api/sessions/${encodeURIComponent(server.sessionId)}`,
    { method: "DELETE", headers: server.headers }
  );
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true });
  assert.equal(existsSync(sessionDirectory), false);
});

test("restores images from CLI asset references on reload and after server restart", async (t) => {
  const server = await startTestServer(t, { nativeMessages: true, nativeHistory: {} });
  const image = {
    name: "diagram.png",
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII="
  };
  const file = {
    name: "notes.txt",
    mimeType: "text/plain",
    data: Buffer.from("notes").toString("base64")
  };
  assert.equal((await server.post("messages", {
    text: "Prompt with image and file",
    attachments: [image, file]
  })).status, 200);
  const renamedImage = { ...image, name: "same-image-different-name.png" };
  assert.equal((await server.post("messages", { attachments: [renamedImage] })).status, 200);
  assert.equal((await server.post("messages", { text: "Prompt without attachments" })).status, 200);

  const checkHistory = async (target: typeof server, body: JsonObject) => {
    const response = await target.post("load", body);
    assert.equal(response.status, 200);
    const loaded: unknown = await response.json();
    assert.ok(isRecord(loaded) && Array.isArray(loaded.nativeMessages));
    const users = loaded.nativeMessages.filter(isRecord).filter((message) => message.role === "user");
    assert.deepEqual(users.map(({ content, attachments }) => ({ content, attachments })), [
      { content: "Prompt with image and file", attachments: [image, file] },
      { content: "", attachments: [renamedImage] },
      { content: "Prompt without attachments", attachments: [] }
    ]);
  };
  await checkHistory(server, { historyPaging: true });

  const history: unknown = await server.nativeHistory();
  assert.ok(isRecord(history));
  const events = history[server.sessionId];
  assert.ok(Array.isArray(events));
  await server.stop();
  const restarted = await startTestServer(t, {
    existingSession: true,
    nativeHistory: { events: events.filter(isRecord) },
    reuseDirectory: server.directory
  });
  await checkHistory(restarted, { historyPaging: true });
  await checkHistory(restarted, { context: "default" });
});

test("restores stored non-image attachment contents from persisted CLI references", async (t) => {
  const restored = {
    name: "notes.txt",
    mimeType: "text/plain",
    data: Buffer.from("restored notes").toString("base64")
  };
  const tampered = {
    name: "tampered.txt",
    mimeType: "text/plain",
    data: Buffer.from("original").toString("base64")
  };
  const restoredUri = attachmentUriFor(restored.name, restored.mimeType, restored.data);
  const tamperedUri = attachmentUriFor(tampered.name, tampered.mimeType, tampered.data);
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: {
      events: [{
        id: "persisted-user-event",
        type: "user.message",
        timestamp: "2026-10-13T12:00:00.000Z",
        parentId: null,
        data: {
          messageId: "native-user-1",
          content: "Historical prompt with files",
          attachments: [
            persistedAttachmentReference(restoredUri),
            persistedAttachmentReference(tamperedUri),
            persistedAttachmentReference("urn:copilot-web:attachment:0:legacy.txt")
          ]
        }
      }]
    }
  });
  const sessionDirectory = path.join(server.attachmentsDirectory, server.sessionId);
  await mkdir(sessionDirectory, { recursive: true });
  const storedId = (uri: string) => uri.split(":")[3];
  await writeFile(path.join(sessionDirectory, `${storedId(restoredUri)}.json`), JSON.stringify(restored));
  await writeFile(
    path.join(sessionDirectory, `${storedId(tamperedUri)}.json`),
    JSON.stringify({ ...tampered, data: Buffer.from("changed!").toString("base64") })
  );

  for (const body of [{ context: "default" }, { historyPaging: true }]) {
    const response = await server.post("load", body);
    assert.equal(response.status, 200);
    const loaded: unknown = await response.json();
    assert.ok(isRecord(loaded) && Array.isArray(loaded.nativeMessages));
    const user = loaded.nativeMessages.filter(isRecord)
      .find((message) => message.messageId === "native-user-1");
    assert.deepEqual(user?.attachments, [restored], JSON.stringify(body));
  }
});

test("previews local project files and denies paths outside the projects directory", async (t) => {
  const server = await startTestServer(t);
  const filePath = path.join(server.projectsDirectory, "src", "example.ts");
  const text = "export const previewValue = 42;\n";
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text);

  const endpoint = (reference: string) => (
    `${server.baseUrl}/api/file-preview?${new URLSearchParams({ path: reference })}`
  );
  const relativeResponse = await fetch(endpoint("src/example.ts#L1"), {
    headers: server.headers
  });
  assert.equal(relativeResponse.status, 200);
  assert.deepEqual(await relativeResponse.json(), {
    name: "example.ts",
    mimeType: "text/plain",
    text,
    version: createHash("sha256").update(text).digest("hex")
  });

  const absoluteResponse = await fetch(endpoint(pathToFileURL(filePath).href), {
    headers: server.headers
  });
  assert.equal(absoluteResponse.status, 200);
  assert.deepEqual(await absoluteResponse.json(), {
    name: "example.ts",
    mimeType: "text/plain",
    text,
    version: createHash("sha256").update(text).digest("hex")
  });

  const outsidePath = path.join(path.dirname(server.projectsDirectory), "outside.txt");
  await writeFile(outsidePath, "must not be exposed");
  const outsideResponse = await fetch(endpoint(outsidePath), { headers: server.headers });
  assert.equal(outsideResponse.status, 403);

  const unauthorizedResponse = await fetch(endpoint("src/example.ts"));
  assert.equal(unauthorizedResponse.status, 401);

  const allowAllServer = await startTestServer(t, { allowAll: true });
  const allowedOutsidePath = path.join(path.dirname(allowAllServer.projectsDirectory), "outside.txt");
  await writeFile(allowedOutsidePath, "preview allowed");
  const allowedOutsideResponse = await fetch(
    `${allowAllServer.baseUrl}/api/file-preview?${new URLSearchParams({ path: allowedOutsidePath })}`,
    { headers: allowAllServer.headers }
  );
  assert.equal(allowedOutsideResponse.status, 200);
  assert.deepEqual(await allowedOutsideResponse.json(), {
    name: "outside.txt",
    mimeType: "text/plain",
    text: "preview allowed",
    version: createHash("sha256").update("preview allowed").digest("hex")
  });
});

test("saves edits to text previews, refusing stale and binary files and outside files without allow-all", async (t) => {
  const server = await startTestServer(t);
  const endpoint = `${server.baseUrl}/api/file-preview`;
  const versionOf = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
  const previewOf = async (reference: string): Promise<JsonObject> => {
    const response = await fetch(`${endpoint}?${new URLSearchParams({ path: reference })}`, {
      headers: server.headers
    });
    assert.equal(response.status, 200);
    const preview: unknown = await response.json();
    assert.ok(isRecord(preview));
    return preview;
  };
  const saveRequest = (body: Record<string, unknown>) => fetch(endpoint, {
    method: "PUT",
    headers: { ...server.headers, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

  const notesPath = path.join(server.projectsDirectory, "notes", "todo.txt");
  await mkdir(path.dirname(notesPath), { recursive: true });
  await writeFile(notesPath, "first\nsecond\n");
  const original = await previewOf("notes/todo.txt");
  assert.deepEqual(original, {
    name: "todo.txt",
    mimeType: "text/plain",
    text: "first\nsecond\n",
    version: versionOf("first\nsecond\n")
  });

  const saved = await saveRequest({ path: "notes/todo.txt", content: "first\nchanged\n", version: original.version });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), {
    name: "todo.txt",
    mimeType: "text/plain",
    text: "first\nchanged\n",
    version: versionOf("first\nchanged\n")
  });
  assert.equal(await readFile(notesPath, "utf8"), "first\nchanged\n");

  // A save based on an earlier version must not overwrite a change made after it was opened.
  await writeFile(notesPath, "agent edit\n");
  const stale = await saveRequest({
    path: "notes/todo.txt",
    content: "user edit\n",
    version: versionOf("first\nchanged\n")
  });
  assert.equal(stale.status, 409);
  const staleBody: JsonObject = await stale.json();
  assert.equal(staleBody.code, "file_changed");
  assert.equal(await readFile(notesPath, "utf8"), "agent edit\n");

  // The editor sends LF, but a CRLF file keeps its line endings.
  const batPath = path.join(server.projectsDirectory, "windows.bat");
  await writeFile(batPath, "echo one\r\necho two\r\n");
  const windows = await previewOf("windows.bat");
  const windowsSaved = await saveRequest({
    path: "windows.bat",
    content: "echo one\necho two\necho three\n",
    version: windows.version
  });
  assert.equal(windowsSaved.status, 200);
  assert.equal(await readFile(batPath, "utf8"), "echo one\r\necho two\r\necho three\r\n");

  // The preview omits a byte-order mark, and saving writes the file's own mark back.
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const bomPath = path.join(server.projectsDirectory, "bom.txt");
  await writeFile(bomPath, Buffer.concat([bom, Buffer.from("bom\n")]));
  const withBom = await previewOf("bom.txt");
  assert.equal(withBom.text, "bom\n");
  const bomSaved = await saveRequest({ path: "bom.txt", content: "bom edited\n", version: withBom.version });
  assert.equal(bomSaved.status, 200);
  assert.deepEqual(await readFile(bomPath), Buffer.concat([bom, Buffer.from("bom edited\n")]));

  const outsidePath = path.join(path.dirname(server.projectsDirectory), "outside-edit.txt");
  await writeFile(outsidePath, "outside");
  const outsideSave = await saveRequest({ path: outsidePath, content: "changed", version: versionOf("outside") });
  assert.equal(outsideSave.status, 403);
  assert.equal(await readFile(outsidePath, "utf8"), "outside");

  const binaryPath = path.join(server.projectsDirectory, "data.bin");
  await writeFile(binaryPath, Buffer.from([0, 1, 2]));
  const binarySave = await saveRequest({
    path: "data.bin",
    content: "text",
    version: versionOf(Buffer.from([0, 1, 2]))
  });
  assert.equal(binarySave.status, 400);
  assert.deepEqual(await readFile(binaryPath), Buffer.from([0, 1, 2]));

  // With allow-all, files outside the projects directory are editable like any other previewed file.
  const allowAllServer = await startTestServer(t, { allowAll: true });
  const allowedOutsidePath = path.join(path.dirname(allowAllServer.projectsDirectory), "outside-allowed.txt");
  await writeFile(allowedOutsidePath, "readable");
  const allowedPreview: JsonObject = await (await fetch(
    `${allowAllServer.baseUrl}/api/file-preview?${new URLSearchParams({ path: allowedOutsidePath })}`,
    { headers: allowAllServer.headers }
  )).json();
  const allowAllSave = await fetch(`${allowAllServer.baseUrl}/api/file-preview`, {
    method: "PUT",
    headers: { ...allowAllServer.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ path: allowedOutsidePath, content: "edited", version: allowedPreview.version })
  });
  assert.equal(allowAllSave.status, 200);
  assert.equal(await readFile(allowedOutsidePath, "utf8"), "edited");
});

test("retries conversation creation and prompts without repeating accepted work", async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, promptDelayMs: 200, failReload: true
  });
  const stream = openEventStream(server.baseUrl, server.headers);
  t.after(() => stream.close());
  const deadline = Date.now() + 5_000;
  while (!stream.events.some((event) => event.event === "ready")) {
    assert.ok(Date.now() < deadline, "Event stream did not become ready");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const ready = stream.events.find((event) => event.event === "ready")?.data;
  assert.ok(isRecord(ready) && typeof ready.requestScope === "string");
  const post = (route: string, id: string, body: JsonObject, scope = ready.requestScope) => fetch(
    `${server.baseUrl}${route}`, {
      method: "POST",
      headers: {
        ...server.headers,
        "X-Copilot-Request-Id": id,
        "X-Copilot-Request-Scope": String(scope)
      },
      body: JSON.stringify(body)
    }
  );
  const creationsBefore = (await server.requests())
    .filter((request) => request.method === "session/new").length;
  const creations = await Promise.all([
    post("/api/sessions", "create-once", { context: "default" }),
    post("/api/sessions", "create-once", { context: "default" })
  ]);
  assert.deepEqual(creations.map((response) => response.status), [201, 201]);
  const created: unknown = await creations[0]?.json();
  assert.ok(isRecord(created) && isRecord(created.session));
  assert.deepEqual(await creations[1]?.json(), created);
  assert.equal((await server.requests()).filter((request) => request.method === "session/new").length,
    creationsBefore + 1);
  const route = `/api/sessions/${String(created.session.sessionId)}/messages`;
  const body = { text: "Send only once", clientPromptId: "prompt-once" };
  const first = post(route, "prompt-once", body);
  await server.waitForPrompt(body.text);
  const duplicate = post(route, "prompt-once", body);
  assert.equal((await post(route, "prompt-once", { ...body, text: "Different message" })).status, 409);
  const replies = await Promise.all([first, duplicate]);
  assert.deepEqual(replies.map((response) => response.status), [200, 200]);
  assert.deepEqual(await replies[0]?.json(), await replies[1]?.json());
  assert.equal((await post(route, "prompt-once", body)).status, 200);
  assert.equal((await server.requests()).filter((request) => request.text === body.text).length, 1);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal((await post(route, "failed-once", {
      text: "/mcp reload", reconnect: true
    })).status, 500);
  }
  assert.equal((await server.requests()).filter((request) => request.text === "/mcp reload").length, 1);
  const stale = await post("/api/sessions", "stale-request", {}, "previous-server");
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as JsonObject).code, "server-restarted");
  assert.equal((await post("/api/sessions", "invalid:identifier", {})).status, 400);
  const invalid = { text: "Rejected", reconnect: "invalid" };
  assert.equal((await post(route, "evicted-later", invalid)).status, 400);
  assert.equal((await post(route, "evicted-later", { ...invalid, text: "Changed" })).status, 409);
  for (let index = 0; index < 256; index += 1) {
    assert.equal((await post(route, `newer-${index}`, invalid)).status, 400);
  }
  // The oldest settled result was evicted, so its identifier is no longer bound to the first body.
  assert.equal((await post(route, "evicted-later", { ...invalid, text: "Changed" })).status, 400);
});

test("returns errors when the compose MCP reload fails", async (t) => {
  const server = await startTestServer(t, { failReload: true });
  const response = await server.post("messages", { text: "/mcp reload", reconnect: true });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "MCP reload failed" });
  assert.deepEqual(
    (await server.requests()).filter((request) => request.method === "session/prompt"),
    [{ method: "session/prompt", text: "/mcp reload" }]
  );
});

test("rejects MCP reload if the native command is not advertised", async (t) => {
  const server = await startTestServer(t, { advertiseMcp: false });
  const before = await server.requests();
  const response = await server.post("messages", { text: "/mcp reload", reconnect: true });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: "This Copilot CLI does not advertise the native /mcp command through ACP"
  });
  assert.deepEqual(await server.requests(), before);
});

test("waits for delayed native commands on both new and recovered sessions", async (t) => {
  const server = await startTestServer(t, { commandDelayMs: 250 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await server.post("messages", { text: "/mcp reload", reconnect: true });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { stopReason: "end_turn" });
    assert.equal(await server.starts(), String(attempt + 1));
    if (attempt === 0) {
      const crash = await server.post("messages", { text: "crash" });
      assert.equal(crash.status, 500);
    }
  }
  assert.equal(
    (await server.requests()).filter((request) => request.text === "/mcp reload").length,
    2
  );
});

test("times out explicitly if command metadata never arrives", { timeout: 10_000 }, async (t) => {
  const server = await startTestServer(t, { missingCommandMetadata: true });
  const response = await server.post("messages", { text: "/mcp reload", reconnect: true });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: "Timed out waiting for Copilot's native command metadata"
  });
  assert.equal(
    (await server.requests()).filter((request) => request.method === "session/prompt").length,
    0
  );
});

test("cancels compose MCP reload while waiting for command metadata", async (t) => {
  const server = await startTestServer(t, { commandDelayMs: 1_000 });
  const reload = server.post("messages", { text: "/mcp reload", reconnect: true });
  const deadline = Date.now() + 2_000;
  while (true) {
    const response = await fetch(`${server.baseUrl}/api/sessions/session-1/status`, {
      headers: server.headers
    });
    const status: unknown = await response.json();
    assert.ok(isRecord(status));
    if (status.busy === true) break;
    assert.ok(Date.now() < deadline, "Recovery did not start");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal((await server.post("cancel", {})).status, 202);
  const response = await reload;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { stopReason: "cancelled" });
  assert.equal(
    (await server.requests()).filter((request) => request.method === "session/prompt").length,
    0
  );
});

function replayUpdates(value: unknown): JsonObject[] {
  assert.ok(isRecord(value) && Array.isArray(value.replayUpdates));
  assert.ok(value.replayUpdates.every(isRecord));
  return value.replayUpdates;
}

const nativeImageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=";

function nativeHistoryEvents(): JsonObject[] {
  return [
    {
      id: "persisted-user-event",
      type: "user.message",
      timestamp: "2026-10-13T12:00:00.000Z",
      parentId: null,
      data: {
        messageId: "native-user-1",
        content: "Native historical prompt",
        attachments: [{
          type: "blob",
          displayName: "diagram.png",
          mimeType: "image/png",
          data: nativeImageData
        }]
      }
    },
    {
      id: "persisted-assistant-event",
      type: "assistant.message",
      timestamp: "2026-10-13T12:00:05.123Z",
      parentId: "persisted-user-event",
      data: {
        messageId: "native-assistant-1",
        content: "Native historical reply"
      }
    },
    {
      id: "persisted-subagent-event",
      type: "assistant.message",
      agentId: "subagent-1",
      timestamp: "2026-10-13T12:00:06.000Z",
      parentId: "persisted-assistant-event",
      data: {
        messageId: "native-subagent-1",
        content: "This subagent message is not part of the root transcript"
      }
    }
  ];
}

test("loads root-agent native history sequentially with IDs, timestamps, and attachments", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events: nativeHistoryEvents(), pageSize: 1 }
  });
  const response = await server.post("load", { context: "default" });
  assert.equal(response.status, 200);
  const loaded: unknown = await response.json();
  assert.ok(isRecord(loaded));
  assert.equal(loaded.nativeMessagesActive, true);
  assert.ok(Array.isArray(loaded.nativeMessages));
  assert.equal(loaded.nativeMessages.length, 2);

  const user = loaded.nativeMessages[0];
  const assistant = loaded.nativeMessages[1];
  assert.ok(isRecord(user) && isRecord(assistant));
  assert.equal(user.messageId, "native-user-1");
  assert.equal(user.content, "Native historical prompt");
  assert.ok(Array.isArray(user.attachments));
  assert.deepEqual(user.attachments[0], {
    name: "diagram.png",
    mimeType: "image/png",
    data: nativeImageData
  });
  assert.equal(assistant.messageId, "native-assistant-1");
  assert.equal(assistant.content, "Native historical reply");
  assert.equal(assistant.timestamp, "2026-10-13T12:00:05.123Z");
  assert.equal(assistant.completion, "completed");

  const reads = (await server.historyReads()).filter((request) => (
    isRecord(request) && request.sessionId === "session-1"
  ));
  assert.deepEqual(reads.map((request) => (
    isRecord(request) ? request.cursor ?? null : null
  )), [null, "1", "2"]);
  const connection: unknown = await server.sdkConnection();
  assert.ok(isRecord(connection));
  assert.equal(String(connection.path).endsWith("copilot-fake"), true);
  assert.deepEqual(connection.args, []);
});

test("does not read a persisted journal for an empty unprompted conversation", async (t) => {
  const server = await startTestServer(t, {
    nativeHistory: { events: [] }
  });
  const response = await server.post("load", { context: "default" });
  assert.equal(response.status, 200);
  const loaded: unknown = await response.json();
  assert.ok(isRecord(loaded) && Array.isArray(loaded.nativeMessages));
  assert.equal(loaded.nativeMessagesActive, true);
  assert.deepEqual(loaded.nativeMessages, []);
  assert.equal(
    (await server.historyReads()).filter((request) => (
      isRecord(request) && request.sessionId === server.sessionId
    )).length,
    0
  );
});

for (const oversized of [false, true]) {
  test(`refreshes a new active conversation ${
    oversized ? "without treating a bounded tail as complete" : "before its journal can be read"
  }`, async (t) => {
    const server = await startTestServer(t, {
      nativeMessages: true,
      nativeHistory: { readError: true },
      promptDelayMs: 1_000
    });
    const stream = openEventStream(server.baseUrl, server.headers);
    t.after(() => stream.close());
    const deadline = Date.now() + 5_000;
    while (!stream.events.some((event) => event.event === "ready")) {
      assert.ok(Date.now() < deadline, "Event stream was not ready");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const text = "New live conversation";
    const prompt = server.post("messages", {
      text,
      clientPromptId: "first-live-prompt",
      ...(oversized ? { attachments: [{
        name: "large.png", mimeType: "image/png", data: Buffer.alloc(160 * 1024, 1).toString("base64")
      }] } : {})
    });
    await server.waitForPrompt(text);
    while (!stream.events.some((event) => event.event === "native-message" &&
      isRecord(event.data) && event.data.role === "user")) {
      assert.ok(Date.now() < deadline, "Native user message was not received");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const response = await server.post("load", { historyPaging: true });
    assert.equal(response.status, oversized ? 503 : 200);
    const loaded: unknown = await response.json();
    assert.ok(isRecord(loaded));
    if (!oversized) {
      assert.equal(loaded.busy, true);
      assert.equal(loaded.nativeMessagesActive, true);
      assert.ok(isRecord(loaded.history));
      assert.equal(loaded.history.hasMore, false);
      assert.ok(Array.isArray(loaded.nativeMessages));
      assert.equal(loaded.nativeMessages.filter(isRecord)
        .find((message) => message.role === "user")?.content, text);
      assert.equal((await server.historyReads()).filter((request) =>
        isRecord(request) && request.sessionId === server.sessionId).length, 0);
    }
    assert.equal((await prompt).status, 200);
    assert.equal((await server.requests()).filter((request) => request.method === "session/prompt").length, 1);
    assert.equal((await server.requests()).filter((request) => request.method === "session/load").length, 0);
  });
}

function openEventStream(baseUrl: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const events: Array<{ event: string; data: unknown }> = [];
  void (async () => {
    try {
      const response = await fetch(`${baseUrl}/api/events`, { headers, signal: controller.signal });
      const reader = response.body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let separator = buffer.indexOf("\n\n");
        while (separator >= 0) {
          const block = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (event && data) {
            events.push({ event, data: JSON.parse(data) as unknown });
          }
          separator = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // The stream is aborted when the test finishes.
    }
  })();
  return { events, close: () => controller.abort() };
}

test("merges events buffered during a persisted-history read", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    promptDelayMs: 250,
    nativeHistory: {
      events: nativeHistoryEvents().slice(0, 2),
      readDelayMs: 1_000
    }
  });
  const stream = openEventStream(server.baseUrl, server.headers);
  t.after(stream.close);
  const streamDeadline = Date.now() + 2_000;
  while (!stream.events.some((event) => event.event === "ready")) {
    assert.ok(Date.now() < streamDeadline, "Event stream did not connect");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  let loadFinished = false;
  const loading = server.post("load", { context: "default" }).finally(() => {
    loadFinished = true;
  });
  const deadline = Date.now() + 2_000;
  while (!(await server.historyReads()).some((request) => (
    isRecord(request) && request.sessionId === "session-1"
  ))) {
    assert.ok(Date.now() < deadline, "Persisted-history reading did not start");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const prompt = server.post("messages", {
    text: "arrive while history is loading",
    clientPromptId: "live-prompt-1"
  });
  assert.equal((await prompt).status, 200);
  const liveDeadline = Date.now() + 2_000;
  let liveFinal: { event: string; data: unknown } | undefined;
  while (!liveFinal) {
    liveFinal = stream.events.find((event) => (
      event.event === "native-message" &&
      isRecord(event.data) &&
      event.data.role === "assistant" &&
      event.data.completion === "completed" &&
      event.data.content === "Done."
    ));
    assert.ok(Date.now() < liveDeadline, "The live reply was not published during the load");
    if (!liveFinal) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(loadFinished, false, "The live reply should arrive while history is still loading");
  assert.ok(isRecord(liveFinal.data));
  assert.equal(liveFinal.data.timestamp, "2026-10-14T10:00:00.300Z");

  const response = await loading;
  assert.equal(response.status, 200);
  const loaded: unknown = await response.json();
  assert.ok(isRecord(loaded) && Array.isArray(loaded.nativeMessages));
  const messages = loaded.nativeMessages.filter(isRecord);
  assert.equal(messages.length, 4);
  const liveUser = messages.find((message) => message.clientPromptId === "live-prompt-1");
  const liveAssistant = messages.find((message) => (
    message.role === "assistant" && message.content === "Done."
  ));
  assert.equal(liveUser?.content, "arrive while history is loading");
  assert.equal(liveAssistant?.timestamp, "2026-10-14T10:00:00.300Z");
});

test("falls back to ACP replay when native history is unavailable", async (t) => {
  for (const [name, nativeHistory] of [
    ["unsupported API", { events: nativeHistoryEvents(), unsupported: true }],
    ["read failure", { events: nativeHistoryEvents(), readError: true }],
    ["expired cursor", { events: nativeHistoryEvents(), pageSize: 1, cursorExpired: true }]
  ] as const) {
    await t.test(name, async (t) => {
      const server = await startTestServer(t, {
        existingSession: true,
        nativeMessages: true,
        nativeHistory
      });
      const response = await server.post("load", { context: "default" });
      assert.equal(response.status, 200);
      const loaded: unknown = await response.json();
      assert.ok(isRecord(loaded));
      assert.equal(loaded.nativeMessagesActive, false);
      const replay = replayUpdates(loaded);
      const idlessUser = replay.find((params) => (
        isRecord(params.update) &&
        params.update.sessionUpdate === "user_message_chunk"
      ));
      const idlessAssistant = replay.find((params) => (
        isRecord(params.update) &&
        params.update.sessionUpdate === "agent_message_chunk"
      ));
      assert.ok(idlessUser && isRecord(idlessUser.update));
      assert.ok(idlessAssistant && isRecord(idlessAssistant.update));
      assert.equal(idlessUser.update.messageId, undefined);
      assert.equal(idlessAssistant.update.messageId, undefined);
      assert.equal(idlessAssistant.timestamp, undefined);
    });
  }
});

test("keeps repeated final events idempotent and marks command-only replies as untimed", async (t) => {
  const server = await startTestServer(t, {
    nativeMessages: true,
    nativeHistory: { events: [], timestamp: "2026-10-14T10:00:00.000Z" },
    promptDelayMs: 20
  });
  const stream = openEventStream(server.baseUrl, server.headers);
  t.after(stream.close);
  const streamDeadline = Date.now() + 2_000;
  while (!stream.events.some((event) => event.event === "ready")) {
    assert.ok(Date.now() < streamDeadline, "Event stream did not connect");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const createdResponse = await fetch(`${server.baseUrl}/api/sessions`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ context: "default" })
  });
  assert.equal(createdResponse.status, 201);
  const created: unknown = await createdResponse.json();
  assert.ok(isRecord(created) && isRecord(created.session));
  const sessionId = String(created.session.sessionId);

  const prompt = await server.post("messages", {
    text: "native live response",
    clientPromptId: "live-prompt-2"
  }, sessionId);
  assert.equal(prompt.status, 200);
  const loadedResponse = await server.post("load", { context: "default" }, sessionId);
  assert.equal(loadedResponse.status, 200);
  const loaded: unknown = await loadedResponse.json();
  assert.ok(isRecord(loaded) && Array.isArray(loaded.nativeMessages));
  const messages = loaded.nativeMessages.filter(isRecord);
  assert.equal(messages.length, 2);
  assert.equal(messages[0]?.clientPromptId, "live-prompt-2");
  assert.equal(messages[1]?.content, "Done.");
  assert.equal(messages[1]?.timestamp, "2026-10-14T10:00:00.300Z");

  const reloadReply = "MCP configuration reloaded and servers restarted.";
  const reload = await server.post("messages", {
    text: "/mcp reload",
    reconnect: true,
    clientPromptId: "reload-prompt-1"
  }, sessionId);
  assert.equal(reload.status, 200);
  const liveDeadline = Date.now() + 2_000;
  const liveCommandReply = () => stream.events.find((event) => (
    event.event === "session-update" &&
    isRecord(event.data) &&
    event.data.nativeCommand === true &&
    isRecord(event.data.update) &&
    isRecord(event.data.update.content) &&
    event.data.update.content.text === reloadReply
  ));
  while (!liveCommandReply()) {
    assert.ok(Date.now() < liveDeadline, "The command reply was not published");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(stream.events.some((event) => (
    event.event === "session-update" && isRecord(event.data) && event.data.nativeFallback === true
  )), false);

  const afterReload = await server.post("load", { context: "default" }, sessionId);
  assert.equal(afterReload.status, 200);
  const reloaded: unknown = await afterReload.json();
  assert.ok(isRecord(reloaded) && Array.isArray(reloaded.nativeMessages));
  assert.equal(reloaded.nativeMessages.some((message) => (
    isRecord(message) && message.content === reloadReply
  )), false);
  const chatReplay = replayUpdates(reloaded).filter((params) => (
    isRecord(params.update) &&
    (params.update.sessionUpdate === "user_message_chunk" ||
      params.update.sessionUpdate === "agent_message_chunk")
  )).map((params) => ({
    command: params.nativeCommand === true,
    text: isRecord(params.update) && isRecord(params.update.content)
      ? params.update.content.text
      : undefined
  }));
  assert.deepEqual(chatReplay, [
    { command: false, text: "native live response" },
    { command: false, text: "Done." },
    { command: true, text: "/mcp reload" },
    { command: true, text: reloadReply }
  ]);
});

test("recovers native message identity and timestamps after the ACP process restarts", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events: nativeHistoryEvents(), pageSize: 1 }
  });
  const beforeResponse = await server.post("load", { context: "default" });
  assert.equal(beforeResponse.status, 200);
  const before: unknown = await beforeResponse.json();
  assert.ok(isRecord(before) && Array.isArray(before.nativeMessages));
  const beforeMessages = before.nativeMessages.filter(isRecord);
  const assistantBefore = beforeMessages.find((message) => message.role === "assistant");
  assert.equal(assistantBefore?.messageId, "native-assistant-1");
  assert.equal(assistantBefore?.timestamp, "2026-10-13T12:00:05.123Z");

  assert.equal((await server.post("messages", { text: "crash" })).status, 500);
  const afterResponse = await server.post("load", { context: "default" });
  assert.equal(afterResponse.status, 200);
  const after: unknown = await afterResponse.json();
  assert.ok(isRecord(after) && Array.isArray(after.nativeMessages));
  const afterMessages = after.nativeMessages.filter(isRecord);
  const assistantAfter = afterMessages.find((message) => message.role === "assistant");
  assert.equal(afterMessages.length, beforeMessages.length);
  assert.equal(assistantAfter?.messageId, assistantBefore?.messageId);
  assert.equal(assistantAfter?.timestamp, assistantBefore?.timestamp);
  assert.equal(await server.starts(), "2");
});

test("rebuilds crash-recovery history once and preserves the current prompt", async (t) => {
  for (const body of [
    { text: "/mcp reload", reconnect: true },
    { text: "continue after a crash" },
    {
      text: "continue after a crash with an image",
      attachments: [{
        name: "image.png",
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII="
      }]
    }
  ]) {
    await t.test(body.text, async (t) => {
      const server = await startTestServer(t, { existingSession: true });
      const initial = await server.post("load", { context: "default" });
      assert.equal(initial.status, 200);
      assert.equal(
        replayUpdates(await initial.json()).filter((params) => (
          isRecord(params.update) && params.update.messageId === "history-assistant"
        )).length,
        1
      );
      assert.equal((await server.post("messages", { text: "crash" })).status, 500);
      const recovery = await server.post("messages", body);
      assert.equal(recovery.status, 200);
      const loaded = await server.post("load", { context: "default" });
      assert.equal(loaded.status, 200);
      const replay = replayUpdates(await loaded.json());
      assert.equal(
        replay.filter((params) => isRecord(params.update) && params.update.messageId === "history-assistant").length,
        1
      );
      const messages = replay.filter((params) => (
        isRecord(params.update) && params.update.sessionUpdate === "user_message_chunk"
      ));
      assert.equal(messages.length, 2 + (body.attachments?.length ?? 0));
      const current = messages[1]?.update;
      assert.ok(isRecord(current) && isRecord(current.content));
      assert.equal(current.content.text, body.text);
      if (body.attachments) {
        const image = messages[2]?.update;
        assert.ok(isRecord(image));
        assert.deepEqual(image.content, {
          type: "image",
          data: body.attachments[0]?.data,
          mimeType: "image/png"
        });
      }
      assert.equal(await server.starts(), "2");
    });
  }
});

test("shares concurrent session loads instead of replaying history twice", async (t) => {
  const server = await startTestServer(t, { existingSession: true, loadDelayMs: 100 });
  const responses = await Promise.all([
    server.post("load", { context: "default" }),
    server.post("load", { context: "default" })
  ]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(
      replayUpdates(await response.json()).filter((params) => (
        isRecord(params.update) && params.update.messageId === "history-assistant"
      )).length,
      1
    );
  }
  assert.equal(
    (await server.requests()).filter((request) => request.method === "session/load").length,
    1
  );
});

test("keeps cached history intact when a recovery load fails after partial replay", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    loadDelayMs: 200,
    failRecoveryLoads: true
  });
  assert.equal((await server.post("load", { context: "default" })).status, 200);
  assert.equal((await server.post("messages", { text: "crash" })).status, 500);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const recovering = server.post("messages", { text: "/mcp reload", reconnect: true });
    const deadline = Date.now() + 2_000;
    while (
      (await server.requests()).filter((request) => request.method === "session/load").length <
      attempt + 2
    ) {
      assert.ok(Date.now() < deadline, "Recovery load did not start");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const snapshot = await server.post("load", { context: "default" });
    assert.equal(snapshot.status, 200);
    const loaded: unknown = await snapshot.json();
    assert.ok(isRecord(loaded) && loaded.busy === true);
    assert.equal(
      replayUpdates(loaded).filter((params) => (
        isRecord(params.update) && params.update.messageId === "history-assistant"
      )).length,
      1
    );
    const response = await recovering;
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Session load failed" });
  }
});

test("cancels MCP reload without sending an additional prompt", async (t) => {
  const server = await startTestServer(t);
  const reload = server.post("messages", { text: "/mcp reload", reconnect: true });
  const deadline = Date.now() + 2_000;
  while (!(await server.requests()).some((request) => request.text === "/mcp reload")) {
    assert.ok(Date.now() < deadline, "MCP reload did not start");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const conflicting = await server.post("messages", { text: "concurrent prompt" });
  assert.equal(conflicting.status, 409);
  const cancellation = await server.post("cancel", {});
  assert.equal(cancellation.status, 202);
  const response = await reload;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { stopReason: "cancelled" });
  assert.equal(
    (await server.requests()).filter((request) => request.method === "session/prompt").length,
    1
  );
});

const chromePath = process.env.CHROME_BIN ?? (
  process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "/usr/bin/google-chrome"
);

async function startTestBrowser(
  t: TestContext,
  baseUrl: string,
  preloadScript?: string,
  options: { eyeCareDefault?: boolean } = {}
) {
  const profile = await mkdtemp(path.join(tmpdir(), "copilot-web-browser-test-"));
  const browser = spawn(chromePath, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "about:blank"
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let socket: WebSocket | undefined;
  const pending = new Map<number, {
    resolve: (value: JsonObject) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  registerResourceCleanup(t, async () => {
    socket?.close();
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("Browser closed"));
    }
    if (browser.exitCode === null && browser.signalCode === null) {
      const closed = new Promise<void>((resolve) => browser.once("close", () => resolve()));
      browser.kill("SIGTERM");
      await closed;
    }
    await rm(profile, { recursive: true, force: true });
  });

  const debuggerUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome did not start")), 5_000);
    let output = "";
    browser.stderr.setEncoding("utf8");
    browser.stderr.on("data", (chunk: string) => {
      output += chunk;
      const match = output.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    browser.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    browser.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited:\n${output}`));
    });
  });
  socket = new WebSocket(debuggerUrl);
  socket.addEventListener("message", (event) => {
    const message: unknown = JSON.parse(String(event.data));
    if (!isRecord(message) || typeof message.id !== "number") {
      return;
    }
    const request = pending.get(message.id);
    if (!request) {
      return;
    }
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (isRecord(message.error)) {
      request.reject(new Error(String(message.error.message)));
    } else {
      request.resolve(isRecord(message.result) ? message.result : {});
    }
  });
  await new Promise<void>((resolve, reject) => {
    socket?.addEventListener("open", () => resolve(), { once: true });
    socket?.addEventListener("error", () => reject(new Error("Chrome connection failed")), { once: true });
  });
  let nextId = 0;
  const command = (method: string, params: JsonObject = {}, sessionId?: string) => (
    new Promise<JsonObject>((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chrome request timed out: ${method}`));
      }, 5_000);
      pending.set(id, { resolve, reject, timer });
      socket?.send(JSON.stringify({
        id,
        method,
        params,
        ...(sessionId ? { sessionId } : {})
      }));
    })
  );
  const target = await command("Target.createTarget", { url: "about:blank" });
  assert.equal(typeof target.targetId, "string");
  const attached = await command("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  assert.equal(typeof attached.sessionId, "string");
  const sessionId = String(attached.sessionId);
  await command("Page.enable", {}, sessionId);
  await command("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.testBrowserErrors = [];
      window.addEventListener("error", (event) => window.testBrowserErrors.push(event.message));
      window.addEventListener("unhandledrejection", (event) => window.testBrowserErrors.push(String(event.reason)));`
  }, sessionId);
  if (!options.eyeCareDefault) {
    // Eye care pop-ups would cover unrelated tests that run during its weekday schedule.
    await command("Page.addScriptToEvaluateOnNewDocument", {
      source: `try {
        if (window.localStorage.getItem("copilot-web-eye-care") === null) {
          window.localStorage.setItem("copilot-web-eye-care", "false");
        }
      } catch {}`
    }, sessionId);
  }
  if (preloadScript) {
    await command("Page.enable", {}, sessionId);
    await command("Page.addScriptToEvaluateOnNewDocument", { source: preloadScript }, sessionId);
  }
  await command("Page.navigate", { url: baseUrl }, sessionId);
  const evaluate = async (expression: string): Promise<unknown> => {
    const result = await command("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true
    }, sessionId);
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return isRecord(result.result) ? result.result.value : undefined;
  };
  // A poll that overlaps a navigation fails with "navigated or closed"; the next poll sees the new page.
  const conditionHolds = (expression: string): Promise<boolean> => evaluate(expression).then(
    (value) => value === true,
    (error: unknown) => {
      if (error instanceof Error && error.message.includes("navigated or closed")) {
        return false;
      }
      throw error;
    }
  );
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    // Full-suite runs share CPU with parallel test files and other load; 10s was too tight for slow browser updates.
    const deadline = Date.now() + timeoutMs;
    while (!await conditionHolds(expression)) {
      if (Date.now() >= deadline) {
        const details = await evaluate(`({
          transcript: document.querySelector("#messages")?.textContent.slice(0, 2000),
          cancelDisabled: document.querySelector("#cancel-prompt")?.disabled,
          pending: JSON.parse(sessionStorage.getItem("copilot-web-pending-sends") ?? "[]")
            .map(({ id, reviewRequired, nativeMessageId }) => ({ id, reviewRequired, nativeMessageId })),
          errors: window.testBrowserErrors
        })`);
        assert.fail(`Browser condition not met: ${expression}\n${JSON.stringify(details)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  // Evaluating location.reload() directly can fail when the navigation finishes before the evaluation returns.
  const reload = async (): Promise<void> => {
    await evaluate(`window.reloadedBeforeTest = true`);
    await command("Page.reload", {}, sessionId);
    await waitFor(`!window.reloadedBeforeTest`);
  };
  return { command, sessionId, evaluate, waitFor, reload };
}

const trackPromptEvents = `
  const NativeEventSource = window.EventSource;
  window.promptEvents = [];
  window.EventSource = class extends NativeEventSource {
    constructor(url, options) {
      super(url, options);
      window.testEventSource = this;
      for (const type of ['session-prompt-started', 'session-prompt-complete']) {
        this.addEventListener(type, (event) => {
          window.promptEvents.push({ type, ...JSON.parse(event.data) });
        });
      }
    }
  };
`;

const holdSessionListResponse = `
  if (!window.nativeFetchForRaceTest) {
    window.nativeFetchForRaceTest = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      const url = typeof resource === 'string' ? resource : resource.url;
      if (
        !url.endsWith('/api/sessions') ||
        (init?.method ?? 'GET') !== 'GET' ||
        !window.holdNextSessionList
      ) {
        return window.nativeFetchForRaceTest(resource, init);
      }
      window.holdNextSessionList = false;
      const response = await window.nativeFetchForRaceTest(resource, init);
      const payload = await response.json();
      window.heldSessionList = payload;
      return new Promise((resolve) => {
        window.releaseSessionList = () => {
          if (typeof window.snapshotMarker === 'string') {
            payload.sessions.find((session) => (
              session.sessionId === window.markerSessionId
            )).title = window.snapshotMarker;
          }
          resolve(new Response(JSON.stringify(payload), {
            status: response.status,
            headers: response.headers
          }));
        };
      });
    };
  }
  window.heldSessionList = null;
  window.holdNextSessionList = true;
`;

const mockScreenWakeLock = `
  window.wakeLockTest = {
    requests: [], sentinels: [], visibility: 'visible',
    requestError: null, releaseError: null, delayRequest: false
  };
  Object.defineProperty(document, 'visibilityState', {
    get: () => window.wakeLockTest.visibility
  });
  Object.defineProperty(navigator, 'wakeLock', {
    value: {
      async request(type) {
        const state = window.wakeLockTest;
        state.requests.push(type);
        if (state.delayRequest) {
          state.delayRequest = false;
          await new Promise((resolve) => { state.resolveRequest = resolve; });
        }
        if (state.requestError) {
          throw new DOMException(state.requestError, 'NotAllowedError');
        }
        const sentinel = new EventTarget();
        sentinel.released = false;
        sentinel.releaseCalls = 0;
        sentinel.release = async () => {
          sentinel.releaseCalls += 1;
          if (state.releaseError) {
            throw new Error(state.releaseError);
          }
          sentinel.released = true;
          sentinel.dispatchEvent(new Event('release'));
        };
        state.sentinels.push(sentinel);
        return sentinel;
      }
    }
  });
`;

const mockEyeCareClock = `
  (() => {
    const NativeDate = window.Date;
    let offset = 0;
    class ControlledDate extends NativeDate {
      constructor(...args) {
        super(...(args.length === 0 ? [ControlledDate.now()] : args));
      }
      static now() {
        return NativeDate.now() + offset;
      }
    }
    window.Date = ControlledDate;
    window.setEyeCareClock = (year, monthIndex, day, hours, minutes, seconds = 0) => {
      offset = new NativeDate(year, monthIndex, day, hours, minutes, seconds).getTime() - NativeDate.now();
    };
  })();
`;

// Sets the eye care clock to a local time, then fires visibilitychange so the reminder check runs.
function moveEyeCareClock(...time: number[]): string {
  return `window.setEyeCareClock(${time.join(", ")}); document.dispatchEvent(new Event("visibilitychange"))`;
}

// Records each sound as it starts, with the counter text shown at that moment.
const mockEyeCareSounds = `
  window.eyeCareSounds = [];
  window.AudioContext = class {
    constructor() {
      this.currentTime = 0;
      this.destination = {};
      this.state = "running";
    }
    resume() {
      return Promise.resolve();
    }
    createGain() {
      return {
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect: (node) => node
      };
    }
    createOscillator() {
      const sounds = window.eyeCareSounds;
      let frequency = 0;
      return {
        type: "sine",
        frequency: { setValueAtTime: (value) => { frequency = value; } },
        connect: (node) => node,
        start() {
          sounds.push({
            type: this.type,
            frequency,
            count: document.querySelector("#eye-care-count").textContent,
            at: performance.now()
          });
        },
        stop() {}
      };
    }
  };
`;

const mockSpeechRecognition = `
  window.speechRecognitionTest = { instances: [], startErrorName: null };
  window.SpeechRecognition = class {
    constructor() {
      this.stopCalls = 0;
      window.speechRecognitionTest.instances.push(this);
    }
    start() {
      const errorName = window.speechRecognitionTest.startErrorName;
      if (errorName) {
        throw new DOMException('Microphone permission denied', errorName);
      }
      this.onstart?.({ type: 'start' });
    }
    stop() {
      this.stopCalls += 1;
      this.onend?.({ type: 'end' });
    }
    abort() {
      this.onend?.({ type: 'end' });
    }
    emit(transcripts) {
      const results = transcripts.map(({ transcript, isFinal }) => {
        const result = [{ transcript }];
        result.isFinal = isFinal;
        return result;
      });
      this.onresult?.({ results, resultIndex: 0 });
    }
  };
`;

const holdConversationDeletions = `
  window.heldConversationDeletions = new Map();
  window.filteredDeletionLists = 0;
  const nativeFetchForDeletionTest = window.fetch.bind(window);
  window.fetch = async (resource, init) => {
    const url = typeof resource === "string" ? resource : resource.url;
    if (init?.method === "DELETE" && url.startsWith("/api/sessions/")) {
      const sessionId = decodeURIComponent(url.slice("/api/sessions/".length));
      return new Promise((resolve) => {
        window.heldConversationDeletions.set(sessionId, async (failure, warnings) => {
          let response;
          if (failure) {
            response = new Response(JSON.stringify({ error: failure }), { status: 500 });
          } else {
            const result = await nativeFetchForDeletionTest(resource, init);
            response = new Response(JSON.stringify({
              ...await result.json(),
              ...(warnings ? { persistenceWarnings: warnings } : {})
            }), { status: result.status });
          }
          window.heldConversationDeletions.delete(sessionId);
          resolve(response);
        });
      });
    }
    const response = await nativeFetchForDeletionTest(resource, init);
    if (url === "/api/sessions" && (init?.method ?? "GET") === "GET") {
      const payload = await response.json();
      payload.sessions = payload.sessions.filter((session) => (
        !window.heldConversationDeletions.has(session.sessionId)
      ));
      if (window.heldConversationDeletions.size > 0) window.filteredDeletionLists += 1;
      return new Response(JSON.stringify(payload), { status: response.status });
    }
    return response;
  };
`;

test("branches a final Copilot reply into a nested conversation the user can open", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events: branchingConversationEvents() },
    aicUsageEvents: 2
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Final answer") && !document.querySelector("#send-prompt").disabled`);
  assert.equal(await evaluate(`document.querySelectorAll("#messages .message-branch").length`), 2);
  assert.equal(
    await evaluate(`Boolean(document.querySelector('[data-message-key="native:assistant:branch-tool-reply"] .message-branch'))`),
    true
  );

  await evaluate(`document.querySelector('[data-message-key="native:assistant:branch-final-reply"] .message-branch').click()`);
  await waitFor(`Boolean(document.querySelector(".session-item-row.is-nested .session-item")) && Boolean(document.querySelector(".branch-origin"))`);
  const branchId = await evaluate(`document.querySelector(".session-item-row.is-nested .session-item").dataset.sessionId`);
  assert.match(String(branchId), /^session-branch-/);
  assert.equal(
    await evaluate(`document.querySelector(".session-item-row.is-nested").previousElementSibling.querySelector(".session-item").dataset.sessionId`),
    server.sessionId
  );
  await waitFor(`document.querySelector("button.session-item.active")?.dataset.sessionId === ${JSON.stringify(branchId)} && document.querySelector("#messages").textContent.includes("Final answer")`);
  assert.match(String(await evaluate(`document.querySelector(".branch-origin").textContent`)), /Branched from/);
  // The CLI replays the fork marker over ACP; the transcript must show the history, not that marker.
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("Forked from")`), false);
  // The branch counts only credits spent since it was created; the 1.75 it copied stays with the original.
  await waitFor(`document.querySelector("#usage-aic").textContent === "0 cr · session 1.75 / 5 cr"`);
  assert.match(
    String(await evaluate(`document.querySelector(".branch-origin").textContent`)),
    /1\.75 cr of earlier history not counted here/
  );
  await waitFor(`!document.querySelector("#prompt-input").disabled`);
  await evaluate(`
    const input = document.querySelector("#prompt-input");
    input.value = "branch follow-up";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#composer").requestSubmit();
  `);
  await server.waitForPrompt("branch follow-up");
  await waitFor(`document.querySelector("#usage-aic").textContent === "2 cr · session 3.75 / 5 cr"`);
  assert.equal(
    (await server.requests()).find((request) => request.text === "branch follow-up")?.sessionId,
    branchId
  );

  await evaluate(`document.querySelector(".branch-origin-link").click()`);
  await waitFor(`document.querySelector("button.session-item.active")?.dataset.sessionId === ${JSON.stringify(server.sessionId)}`);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("offers forks from completed replies without waiting for Copilot to go idle", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 40_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events: branchingConversationEvents() }
  });
  await server.pausePromptResponse(true);
  await server.pausePromptCompletion(true);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Final answer") && !document.querySelector("#send-prompt").disabled`);
  await evaluate(`
    const input = document.querySelector("#prompt-input");
    input.value = "keep working";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#composer").requestSubmit();
  `);
  await server.waitForPrompt("keep working");
  await waitFor(`document.querySelector("#messages").textContent.includes("keep working") && document.querySelector("#send-prompt").title === "Interrupt current prompt and send"`);
  assert.equal(
    await evaluate(`document.querySelector('[data-message-key="native:assistant:branch-final-reply"] .message-branch').disabled`),
    false
  );
  await server.pausePromptCompletion(false);
  await waitFor(`
    [...document.querySelectorAll("#messages .message.assistant")].at(-1)?.textContent.includes("Done.") &&
    Boolean([...document.querySelectorAll("#messages .message.assistant")].at(-1)?.querySelector(".message-branch"))
  `);
  assert.equal(
    await evaluate(`document.querySelector('[data-message-key="native:assistant:branch-final-reply"] .message-branch').disabled`),
    false
  );
  assert.equal(
    await evaluate(`[...document.querySelectorAll("#messages .message.assistant")].at(-1).querySelector(".message-branch").disabled`),
    false
  );

  await evaluate(`[...document.querySelectorAll("#messages .message.assistant")].at(-1).querySelector(".message-branch").click()`);
  await waitFor(`Boolean(document.querySelector(".branch-origin")) && document.querySelector("#messages").textContent.includes("Done.")`);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);

  await server.pausePromptResponse(false);
  await evaluate(`document.querySelector(".branch-origin-link").click()`);
  await waitFor(`document.querySelector("button.session-item.active")?.dataset.sessionId === ${JSON.stringify(server.sessionId)}`);
  await waitFor(`[...document.querySelectorAll("#messages .message.assistant")].at(-1)?.querySelector(".message-branch")?.disabled === false`);
});

test("recovers a missing fork icon from saved history while the prompt is still working", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 40_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeMessages: true, nativeHistory: { events: [] } });
  await Promise.all([server.pauseToolRound(true), server.pauseToolCompletion(true), server.pausePromptResponse(true)]);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`!document.querySelector("#send-prompt").disabled`);
  const priorReads = (await server.historyReads()).length;
  await evaluate(`
    const input = document.querySelector("#prompt-input");
    input.value = "recover-missing-reply";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`document.querySelector("#messages .message.assistant")?.textContent.includes("Done.")`);
  await evaluate(`window.recoveringReply = document.querySelector("#messages .message.assistant")`);
  const deadline = Date.now() + 5_000;
  while ((await server.historyReads()).length === priorReads && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const reads = (await server.historyReads()).slice(priorReads);
  assert.ok(reads.length > 0, "starts checking before the prompt finishes");
  assert.ok(reads.every((read) => isRecord(read) && read.direction === "backward" &&
    typeof read.max === "number" && read.max <= 64 && read.cursor === undefined));
  assert.equal(await evaluate(`Boolean(window.recoveringReply.querySelector(".message-branch"))`), false);
  await server.pauseToolRound(false);
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.ok((await server.historyReads()).length - priorReads <= 3, "coalesces duplicate notifications and bounds retries");
  assert.equal(await evaluate(`Boolean(window.recoveringReply.querySelector(".message-branch"))`), false,
    "does not offer a fork until tool results are saved");

  await server.pauseToolCompletion(false);
  await waitFor(`Boolean(window.recoveringReply.querySelector(".message-branch"))`);
  assert.equal(await evaluate(`document.querySelectorAll("#messages .message.assistant").length`), 1);
  assert.equal(await evaluate(`document.querySelector("#send-prompt").title`), "Interrupt current prompt and send");
  await evaluate(`window.recoveringReply.querySelector(".message-branch").click()`);
  await waitFor(`Boolean(document.querySelector(".branch-origin")) && document.querySelector("#messages").textContent.includes("Done.")`);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
  await server.pausePromptResponse(false);
});

test("branches selected text from its own reply and leaves newer answers out", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 40_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events: twoAnswerConversationEvents() }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Latest answer") && !document.querySelector("#send-prompt").disabled`);
  await selectMessageBody(evaluate, '[data-message-key="native:assistant:earlier-final"] .message-body');
  await waitFor(`document.querySelector("#selection-actions")?.hidden === false && document.querySelector("#ask-branch-selection")?.hidden === false`);
  await evaluate(`document.querySelector("#ask-branch-selection").click()`);
  await waitFor(`Boolean(document.querySelector(".session-item-row.is-nested .session-item")) && Boolean(document.querySelector(".branch-origin"))`);
  await waitFor(`document.querySelector("#selection-list")?.textContent.includes("Earlier answer about parsing")`);
  const forks = (await readFile(path.join(server.projectsDirectory, "native-sdk-forks.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line) as JsonObject);
  assert.deepEqual(forks.map((fork) => fork.toEventId), ["earlier-usage"]);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("Latest answer")`), false);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("branches selected user text even before there is a Copilot reply", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events: [nativeTranscriptEvent("user.message", "question-only", "Question", 0)] }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Question") && !document.querySelector("#send-prompt").disabled`);
  await selectMessageBody(evaluate, ".message.user .message-body");
  await waitFor(`document.querySelector("#selection-actions")?.hidden === false && document.querySelector("#ask-branch-selection")?.hidden === false`);
  await evaluate(`document.querySelector("#ask-branch-selection").click()`);
  await waitFor(`Boolean(document.querySelector(".branch-origin")) && document.querySelector("#selection-list")?.textContent.includes("Question")`);
  assert.equal(await evaluate(`document.querySelectorAll("#messages .message.assistant").length`), 0);
});

async function pressBrowserKey(
  command: Awaited<ReturnType<typeof startTestBrowser>>["command"],
  sessionId: string,
  key: "Enter" | "Escape"
): Promise<void> {
  const windowsVirtualKeyCode = key === "Enter" ? 13 : 27;
  await command("Input.dispatchKeyEvent", {
    type: "keyDown", key, code: key, windowsVirtualKeyCode, ...(key === "Enter" ? { text: "\r" } : {})
  }, sessionId);
  await command("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode }, sessionId);
}

// Browser tests in each block run concurrently; every test starts its own server, Chrome profile, and temp directories.
describe("browser UI flows 1", { concurrency: 4 }, () => {
test("shows the chosen agent's argument hint without sending it as part of the prompt", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { agentOptions: true });
  const hint = "Review target: enter a file path or say current diff.";
  await writeTestAgent(server.projectsDirectory, "reviewer", `argument-hint: "${hint}"\n`);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`document.querySelector("#connection-label")?.textContent === "Connected"`);
  await evaluate(`document.querySelector("#new-chat").click()`);
  await waitFor(`!document.querySelector("#agent-toggle").hidden && !document.querySelector("#send-prompt").disabled`);
  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#agent-toggle").click()`);
  assert.deepEqual(
    await evaluate(`[...document.querySelectorAll("#agent-options button[data-value]")].map((option) => option.dataset.value)`),
    ["", "reviewer"]
  );
  assert.equal(await evaluate(`document.querySelector("#prompt-input").placeholder`), "Message Copilot...");
  await evaluate(`document.querySelector('#agent-options button[data-value="reviewer"]').click()`);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").placeholder`), hint);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").getAttribute("aria-placeholder")`), hint);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "");
  await evaluate(`(() => {
    const input = document.querySelector("#prompt-input");
    input.value = "Review with the agent";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#composer").requestSubmit();
  })()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Done.") &&
    !document.querySelector("#send-prompt").disabled`);
  const requests = await server.requests();
  assert.ok(requests.some((request) => (
    request.method === "session/set_config_option" &&
    request.configId === "agent" &&
    request.value === "reviewer"
  )));
  assert.deepEqual(requests.filter(({ method }) => method === "session/prompt").map(({ text }) => text),
    ["Review with the agent"]);
});

test("keeps the agent picker hidden when the folder has no agents", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      const response = await nativeFetch(resource, init);
      if (String(resource).startsWith("/api/config")) {
        window.configLoads = (window.configLoads ?? 0) + 1;
      }
      return response;
    };
  `);
  await waitFor(`window.configLoads >= 1 && !document.querySelector("#send-prompt").disabled`);
  assert.equal(await evaluate(`document.querySelector("#agent-toggle").hidden`), true);
});

test("deletes conversations in the background while navigating and sending new prompts", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeSessionDelete: true,
    nativeHistory: {
      events: [nativeTranscriptEvent("user.message", "original", "Original conversation", 0)]
    }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    ${holdConversationDeletions}
    ${mockSpeechRecognition}
    window.SpeechRecognition.prototype.stop = function() { this.stopCalls += 1; };
  `);
  const original = `document.querySelector('.session-item[data-session-id="session-1"]')`;
  const originalRow = `${original}.closest(".session-item-row")`;
  await waitFor(`Boolean(${original})`);
  await evaluate(`${original}.click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Original conversation") &&
    !document.querySelector("#send-prompt").disabled`);
  // Deletion is refused while the conversation is still loading, so wait for the transcript to settle first.
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  const actionOrder = await evaluate(`(() => {
    const row = ${originalRow};
    const label = (button) => button.classList.contains("session-rename")
      ? "edit"
      : button.classList.contains("session-archive")
        ? "archive"
        : "delete";
    const actions = [...row.querySelectorAll(".session-action")];
    return {
      dom: actions.map(label),
      visual: [...actions]
        .sort((left, right) => left.getBoundingClientRect().left - right.getBoundingClientRect().left)
        .map(label)
    };
  })()`);
  assert.deepEqual(actionOrder, {
    dom: ["edit", "archive", "delete"],
    visual: ["edit", "archive", "delete"]
  });
  await evaluate(`${originalRow}.querySelector(".session-delete").click()`);
  await waitFor(`document.querySelector("#delete-dialog").open`);
  await evaluate(`document.querySelector("#delete-dialog").close("cancel")`);
  await waitFor(`!document.querySelector("#delete-dialog").open`);
  assert.equal(await evaluate(`window.heldConversationDeletions.size`), 0);
  assert.equal(await evaluate(`${original}.classList.contains("active")`), true);

  await evaluate(`document.querySelector("#voice-input").click()`);
  await waitFor(`window.speechRecognitionTest.instances.length === 1`);
  // Deletion is also refused while the row reports work, so wait until it clears before confirming.
  await waitFor(`!${originalRow}.querySelector(".session-status")`);
  await evaluate(`${originalRow}.querySelector(".session-delete").click()`);
  await waitFor(`document.querySelector("#delete-dialog").open`);
  await evaluate(`document.querySelector("#delete-confirm").click()`);
  await waitFor(`window.heldConversationDeletions.has("session-1")`);
  assert.equal(await evaluate(`document.querySelector(".session-item.active") === null`), true);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("Original conversation")`), false);
  assert.equal(await evaluate(`${originalRow}.querySelector(".session-status").textContent`), "Deleting");
  assert.equal(await evaluate(`${original}.disabled &&
    ${originalRow}.querySelector(".session-delete").disabled &&
    ${originalRow}.querySelector(".session-rename").disabled`), true);
  assert.equal(await evaluate(`window.speechRecognitionTest.instances[0].stopCalls`), 1);
  await evaluate(`window.speechRecognitionTest.instances[0].onend({ type: "end" })`);

  const newSessionIds: string[] = [];
  for (let index = 0; index < 2; index += 1) {
    if (index > 0) {
      await evaluate(`document.querySelector("#new-chat").click()`);
      await waitFor(`document.querySelector(".session-item.active") === null`);
    }
    await waitFor(`!document.querySelector("#send-prompt").disabled`);
    await evaluate(`(() => {
      const input = document.querySelector("#prompt-input");
      input.value = ${JSON.stringify(`New prompt ${index + 1}`)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#composer").requestSubmit();
    })()`);
    await waitFor(`Boolean(document.querySelector(".session-item.active")) &&
      document.querySelector("#messages").textContent.includes("Done.") &&
      !document.querySelector("#send-prompt").disabled`);
    newSessionIds.push(String(await evaluate(`document.querySelector(".session-item.active").dataset.sessionId`)));
  }
  const [backgroundId, activeId] = newSessionIds;
  assert.ok(backgroundId && activeId && backgroundId !== activeId && activeId !== "session-1");
  assert.equal(await evaluate(`window.filteredDeletionLists > 0`), true);
  assert.equal(await evaluate(`${originalRow}.querySelector(".session-status").textContent`), "Deleting");

  await evaluate(`document.querySelector('.session-item[data-session-id="${backgroundId}"]').click()`);
  await waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "${backgroundId}"`);
  await evaluate(`document.querySelector('.session-item[data-session-id="${activeId}"]').click()`);
  await waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "${activeId}"`);
  await evaluate(`document.querySelector('.session-item[data-session-id="${backgroundId}"]')
    .closest(".session-item-row").querySelector(".session-delete").click()`);
  await waitFor(`document.querySelector("#delete-dialog").open`);
  await evaluate(`document.querySelector("#delete-confirm").click()`);
  await waitFor(`window.heldConversationDeletions.size === 2`);
  assert.equal(await evaluate(`document.querySelectorAll(".session-status-deleting").length`), 2);
  assert.equal(await evaluate(`document.querySelector(".session-item.active").dataset.sessionId`), activeId);

  await server.removeSdk();
  for (const id of [backgroundId, "session-1"]) {
    await evaluate(`window.heldConversationDeletions.get("${id}")()`);
    await waitFor(`!document.querySelector('.session-item[data-session-id="${id}"]')`);
    assert.equal(await evaluate(`document.querySelector(".session-item.active").dataset.sessionId`), activeId);
    assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("New prompt 2")`), true);
  }
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("stops copilot-web through cpw from the sidebar when Enter confirms and shows it as stopped", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 90_000
}, async (t) => {
  const server = await startTestServer(t);
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`document.querySelector("#connection-label")?.textContent === "Connected"`);

  await evaluate(`document.querySelector("#server-stop").click()`);
  await waitFor(`document.querySelector("#server-dialog")?.open === true`);
  await pressBrowserKey(command, sessionId, "Escape");
  await waitFor(`document.querySelector("#server-dialog")?.open !== true`);
  assert.equal(await readFile(path.join(server.directory, "cpw-calls.log"), "utf8").catch(() => ""), "");

  await evaluate(`document.querySelector("#server-stop").click()`);
  await waitFor(`document.querySelector("#server-dialog")?.open === true`);
  await pressBrowserKey(command, sessionId, "Enter");
  await waitFor(`document.querySelector("#connection-label")?.textContent === "Stopped" || document.querySelector("#server-status")?.dataset.tone === "error"`, 60_000);
  assert.equal(await evaluate(`document.querySelector("#connection-label").textContent`), "Stopped",
    String(await evaluate(`document.querySelector("#server-status").textContent`)));
  assert.equal(await evaluate(`document.querySelector("#server-stop").getAttribute("aria-disabled")`), "true");
  await server.exited;
  assert.equal(await evaluate(`document.querySelector("#server-status").textContent.includes("cpw start")`), true);
});

test("restarts copilot-web through cpw from the sidebar and reloads once it is back", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 90_000
}, async (t) => {
  const server = await startTestServer(t, { cpwCommand: "restarts" });
  // The fake cpw starts a replacement server on the same port; stop it when the test ends.
  registerResourceCleanup(t, async () => {
    const pid = Number((await readFile(path.join(server.directory, "restarted.pid"), "utf8").catch(() => "")).trim());
    if (pid > 0) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // The replacement server already exited.
      }
    }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`document.querySelector("#connection-label")?.textContent === "Connected"`);

  await evaluate(`window.loadedBeforeRestart = true`);
  await evaluate(`document.querySelector("#server-restart").click()`);
  await waitFor(`document.querySelector("#server-dialog")?.open === true`);
  await evaluate(`document.querySelector("#server-dialog-confirm").click()`);
  await waitFor(`window.loadedBeforeRestart !== true && document.querySelector("#connection-label")?.textContent === "Connected"`, 60_000);
  assert.equal(await readFile(path.join(server.directory, "cpw-calls.log"), "utf8"), "status\nrestart\n");
});

test("explains that cpw must be installed when the sidebar restart control is used without it", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { cpwCommand: "missing" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`document.querySelector("#server-restart")?.getAttribute("aria-disabled") === "true"`);

  await evaluate(`document.querySelector("#server-restart").click()`);
  await waitFor(`document.querySelector("#server-status")?.hidden === false`);
  assert.match(String(await evaluate(`document.querySelector("#server-status").textContent`)), /Install cpw first/);
  assert.equal(await evaluate(`document.querySelector("#server-dialog").open`), false);
});

test("keeps conversations archived and read-only after refresh until restored", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const historyText = "Existing reply in the conversation";
  const server = await startTestServer(t, { existingSession: true, historyText });
  const { evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);
  const sessionButton = `document.querySelector('.session-item[data-session-id="session-1"]')`;
  const originalRow = `${sessionButton}.closest(".session-item-row")`;
  const transcript = `document.querySelector("#messages").textContent`;
  const historyLoaded = `${transcript}.includes(${JSON.stringify(historyText)})`;
  const input = `document.querySelector("#prompt-input")`;
  const send = `document.querySelector("#send-prompt")`;
  const settingsVisible = `document.querySelector(".composer-settings").getClientRects().length > 0`;
  await waitFor(`Boolean(${sessionButton})`);
  await evaluate(`${sessionButton}.click()`);
  await waitFor(`${historyLoaded} && !${send}.disabled`);

  await evaluate(`${originalRow}.querySelector(".session-archive").click()`);
  await waitFor(`document.querySelector("#archive-dialog").open`);
  assert.equal(await evaluate(
    `getComputedStyle(document.querySelector("#archive-confirm")).backgroundColor !== "rgba(0, 0, 0, 0)"`
  ), true);
  await evaluate(`new Promise((resolve) => {
    const dialog = document.querySelector("#archive-dialog");
    dialog.addEventListener("close", () => resolve(true), { once: true });
    dialog.close("cancel");
  })`);
  assert.equal(await evaluate(`document.querySelector(".session-archive-section") === null`), true);
  assert.equal(await server.metadata("session-archive.json").catch(() => undefined), undefined);
  // Archiving is refused while the row reports work, so wait until it clears before confirming.
  await waitFor(`!${originalRow}.querySelector(".session-status")`);

  await evaluate(`${originalRow}.querySelector(".session-archive").click()`);
  await waitFor(`document.querySelector("#archive-dialog").open`);
  await evaluate(`document.querySelector("#archive-confirm").click()`);
  await waitFor(`Boolean(document.querySelector(".session-archive-toggle"))`);
  const archive = await server.metadata("session-archive.json");
  assert.ok(isRecord(archive) && typeof archive["session-1"] === "string");
  assert.equal(await evaluate(`${sessionButton} === null`), true);
  assert.equal(await evaluate(`document.querySelector(".session-archive-toggle").getAttribute("aria-expanded")`), "false");
  assert.equal(await evaluate(`document.querySelector("#session-archive-list").hidden`), true);
  assert.equal(await evaluate(`document.querySelector(".session-archive-count").textContent`), "1");

  const readOnly = `${input}.disabled && ${send}.disabled &&
    document.querySelector("#attach-files").disabled && document.querySelector("#reconnect-tools").disabled &&
    !document.querySelector("#composer-archive-notice").hidden && !(${settingsVisible})`;
  assert.equal(await evaluate(readOnly), true);
  await reload();
  await waitFor(`${historyLoaded} && document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  assert.equal(await evaluate(`${sessionButton} === null`), true);
  assert.equal(await evaluate(readOnly), true);

  await evaluate(`document.querySelector(".session-archive-toggle").click()`);
  await waitFor(`${sessionButton}?.classList.contains("active") === true`);
  assert.equal(await evaluate(`document.querySelector("#session-archive-list").hidden`), false);
  assert.equal(await evaluate(`document.activeElement.classList.contains("session-archive-toggle")`), true);

  await evaluate(`(() => {
    ${input}.value = "Continue the conversation";
    document.querySelector("#composer").requestSubmit();
  })()`);
  assert.equal(await evaluate(`${transcript}.includes("Continue the conversation")`), false);
  assert.ok(!(await server.requests()).some((request) => request.method === "session/prompt"));

  await evaluate(`document.querySelector("#session-archive-list .session-restore").click()`);
  await waitFor(`!document.querySelector(".session-archive-section")`);
  await waitFor(`${sessionButton}?.classList.contains("active") === true && !${input}.disabled &&
    !${send}.disabled && ${settingsVisible}`);
  await evaluate(`${send}.click()`);
  await server.waitForPrompt("Continue the conversation");
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

for (const outcome of ["failure", "warning"] as const) {
  test(`shows background conversation deletion ${outcome} without losing the new draft`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const server = await startTestServer(t, {
      existingSession: true,
      nativeMessages: true,
      nativeSessionDelete: true,
      nativeHistory: {
        events: [nativeTranscriptEvent("user.message", "original", "Original conversation", 0)]
      }
    });
    const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, holdConversationDeletions);
    const original = `document.querySelector('.session-item[data-session-id="session-1"]')`;
    await waitFor(`Boolean(${original})`);
    await evaluate(`${original}.click()`);
    await waitFor(`document.querySelector("#messages").textContent.includes("Original conversation") &&
      !document.querySelector("#send-prompt").disabled`);
    await evaluate(`${original}.closest(".session-item-row").querySelector(".session-delete").click()`);
    await waitFor(`document.querySelector("#delete-dialog").open`);
    await evaluate(`document.querySelector("#delete-confirm").click()`);
    await waitFor(`window.heldConversationDeletions.has("session-1")`);
    await evaluate(`
      const input = document.querySelector("#prompt-input");
      input.value = "Keep this new draft";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    const message = outcome === "failure" ? "Deletion failed" : "Title cleanup failed";
    await server.removeSdk();
    await evaluate(outcome === "failure"
      ? `window.heldConversationDeletions.get("session-1")("${message}")`
      : `window.heldConversationDeletions.get("session-1")(null, ["${message}"])`);
    await waitFor(`document.querySelector("#messages").textContent.includes("${message}")`);
    assert.equal(await evaluate(`document.querySelector(".session-item.active") === null`), true);
    assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "Keep this new draft");
    assert.equal(await evaluate(`document.querySelector(".session-status-deleting") === null`), true);
    if (outcome === "failure") {
      assert.equal(await evaluate(`!${original}.disabled &&
        !${original}.closest(".session-item-row").querySelector(".session-delete").disabled`), true);
      await evaluate(`${original}.click()`);
      await waitFor(`document.querySelector("#messages").textContent.includes("Original conversation")`);
      await evaluate(`${original}.closest(".session-item-row").querySelector(".session-delete").click()`);
      await waitFor(`document.querySelector("#delete-dialog").open`);
      await evaluate(`document.querySelector("#delete-confirm").click()`);
      await waitFor(`window.heldConversationDeletions.has("session-1")`);
      await evaluate(`window.heldConversationDeletions.get("session-1")()`);
      await waitFor(`!${original}`);
    } else {
      assert.equal(await evaluate(`${original} === null`), true);
    }
    assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
  });
}

test("streams speech into the composer and stops from the microphone button", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, mockSpeechRecognition);
  const button = `document.querySelector('#voice-input')`;
  const input = `document.querySelector('#prompt-input')`;
  const status = `document.querySelector('#voice-input-status')`;
  await waitFor(`${button}?.dataset.state === 'idle' && !${button}.disabled`);
  await evaluate(`
    const input = ${input};
    input.value = 'Draft: ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.setSelectionRange(input.value.length, input.value.length);
  `);
  await waitFor(`${button}.dataset.state === 'idle' && !${button}.disabled`);
  await evaluate(`${button}.click()`);
  await waitFor(`${button}.dataset.state === 'recording'`);
  assert.equal(await evaluate(`${button}.getAttribute('aria-label')`), "Stop voice input");
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "true");
  assert.equal(await evaluate(`${status}.textContent`), "Listening… Click the cross button to stop.");

  await evaluate(`window.speechRecognitionTest.instances[0].emit([
    { transcript: 'Copilot', isFinal: false }
  ])`);
  assert.equal(await evaluate(`${input}.value`), "Draft: Copilot");
  await evaluate(`window.speechRecognitionTest.instances[0].emit([
    { transcript: 'Copilot ', isFinal: true },
    { transcript: 'Web', isFinal: false }
  ])`);
  assert.equal(await evaluate(`${input}.value`), "Draft: Copilot Web");

  await evaluate(`${button}.click()`);
  await waitFor(`${button}.dataset.state === 'idle'`);
  assert.equal(await evaluate(`${button}.dataset.icon`), "microphone");
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "false");
  assert.equal(await evaluate(`window.speechRecognitionTest.instances[0].stopCalls`), 1);
  assert.equal(await evaluate(`${input}.value`), "Draft: Copilot Web");
  assert.equal(await evaluate(`${status}.hidden`), true);

  await evaluate(`
    window.speechRecognitionTest.startErrorName = 'NotAllowedError';
    ${button}.click();
  `);
  await waitFor(`${button}.dataset.state === 'error'`);
  assert.equal(await evaluate(`${status}.textContent`), "Microphone access was denied. Allow microphone access in your browser and try again.");
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "false");
});

test("toggles a native screen wake lock from More actions", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const button = `document.querySelector('#keep-awake')`;
  await waitFor(`${button}?.dataset.status === 'off'`);
  assert.equal(await evaluate(`window.isSecureContext && typeof navigator.wakeLock.request === 'function'`), true);
  assert.equal(await evaluate(`${button}.disabled`), false);
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "false");
  assert.equal(await evaluate(`${button}.previousElementSibling.id`), "eye-care-toggle");
  const indicator = `[
    getComputedStyle(${button}.querySelector('.composer-more-badge-check')).display,
    getComputedStyle(${button}.querySelector('.composer-more-badge-cross')).display
  ]`;
  await evaluate(`${button}.click()`);
  await waitFor(`${button}.dataset.status === 'on' && !${button}.disabled`);
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "true");
  assert.equal(await evaluate(`${button}.title`), "Keeping the display awake while this tab is visible");
  assert.deepEqual(await evaluate(indicator), ["inline", "none"]);
  await evaluate(`window.beforeWakeLockReload = true`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeWakeLockReload && ${button}?.dataset.status === 'on' && !${button}.disabled`);
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "true");
  await evaluate(`${button}.click()`);
  await waitFor(`${button}.dataset.status === 'off' && !${button}.disabled`);
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "false");
  assert.equal(await evaluate(`${button}.title`), "Prevent display from sleeping while this tab is visible");
  assert.deepEqual(await evaluate(indicator), ["none", "inline"]);
  await evaluate(`window.beforeWakeLockReload = true`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeWakeLockReload && ${button}?.dataset.status === 'off'`);
  assert.equal(
    (await server.requests()).filter((request) => request.method === "session/prompt").length,
    0
  );
});

test("pauses and resumes the screen wake lock across visibility and page lifecycle changes", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, mockScreenWakeLock);
  const button = `document.querySelector('#keep-awake')`;
  const status = `document.querySelector('#keep-awake-status')`;
  await waitFor(`${button}?.dataset.status === 'off'`);
  await evaluate(`${button}.click()`);
  await waitFor(`${button}.dataset.status === 'on'`);
  assert.deepEqual(await evaluate(`window.wakeLockTest.requests`), ["screen"]);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector('#messages').textContent.includes('GoCD tools are unavailable.')`);
  assert.equal(await evaluate(`${button}.dataset.status`), "on");
  assert.equal(await evaluate(`window.wakeLockTest.requests.length`), 1);

  await evaluate(`
    window.wakeLockTest.visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
  `);
  await waitFor(`${button}.dataset.status === 'paused' && !${button}.disabled`);
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "true");
  assert.equal(await evaluate(`window.wakeLockTest.sentinels[0].releaseCalls`), 1);
  assert.equal(await evaluate(`${status}.classList.contains('visually-hidden')`), false);
  await evaluate(`
    window.wakeLockTest.visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
  `);
  await waitFor(`${button}.dataset.status === 'on' && !${button}.disabled`);
  assert.equal(await evaluate(`window.wakeLockTest.requests.length`), 2);

  await evaluate(`window.wakeLockTest.sentinels[1].release()`);
  await waitFor(`${button}.dataset.status === 'paused'`);
  assert.equal(await evaluate(`window.wakeLockTest.requests.length`), 2);
  assert.equal(await evaluate(`${status}.textContent.includes('toggle Off and On to retry')`), true);
  await evaluate(`${button}.click(); ${button}.click()`);
  await waitFor(`${button}.dataset.status === 'on' && !${button}.disabled`);
  assert.equal(await evaluate(`window.wakeLockTest.requests.length`), 3);

  await evaluate(`window.dispatchEvent(new Event('pagehide'))`);
  await waitFor(`${button}.dataset.status === 'paused' && !${button}.disabled`);
  assert.equal(await evaluate(`window.wakeLockTest.sentinels[2].releaseCalls`), 1);
  await evaluate(`window.dispatchEvent(new Event('pageshow'))`);
  await waitFor(`${button}.dataset.status === 'on' && !${button}.disabled`);
  assert.equal(await evaluate(`window.wakeLockTest.requests.length`), 4);

  await evaluate(`${button}.click()`);
  await waitFor(`${button}.dataset.status === 'off' && !${button}.disabled`);
  await evaluate(`
    window.wakeLockTest.visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    window.wakeLockTest.visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  `);
  assert.equal(await evaluate(`window.wakeLockTest.requests.length`), 4);
  await evaluate(`${button}.click()`);
  await waitFor(`${button}.dataset.status === 'on' && !${button}.disabled`);
  await evaluate(`window.beforeWakeLockReload = true`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeWakeLockReload && ${button}?.dataset.status === 'on' && !${button}.disabled`);
  assert.equal(await evaluate(`window.wakeLockTest.requests.length`), 1);
  await evaluate(`${button}.click()`);
  await waitFor(`${button}.dataset.status === 'off' && !${button}.disabled`);
  await evaluate(`window.beforeWakeLockReload = true`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeWakeLockReload && ${button}?.dataset.status === 'off'`);
  assert.equal(await evaluate(`window.wakeLockTest.requests.length`), 0);
});

test("restores the screen wake lock preference without acquiring it until the tab is visible", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    ${mockScreenWakeLock}
    window.localStorage.setItem('copilot-web-keep-awake', 'true');
    window.wakeLockTest.visibility = 'hidden';
  `);
  const button = `document.querySelector('#keep-awake')`;
  await waitFor(`${button}?.dataset.status === 'paused' && !${button}.disabled`);
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "true");
  assert.equal(await evaluate(`window.wakeLockTest.requests.length`), 0);
  await evaluate(`
    window.wakeLockTest.visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  `);
  await waitFor(`${button}.dataset.status === 'on' && !${button}.disabled`);
  assert.equal(await evaluate(`window.wakeLockTest.requests.length`), 1);
  assert.equal(await evaluate(`window.wakeLockTest.sentinels[0].released`), false);
});

test("handles screen wake lock requests that finish after the page becomes hidden", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, mockScreenWakeLock);
  const button = `document.querySelector('#keep-awake')`;
  await waitFor(`${button}?.dataset.status === 'off'`);
  await evaluate(`window.wakeLockTest.delayRequest = true; ${button}.click()`);
  await waitFor(`Boolean(window.wakeLockTest.resolveRequest)`);
  assert.equal(await evaluate(`${button}.disabled`), true);
  await evaluate(`
    document.dispatchEvent(new Event('visibilitychange'));
    window.wakeLockTest.visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    window.wakeLockTest.resolveRequest();
  `);
  await waitFor(`${button}.dataset.status === 'paused' && !${button}.disabled`);
  assert.equal(await evaluate(`window.wakeLockTest.requests.length`), 1);
  assert.equal(await evaluate(`window.wakeLockTest.sentinels[0].released`), true);
  assert.equal(await evaluate(`window.wakeLockTest.sentinels[0].releaseCalls`), 1);
  await evaluate(`
    window.wakeLockTest.visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  `);
  await waitFor(`${button}.dataset.status === 'on' && !${button}.disabled`);
  assert.equal(await evaluate(`window.wakeLockTest.requests.length`), 2);
});

test("reports screen wake lock failures and allows retrying without claiming it is active", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, mockScreenWakeLock);
  const button = `document.querySelector('#keep-awake')`;
  const status = `document.querySelector('#keep-awake-status')`;
  await waitFor(`${button}?.dataset.status === 'off'`);
  await evaluate(`window.wakeLockTest.requestError = 'Permission denied'; ${button}.click()`);
  await waitFor(`${button}.dataset.status === 'error' && !${button}.disabled`);
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "true");
  assert.equal(await evaluate(`${status}.textContent`), "Unable to enable keep awake: Permission denied");
  assert.equal(await evaluate(`${status}.classList.contains('visually-hidden')`), false);
  assert.equal(await evaluate(`window.wakeLockTest.sentinels.length`), 0);
  assert.equal(await evaluate(`window.localStorage.getItem('copilot-web-keep-awake')`), "true");

  await evaluate(`window.wakeLockTest.requestError = null; ${button}.click(); ${button}.click()`);
  await waitFor(`${button}.dataset.status === 'on' && !${button}.disabled`);
  await evaluate(`window.wakeLockTest.releaseError = 'Release failed'; ${button}.click()`);
  await waitFor(`${button}.dataset.status === 'error' && !${button}.disabled`);
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "false");
  assert.equal(await evaluate(`${status}.textContent`), "Unable to disable keep awake: Release failed");
  assert.equal(await evaluate(`window.wakeLockTest.sentinels[0].released`), false);
  assert.equal(await evaluate(`window.localStorage.getItem('copilot-web-keep-awake')`), "false");
  await evaluate(`window.wakeLockTest.releaseError = null; ${button}.click(); ${button}.click()`);
  await waitFor(`${button}.dataset.status === 'off' && !${button}.disabled`);
  assert.equal(await evaluate(`window.wakeLockTest.sentinels[0].released`), true);

  await evaluate(`${button}.click()`);
  await waitFor(`${button}.dataset.status === 'on' && !${button}.disabled`);
  await evaluate(`
    window.wakeLockTest.visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
  `);
  await waitFor(`${button}.dataset.status === 'paused' && !${button}.disabled`);
  await evaluate(`
    window.wakeLockTest.requestError = 'Low battery';
    window.wakeLockTest.visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  `);
  await waitFor(`${button}.dataset.status === 'error' && !${button}.disabled`);
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "true");
  assert.equal(await evaluate(`${status}.textContent`), "Unable to enable keep awake: Low battery");
  assert.equal(await evaluate(`window.localStorage.getItem('copilot-web-keep-awake')`), "true");
  await evaluate(`
    window.wakeLockTest.requestError = null;
    window.wakeLockTest.visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    window.wakeLockTest.visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  `);
  await waitFor(`${button}.dataset.status === 'on' && !${button}.disabled`);
  assert.equal(await evaluate(`${status}.classList.contains('visually-hidden')`), true);
});

test("preserves the saved screen wake lock choice through a rejected restore and a later successful reload", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    ${mockScreenWakeLock}
    if (window.localStorage.getItem('wake-lock-test-reject') === 'true') {
      window.wakeLockTest.requestError = 'Low battery';
    }
  `);
  const button = `document.querySelector('#keep-awake')`;
  await waitFor(`${button}?.dataset.status === 'off'`);
  await evaluate(`${button}.click()`);
  await waitFor(`${button}.dataset.status === 'on' && !${button}.disabled`);
  await evaluate(`
    window.localStorage.setItem('wake-lock-test-reject', 'true');
    window.beforeWakeLockReload = true;
  `);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeWakeLockReload && ${button}?.dataset.status === 'error' && !${button}.disabled`);
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "true");
  assert.equal(await evaluate(`window.localStorage.getItem('copilot-web-keep-awake')`), "true");
  assert.equal(await evaluate(`window.wakeLockTest.sentinels.length`), 0);
  assert.equal(await evaluate(`document.querySelector('#keep-awake-status').textContent`),
    "Unable to enable keep awake: Low battery");
  await evaluate(`
    window.localStorage.removeItem('wake-lock-test-reject');
    window.beforeWakeLockReload = true;
  `);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeWakeLockReload && ${button}?.dataset.status === 'on' && !${button}.disabled`);
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "true");
  assert.equal(await evaluate(`window.localStorage.getItem('copilot-web-keep-awake')`), "true");
  assert.equal(await evaluate(`window.wakeLockTest.sentinels[0].released`), false);
});

test("disables the screen wake lock toggle when the browser API is unavailable", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    window.localStorage.setItem('copilot-web-keep-awake', 'true');
    Object.defineProperty(navigator, 'wakeLock', { value: undefined });
  `);
  const button = `document.querySelector('#keep-awake')`;
  await waitFor(`${button}?.dataset.status === 'off'`);
  assert.equal(await evaluate(`${button}.disabled`), true);
  assert.equal(await evaluate(`${button}.title`), "Prevent display from sleeping (needs a supported browser and HTTPS or localhost)");
  await evaluate(`${button}.click()`);
  assert.equal(await evaluate(`${button}.getAttribute('aria-pressed')`), "false");
  assert.equal(await evaluate(`window.localStorage.getItem('copilot-web-keep-awake')`), "true");
});

test("keeps the screen wake lock toggle usable and reports unavailable preference storage", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    ${mockScreenWakeLock}
    window.wakeLockStorageWarnings = [];
    const nativeWarn = console.warn.bind(console);
    console.warn = (...args) => {
      window.wakeLockStorageWarnings.push(args[0]);
      nativeWarn(...args);
    };
    for (const method of ['getItem', 'setItem']) {
      const native = Storage.prototype[method];
      Storage.prototype[method] = function (key, ...args) {
        if (key === 'copilot-web-keep-awake') {
          throw new DOMException('Storage disabled', 'SecurityError');
        }
        return native.call(this, key, ...args);
      };
    }
  `);
  const button = `document.querySelector('#keep-awake')`;
  await waitFor(`${button}?.dataset.status === 'off' && !${button}.disabled`);
  assert.deepEqual(await evaluate(`window.wakeLockStorageWarnings`), [
    "Unable to restore the keep-awake preference"
  ]);
  await evaluate(`${button}.click()`);
  await waitFor(`${button}.dataset.status === 'on' && !${button}.disabled`);
  assert.equal(await evaluate(`window.wakeLockStorageWarnings[1]`),
    "Unable to save the keep-awake preference; it may reset after a refresh");
  await evaluate(`${button}.click()`);
  await waitFor(`${button}.dataset.status === 'off' && !${button}.disabled`);
  assert.equal(await evaluate(`window.wakeLockTest.sentinels[0].released`), true);
});

test("eye care is on by default, toggles in place in More actions, and persists across reloads", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { command, sessionId, evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl, `
    ${mockEyeCareClock}
    window.setEyeCareClock(2026, 10, 14, 10, 0);
  `, { eyeCareDefault: true });
  const toggle = `document.querySelector('#eye-care-toggle')`;
  const menuHidden = `document.querySelector('#composer-more-menu').hidden`;
  const indicator = `[
    getComputedStyle(${toggle}.querySelector('.composer-more-badge-check')).display,
    getComputedStyle(${toggle}.querySelector('.composer-more-badge-cross')).display
  ]`;
  const openMoreActions = `document.querySelector('#composer-more-button').click()`;
  await waitFor(`document.querySelector('#keep-awake')?.dataset.status === 'off'`);
  assert.equal(await evaluate(`localStorage.getItem('copilot-web-eye-care')`), null);
  assert.equal(await evaluate(`${toggle}.getAttribute('aria-pressed')`), "true");
  assert.deepEqual(await evaluate(indicator), ["inline", "none"]);
  await evaluate(openMoreActions);
  await evaluate(`${toggle}.click()`);
  assert.equal(await evaluate(menuHidden), false);
  assert.equal(await evaluate(`${toggle}.getAttribute('aria-pressed')`), "false");
  assert.deepEqual(await evaluate(indicator), ["none", "inline"]);
  assert.equal(await evaluate(`localStorage.getItem('copilot-web-eye-care')`), "false");
  await evaluate(`${toggle}.focus()`);
  await pressBrowserKey(command, sessionId, "Enter");
  assert.equal(await evaluate(`${toggle}.getAttribute('aria-pressed')`), "true");
  assert.equal(await evaluate(menuHidden), false);
  assert.equal(await evaluate(`document.activeElement.id`), "eye-care-toggle");
  assert.equal(await evaluate(`localStorage.getItem('copilot-web-eye-care')`), "true");
  await evaluate(`${toggle}.click()`);
  await reload();
  await waitFor(`document.querySelector('#keep-awake')?.dataset.status === 'off'`);
  assert.equal(await evaluate(`${toggle}.getAttribute('aria-pressed')`), "false");
  assert.deepEqual(await evaluate(indicator), ["none", "inline"]);
});

test("eye care shows a reminder at each weekday 20-minute slot, closed by Enter or Escape", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    ${mockEyeCareClock}
    window.setEyeCareClock(2026, 10, 16, 10, 5);
  `, { eyeCareDefault: true });
  const dialog = `document.querySelector('#eye-care-dialog')`;
  await waitFor(`document.querySelector('#keep-awake')?.dataset.status === 'off'`);
  // Moving the clock after load leaves the page's own timer two seconds before the 10:20 reminder.
  await evaluate(moveEyeCareClock(2026, 10, 16, 10, 19, 58));
  await waitFor(`${dialog}?.open === true`);
  assert.deepEqual(await evaluate(`[
    document.querySelector('#eye-care-title').textContent,
    document.querySelector('#eye-care-description').textContent,
    Array.from(${dialog}.querySelectorAll('button'), (button) => button.getAttribute('aria-label') ?? button.textContent.trim()),
    document.activeElement.id
  ]`), [
    "Time to rest your eyes",
    "Look at something about 20 feet (6 meters) away for 20 seconds.",
    ["Sound enabled", "Start counter", "Dismiss"],
    "eye-care-dismiss"
  ]);
  await pressBrowserKey(command, sessionId, "Enter");
  await waitFor(`!${dialog}.open`);
  assert.equal(await evaluate(`${dialog}.returnValue`), "dismiss");
  await evaluate(moveEyeCareClock(2026, 10, 16, 10, 30));
  assert.equal(await evaluate(`${dialog}.open`), false);
  await evaluate(moveEyeCareClock(2026, 10, 16, 10, 40));
  await waitFor(`${dialog}.open`);
  await pressBrowserKey(command, sessionId, "Escape");
  await waitFor(`!${dialog}.open`);
});

test("eye care reminders stay within 9:20 to 16:40 on weekdays", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    ${mockEyeCareClock}
    window.setEyeCareClock(2026, 10, 16, 9, 0);
  `, { eyeCareDefault: true });
  const dialog = `document.querySelector('#eye-care-dialog')`;
  await waitFor(`document.querySelector('#keep-awake')?.dataset.status === 'off'`);
  const reminderOpensAt = async (...time: number[]) => {
    await evaluate(moveEyeCareClock(...time));
    const open = await evaluate(`${dialog}.open`);
    if (open === true) {
      await evaluate(`document.querySelector('#eye-care-dismiss').click()`);
    }
    return open;
  };
  assert.equal(await reminderOpensAt(2026, 10, 16, 9, 19), false);
  assert.equal(await reminderOpensAt(2026, 10, 16, 9, 20), true);
  assert.equal(await reminderOpensAt(2026, 10, 16, 9, 39), false);
  assert.equal(await reminderOpensAt(2026, 10, 16, 9, 40), true);
  assert.equal(await reminderOpensAt(2026, 10, 16, 16, 40), true);
  assert.equal(await reminderOpensAt(2026, 10, 16, 17, 0), false);
  assert.equal(await reminderOpensAt(2026, 10, 14, 10, 0), false);
  assert.equal(await reminderOpensAt(2026, 10, 15, 16, 40), false);
});

test("turning eye care on starts reminders at the next 20-minute slot and off stops them", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    ${mockEyeCareClock}
    window.setEyeCareClock(2026, 10, 16, 10, 10);
  `, { eyeCareDefault: true });
  const dialog = `document.querySelector('#eye-care-dialog')`;
  const toggle = `document.querySelector('#eye-care-toggle')`;
  await waitFor(`document.querySelector('#keep-awake')?.dataset.status === 'off'`);
  await evaluate(`document.querySelector('#composer-more-button').click()`);
  await evaluate(`${toggle}.click()`);
  assert.equal(await evaluate(`${toggle}.getAttribute('aria-pressed')`), "false");
  await evaluate(moveEyeCareClock(2026, 10, 16, 10, 20));
  assert.equal(await evaluate(`${dialog}.open`), false);
  await evaluate(`${toggle}.click()`);
  assert.equal(await evaluate(`${toggle}.getAttribute('aria-pressed')`), "true");
  assert.equal(await evaluate(`${dialog}.open`), false);
  await evaluate(moveEyeCareClock(2026, 10, 16, 10, 40));
  assert.equal(await evaluate(`${dialog}.open`), true);
});

// Do not add tests that wait for the 20-second counter to finish: it runs in real time, so each one adds 20 seconds to the suite.
test("eye care sound toggle silences the counter, and Enter on counter controls keeps the dialog open", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    ${mockEyeCareClock}
    ${mockEyeCareSounds}
    window.setEyeCareClock(2026, 10, 16, 10, 5);
  `, { eyeCareDefault: true });
  const dialog = `document.querySelector('#eye-care-dialog')`;
  const count = `document.querySelector('#eye-care-count')`;
  await waitFor(`document.querySelector('#keep-awake')?.dataset.status === 'off'`);
  await evaluate(moveEyeCareClock(2026, 10, 16, 10, 20));
  await waitFor(`${dialog}.open`);
  await evaluate(`document.querySelector('#eye-care-sound').focus()`);
  await pressBrowserKey(command, sessionId, "Enter");
  assert.equal(await evaluate(`document.querySelector('#eye-care-sound').getAttribute('aria-label')`), "Sound disabled");
  assert.equal(await evaluate(`localStorage.getItem('copilot-web-eye-care-sound')`), "false");
  assert.equal(await evaluate(`${dialog}.open`), true);
  await evaluate(`document.querySelector('#eye-care-start').focus()`);
  await pressBrowserKey(command, sessionId, "Enter");
  await waitFor(`${count}.textContent === '19'`);
  assert.equal(await evaluate(`${dialog}.open`), true);
  assert.equal(await evaluate(`window.eyeCareSounds.length`), 0);
  await pressBrowserKey(command, sessionId, "Escape");
  await waitFor(`!${dialog}.open`);
  // Closing the dialog must stop the counter, so its text stays cleared after the next second.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.deepEqual(await evaluate(`[${count}.hidden, ${count}.textContent]`), [true, ""]);
  assert.equal(await evaluate(`window.eyeCareSounds.length`), 0);
});

test("uses untimed ACP replay when native history is unavailable", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: {
      events: nativeHistoryEvents(),
      unsupported: true
    }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes(
    "Native historical reply"
  )`);
  assert.equal(
    await evaluate(`document.querySelectorAll(".message.assistant time.message-timestamp").length`),
    0
  );
  assert.equal(
    await evaluate(`document.querySelector(".message.assistant .message-body").textContent`),
    "Native historical reply"
  );
  assert.equal(
    await evaluate(`document.querySelector(".message.tool") !== null`),
    true
  );
});

test("opens local file links from messages in a preview dialog", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const previewFiles = [
    {
      path: "src/example.js",
      language: "javascript",
      tokenType: "keyword",
      tokenText: "const",
      text: 'const previewValue  = "two  spaces";\n// comment stays\n'
    },
    {
      path: "src/Example.java",
      language: "java",
      tokenType: "keyword",
      tokenText: "public",
      text: 'public class Example {\n  String value = "two  spaces";\n}\n'
    },
    {
      path: "src/styles.css",
      language: "css",
      tokenType: "property",
      tokenText: "color",
      text: "body {\n  color: #fff;\n  margin: 0;\n}\n"
    },
    {
      path: "src/example.custom",
      language: "generic",
      tokenType: "keyword",
      tokenText: "function",
      text: "function genericPreview() { return 42; }\n"
    },
    {
      path: "src/mixed-line-endings.custom",
      language: "generic",
      tokenType: "keyword",
      tokenText: "function",
      text: "function first() {}\r\nfunction second() {}\rfunction third() {}\n"
    },
    {
      path: "src/many-lines.custom",
      language: "generic",
      tokenType: "keyword",
      tokenText: "function",
      text: `function manyLinesPreview() {}\n${"\n".repeat(4095)}`
    }
  ];
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: {
      events: [
        {
          id: "persisted-user-event",
          type: "user.message",
          timestamp: "2026-10-13T12:00:00.000Z",
          parentId: null,
          data: { messageId: "native-user-1", content: "Inspect the source file." }
        },
        {
          id: "persisted-assistant-event",
          type: "assistant.message",
          timestamp: "2026-10-13T12:00:05.000Z",
          parentId: "persisted-user-event",
          data: {
            messageId: "native-assistant-1",
            content: `Open ${previewFiles.map(({ path: filePath }) => (
              `[${filePath}](${filePath}#L1)`
            )).join(", ")} and [docs](https://example.com)`
          }
        }
      ]
    }
  });
  for (const file of previewFiles) {
    const filePath = path.join(server.projectsDirectory, file.path);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, file.text);
  }

  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`Boolean(document.querySelector(
    ".message.assistant a[data-local-file-preview]"
  ))`);
  assert.equal(await evaluate(`
    (() => {
      const link = document.querySelector(".message.assistant a[data-local-file-preview]");
      const external = document.querySelector('.message.assistant a[href="https://example.com/"]');
      return link?.hasAttribute("target") === false &&
        new URL(link.href).pathname === "/api/file-preview" &&
        external?.target === "_blank" &&
        external.rel.includes("noopener");
    })()
  `), true);

  const pageUrl = await evaluate("location.href");
  for (const [index, file] of previewFiles.entries()) {
    await evaluate(`document.querySelectorAll(
      ".message.assistant a[data-local-file-preview]"
    )[${index}].click()`);
    await waitFor(`document.querySelector("#image-preview-dialog").open &&
      document.querySelector("#file-preview-title").textContent === ${JSON.stringify(path.basename(file.path))} &&
      Boolean(document.querySelector(".file-preview-text"))`);
    assert.equal(
      await evaluate(`document.querySelector(".file-preview-code").textContent`),
      file.text.replace(/\r\n?/g, "\n")
    );
    assert.equal(
      await evaluate(`document.querySelector(".file-preview-line-numbers").textContent`),
      Array.from(
        { length: file.text.split(/\r\n|\r|\n/).length },
        (_, lineIndex) => lineIndex + 1
      ).join("\n")
    );
    assert.equal(
      await evaluate(`document.querySelector(".file-preview-line-numbers").getAttribute("aria-hidden")`),
      "true"
    );
    assert.equal(
      await evaluate(`document.querySelector(".file-preview-code").classList.contains(
        "language-${file.language}"
      )`),
      true
    );
    assert.equal(
      await evaluate(`Array.from(document.querySelectorAll(
        ".file-preview-token-${file.tokenType}"
      )).some((token) => token.textContent === ${JSON.stringify(file.tokenText)})`),
      true
    );
    assert.equal(
      await evaluate(`getComputedStyle(document.querySelector(
        ".file-preview-token-${file.tokenType}"
      )).color !== getComputedStyle(document.querySelector(".file-preview-text")).color`),
      true
    );
    assert.equal(
      await evaluate(`getComputedStyle(document.querySelector(".file-preview-text")).whiteSpace`),
      "pre"
    );
    await evaluate(`document.querySelector("#image-preview-dialog").close()`);
    await waitFor(`!document.querySelector("#image-preview-dialog").open &&
      document.querySelector("#file-preview-title").textContent === ""`);
  }
  assert.equal(await evaluate("location.href"), pageUrl);
});

test("highlights line hints and toggles formatted and raw markdown in file previews", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const longFileText = `${Array.from(
    { length: 300 },
    (_, index) => `export const line${index + 1} = ${index + 1};`
  ).join("\n")}\n`;
  const rangeFileText = "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\nconst f = 6;\n";
  const markdownText = "# Notes\n\nSome **bold** text.\n\n- first item\n- second item\n\n```js\nconst value = 1;\n```\n";
  const previewLinks = [
    "[src/long.ts](src/long.ts#L150)",
    "[src/range.ts](src/range.ts#L3-5)",
    "[docs/notes.md](docs/notes.md)",
    "[docs/notes.md](docs/notes.md#L2)"
  ];
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: {
      events: [
        {
          id: "persisted-user-event",
          type: "user.message",
          timestamp: "2026-10-13T12:00:00.000Z",
          parentId: null,
          data: { messageId: "native-user-1", content: "Show the files." }
        },
        {
          id: "persisted-assistant-event",
          type: "assistant.message",
          timestamp: "2026-10-13T12:00:05.000Z",
          parentId: "persisted-user-event",
          data: { messageId: "native-assistant-1", content: `Open ${previewLinks.join(", ")}` }
        }
      ]
    }
  });
  for (const [filePath, text] of [
    ["src/long.ts", longFileText],
    ["src/range.ts", rangeFileText],
    ["docs/notes.md", markdownText]
  ] as const) {
    const absolutePath = path.join(server.projectsDirectory, filePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, text);
  }

  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`Boolean(document.querySelector(
    ".message.assistant a[data-local-file-preview]"
  ))`);

  const openPreview = async (index: number) => {
    await evaluate(`document.querySelectorAll(
      ".message.assistant a[data-local-file-preview]"
    )[${index}].click()`);
    await waitFor(`document.querySelector("#image-preview-dialog").open &&
      Boolean(document.querySelector("#file-preview-content .file-preview-text, #file-preview-content .file-preview-markdown"))`);
  };
  const closePreview = async () => {
    await evaluate(`document.querySelector("#image-preview-dialog").close()`);
    await waitFor(`!document.querySelector("#image-preview-dialog").open`);
  };

  await openPreview(0);
  assert.equal(await evaluate(`document.querySelector("#file-preview-view-toggle").hidden`), true);
  assert.equal(await evaluate(`document.querySelector(".file-preview-line-highlight")?.dataset.lineStart`), "150");
  assert.equal(await evaluate(`document.querySelector(".file-preview-line-highlight").dataset.lineEnd`), "150");
  assert.equal(await evaluate(`(() => {
    const highlight = document.querySelector(".file-preview-line-highlight").getBoundingClientRect();
    const container = document.querySelector("#file-preview-content").getBoundingClientRect();
    const walker = document.createTreeWalker(document.querySelector(".file-preview-code"), NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node && !node.textContent.includes("line150")) {
      node = walker.nextNode();
    }
    const offset = node.textContent.indexOf("line150");
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, offset + "line150".length);
    const text = range.getBoundingClientRect();
    return highlight.top >= container.top &&
      highlight.bottom <= container.bottom &&
      Math.abs((text.top + text.bottom) / 2 - (highlight.top + highlight.bottom) / 2) < 4;
  })()`), true);
  await closePreview();

  await openPreview(1);
  assert.equal(await evaluate(`document.querySelector(".file-preview-line-highlight").dataset.lineStart`), "3");
  assert.equal(await evaluate(`document.querySelector(".file-preview-line-highlight").dataset.lineEnd`), "5");
  assert.equal(await evaluate(`(() => {
    const lineHeight = parseFloat(getComputedStyle(document.querySelector(".file-preview-text")).lineHeight);
    return Math.abs(document.querySelector(".file-preview-line-highlight").offsetHeight - lineHeight * 3) < 1;
  })()`), true);
  await closePreview();

  await openPreview(2);
  assert.equal(await evaluate(`document.querySelector("#file-preview-view-toggle").hidden`), false);
  assert.equal(await evaluate(`document.querySelector("#file-preview-view-formatted").getAttribute("aria-pressed")`), "true");
  assert.equal(await evaluate(`document.querySelector("#file-preview-view-raw").getAttribute("aria-pressed")`), "false");
  assert.equal(await evaluate(`document.querySelector(".file-preview-markdown h1").textContent`), "Notes");
  assert.equal(await evaluate(`document.querySelector(".file-preview-markdown strong").textContent`), "bold");
  assert.equal(await evaluate(`Boolean(document.querySelector(".file-preview-markdown .code-block pre code"))`), true);
  assert.equal(await evaluate(`document.querySelector(".file-preview-code")`), null);
  await evaluate(`document.querySelector("#file-preview-view-raw").click()`);
  await waitFor(`Boolean(document.querySelector(".file-preview-code"))`);
  assert.equal(await evaluate(`document.querySelector(".file-preview-code").textContent`), markdownText);
  assert.equal(await evaluate(`document.querySelector(".file-preview-markdown")`), null);
  assert.equal(await evaluate(`document.querySelector("#file-preview-view-raw").getAttribute("aria-pressed")`), "true");
  assert.equal(await evaluate(`document.querySelector(".file-preview-line-highlight")`), null);
  await closePreview();

  await openPreview(3);
  assert.equal(await evaluate(`document.querySelector("#file-preview-view-raw").getAttribute("aria-pressed")`), "true");
  assert.equal(await evaluate(`document.querySelector(".file-preview-line-highlight").dataset.lineStart`), "2");
  await evaluate(`document.querySelector("#file-preview-view-formatted").click()`);
  await waitFor(`Boolean(document.querySelector(".file-preview-markdown"))`);
  assert.equal(await evaluate(`document.querySelector(".file-preview-line-highlight")`), null);
  await closePreview();
});

test("edits text file previews, saves them, and asks before discarding unsaved edits", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    allowAll: true,
    nativeHistory: {
      events: [
        {
          id: "persisted-user-event",
          type: "user.message",
          timestamp: "2026-10-13T12:00:00.000Z",
          parentId: null,
          data: { messageId: "native-user-1", content: "Show the files." }
        },
        {
          id: "persisted-assistant-event",
          type: "assistant.message",
          timestamp: "2026-10-13T12:00:05.000Z",
          parentId: "persisted-user-event",
          data: {
            messageId: "native-assistant-1",
            content: "Open [src/edit.ts](src/edit.ts) and [outside.txt](../outside-edit.txt)"
          }
        }
      ]
    }
  });
  const editPath = path.join(server.projectsDirectory, "src", "edit.ts");
  await mkdir(path.dirname(editPath), { recursive: true });
  await writeFile(editPath, "export const value = 1;\n");
  const outsidePath = path.join(path.dirname(server.projectsDirectory), "outside-edit.txt");
  await writeFile(outsidePath, "outside text\n");

  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    window.confirmAnswer = false;
    window.confirmCount = 0;
    window.confirm = () => {
      window.confirmCount += 1;
      return window.confirmAnswer;
    };
  `);
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`Boolean(document.querySelector(
    ".message.assistant a[data-local-file-preview]"
  ))`);

  const openPreview = async (index: number) => {
    await evaluate(`document.querySelectorAll(
      ".message.assistant a[data-local-file-preview]"
    )[${index}].click()`);
    await waitFor(`document.querySelector("#image-preview-dialog").open &&
      Boolean(document.querySelector("#file-preview-content .file-preview-code"))`);
  };
  const typeIntoEditor = (text: string) => evaluate(`(() => {
    const editor = document.querySelector(".file-preview-editor");
    editor.value = ${JSON.stringify(text)};
    editor.dispatchEvent(new Event("input"));
  })()`);
  // A real click gives the page user activation, which Chrome needs before it lets Escape be canceled.
  const clickTrusted = async (selector: string) => {
    const center = await evaluate(`(() => {
      const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`) as { x: number; y: number };
    for (const type of ["mousePressed", "mouseReleased"]) {
      await command("Input.dispatchMouseEvent", { type, ...center, button: "left", clickCount: 1 }, sessionId);
    }
  };

  await openPreview(0);
  assert.equal(await evaluate(`document.querySelector("#file-preview-edit").hidden`), false);
  await evaluate(`document.querySelector("#file-preview-edit").click()`);
  await waitFor(`Boolean(document.querySelector(".file-preview-editor"))`);
  assert.equal(await evaluate(`document.querySelector(".file-preview-editor").value`), "export const value = 1;\n");
  assert.equal(await evaluate(`document.querySelector("#file-preview-save").disabled`), true);

  await typeIntoEditor("export const value = 2;\n");
  assert.equal(await evaluate(`document.querySelector("#file-preview-save").disabled`), false);
  await evaluate(`document.querySelector("#file-preview-save").click()`);
  await waitFor(`document.querySelector(".file-preview-code")?.textContent === ${JSON.stringify("export const value = 2;\n")} &&
    !document.querySelector("#file-preview-edit").hidden`);
  assert.equal(await readFile(editPath, "utf8"), "export const value = 2;\n");

  // Cancel, Escape, and the close button each keep unsaved edits unless the user confirms discarding them.
  await evaluate(`document.querySelector("#file-preview-edit").click()`);
  await waitFor(`Boolean(document.querySelector(".file-preview-editor"))`);
  await typeIntoEditor("discarded edit\n");
  await clickTrusted("#file-preview-cancel");
  await waitFor(`window.confirmCount === 1`);
  assert.equal(await evaluate(`Boolean(document.querySelector(".file-preview-editor"))`), true);
  await pressBrowserKey(command, sessionId, "Escape");
  await waitFor(`window.confirmCount === 2`);
  assert.equal(await evaluate(`document.querySelector("#image-preview-dialog").open`), true);
  await evaluate(`document.querySelector(".image-preview-close").click()`);
  await waitFor(`window.confirmCount === 3`);
  assert.equal(await evaluate(`document.querySelector("#image-preview-dialog").open`), true);

  await evaluate(`window.confirmAnswer = true`);
  await evaluate(`document.querySelector("#file-preview-cancel").click()`);
  await waitFor(`window.confirmCount === 4 && !document.querySelector(".file-preview-editor")`);
  assert.equal(await evaluate(`document.querySelector(".file-preview-code").textContent`), "export const value = 2;\n");

  await evaluate(`document.querySelector("#file-preview-edit").click()`);
  await waitFor(`Boolean(document.querySelector(".file-preview-editor"))`);
  await typeIntoEditor("discarded again\n");
  await pressBrowserKey(command, sessionId, "Escape");
  await waitFor(`!document.querySelector("#image-preview-dialog").open`);
  assert.equal(await evaluate("window.confirmCount"), 5);
  assert.equal(await readFile(editPath, "utf8"), "export const value = 2;\n");

  // A file changed on disk after the preview opened is not overwritten, and the typed text stays in the editor.
  await openPreview(0);
  await evaluate(`document.querySelector("#file-preview-edit").click()`);
  await waitFor(`Boolean(document.querySelector(".file-preview-editor"))`);
  await writeFile(editPath, "export const value = 3;\n");
  await typeIntoEditor("export const value = 4;\n");
  await evaluate(`document.querySelector("#file-preview-save").click()`);
  await waitFor(`!document.querySelector(".file-preview-edit-error").hidden`);
  assert.match(
    String(await evaluate(`document.querySelector(".file-preview-edit-error").textContent`)),
    /^Not saved: .*changed after it was opened/
  );
  assert.equal(await readFile(editPath, "utf8"), "export const value = 3;\n");
  assert.equal(await evaluate(`document.querySelector(".file-preview-editor").value`), "export const value = 4;\n");
  await evaluate(`window.confirmAnswer = true`);
  await evaluate(`document.querySelector("#file-preview-cancel").click()`);
  await waitFor(`window.confirmCount === 6 && !document.querySelector(".file-preview-editor")`);
  await evaluate(`document.querySelector("#image-preview-dialog").close()`);
  await waitFor(`!document.querySelector("#image-preview-dialog").open`);

  // With allow-all, the outside file opens in the same editor and saves like any other previewed file.
  await openPreview(1);
  assert.equal(await evaluate(`document.querySelector("#file-preview-title").textContent`), "outside-edit.txt");
  assert.equal(await evaluate(`document.querySelector("#file-preview-edit").hidden`), false);
  await evaluate(`document.querySelector("#file-preview-edit").click()`);
  await waitFor(`Boolean(document.querySelector(".file-preview-editor"))`);
  await typeIntoEditor("outside edited\n");
  await evaluate(`document.querySelector("#file-preview-save").click()`);
  await waitFor(`document.querySelector(".file-preview-code")?.textContent === ${JSON.stringify("outside edited\n")}`);
  assert.equal(await readFile(outsidePath, "utf8"), "outside edited\n");
  await evaluate(`document.querySelector("#image-preview-dialog").close()`);
  await waitFor(`!document.querySelector("#image-preview-dialog").open`);
});

test("renders native completion times outside message content through refresh", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const historicalUserDate = new Date(yesterday);
  historicalUserDate.setHours(11, 59, 55, 0);
  const historicalUserTimestamp = historicalUserDate.toISOString();
  const historicalAssistantDate = new Date(yesterday);
  historicalAssistantDate.setHours(12, 0, 5, 123);
  const historicalTimestamp = historicalAssistantDate.toISOString();
  const todayTimestamp = new Date(Date.now() - 60_000).toISOString();
  const historicalEvents = nativeHistoryEvents().map((event) => {
    if (event.id === "persisted-assistant-event") {
      return { ...event, timestamp: historicalTimestamp };
    }
    if (event.id === "persisted-user-event") {
      return { ...event, timestamp: historicalUserTimestamp };
    }
    return event;
  });
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: {
      events: [
        ...historicalEvents,
        {
          id: "untimed-assistant-event",
          type: "assistant.message",
          data: {
            messageId: "native-assistant-untimed",
            content: "Untimed native reply"
          }
        }
      ],
      pageSize: 1,
      timestamp: todayTimestamp
    },
    promptDelayMs: 20
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const assistantBodies = `[
    ...document.querySelectorAll(".message.assistant .message-body")
  ]`;
  const timestamps = `[
    ...document.querySelectorAll(".message.assistant time.message-timestamp")
  ]`;
  const userTimestamps = `[
    ...document.querySelectorAll(".message.user time.message-timestamp")
  ]`;

  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`${assistantBodies}.some((body) => body.textContent === "Native historical reply")`);
  await waitFor(`${timestamps}.length === 1`);
  await waitFor(`${userTimestamps}.length === 1`);
  assert.equal(
    await evaluate(`${userTimestamps}[0].dateTime`),
    historicalUserTimestamp
  );
  assert.equal(
    await evaluate(`${userTimestamps}[0].textContent`),
    await evaluate(`new Date(${JSON.stringify(historicalUserTimestamp)}).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit"
    })`).then((time) => `Yesterday, ${String(time)}`)
  );
  assert.equal(
    await evaluate(`${timestamps}[0].dateTime`),
    historicalTimestamp
  );
  assert.equal(
    await evaluate(`${timestamps}[0].textContent`),
    await evaluate(`new Date(${JSON.stringify(historicalTimestamp)}).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit"
    })`).then((time) => `Yesterday, ${String(time)}`)
  );
  assert.equal(await evaluate(`
    (() => {
      const time = ${timestamps}[0];
      const body = time.closest(".message").querySelector(".message-body");
      return !body.contains(time) &&
        body.textContent === "Native historical reply" &&
        time.title === new Date(${JSON.stringify(historicalTimestamp)}).toLocaleString(undefined, {
          dateStyle: "full",
          timeStyle: "long"
        });
    })()
  `), true);
  assert.equal(await evaluate(`
    (() => {
      const time = ${userTimestamps}[0];
      const body = time.closest(".message").querySelector(".message-body");
      return !body.contains(time) &&
        body.querySelector(".message-attachment-image")?.alt === "diagram.png" &&
        time.title === new Date(${JSON.stringify(historicalUserTimestamp)}).toLocaleString(undefined, {
          dateStyle: "full",
          timeStyle: "long"
        });
    })()
  `), true);
  assert.deepEqual(await evaluate(`
    (() => {
      const messages = [...document.querySelectorAll("#messages > .message")];
      return messages.map((message) => message.classList.contains("user")
        ? "user"
        : message.classList.contains("tool")
          ? "tool"
          : "assistant"
      );
    })()
  `), ["user", "tool", "assistant", "assistant"]);
  assert.equal(await evaluate(`
    (() => {
      const article = [...document.querySelectorAll(".message.assistant")]
        .find((candidate) => candidate.querySelector(".message-body")?.textContent ===
          "Untimed native reply");
      return Boolean(article) &&
        article.querySelector("time.message-timestamp") === null;
    })()
  `), true);
  assert.equal(await evaluate(
    `document.querySelector(".message.user .message-attachment-image")?.alt`
  ), "diagram.png");
  assert.equal(await evaluate(
    `document.querySelector("#messages").textContent.includes("subagent message is not")`
  ), false);

  await evaluate(`
    (() => {
      const input = document.querySelector("#prompt-input");
      input.value = "native live response";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#composer").requestSubmit();
    })();
  `);
  await waitFor(`${assistantBodies}.some((body) => body.textContent === "Done.")`);
  await waitFor(`${timestamps}.length === 2`);
  await waitFor(`${userTimestamps}.length === 2`);
  const todayCompletionTimestamp = new Date(Date.parse(todayTimestamp) + 300).toISOString();
  assert.equal(
    await evaluate(`${timestamps}[1].dateTime`),
    todayCompletionTimestamp
  );
  const todayLocalTime = await evaluate(`new Date(${JSON.stringify(todayCompletionTimestamp)})
    .toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })`);
  assert.equal(
    await evaluate(`${timestamps}[1].textContent`),
    String(todayLocalTime)
  );
  const todayUserTime = await evaluate(`new Date(${JSON.stringify(todayTimestamp)})
    .toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })`);
  assert.equal(await evaluate(`${userTimestamps}[1].dateTime`), todayTimestamp);
  assert.equal(
    await evaluate(`${userTimestamps}[1].textContent`),
    String(todayUserTime)
  );
  assert.equal(await evaluate(`
    [...document.querySelectorAll(".message.assistant .message-body")]
      .filter((body) => body.textContent === "Done.").length
  `), 1);
  assert.equal(
    await evaluate(`document.querySelectorAll(".message.user").length`),
    2
  );

  await evaluate("window.beforeNativeHistoryReload = true");
  await command("Page.reload", {}, sessionId);
  await waitFor(`
    window.beforeNativeHistoryReload !== true &&
    ${assistantBodies}.some((body) => body.textContent === "Done.") &&
    ${timestamps}.length === 2 &&
    ${userTimestamps}.length === 2
  `);
  assert.equal(
    await evaluate(`${timestamps}[1].dateTime`),
    todayCompletionTimestamp
  );
  assert.equal(
    await evaluate(`${userTimestamps}[1].dateTime`),
    todayTimestamp
  );
  assert.equal(
    await evaluate(`document.querySelectorAll(".message.assistant .message-body").length`),
    3
  );
});

test("shows command-only replies untimed", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events: nativeHistoryEvents() }
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const reloadReply = "MCP configuration reloaded and servers restarted.";
  const chatTranscript = `[...document.querySelectorAll(
    "#messages > .message.user, #messages > .message.assistant"
  )].map((message) => ({
    role: message.classList.contains("user") ? "user" : "assistant",
    text: message.querySelector(".message-body").textContent,
    timed: Boolean(message.querySelector("time.message-timestamp"))
  }))`;
  const expected = [
    { role: "user", text: "Native historical prompt", timed: true },
    { role: "assistant", text: "Native historical reply", timed: true },
    { role: "user", text: "/mcp reload", timed: false },
    { role: "assistant", text: reloadReply, timed: false }
  ];

  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`
    document.querySelector("#messages").textContent.includes("Native historical reply") &&
    !document.querySelector("#reconnect-tools").disabled
  `);
  await evaluate(`document.querySelector("#reconnect-tools").click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes(${JSON.stringify(reloadReply)})`);
  await waitFor(`!document.querySelector("#reconnect-tools").disabled`);
  assert.deepEqual(await evaluate(chatTranscript), expected);

  await evaluate("window.beforeCommandReload = true");
  await command("Page.reload", {}, sessionId);
  await waitFor(`
    window.beforeCommandReload !== true &&
    document.querySelector("#messages")?.textContent.includes(${JSON.stringify(reloadReply)})
  `);
  assert.deepEqual(await evaluate(chatTranscript), expected);
});
});

function nativeTranscriptEvent(
  type: "user.message" | "assistant.message",
  messageId: string,
  content: string,
  minute: number,
  data: JsonObject = {}
): JsonObject {
  return {
    id: `${messageId}-event`,
    type,
    timestamp: new Date(Date.UTC(2026, 9, 13, 9, minute)).toISOString(),
    parentId: null,
    data: { messageId, content, ...data }
  };
}

describe("browser UI flows 2", { concurrency: 4 }, () => {
test("does not shift or duplicate messages when native and ACP histories differ", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 40_000
}, async (t) => {
  const chatTranscript = `[...document.querySelectorAll(
    "#messages > .message.user, #messages > .message.assistant"
  )].map((message) => ({
    role: message.classList.contains("user") ? "user" : "assistant",
    text: message.querySelector(".message-body").textContent,
    timed: Boolean(message.querySelector("time.message-timestamp"))
  }))`;
  const scenarios: Array<{
    name: string;
    events: JsonObject[];
    expected: Array<{ role: string; text: string; timed: boolean }>;
    expectedReasoning?: string;
    expectedActivities?: string[];
  }> = [
    {
      name: "tool calls separate replies within a turn",
      expectedReasoning: "Now run the command.",
      expectedActivities: ["History lookup", "view", "bash"],
      events: [
        nativeTranscriptEvent("user.message", "user-1", "Inspect and run", 0),
        nativeTranscriptEvent("assistant.message", "assistant-1", "I will look at the file.", 1, {
          toolRequests: [{ toolCallId: "call-view", name: "view" }]
        }),
        nativeTranscriptEvent("assistant.message", "assistant-2", "I looked at it.", 2, {
          reasoningText: "Now run the command.",
          toolRequests: [{ toolCallId: "call-bash", name: "bash" }]
        }),
        nativeTranscriptEvent("assistant.message", "assistant-3", "Second answer", 3)
      ],
      expected: [
        { role: "user", text: "Inspect and run", timed: true },
        { role: "assistant", text: "I will look at the file.", timed: true },
        { role: "assistant", text: "I looked at it.", timed: true },
        { role: "assistant", text: "Second answer", timed: true }
      ]
    },
    {
      name: "assistant messages differ within a turn",
      events: [
        nativeTranscriptEvent("user.message", "user-1", "First question", 0),
        nativeTranscriptEvent("assistant.message", "assistant-1", "First answer", 1, {
          toolRequests: [{ toolCallId: "lookup-1", name: "Lookup" }]
        }),
        nativeTranscriptEvent("assistant.message", "assistant-acp-only", "ACP-only reply", 2, {
          testNativeHidden: true
        }),
        nativeTranscriptEvent("user.message", "user-2", "Second question", 3),
        nativeTranscriptEvent("assistant.message", "assistant-2", "Second answer", 4)
      ],
      expected: [
        { role: "user", text: "First question", timed: true },
        { role: "assistant", text: "First answer", timed: true },
        { role: "assistant", text: "ACP-only reply", timed: false },
        { role: "user", text: "Second question", timed: true },
        { role: "assistant", text: "Second answer", timed: true }
      ]
    },
    {
      name: "a native-only turn is missing from ACP",
      events: [
        nativeTranscriptEvent("user.message", "user-1", "First question", 0),
        nativeTranscriptEvent("assistant.message", "assistant-1", "First answer", 1),
        nativeTranscriptEvent("user.message", "user-hidden", "Hidden native prompt", 2, {
          testAcpHidden: true
        }),
        nativeTranscriptEvent("assistant.message", "assistant-hidden", "Hidden native answer", 3, {
          testAcpHidden: true
        }),
        nativeTranscriptEvent("user.message", "user-2", "Second question", 4),
        nativeTranscriptEvent("assistant.message", "assistant-2", "Second answer", 5)
      ],
      expected: [
        { role: "user", text: "First question", timed: false },
        { role: "assistant", text: "First answer", timed: false },
        { role: "user", text: "Second question", timed: false },
        { role: "assistant", text: "Second answer", timed: false }
      ]
    }
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async (t) => {
      const server = await startTestServer(t, {
        existingSession: true,
        nativeMessages: true,
        nativeHistory: { events: scenario.events }
      });
      const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
      await waitFor(`Boolean(document.querySelector(
        'button.session-item[data-session-id="${server.sessionId}"]'
      ))`);
      await evaluate(`document.querySelector(
        'button.session-item[data-session-id="${server.sessionId}"]'
      ).click()`);
      await waitFor(`document.querySelector("#messages").textContent.includes("Second answer")`);
      assert.deepEqual(await evaluate(chatTranscript), scenario.expected);
      if (scenario.expectedReasoning) {
        assert.equal(
          await evaluate(`Array.from(document.querySelectorAll(".thinking-content-text"))
            .map((element) => element.textContent).join("\\n")`),
          scenario.expectedReasoning
        );
      }
      if (scenario.expectedActivities) {
        assert.deepEqual(
          await evaluate(`Array.from(document.querySelectorAll(".tool-activity-title"))
            .map((element) => element.textContent)`),
          scenario.expectedActivities
        );
      }
      assert.equal(
        await evaluate(`document.querySelector("#messages").textContent.includes("Hidden native")`),
        false
      );
    });
  }
});

test("keeps historical and live responses, reasoning, and tool activity visible", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const history = [
    nativeTranscriptEvent("user.message", "stored-user", "Older question", 0),
    nativeTranscriptEvent("assistant.message", "stored-assistant", "Older response", 1, {
      reasoningText: "Historical reasoning.",
      toolRequests: [{ toolCallId: "stored-tool", name: "Read stored files" }]
    })
  ];
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events: history },
    promptDelayMs: 1_200
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);

  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`
    document.querySelector("#messages").textContent.includes("Older response") &&
    Array.from(document.querySelectorAll(".thinking-content-text"))
      .some((element) => element.textContent.includes("Historical reasoning."))
  `);
  assert.deepEqual(await evaluate(`
    Array.from(document.querySelectorAll(".message.assistant .message-body"))
      .map((body) => body.textContent)
  `), ["Older response"]);
  assert.deepEqual(await evaluate(`
    Array.from(document.querySelectorAll(".tool-activity-title"))
      .map((element) => element.textContent)
  `), ["History lookup", "Read stored files"]);

  await evaluate(`
    (() => {
      const input = document.querySelector("#prompt-input");
      input.value = "stream-progress";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#composer").requestSubmit();
    })();
  `);
  await server.waitForPrompt("stream-progress");
  await waitFor(`
    Array.from(document.querySelectorAll(".thinking-content-text"))
      .some((element) => element.textContent.includes(
        "Live reasoning: checking the request."
      )) &&
    Array.from(document.querySelectorAll(".tool-activity-item"))
      .some((item) =>
        item.querySelector(".tool-activity-title")?.textContent === "Inspect live history" &&
        item.querySelector(".tool-activity-status")?.textContent === "Running"
      )
  `);
  assert.equal(await evaluate(`
    Array.from(document.querySelectorAll(".message.assistant .message-body"))
      .some((body) => body.textContent === "Done.")
  `), false);

  await waitFor(`
    Array.from(document.querySelectorAll(".tool-activity-item"))
      .some((item) =>
        item.querySelector(".tool-activity-title")?.textContent === "Inspect live history" &&
        item.querySelector(".tool-activity-status")?.textContent === "Completed" &&
        item.querySelector(".tool-activity-detail")?.textContent === "Inspection complete"
      ) &&
    !Array.from(document.querySelectorAll(".message.assistant .message-body"))
      .some((body) => body.textContent === "Done.")
  `);
  await waitFor(`
    Array.from(document.querySelectorAll(".message.assistant .message-body"))
      .some((body) => body.textContent === "Done.")
  `);

  assert.deepEqual(await evaluate(`
    Array.from(document.querySelectorAll(".message.assistant .message-body"))
      .map((body) => body.textContent)
  `), ["Older response", "Done."]);
  assert.ok(await evaluate(`
    Array.from(document.querySelectorAll(".thinking-content-text"))
      .some((element) => element.textContent.includes("Historical reasoning."))
  `));
  assert.ok(await evaluate(`
    Array.from(document.querySelectorAll(".thinking-content-text"))
      .some((element) => element.textContent.includes(
        "Live reasoning: checking the request."
      ))
  `));
  assert.equal(await evaluate(`
    Array.from(document.querySelectorAll(".thinking-content-text"))
      .filter((element) => element.textContent.includes(
        "Live reasoning: checking the request."
      )).length
  `), 1);
  // Live reasoning belongs to the current turn, not to an earlier Thinking panel.
  assert.deepEqual(await evaluate(`
    Array.from(document.querySelectorAll("#messages > .message")).slice(-3).map((article) => [
      article.classList[1],
      article.querySelector(".message-text")?.textContent ??
        article.querySelector(".thinking-content-text")?.textContent ??
        article.querySelector(".message-body").textContent
    ])
  `), [
    ["user", "stream-progress"],
    ["tool", "Live reasoning: checking the request.Second round reasoning."],
    ["assistant", "Done."]
  ]);
  assert.equal(await evaluate(`
    Array.from(document.querySelectorAll(".message.tool")).filter((article) => (
      article.textContent.includes("Live reasoning") ||
      article.textContent.includes("Second round reasoning.")
    )).length
  `), 1);
  assert.ok(await evaluate(`
    Array.from(document.querySelectorAll(".thinking-content-text"))
      .some((element) => element.textContent.includes("Second round reasoning."))
  `));
  const activityTitles = await evaluate(`
    Array.from(document.querySelectorAll(".tool-activity-title"))
      .map((element) => element.textContent)
  `);
  assert.ok(Array.isArray(activityTitles));
  for (const title of ["History lookup", "Read stored files", "Inspect live history"]) {
    assert.ok(activityTitles.includes(title), `Missing activity: ${title}`);
  }
});
});

// Layout of the latest turn: user prompt, Thinking panels, and responses in display order.
const conversationLayout = `
  (() => {
    const articles = Array.from(document.querySelectorAll("#messages > .message"));
    const lastUser = articles.map((article) => article.classList.contains("user")).lastIndexOf(true);
    return articles.slice(Math.max(lastUser, 0));
  })().map((article) => {
    const role = article.classList[1];
    if (role !== "tool") {
      return [role, article.querySelector(".message-text")?.textContent ??
        article.querySelector(".message-body").textContent];
    }
    return [
      role,
      article.querySelector(".thinking-content-text")?.textContent ?? "",
      Array.from(article.querySelectorAll(".tool-activity-item")).map((item) => (
        item.querySelector(".tool-activity-title").textContent + ":" +
        item.querySelector(".tool-activity-status").textContent
      ))
    ];
  })
`;

describe("browser UI flows 3", { concurrency: 4 }, () => {
test("changes view lists staged and unstaged files, stages and unstages them, renders diffs, and inserts references into the composer", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), {
    "src/a.txt": "one\ntwo\n",
    "b.txt": "unchanged\n",
    "staged.txt": "before\n"
  });
  await writeFile(path.join(repo, "src", "a.txt"), "one\nTWO\nthree\n");
  await writeFile(path.join(repo, "c.txt"), "<img src=x onerror=window.injected=1>\n");
  await writeFile(path.join(repo, "staged.txt"), "after\n");
  testGit(repo, "add", "staged.txt");
  const { command, sessionId, evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);
  await command("Emulation.setDeviceMetricsOverride", {
    width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false
  }, sessionId);
  // The panel's width is clamped to the viewport when the page loads, so reload once the wide viewport is set.
  await reload();

  const parsed = await evaluate(`import("/diff-view.js").then(({ parseUnifiedDiff }) => {
    const { files } = parseUnifiedDiff([
      "diff --git a/old name.txt b/new name.txt",
      "old mode 100644",
      "new mode 100755",
      "similarity index 90%",
      "rename from old name.txt",
      "rename to new name.txt",
      "--- a/old name.txt\\t",
      "+++ b/new name.txt\\t",
      "@@ -1,2 +1,2 @@ section",
      " keep",
      "-old",
      "+new",
      "\\\\ No newline at end of file",
      ""
    ].join("\\n"));
    const [file] = files;
    return [file.oldPath, file.newPath, file.isRename, file.oldMode, file.newMode, file.similarity,
      file.hunks[0].section, file.hunks[0].lines.map((line) => [line.type, line.oldLine, line.newLine, line.text])];
  })`);
  assert.deepEqual(parsed, ["old name.txt", "new name.txt", true, "100644", "100755", 90, "section", [
    ["context", 1, 1, "keep"],
    ["del", 2, null, "old"],
    ["add", null, 2, "new"],
    ["meta", null, null, "No newline at end of file"]
  ]]);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  assert.equal(await evaluate(`document.querySelector("#changes-toggle").getAttribute("aria-label")`), "Repository");
  assert.equal(await evaluate(`document.querySelector("#composer-more-menu").hidden`), true);
  await evaluate(`document.querySelector("#composer-more-button").click()`);
  assert.deepEqual(await evaluate(`[
    document.querySelector("#composer-more-menu").hidden,
    document.querySelector("#composer-more-button").getAttribute("aria-expanded"),
    Array.from(document.querySelectorAll("#composer-more-menu > button:not([hidden])")).map((button) => button.id)
  ]`), [false, "true", ["eye-care-toggle", "keep-awake", "voices-open", "reconnect-tools", "attach-files", "terminal-action", "changes-toggle"]]);

  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  assert.equal(await evaluate(`document.querySelector("#composer-more-menu").hidden`), true);
  // This conversation runs outside any repository, so the picker decides.
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]")).some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  // The list shows "Loading…" until the initial status request settles, so wait for the prompt before reading it.
  await waitFor(`document.querySelector("#changes-list").textContent.includes("Choose a repository")`);
  assert.match(String(await evaluate(`document.querySelector("#changes-list").textContent`)), /Choose a repository/);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelectorAll("#changes-list [role=option]").length === 3 &&
    document.querySelector("#changes-badge").textContent === "3"`);
  assert.match(String(await evaluate(`document.querySelector("#changes-toggle").getAttribute("aria-label")`)),
    /^Repository, 3 uncommitted files in app · main/);
  assert.match(String(await evaluate(`document.querySelector("#changes-toggle").title`)), /^app · main.*\nHide repository and changes/);
  assert.equal(await evaluate(`document.querySelector("#changes-toggle").getAttribute("aria-pressed")`), "true");
  assert.equal(await evaluate(`document.querySelector("#changes-repository").dataset.root`), repo);
  assert.equal(await evaluate(`document.querySelector("#changes-repository-menu").hidden`), true);
  assert.equal(await evaluate(`localStorage.getItem("copilot-web-changes-open")`), "true");
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll("#changes-list [role=option]")).map((row) => row.dataset.key)`), [
    "unstaged:src/a.txt", "unstaged:c.txt", "staged:staged.txt"
  ]);
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll("#changes-list .changes-group-title")).map((title) => title.textContent)`), [
    "Unstaged changes2 · +3 −1Stage all", "Staged changes1 · +1 −1Unstage all"
  ]);

  // Stage an untracked file from its row; the row moves to the staged section.
  await evaluate(`document.querySelector('[data-key="unstaged:c.txt"] .changes-file-action:not(.changes-file-action-reset)').click()`);
  await waitFor(`Boolean(document.querySelector('.changes-group-staged [data-key="staged:c.txt"]'))`);
  assert.equal(await evaluate(`document.querySelector('[data-key="unstaged:c.txt"]')`), null);
  assert.equal(await evaluate(`document.querySelector("#changes-badge").textContent`), "3");

  // Opening the staged file shows its index diff; the diff bar unstages it and keeps it open.
  await evaluate(`document.querySelector('[data-key="staged:c.txt"]').click()`);
  await waitFor(`document.querySelector("#changes-diff-body .diff-add .diff-code")?.textContent.includes("<img")`);
  assert.equal(await evaluate(`window.injected`), undefined);
  assert.equal(await evaluate(`document.querySelectorAll("#changes-diff-body img").length`), 0);
  assert.equal(await evaluate(`document.querySelector("#changes-diff-meta").textContent`), "Staged · Added");
  assert.equal(await evaluate(`document.querySelector("#changes-stage").textContent`), "Unstage");
  await evaluate(`document.querySelector("#changes-stage").click()`);
  await waitFor(`Boolean(document.querySelector('.changes-group-unstaged [data-key="unstaged:c.txt"]'))`);
  assert.equal(await evaluate(`document.querySelector("#changes-diff-title").textContent`), "c.txt");
  assert.equal(await evaluate(`document.querySelector("#changes-diff-meta").textContent`), "Unstaged · Untracked");
  assert.equal(await evaluate(`document.querySelector("#changes-stage").textContent`), "Stage");

  await evaluate(`document.querySelector('[data-key="unstaged:src/a.txt"]').click()`);
  await waitFor(`document.querySelectorAll("#changes-diff-body .diff-line").length > 0`);
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll("#changes-diff-body .diff-line")).map((row) => [
    row.querySelector(".diff-num-old").textContent,
    row.querySelector(".diff-num-new").textContent,
    row.classList.contains("diff-add") ? "+" : row.classList.contains("diff-del") ? "-" : " ",
    row.querySelector(".diff-code").textContent
  ])`), [
    ["1", "1", " ", "one"],
    ["2", "", "-", "two"],
    ["", "2", "+", "TWO"],
    ["", "3", "+", "three"]
  ]);
  assert.equal(await evaluate(`document.querySelector("#changes-diff-title").textContent`), "src/a.txt");
  // Visually hidden diff labels are absolutely positioned; they must not extend the page beyond the viewport.
  assert.equal(await evaluate(`Array.from(document.querySelectorAll("#changes-panel .visually-hidden"))
    .every((node) => document.querySelector("#changes-panel").contains(node.offsetParent))`), true);

  // Expanding the panel hides the sidebar and conversation; Ask and Attach restore the previous width.
  const layout = `JSON.stringify([
    document.querySelector(".app-shell").classList.contains("repository-expanded"),
    getComputedStyle(document.querySelector(".sidebar")).display !== "none",
    getComputedStyle(document.querySelector(".conversation")).display !== "none",
    Math.round(document.querySelector("#changes-panel").getBoundingClientRect().width) ===
      Math.round(document.querySelector(".app-shell").getBoundingClientRect().width)
  ])`;
  // The shell animates its columns for 180ms, so wait for the layout to settle before comparing.
  const waitForLayout = (expected: boolean[]) => waitFor(`${layout} === ${JSON.stringify(JSON.stringify(expected))}`);
  await evaluate(`document.querySelector("#changes-expand").click()`);
  await waitForLayout([true, false, false, true]);
  // Expanded: Unstaged sits above Staged in the list column, and the diff is to the right of the list.
  assert.deepEqual(await evaluate(`(() => {
    const unstaged = document.querySelector(".changes-group-unstaged").getBoundingClientRect();
    const staged = document.querySelector(".changes-group-staged").getBoundingClientRect();
    const list = document.querySelector("#changes-list").getBoundingClientRect();
    const diff = document.querySelector("#changes-diff").getBoundingClientRect();
    return [unstaged.bottom <= staged.top, Math.round(unstaged.left) === Math.round(staged.left), list.right <= diff.left];
  })()`), [true, true, true]);
  await evaluate(`document.querySelector("#changes-ask").click()`);
  await waitFor(`document.querySelector("#prompt-input").value.includes("Review my unstaged changes to")`);
  await waitForLayout([false, true, true, false]);
  const prompt = String(await evaluate(`document.querySelector("#prompt-input").value`));
  assert.ok(prompt.includes("src/a.txt") && prompt.includes(repo) && prompt.includes("git diff -- src/a.txt"), prompt);

  await evaluate(`document.querySelector("#changes-expand").click()`);
  await waitForLayout([true, false, false, true]);
  await evaluate(`document.querySelector("#changes-attach").click()`);
  await waitFor(`document.querySelector("#attachment-list").textContent.includes("a.txt.diff")`);
  await waitForLayout([false, true, true, false]);

  // The keyboard stages and unstages the highlighted row; the highlight follows the file across sections.
  await evaluate(`document.querySelector("#changes-list").focus()`);
  const key = (name: string) => evaluate(`document.querySelector("#changes-list").dispatchEvent(
    new KeyboardEvent("keydown", { key: ${JSON.stringify(name)}, bubbles: true, cancelable: true }))`);
  await key("s");
  // Staging moves the diff to the first unstaged file, so the highlight no longer stays on src/a.txt.
  await waitFor(`document.querySelector("#changes-diff-title")?.textContent === "c.txt"`);
  assert.equal(await evaluate(`document.querySelector('#changes-list [aria-selected="true"]').dataset.key`), "unstaged:c.txt");
  assert.equal(await evaluate(`document.querySelector("#changes-diff-meta").textContent.startsWith("Unstaged")`), true);
  await evaluate(`document.querySelector('[data-key="staged:src/a.txt"]').click()`);
  await waitFor(`document.querySelector("#changes-diff-title")?.textContent === "src/a.txt"`);
  await key("S");
  await waitFor(`Boolean(document.querySelector('.changes-group-unstaged [data-key="unstaged:src/a.txt"]'))`);
  assert.equal(await evaluate(`document.querySelector('#changes-list [aria-selected="true"]').dataset.key`), "unstaged:src/a.txt");

  // Copilot's new file shows up in the unstaged section without a manual refresh.
  await writeFile(path.join(repo, "d.txt"), "live\n");
  assert.equal((await server.post("messages", { text: `edit-file:${path.join(repo, "d.txt")}` })).status, 200);
  await waitFor(`Boolean(document.querySelector('[data-key="unstaged:d.txt"]')) &&
    document.querySelector("#changes-badge").textContent === "4"`);

  const background = (selector: string) => evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(selector)});
    return row ? getComputedStyle(row).backgroundColor : null;
  })()`);
  await evaluate(`document.querySelector('[data-key="unstaged:src/a.txt"]').click()`);
  await waitFor(`document.querySelectorAll("#changes-diff-body .diff-add").length > 0`);
  await evaluate(`document.documentElement.dataset.theme = "dark"`);
  const darkAdd = await background("#changes-diff-body .diff-add");
  await evaluate(`document.documentElement.dataset.theme = "light"`);
  const lightAdd = await background("#changes-diff-body .diff-add");
  assert.ok(darkAdd && lightAdd && darkAdd !== lightAdd, `${String(darkAdd)} / ${String(lightAdd)}`);

  const panelLayout = () => evaluate(`(() => {
    const panel = document.querySelector("#changes-panel").getBoundingClientRect();
    const body = document.querySelector("#workspace-body").getBoundingClientRect();
    return [getComputedStyle(document.querySelector("#changes-panel")).position,
      Math.round(panel.width), Math.round(body.width),
      getComputedStyle(document.querySelector("#changes-back")).display !== "none"];
  })()`);
  await waitFor(`Math.round(document.querySelector("#changes-panel").getBoundingClientRect().width) === 480`);
  const wide = await panelLayout() as [string, number, number, boolean];
  assert.equal(wide[0], "relative");
  assert.equal(wide[1], 480);
  assert.equal(wide[3], false);
  await command("Emulation.setDeviceMetricsOverride", { width: 900, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  await waitFor(`getComputedStyle(document.querySelector("#changes-panel")).position === "absolute"`);
  const drawer = await panelLayout() as [string, number, number, boolean];
  assert.ok(drawer[1] < drawer[2]);
  await command("Emulation.setDeviceMetricsOverride", { width: 600, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  await waitFor(`getComputedStyle(document.querySelector("#changes-back")).display !== "none"`);
  const narrow = await panelLayout() as [string, number, number, boolean];
  assert.equal(narrow[1], narrow[2]);
  await command("Emulation.setDeviceMetricsOverride", { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false }, sessionId);

  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", {
    key: "G", code: "KeyG", ctrlKey: true, shiftKey: true, bubbles: true
  }))`);
  await waitFor(`document.querySelector("#changes-panel").hidden === true`);
  assert.equal(await evaluate(`document.querySelector("#changes-toggle").getAttribute("aria-pressed")`), "false");

  const historyReadsBeforeReload = (await server.historyReads()).length;
  await reload();
  await waitFor(`document.querySelector("#messages")?.getAttribute("aria-busy") === "false" &&
    document.querySelector("#changes-badge")?.textContent === "4"`);
  assert.equal(await evaluate(`document.querySelector("#changes-panel").hidden`), true);
  assert.match(String(await evaluate(`document.querySelector("#changes-toggle").getAttribute("aria-label")`)), / in app · main/);
  const changesReads = (await server.historyReads()).slice(historyReadsBeforeReload)
    .filter((entry) => isRecord(entry) && entry.direction === undefined);
  assert.deepEqual(changesReads, [], "a closed panel must not read the full persisted history");

  const prompts = (await server.requests()).filter((request) => request.method === "session/prompt");
  assert.equal(prompts.length, 1, "only the explicit test prompt was sent");
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("changes diff edits its file in the file preview and reloads the diff after saving", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), {
    "src/a.txt": "one\ntwo\n",
    "gone.txt": "bye\n"
  });
  await writeFile(path.join(repo, "src", "a.txt"), "one\nTWO\nthree\n");
  await rm(path.join(repo, "gone.txt"));
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]")).some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await waitFor(`document.querySelector("#changes-list").textContent.includes("Choose a repository")`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelectorAll("#changes-list [role=option]").length === 2`);

  // A deleted file has no text to edit, so its diff keeps Edit hidden.
  await evaluate(`document.querySelector('[data-key="unstaged:gone.txt"]').click()`);
  await waitFor(`document.querySelector("#changes-diff-title").textContent === "gone.txt"`);
  assert.equal(await evaluate(`document.querySelector("#changes-edit").hidden`), true);

  await evaluate(`document.querySelector('[data-key="unstaged:src/a.txt"]').click()`);
  await waitFor(`document.querySelector("#changes-diff-title").textContent === "src/a.txt" &&
    document.querySelector("#changes-diff-body").textContent.includes("three")`);
  assert.equal(await evaluate(`document.querySelector("#changes-reset").nextElementSibling.id`), "changes-edit");
  assert.equal(await evaluate(`document.querySelector("#changes-edit").hidden`), false);

  await evaluate(`document.querySelector("#changes-edit").click()`);
  await waitFor(`document.querySelector("#image-preview-dialog").open && Boolean(document.querySelector(".file-preview-editor"))`);
  assert.equal(await evaluate(`document.querySelector(".file-preview-editor").value`), "one\nTWO\nthree\n");
  await evaluate(`(() => {
    const editor = document.querySelector(".file-preview-editor");
    editor.value = ${JSON.stringify("one\nTWO\nfour\n")};
    editor.dispatchEvent(new Event("input"));
  })()`);
  await evaluate(`document.querySelector("#file-preview-save").click()`);
  await waitFor(`document.querySelector("#changes-diff-body").textContent.includes("four")`);
  assert.equal(await readFile(path.join(repo, "src", "a.txt"), "utf8"), "one\nTWO\nfour\n");
  await evaluate(`document.querySelector("#image-preview-dialog").close()`);
  await waitFor(`!document.querySelector("#image-preview-dialog").open`);
  assert.equal(await evaluate(`document.querySelector("#changes-diff-title").textContent`), "src/a.txt");
  assert.equal(await evaluate(`document.querySelector("#changes-edit").hidden`), false);
});

test("changes view follows the repository of the latest edit until a repository is picked", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeMessages: true, nativeHistory: { events: [] } });
  const edited = await createTestRepository(path.join(server.projectsDirectory, "edited"), { "a.txt": "a\n", "b.txt": "b\n" });
  const picked = await createTestRepository(path.join(server.projectsDirectory, "picked"), { "c.txt": "c\n" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "session-1"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "Choose a repository"`);

  // The panel refreshes on demand; the edit itself is sent through the API so the test controls its timing.
  const editWith = async (filePath: string, clientPromptId: string) => {
    // Selecting the conversation can still be settling its configuration, which the API reports as a conflict.
    const deadline = Date.now() + 5_000;
    let response = await server.post("messages", { text: `edit-file:${filePath}`, clientPromptId });
    while (response.status === 409 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      response = await server.post("messages", { text: `edit-file:${filePath}`, clientPromptId });
    }
    assert.equal(response.status, 200);
  };
  const refreshPanel = () => evaluate(`document.querySelector("#changes-refresh").click()`);
  await editWith(path.join(edited, "a.txt"), "edit-first");
  await refreshPanel();
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "edited"`);
  // The picker unlocks once the browser sees the reply finish.
  await waitFor(`document.querySelector("#changes-repository").disabled === false`);

  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(picked)}).click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "picked"`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Working directory changed to")`);

  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("changes view offers a repository picker for an unsent conversation and supports keyboard navigation", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true });
  const first = await createTestRepository(path.join(server.projectsDirectory, "first"), { "a.txt": "a\n" });
  testGit(first, "remote", "add", "origin", ".");
  testGit(first, "update-ref", "refs/remotes/origin/main", "HEAD");
  testGit(first, "branch", "--set-upstream-to=origin/main");
  testGit(first, "commit", "--allow-empty", "-qm", "local commit");
  await createTestRepository(path.join(server.projectsDirectory, "second"), { "b.txt": "b\n" });
  const nested = await createTestRepository(path.join(server.projectsDirectory, "team", "service"), { "api.txt": "api\n" });
  await writeFile(path.join(first, "a.txt"), "changed\n");
  await writeFile(path.join(first, "z.txt"), "new\n");
  await writeFile(path.join(nested, "api.txt"), "changed\n");
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  await waitFor(`document.querySelectorAll("#changes-repository-menu [role=treeitem]").length === 3`);
  assert.match(String(await evaluate(`document.querySelector("#changes-list").textContent`)), /Choose a repository/);
  assert.equal(await evaluate(`document.querySelector("#changes-repository-label").textContent`), "Choose a repository");
  await evaluate(`document.querySelector("#repository-tab-current-changes").click()`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  const itemNames = `Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .map((item) => item.getAttribute("aria-label") ?? item.textContent)`;
  // Folders start collapsed, so the nested repository stays hidden until its folder is expanded.
  assert.deepEqual(await evaluate(itemNames), ["first", "second", "team"]);
  assert.equal(await evaluate(`document.querySelector('#changes-repository-menu [data-folder="team"]').getAttribute("aria-expanded")`), "false");
  assert.equal(await evaluate(`document.querySelectorAll("#changes-repository-menu [role=group]").length`), 0);
  const toggleTeam = `document.querySelector('#changes-repository-menu [data-folder="team"] > .changes-repository-folder-row').click()`;
  await evaluate(toggleTeam);
  await waitFor(`document.querySelector('#changes-repository-menu [data-folder="team"]').getAttribute("aria-expanded") === "true"`);
  assert.deepEqual(await evaluate(itemNames), ["first", "second", "team", "service"]);
  assert.equal(await evaluate(`document.querySelector('#changes-repository-menu [data-folder="team"] [role=group] [role=treeitem]').dataset.root`), nested);
  await evaluate(toggleTeam);
  await waitFor(`document.querySelector('#changes-repository-menu [data-folder="team"]').getAttribute("aria-expanded") === "false"`);
  assert.deepEqual(await evaluate(itemNames), ["first", "second", "team"]);

  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(first)}).click()`);
  await waitFor(`document.querySelector("#changes-branch").textContent === "main ↑1"`);
  assert.equal(await evaluate(`document.querySelector("#changes-list").textContent`), "Files this conversation edits appear here.");
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  await waitFor(`document.querySelectorAll("#changes-list [role=option]").length === 2`);
  assert.equal(await evaluate(`document.querySelector("#changes-repository-label").textContent`), "first");
  await evaluate(`document.querySelector("#changes-list").focus()`);
  const key = (name: string) => evaluate(`document.querySelector("#changes-list").dispatchEvent(
    new KeyboardEvent("keydown", { key: ${JSON.stringify(name)}, bubbles: true, cancelable: true }))`);
  await key("ArrowDown");
  await key("ArrowDown");
  assert.equal(await evaluate(`document.querySelector('#changes-list [aria-selected="true"]').dataset.key`), "unstaged:z.txt");
  await key("Enter");
  await waitFor(`document.querySelector("#changes-diff").hidden === false &&
    document.querySelectorAll("#changes-diff-body .diff-add").length === 1`);
  await key("w");
  assert.equal(await evaluate(`document.querySelector("#changes-diff-body").classList.contains("diff-wrap")`), true);
  await key("Escape");
  await waitFor(`document.querySelector("#changes-diff").hidden === true`);

  // The picker is a tree: arrows move through the visible items, Right and Left open and close folders,
  // and Enter picks the highlighted repository.
  const picker = (name: string) => evaluate(`document.querySelector("#changes-repository").dispatchEvent(
    new KeyboardEvent("keydown", { key: ${JSON.stringify(name)}, bubbles: true, cancelable: true }))`);
  const menu = (name: string) => evaluate(`document.querySelector("#changes-repository-menu").dispatchEvent(
    new KeyboardEvent("keydown", { key: ${JSON.stringify(name)}, bubbles: true, cancelable: true }))`);
  const highlighted = () => evaluate(`document.getElementById(document.querySelector("#changes-repository-menu")
    .getAttribute("aria-activedescendant"))?.dataset.key ?? null`);
  const teamExpanded = () => evaluate(`document.querySelector('#changes-repository-menu [data-folder="team"]').getAttribute("aria-expanded")`);
  await picker("ArrowDown");
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  assert.equal(await highlighted(), first);
  await menu("ArrowDown");
  await menu("ArrowDown");
  assert.equal(await highlighted(), `folder:team`);
  await menu("ArrowRight");
  assert.equal(await teamExpanded(), "true");
  assert.equal(await highlighted(), `folder:team`);
  await menu("ArrowDown");
  assert.equal(await highlighted(), nested);
  await menu("ArrowLeft");
  assert.equal(await highlighted(), `folder:team`);
  await menu("ArrowLeft");
  assert.equal(await teamExpanded(), "false");
  await menu("ArrowRight");
  await menu("ArrowDown");
  await menu("Enter");
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === true &&
    document.querySelectorAll("#changes-list [role=option]").length === 1`);
  assert.equal(await evaluate(`document.querySelector("#changes-repository-label").textContent`), "team/service");
  assert.equal(await evaluate(`document.querySelector("#changes-list [role=option]").dataset.key`), "unstaged:api.txt");
  assert.equal(await evaluate(`document.activeElement.id`), "changes-repository");

  // Reopening starts on the selected repository, which is visible because its folder is still open.
  await picker("ArrowDown");
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  assert.equal(await highlighted(), nested);
  await menu("Escape");
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === true`);
  assert.equal(await evaluate(`document.activeElement.id`), "changes-repository");

  await key("Escape");
  await waitFor(`document.querySelector("#changes-panel").hidden === true`);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("files tab lists the repository as a tree, opens folders from the keyboard, and previews the files it opens", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), {
    "README.md": "# App\n",
    ".gitignore": "build/\n",
    "src/app.ts": "export const app = 1;\n",
    "src/lib/util.ts": "export const util = 2;\n"
  });
  await writeFile(path.join(repo, "src", "new.ts"), "export const created = true;\n");
  await mkdir(path.join(repo, "build"));
  await writeFile(path.join(repo, "build", "out.js"), "ignored\n");
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`document.querySelector("#changes-panel").hidden === false`);

  // Files is the first tab, and Current changes remains the tab that opens by default.
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll(".repository-tabs [role=tab]")).map((tab) => tab.id)`), [
    "repository-tab-files", "repository-tab-current-changes", "repository-tab-changes", "repository-tab-terminal"
  ]);
  assert.equal(await evaluate(`document.querySelector("#repository-tab-current-changes").getAttribute("aria-selected")`), "true");
  await evaluate(`document.querySelector("#repository-tab-files").click()`);
  assert.equal(await evaluate(`document.querySelector("#files-tabpanel").hidden`), false);
  assert.equal(await evaluate(`document.querySelector("#changes-tabpanel").hidden`), true);
  await waitFor(`document.querySelector("#files-status").textContent.includes("Choose a repository")`);

  // The repository chosen in the picker is listed at its root: folders first, and hidden names left out.
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelectorAll("#files-tree > [role=treeitem]").length === 3`);
  const rootKeys = `Array.from(document.querySelectorAll("#files-tree > [role=treeitem]")).map((item) => item.dataset.key)`;
  assert.deepEqual(await evaluate(rootKeys), ["folder:build", "folder:src", "file:README.md"]);
  assert.equal(await evaluate(`document.querySelector("#files-status").hidden`), true);

  // Hidden files are off by default. Turning them on asks the server for them, and turning them off removes them again.
  assert.equal(await evaluate(`document.querySelector("#files-hidden-toggle").getAttribute("aria-pressed")`), "false");
  await evaluate(`document.querySelector("#files-hidden-toggle").click()`);
  await waitFor(`document.querySelectorAll("#files-tree > [role=treeitem]").length === 5`);
  assert.deepEqual(await evaluate(rootKeys), ["folder:.git", "folder:build", "folder:src", "file:.gitignore", "file:README.md"]);
  assert.equal(await evaluate(`document.querySelector("#files-hidden-toggle").getAttribute("aria-pressed")`), "true");
  await evaluate(`document.querySelector("#files-hidden-toggle").click()`);
  await waitFor(`document.querySelectorAll("#files-tree > [role=treeitem]").length === 3`);
  assert.equal(await evaluate(`document.querySelector('#files-tree [data-key="file:.gitignore"]')`), null);
  assert.equal(await evaluate(`document.querySelector("#files-hidden-toggle").getAttribute("aria-pressed")`), "false");

  // A click opens a folder in place.
  await evaluate(`document.querySelector('#files-tree [data-key="folder:src"] > .files-row').click()`);
  await waitFor(`document.querySelector('#files-tree [data-key="folder:src"]').getAttribute("aria-expanded") === "true" &&
    Boolean(document.querySelector('#files-tree [data-key="file:src/app.ts"]'))`);
  const childKeys = `Array.from(document.querySelectorAll('#files-tree [data-key="folder:src"] [role=group] > [role=treeitem]'))
    .map((item) => item.dataset.key)`;
  assert.deepEqual(await evaluate(childKeys), ["folder:src/lib", "file:src/app.ts", "file:src/new.ts"]);

  // The tree follows the arrow keys: Right opens a folder or moves into it, and Left closes it or moves to its parent.
  await evaluate(`document.querySelector("#files-tree").focus()`);
  const key = (name: string) => evaluate(`document.querySelector("#files-tree").dispatchEvent(
    new KeyboardEvent("keydown", { key: ${JSON.stringify(name)}, bubbles: true, cancelable: true }))`);
  const highlighted = () => evaluate(`document.getElementById(document.querySelector("#files-tree")
    .getAttribute("aria-activedescendant"))?.dataset.key ?? null`);
  // The click highlighted the folder it opened, so the arrows continue from there.
  assert.equal(await highlighted(), "folder:src");
  await key("ArrowDown");
  assert.equal(await highlighted(), "folder:src/lib");
  await key("ArrowRight");
  await waitFor(`Boolean(document.querySelector('#files-tree [data-key="file:src/lib/util.ts"]'))`);
  assert.equal(await highlighted(), "folder:src/lib");
  await key("ArrowRight");
  assert.equal(await highlighted(), "file:src/lib/util.ts");
  await key("ArrowLeft");
  assert.equal(await highlighted(), "folder:src/lib");
  await key("ArrowLeft");
  assert.equal(await evaluate(`document.querySelector('#files-tree [data-key="folder:src/lib"]').getAttribute("aria-expanded")`), "false");
  await key("ArrowDown");
  assert.equal(await highlighted(), "file:src/app.ts");

  // Enter opens the highlighted file in the file preview, the same dialog that opens files linked from messages.
  await key("Enter");
  await waitFor(`document.querySelector("#image-preview-dialog").open === true &&
    document.querySelector("#file-preview-title").textContent === "app.ts" &&
    document.querySelector("#file-preview-content .file-preview-code")?.textContent === ${JSON.stringify("export const app = 1;\n")}`);
  assert.equal(await evaluate(`document.querySelector('#files-tree [data-key="file:src/app.ts"]').getAttribute("aria-selected")`), "true");
  assert.notEqual(await evaluate(`getComputedStyle(document.querySelector('#files-tree [data-key="file:src/app.ts"] > .files-row')).boxShadow`), "none");
  await evaluate(`document.querySelector(".image-preview-close").click()`);
  await waitFor(`document.querySelector("#image-preview-dialog").open === false`);

  // A click opens a file too, and selecting Files reloads its tree.
  await evaluate(`document.querySelector('#files-tree [data-key="file:README.md"] > .files-row').click()`);
  await waitFor(`document.querySelector("#file-preview-title").textContent === "README.md"`);
  await evaluate(`document.querySelector(".image-preview-close").click()`);
  await waitFor(`document.querySelector("#image-preview-dialog").open === false`);
  await writeFile(path.join(repo, "src", "fresh.ts"), "export {};\n");
  await evaluate(`document.querySelector("#repository-tab-files").click()`);
  await waitFor(`Boolean(document.querySelector('#files-tree [data-key="file:src/fresh.ts"]'))`);

  // Long listings scroll inside the tree, so the tree's last item can be reached from the panel.
  await mkdir(path.join(repo, "bulk"));
  for (let index = 1; index <= 150; index += 1) {
    await writeFile(path.join(repo, "bulk", `file-${String(index).padStart(3, "0")}.txt`), "x\n");
  }
  await key("r");
  await waitFor(`Boolean(document.querySelector('#files-tree [data-key="folder:bulk"]'))`);
  await evaluate(`document.querySelector('#files-tree [data-key="folder:bulk"] > .files-row').click()`);
  await waitFor(`Boolean(document.querySelector('#files-tree [data-key="file:bulk/file-150.txt"]'))`);
  const tree = `document.querySelector("#files-tree")`;
  assert.equal(await evaluate(`${tree}.scrollHeight > ${tree}.clientHeight`), true);
  await evaluate(`${tree}.scrollTop = ${tree}.scrollHeight`);
  assert.equal(await evaluate(`(() => {
    const items = document.querySelectorAll('#files-tree [role=treeitem]');
    const last = items[items.length - 1].getBoundingClientRect();
    const box = document.querySelector("#files-tree").getBoundingClientRect();
    return last.top >= box.top && last.bottom <= box.bottom;
  })()`), true);

  await key("Escape");
  await waitFor(`document.querySelector("#changes-panel").hidden === true`);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("an open diff stays through Files or Terminal only while the same changes view returns", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), {
    "a.txt": "one\n",
    "b.txt": "two\n"
  });
  await writeFile(path.join(repo, "a.txt"), "one\ntwo\n");
  await writeFile(path.join(repo, "b.txt"), "two\nthree\n");
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]")).some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`Boolean(document.querySelector('[data-key="unstaged:a.txt"]'))`);

  const openDiff = async () => {
    await waitFor(`Boolean(document.querySelector('[data-key="unstaged:a.txt"]'))`);
    await evaluate(`document.querySelector('[data-key="unstaged:a.txt"]').click()`);
    await waitFor(`document.querySelector("#changes-diff").hidden === false`);
  };
  const clickTab = (id: string) => evaluate(`document.querySelector("#${id}").click()`);

  // Files is a different tab, but All changes is the same view when it returns, so its diff is still open.
  await openDiff();
  await clickTab("repository-tab-files");
  await waitFor(`document.querySelector("#files-tabpanel").hidden === false`);
  await clickTab("repository-tab-changes");
  await waitFor(`document.querySelector("#changes-diff").hidden === false`);

  // Current changes is another view, so the diff closes even though Files came between.
  await clickTab("repository-tab-files");
  await clickTab("repository-tab-current-changes");
  await waitFor(`document.querySelector("#changes-diff").hidden === true`);

  // The terminal lists no changes either, so the same rule applies after it.
  await clickTab("repository-tab-changes");
  await openDiff();
  await clickTab("repository-tab-terminal");
  await waitFor(`document.querySelector("#terminal-tabpanel").hidden === false`);
  await clickTab("repository-tab-current-changes");
  await waitFor(`document.querySelector("#changes-diff").hidden === true`);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("changes view resets unstaged files only after confirmation, deleting new files only when confirmed", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "reset-app"), {
    "tracked.txt": "base\n",
    "staged.txt": "before\n"
  });
  await writeFile(path.join(repo, "tracked.txt"), "changed\n");
  await writeFile(path.join(repo, "fresh.txt"), "new\n");
  await writeFile(path.join(repo, "staged.txt"), "after\n");
  testGit(repo, "add", "staged.txt");
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  await waitFor(`document.querySelectorAll("#changes-repository-menu [role=treeitem]").length === 1`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelectorAll("#changes-list [role=option]").length === 3`);

  // Only unstaged rows get a reset button, and it sits just before their stage button.
  assert.deepEqual(await evaluate(`Object.fromEntries(Array.from(document.querySelectorAll("#changes-list [role=option]"))
    .map((row) => [row.dataset.key, Array.from(row.querySelectorAll(".changes-file-action"))
      .map((button) => button.classList.contains("changes-file-action-reset") ? "reset" : "stage")]))`), {
    "staged:staged.txt": ["stage"],
    "unstaged:fresh.txt": ["reset", "stage"],
    "unstaged:tracked.txt": ["reset", "stage"]
  });

  const dialog = `document.querySelector("#changes-reset-dialog")`;
  // Cancelling the dialog leaves the file alone.
  await evaluate(`document.querySelector('[data-key="unstaged:tracked.txt"] .changes-file-action-reset').click()`);
  await waitFor(`${dialog}.open === true`);
  assert.equal(await evaluate(`document.querySelector("#changes-reset-title").textContent`), "Reset tracked.txt?");
  assert.match(String(await evaluate(`document.querySelector("#changes-reset-description").textContent`)),
    /restored to its committed version/);
  assert.equal(await evaluate(`document.querySelector("#changes-reset-confirm").textContent`), "Reset");
  await evaluate(`${dialog}.querySelector('button[value="cancel"]').click()`);
  await waitFor(`${dialog}.open === false`);
  assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "changed\n");
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-key="unstaged:tracked.txt"]'))`), true);

  // Escape cancels the dialog for a new file and leaves the Repository panel open.
  await evaluate(`document.querySelector('[data-key="unstaged:fresh.txt"] .changes-file-action-reset').click()`);
  await waitFor(`${dialog}.open === true`);
  assert.equal(await evaluate(`document.querySelector("#changes-reset-title").textContent`), "Delete fresh.txt?");
  await command("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId);
  await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId);
  await waitFor(`${dialog}.open === false`);
  assert.equal(await evaluate(`document.querySelector("#changes-panel").hidden`), false);
  assert.equal(await readFile(path.join(repo, "fresh.txt"), "utf8"), "new\n");

  // Confirming deletes the new file.
  await evaluate(`document.querySelector('[data-key="unstaged:fresh.txt"] .changes-file-action-reset').click()`);
  await waitFor(`${dialog}.open === true`);
  await evaluate(`document.querySelector("#changes-reset-confirm").click()`);
  await waitFor(`!document.querySelector('[data-key="unstaged:fresh.txt"]')`);
  assert.equal(existsSync(path.join(repo, "fresh.txt")), false);
  // The earlier cancelled reset must not run now that another confirmation has happened.
  assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "changed\n");
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-key="unstaged:tracked.txt"] .changes-file-action-reset'))`), true);

  // Cmd+J on the highlighted row confirms the same reset as its Reset button.
  await evaluate(`document.querySelector('[data-key="unstaged:tracked.txt"]').click()`);
  await command("Input.dispatchKeyEvent", { type: "keyDown", modifiers: 4, key: "j", code: "KeyJ", windowsVirtualKeyCode: 74 }, sessionId);
  await command("Input.dispatchKeyEvent", { type: "keyUp", modifiers: 4, key: "j", code: "KeyJ", windowsVirtualKeyCode: 74 }, sessionId);
  await waitFor(`${dialog}.open === true`);
  assert.equal(await evaluate(`document.querySelector("#changes-reset-title").textContent`), "Reset tracked.txt?");
  await evaluate(`document.querySelector("#changes-reset-confirm").click()`);
  await waitFor(`!document.querySelector('[data-key="unstaged:tracked.txt"]')`);
  assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "base\n");

  // The staged change stays staged and has no reset button.
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll("#changes-list [role=option]")).map((row) => row.dataset.key)`), [
    "staged:staged.txt"
  ]);
  assert.equal(await readFile(path.join(repo, "staged.txt"), "utf8"), "after\n");
  assert.equal(await evaluate(`document.querySelector("#changes-badge").textContent`), "1");
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("the diff's Reset button and Cmd+J reset the open file after confirmation, even when the list filter hides it", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "diff-reset-app"), {
    "tracked.txt": "base\n",
    "other.txt": "base\n",
    "staged.txt": "before\n"
  });
  await writeFile(path.join(repo, "tracked.txt"), "changed\n");
  await writeFile(path.join(repo, "other.txt"), "changed\n");
  await writeFile(path.join(repo, "staged.txt"), "after\n");
  testGit(repo, "add", "staged.txt");
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  // The first reset runs in the narrow layout, where the list is hidden while a diff is open.
  await command("Emulation.setDeviceMetricsOverride", { width: 600, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  await waitFor(`document.querySelectorAll("#changes-repository-menu [role=treeitem]").length === 1`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelectorAll("#changes-list [role=option]").length === 3`);

  const dialog = `document.querySelector("#changes-reset-dialog")`;
  // The diff's Reset button sits just after Stage for unstaged files, and focus returns to the list once the file is clean.
  await evaluate(`document.querySelector('[data-key="unstaged:tracked.txt"]').click()`);
  await waitFor(`document.querySelector("#changes-diff-title").textContent === "tracked.txt"`);
  assert.deepEqual(await evaluate(`(() => {
    const reset = document.querySelector("#changes-reset");
    return { hidden: reset.hidden, label: reset.textContent, after: reset.previousElementSibling.id, title: reset.title };
  })()`), { hidden: false, label: "Reset", after: "changes-stage", title: "Reset changes (⌘J)" });
  await evaluate(`document.querySelector("#changes-reset").focus()`);
  await evaluate(`document.querySelector("#changes-reset").click()`);
  await waitFor(`${dialog}.open === true`);
  assert.equal(await evaluate(`document.querySelector("#changes-reset-title").textContent`), "Reset tracked.txt?");
  await evaluate(`document.querySelector("#changes-reset-confirm").click()`);
  await waitFor(`!document.querySelector('[data-key="unstaged:tracked.txt"]')`);
  assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "base\n");
  assert.equal(await evaluate(`document.querySelector("#changes-reset").hidden`), true);
  assert.equal(await evaluate(`document.activeElement.id`), "changes-diff-back");
  await command("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);

  // The filter hides other.txt's row, yet its open diff still offers Reset, and Cmd+J on that button resets the file.
  await evaluate(`document.querySelector('[data-key="unstaged:other.txt"]').click()`);
  await waitFor(`document.querySelector("#changes-diff-title").textContent === "other.txt"`);
  await evaluate(`(() => {
    const filter = document.querySelector("#changes-filter");
    filter.value = "staged";
    filter.dispatchEvent(new Event("input"));
  })()`);
  await waitFor(`document.querySelectorAll("#changes-list [role=option]").length === 1`);
  assert.equal(await evaluate(`document.querySelector("#changes-reset").hidden`), false);
  await evaluate(`document.querySelector("#changes-reset").focus()`);
  await command("Input.dispatchKeyEvent", { type: "keyDown", modifiers: 4, key: "j", code: "KeyJ", windowsVirtualKeyCode: 74 }, sessionId);
  await command("Input.dispatchKeyEvent", { type: "keyUp", modifiers: 4, key: "j", code: "KeyJ", windowsVirtualKeyCode: 74 }, sessionId);
  await waitFor(`${dialog}.open === true`);
  assert.equal(await evaluate(`document.querySelector("#changes-reset-title").textContent`), "Reset other.txt?");
  await evaluate(`document.querySelector("#changes-reset-confirm").click()`);
  await waitFor(`document.querySelector("#changes-diff-body").textContent.includes("No uncommitted changes")`);
  assert.equal(await readFile(path.join(repo, "other.txt"), "utf8"), "base\n");
  assert.equal(await evaluate(`document.activeElement.id`), "changes-list");

  // A staged file's diff offers no reset, as its list row offers none.
  await evaluate(`(() => {
    const filter = document.querySelector("#changes-filter");
    filter.value = "";
    filter.dispatchEvent(new Event("input"));
  })()`);
  await evaluate(`document.querySelector('[data-key="staged:staged.txt"]').click()`);
  await waitFor(`document.querySelector("#changes-diff-title").textContent === "staged.txt"`);
  assert.equal(await evaluate(`document.querySelector("#changes-reset").hidden`), true);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});
});

test("a repository chosen when a conversation is created becomes its working directory", {
  skip: gitAvailable ? false : "git is not on PATH"
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "chosen-app"), { "a.txt": "a\n" });
  const plain = path.join(server.projectsDirectory, "plain-folder");
  await mkdir(plain);
  const create = (body: JsonObject) => fetch(`${server.baseUrl}/api/sessions`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ context: "default", ...body })
  });
  const sessionCreations = async () => (await server.requests())
    .filter((request) => request.method === "session/new")
    .map((request) => request.cwd);
  const creationsBefore = (await sessionCreations()).length;

  const withRepository = await create({ repository: repo });
  assert.equal(withRepository.status, 201);
  const created: unknown = await withRepository.json();
  assert.ok(isRecord(created) && isRecord(created.session));
  assert.equal(created.session.cwd, repo);
  assert.equal((await create({})).status, 201);

  const rejected = [
    { repository: "chosen-app", status: 400, code: "invalid_repository" },
    { repository: plain, status: 403, code: "repository_not_allowed" },
    { repository: path.dirname(server.projectsDirectory), status: 403, code: "repository_not_allowed" }
  ];
  for (const { repository, status, code } of rejected) {
    const response = await create({ repository });
    assert.equal(response.status, status);
    assert.equal(((await response.json()) as JsonObject).code, code);
  }
  assert.deepEqual((await sessionCreations()).slice(creationsBefore), [repo, server.projectsDirectory]);
});

// The first line Copilot receives after the working directory changes, sent once with the next normal message.
const workingDirectoryNotePrompt = (directory: string, text: string): string => (
  `Your working directory changed to ${directory}. Relative paths and shell commands now run there. Files outside it may require permission.\n\n${text}`
);

// Waits until Copilot has reloaded the conversation in the given working directory.
async function waitForWorkingDirectoryLoad(server: { requests(): Promise<JsonObject[]> }, cwd: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await server.requests()).some((request) => request.method === "session/load" && request.cwd === cwd)) {
    assert.ok(Date.now() < deadline, `Working directory was not changed to ${cwd}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function sentPromptTexts(server: { requests(): Promise<JsonObject[]> }, count: number): Promise<string[]> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const texts = (await server.requests())
      .filter((request) => request.method === "session/prompt")
      .map((request) => String(request.text));
    if (texts.length >= count || Date.now() >= deadline) {
      return texts;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function listedSessions(server: { baseUrl: string; headers: Record<string, string> }): Promise<JsonObject[]> {
  const list: unknown = await (await fetch(`${server.baseUrl}/api/sessions`, { headers: server.headers })).json();
  assert.ok(isRecord(list) && Array.isArray(list.sessions));
  return list.sessions.filter(isRecord);
}

describe("browser UI flows 4", { concurrency: 4 }, () => {
test("picking a repository after messages switches the working directory and tells Copilot in the next message", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] }, promptDelayMs: 1_000 });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "picked-app"), { "a.txt": "a\n" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .some((option) => option.dataset.root === ${JSON.stringify(repo)})`);

  const send = async (text: string, sent: number) => {
    await waitFor(`!document.querySelector("#prompt-input").disabled`);
    await evaluate(`document.querySelector("#prompt-input").value = ${JSON.stringify(text)};
      document.querySelector("#composer").requestSubmit();`);
    await sentPromptTexts(server, sent);
    await waitFor(`!document.querySelector("#prompt-input").disabled`);
  };

  // The picker is locked while the reply runs.
  await evaluate(`document.querySelector("#prompt-input").value = "before pick";
    document.querySelector("#composer").requestSubmit();`);
  await waitFor(`document.querySelector("#changes-repository").disabled === true`);
  await waitFor(`!document.querySelector("#prompt-input").disabled`);
  await waitFor(`document.querySelector("#changes-repository").disabled === false`);
  assert.deepEqual(await sentPromptTexts(server, 1), ["before pick"]);

  // Choosing a repository switches the working directory before the next message is sent.
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "picked-app"`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Working directory changed to")`);
  assert.ok((await server.requests()).some((request) => request.method === "session/load" && request.cwd === repo));

  await send("first question", 2);
  await send("second question", 3);
  assert.deepEqual(await sentPromptTexts(server, 3), [
    "before pick",
    workingDirectoryNotePrompt(repo, "first question"),
    "second question"
  ]);
  const transcript = String(await evaluate(`document.querySelector("#messages").textContent`));
  assert.match(transcript, /first question/);
  assert.doesNotMatch(transcript, /Your working directory changed/);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("copilot edits in another repository move the working directory silently first, then offer later moves, and Use switches to them", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeMessages: true, nativeHistory: { events: [] } });
  const edited = await createTestRepository(path.join(server.projectsDirectory, "edited"), { "a.txt": "a\n", "b.txt": "b\n" });
  const picked = await createTestRepository(path.join(server.projectsDirectory, "picked"), { "c.txt": "c\n" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "session-1"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "Choose a repository"`);
  // The first repository fetch must finish before an edit, or that edit would be taken as the conversation's starting point.
  await waitFor(`performance.getEntriesByType("resource").some((entry) => entry.name.endsWith("/api/sessions/session-1/repository"))`);

  // The edit is sent through the API so the test controls its timing.
  const editWith = async (filePath: string, clientPromptId: string) => {
    const deadline = Date.now() + 5_000;
    let response = await server.post("messages", { text: `edit-file:${filePath}`, clientPromptId });
    while (response.status === 409 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      response = await server.post("messages", { text: `edit-file:${filePath}`, clientPromptId });
    }
    assert.equal(response.status, 200);
  };
  const refreshPanel = () => evaluate(`document.querySelector("#changes-refresh").click()`);

  await editWith(path.join(edited, "a.txt"), "edit-first");
  await refreshPanel();
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "edited"`);
  // With no repository picked, the first edit moves the working directory silently and offers nothing.
  await waitForWorkingDirectoryLoad(server, edited);
  await waitFor(`document.querySelector("#changes-repository").disabled === false`);
  assert.equal(await evaluate(`document.querySelector("#changes-suggestion").hidden`), true);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector("#decision-badge")).display`), "none");
  assert.equal(await evaluate(`document.querySelector("#composer-more-button").getAttribute("aria-label")`), "More actions");

  // Once moved, a later edit in another repository is offered, while the working directory stays until the user chooses.
  await editWith(path.join(picked, "c.txt"), "edit-picked");
  await refreshPanel();
  await waitFor(`!document.querySelector("#changes-suggestion").hidden`);
  // The suggestion's button unlocks once the browser sees the reply finish.
  await waitFor(`document.querySelector("#changes-suggestion-use").disabled === false`);
  assert.match(String(await evaluate(`document.querySelector("#changes-suggestion-text").textContent`)),
    /Copilot edited files in picked\. The working directory is still edited\./);
  // The message icon takes the change dot's place while the offer is pending, and stays with the panel closed.
  assert.equal(await evaluate(`getComputedStyle(document.querySelector("#decision-badge")).display`), "block");
  assert.equal(await evaluate(`getComputedStyle(document.querySelector("#changes-decision")).display`), "flex");
  await evaluate(`document.querySelector("#changes-close").click()`);
  assert.equal(await evaluate(`document.querySelector("#composer-more-button").getAttribute("aria-label")`), "More actions, repository decision pending");
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`!document.querySelector("#changes-suggestion").hidden`);
  assert.equal(await evaluate(`document.querySelector("#changes-repository-label").textContent`), "edited");

  await evaluate(`document.querySelector("#changes-suggestion-use").click()`);
  await waitFor(`document.querySelector("#changes-suggestion").hidden === true`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Working directory changed to")`);
  assert.ok((await server.requests()).some((request) => request.method === "session/load" && request.cwd === picked));
  assert.equal(await evaluate(`getComputedStyle(document.querySelector("#decision-badge")).display`), "none");
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("a pending repository suggestion survives a page reload until the user answers it", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeMessages: true, nativeHistory: { events: [] } });
  const picked = await createTestRepository(path.join(server.projectsDirectory, "picked"), { "c.txt": "c\n" });
  const edited = await createTestRepository(path.join(server.projectsDirectory, "edited"), { "a.txt": "a\n" });
  const { evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "session-1"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .some((option) => option.dataset.root === ${JSON.stringify(picked)})`);
  await waitFor(`!document.querySelector("#changes-repository").disabled`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(picked)}).click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Working directory changed to")`);

  const deadline = Date.now() + 5_000;
  let response = await server.post("messages", { text: `edit-file:${path.join(edited, "a.txt")}`, clientPromptId: "reload-edit" });
  while (response.status === 409 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    response = await server.post("messages", { text: `edit-file:${path.join(edited, "a.txt")}`, clientPromptId: "reload-edit" });
  }
  assert.equal(response.status, 200);
  await evaluate(`document.querySelector("#changes-refresh").click()`);
  await waitFor(`!document.querySelector("#changes-suggestion").hidden`);
  await waitFor(`document.querySelector("#composer-more-button").getAttribute("aria-label") === "More actions, repository decision pending"`);

  await reload();
  await new Promise((resolve) => setTimeout(resolve, 500));
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await waitFor(`document.querySelector("#composer-more-button").getAttribute("aria-label") === "More actions, repository decision pending"`);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector("#decision-badge")).display`), "block");
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "session-1"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`!document.querySelector("#changes-suggestion").hidden`);
  assert.match(String(await evaluate(`document.querySelector("#changes-suggestion-text").textContent`)),
    /Copilot edited files in edited\./);
  await waitFor(`document.querySelector("#changes-suggestion-use").disabled === false`);
  await evaluate(`document.querySelector("#changes-suggestion-use").click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes(${JSON.stringify(`Working directory changed to ${edited}`)})`);

  // Once answered, a reload leaves nothing pending.
  await reload();
  await new Promise((resolve) => setTimeout(resolve, 500));
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await waitFor(`document.querySelector("#composer-more-button").getAttribute("aria-label") === "More actions"`);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector("#decision-badge")).display`), "none");
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("a pending repository decision and the explicit pick follow the conversation to another browser and across a server restart", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 90_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeMessages: true, nativeHistory: { events: [] } });
  const picked = await createTestRepository(path.join(server.projectsDirectory, "picked"), { "c.txt": "c\n" });
  const edited = await createTestRepository(path.join(server.projectsDirectory, "edited"), { "a.txt": "a\n" });
  const first = await startTestBrowser(t, server.baseUrl);
  await first.waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await first.evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await first.waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "session-1"`);
  await first.evaluate(`document.querySelector("#changes-toggle").click()`);
  await first.waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .some((option) => option.dataset.root === ${JSON.stringify(picked)})`);
  await first.waitFor(`!document.querySelector("#changes-repository").disabled`);
  await first.evaluate(`document.querySelector("#changes-repository").click()`);
  await first.waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await first.evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(picked)}).click()`);
  await first.waitFor(`document.querySelector("#messages").textContent.includes("Working directory changed to")`);

  const deadline = Date.now() + 5_000;
  let response = await server.post("messages", { text: `edit-file:${path.join(edited, "a.txt")}`, clientPromptId: "record-edit" });
  while (response.status === 409 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    response = await server.post("messages", { text: `edit-file:${path.join(edited, "a.txt")}`, clientPromptId: "record-edit" });
  }
  assert.equal(response.status, 200);
  await first.evaluate(`document.querySelector("#changes-refresh").click()`);
  await first.waitFor(`!document.querySelector("#changes-suggestion").hidden`);

  // The pick and the pending suggestion are written to the server's record for the conversation.
  const recordDeadline = Date.now() + 5_000;
  let record: JsonObject | undefined;
  while (Date.now() < recordDeadline) {
    const records = await server.metadata("repository-records.json").catch(() => ({})) as JsonObject;
    record = records["session-1"] as JsonObject | undefined;
    if (record?.suggestedRoot === edited) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(record?.choice, picked);
  assert.equal(record?.suggestedRoot, edited);

  const expectPendingIn = async (browser: Awaited<ReturnType<typeof startTestBrowser>>) => {
    await browser.waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
    await browser.evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
    await browser.waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "session-1"`);
    await browser.waitFor(`document.querySelector("#composer-more-button").getAttribute("aria-label") === "More actions, repository decision pending"`);
    await browser.evaluate(`document.querySelector("#changes-toggle").click()`);
    await browser.waitFor(`document.querySelector("#changes-repository-label").textContent === "picked"`);
    await browser.waitFor(`!document.querySelector("#changes-suggestion").hidden`);
    assert.match(String(await browser.evaluate(`document.querySelector("#changes-suggestion-text").textContent`)),
      /Copilot edited files in edited\./);
    assert.deepEqual(await browser.evaluate(`window.testBrowserErrors`), []);
  };

  // A different browser profile sees the same pick and offer.
  await expectPendingIn(await startTestBrowser(t, server.baseUrl));

  // A restarted server, with the edit still in the conversation's history, shows them again.
  const restarted = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events: fileEditHistory("record-edit", path.join(edited, "a.txt"), true) },
    reuseDirectory: server.directory
  });
  await expectPendingIn(await startTestBrowser(t, restarted.baseUrl));
});

test("a later edit in another repository is offered after a manual pick, and the picker moves only when the user agrees", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeMessages: true, nativeHistory: { events: [] } });
  const picked = await createTestRepository(path.join(server.projectsDirectory, "picked"), { "c.txt": "c\n" });
  const edited = await createTestRepository(path.join(server.projectsDirectory, "edited"), { "a.txt": "a\n" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "session-1"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .some((option) => option.dataset.root === ${JSON.stringify(picked)})`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(picked)}).click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "picked"`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Working directory changed to")`);

  // The edit is sent through the API so the test controls its timing.
  const deadline = Date.now() + 5_000;
  let response = await server.post("messages", { text: `edit-file:${path.join(edited, "a.txt")}`, clientPromptId: "manual-pick-edit" });
  while (response.status === 409 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    response = await server.post("messages", { text: `edit-file:${path.join(edited, "a.txt")}`, clientPromptId: "manual-pick-edit" });
  }
  assert.equal(response.status, 200);
  await evaluate(`document.querySelector("#changes-refresh").click()`);

  await waitFor(`!document.querySelector("#changes-suggestion").hidden`);
  await waitFor(`document.querySelector("#changes-suggestion-use").disabled === false`);
  assert.match(String(await evaluate(`document.querySelector("#changes-suggestion-text").textContent`)),
    /Copilot edited files in edited\. The working directory is still picked\./);
  assert.equal(await evaluate(`document.querySelector("#changes-repository-label").textContent`), "picked");
  assert.equal((await server.requests()).some((request) => request.method === "session/load" && request.cwd === edited), false);

  await evaluate(`document.querySelector("#changes-suggestion-use").click()`);
  await waitFor(`document.querySelector("#changes-suggestion").hidden === true`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "edited"`);
  await waitFor(`document.querySelector("#messages").textContent.includes(${JSON.stringify(`Working directory changed to ${edited}`)})`);
  assert.ok((await server.requests()).some((request) => request.method === "session/load" && request.cwd === edited));
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("a pending repository suggestion waits in its conversation when the user switches away and back", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeMessages: true, nativeHistory: { events: [] } });
  const edited = await createTestRepository(path.join(server.projectsDirectory, "edited"), { "a.txt": "a\n" });
  const picked = await createTestRepository(path.join(server.projectsDirectory, "picked"), { "c.txt": "c\n" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "session-1"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "Choose a repository"`);
  // The first repository fetch must finish before an edit, or that edit would be taken as the conversation's starting point.
  await waitFor(`performance.getEntriesByType("resource").some((entry) => entry.name.endsWith("/api/sessions/session-1/repository"))`);

  // With no repository picked, the first edit moves the working directory silently, so the next edit elsewhere is the one offered.
  const postEdit = async (filePath: string, clientPromptId: string) => {
    const deadline = Date.now() + 5_000;
    let response = await server.post("messages", { text: `edit-file:${filePath}`, clientPromptId });
    while (response.status === 409 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      response = await server.post("messages", { text: `edit-file:${filePath}`, clientPromptId });
    }
    assert.equal(response.status, 200);
  };
  await postEdit(path.join(edited, "a.txt"), "switch-away-first");
  await evaluate(`document.querySelector("#changes-refresh").click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "edited"`);
  await waitForWorkingDirectoryLoad(server, edited);
  await waitFor(`document.querySelector("#changes-repository").disabled === false`);

  await postEdit(path.join(picked, "c.txt"), "switch-away-edit");
  await evaluate(`document.querySelector("#changes-refresh").click()`);
  await waitFor(`!document.querySelector("#changes-suggestion").hidden`);
  await waitFor(`document.querySelector("#changes-suggestion-use").disabled === false`);

  await evaluate(`document.querySelector("#new-chat").click()`);
  await waitFor(`!document.querySelector("#prompt-input").disabled && !document.querySelector("#send-prompt").disabled`);
  await evaluate(`document.querySelector("#prompt-input").value = "another conversation";
    document.querySelector("#composer").requestSubmit();`);
  await sentPromptTexts(server, 1);
  await waitFor(`Boolean(document.querySelector(".session-item.active")) &&
    document.querySelector(".session-item.active").dataset.sessionId !== "session-1"`);
  await waitFor(`!document.querySelector("#prompt-input").disabled`);
  assert.equal(await evaluate(`document.querySelector("#changes-suggestion").hidden`), true);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector("#changes-decision")).display`), "none");

  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "session-1"`);
  await waitFor(`!document.querySelector("#changes-suggestion").hidden`);
  await waitFor(`document.querySelector("#changes-suggestion-use").disabled === false`);
  assert.match(String(await evaluate(`document.querySelector("#changes-suggestion-text").textContent`)),
    /Copilot edited files in picked\./);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector("#decision-badge")).display`), "block");
  assert.equal(await evaluate(`getComputedStyle(document.querySelector("#changes-decision")).display`), "flex");
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "edited"`);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("a dismissed suggestion returns when Copilot's edits move to another repository", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeMessages: true, nativeHistory: { events: [] } });
  const edited = await createTestRepository(path.join(server.projectsDirectory, "edited"), { "a.txt": "a\n", "b.txt": "b\n" });
  const picked = await createTestRepository(path.join(server.projectsDirectory, "picked"), { "c.txt": "c\n" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "session-1"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "Choose a repository"`);
  // The first repository fetch must finish before an edit, or that edit would be taken as the conversation's starting point.
  await waitFor(`performance.getEntriesByType("resource").some((entry) => entry.name.endsWith("/api/sessions/session-1/repository"))`);

  const editWith = async (filePath: string, clientPromptId: string) => {
    const deadline = Date.now() + 5_000;
    let response = await server.post("messages", { text: `edit-file:${filePath}`, clientPromptId });
    while (response.status === 409 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      response = await server.post("messages", { text: `edit-file:${filePath}`, clientPromptId });
    }
    assert.equal(response.status, 200);
  };
  const refreshPanel = () => evaluate(`document.querySelector("#changes-refresh").click()`);
  const suggestionHidden = () => evaluate(`document.querySelector("#changes-suggestion").hidden`);

  // With no repository picked, the first edit moves the working directory silently and offers nothing.
  await editWith(path.join(edited, "a.txt"), "dismiss-first");
  await refreshPanel();
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "edited"`);
  await waitForWorkingDirectoryLoad(server, edited);
  await waitFor(`document.querySelector("#changes-repository").disabled === false`);
  assert.equal(await suggestionHidden(), true);

  // Once moved, an edit in another repository is offered, and dismissing it clears the offer.
  await editWith(path.join(picked, "c.txt"), "dismiss-second");
  await refreshPanel();
  await waitFor(`!document.querySelector("#changes-suggestion").hidden`);
  await evaluate(`document.querySelector("#changes-suggestion-dismiss").click()`);
  await waitFor(`document.querySelector("#changes-suggestion").hidden === true`);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector("#decision-badge")).display`), "none");

  // Edits back in the working directory's repository are not a change of repository, so nothing is offered again.
  await editWith(path.join(edited, "b.txt"), "dismiss-third");
  await refreshPanel();
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(await suggestionHidden(), true);

  // Edits that move to another repository offer it again.
  await editWith(path.join(picked, "c.txt"), "dismiss-fourth");
  await refreshPanel();
  await waitFor(`!document.querySelector("#changes-suggestion").hidden`);
  assert.match(String(await evaluate(`document.querySelector("#changes-suggestion-text").textContent`)),
    /Copilot edited files in picked\./);
  assert.equal((await server.requests()).some((request) => request.method === "session/load" && request.cwd === picked), false);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});
});

test("the working-directory route reloads a conversation in a repository and refuses busy or invalid targets", {
  skip: gitAvailable ? false : "git is not on PATH"
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeMessages: true, nativeHistory: { events: [] }, promptDelayMs: 1_000 });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "moved-app"), { "a.txt": "a\n" });
  const plain = path.join(server.projectsDirectory, "plain-folder");
  await mkdir(plain);
  const move = (repository: string) => server.post("working-directory", { repository });

  assert.equal((await move("moved-app")).status, 400);
  assert.equal((await move(plain)).status, 403);
  // A reply that ran before the switch does not block it once it has finished.
  assert.equal((await server.post("messages", { text: `edit-file:${path.join(repo, "a.txt")}` })).status, 200);
  assert.equal((await move(repo)).status, 200);

  // A running reply blocks the switch until it finishes.
  const busy = server.post("messages", { text: "busy turn" });
  await server.waitForPrompt("busy turn");
  assert.equal((await move(repo)).status, 409);
  assert.equal((await busy).status, 200);

  const moved = await move(repo);
  assert.equal(moved.status, 200);
  const body: unknown = await moved.json();
  assert.ok(isRecord(body) && isRecord(body.session));
  assert.equal(body.session.cwd, repo);
  assert.equal((await server.requests()).filter((request) => request.method === "session/load" && request.cwd === repo).length, 1);

  // The reloaded conversation keeps working.
  assert.equal((await server.post("messages", { text: "after move" })).status, 200);
  await server.waitForPrompt("after move");
});

function agentOptionValues(body: unknown): unknown {
  const options = isRecord(body) && Array.isArray(body.configOptions) ? body.configOptions : [];
  const agent = options.find((option) => isRecord(option) && option.id === "agent");
  return isRecord(agent) && Array.isArray(agent.options)
    ? agent.options.map((option) => (isRecord(option) ? option.value : undefined))
    : undefined;
}

test("reads YAML argument hints only for unambiguously matched advertised agents", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "copilot-web-agent-hints-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const agents = path.join(directory, ".github", "agents");
  await mkdir(path.join(agents, "docs"), { recursive: true });
  await Promise.all([
    writeFile(path.join(agents, "docs", "review.md"),
      "\uFEFF---\r\nname: Documentation Review\r\ndescription: Check documentation\r\nargument-hint: >-\r\n  Enter a file path\r\n  and what to check.\r\n---\r\n"),
    writeFile(path.join(agents, "first.agent.md"), "---\nname: Ambiguous\nargument-hint: First hint\n---\n"),
    writeFile(path.join(agents, "second.agent.md"), "---\nname: Ambiguous\n---\n"),
    writeTestAgent(directory, "shadowed", "description: Local profile\nargument-hint: Local-only guidance\n"),
    writeTestAgent(directory, "non-string", "argument-hint: [path, focus]\n"),
    writeTestAgent(directory, "unlisted", "argument-hint: Never sent to the browser\n")
  ]);
  const { agentHints } = await readRepositoryAgentMetadata(directory, [{
    id: "agent",
    options: [
      { name: "Copilot", value: "" },
      { name: "Repository agents", options: [
        { name: "Documentation Review", value: "docs--review", description: "Check documentation" },
        { name: "Ambiguous", value: "Ambiguous" },
        { name: "shadowed", value: "shadowed", description: "User-level override" },
        { name: "non-string", value: "non-string" }
      ] }
    ]
  }]);
  assert.deepEqual(agentHints, { "docs--review": "Enter a file path and what to check." });
});

test("lists the agents of the folder passed to the config route", {
  skip: gitAvailable ? false : "git is not on PATH"
}, async (t) => {
  const server = await startTestServer(t, { agentOptions: true });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "agent-folder-repo"), { "a.txt": "a\n" });
  await writeTestAgent(repo, "repo-agent");
  const config = (query: string) => fetch(`${server.baseUrl}/api/config${query}`, { headers: server.headers });
  assert.deepEqual(agentOptionValues(await (await config("")).json()), ["", "reviewer"]);
  const repoResponse = await config(`?repository=${encodeURIComponent(repo)}`);
  assert.equal(repoResponse.status, 200);
  assert.deepEqual(agentOptionValues(await repoResponse.json()), ["", "repo-agent"]);
  assert.equal((await config(`?repository=${encodeURIComponent("/")}`)).status, 403);
  await writeTestAgent(server.projectsDirectory, "writer");
  assert.deepEqual(agentOptionValues(await (await config("")).json()), ["", "reviewer", "writer"]);
});

test("moving a conversation to another folder lists that folder's agents", {
  skip: gitAvailable ? false : "git is not on PATH",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true, agentOptions: true });
  assert.equal((await server.post("messages", { text: "first" })).status, 200);
  const repo = await createTestRepository(path.join(server.projectsDirectory, "moved-agents"), { "a.txt": "a\n" });
  await writeTestAgent(repo, "repo-agent", "argument-hint: Enter a file in this repository.\n");
  const moved = await server.post("working-directory", { repository: repo });
  assert.equal(moved.status, 200);
  const body: unknown = await moved.json();
  assert.deepEqual(agentOptionValues(body), ["", "repo-agent"]);
  assert.ok(isRecord(body));
  assert.deepEqual(body.agentHints, { "repo-agent": "Enter a file in this repository." });
});

test("refreshes repository agents in a conversation that has not sent a message yet", async (t) => {
  const server = await startTestServer(t, { profileSessions: true, agentOptions: true });
  await writeTestAgent(server.projectsDirectory, "writer");
  const response = await server.post("load", { historyPaging: true });
  assert.equal(response.status, 200);
  const body: unknown = await response.json();
  assert.deepEqual(agentOptionValues(body), ["", "reviewer", "writer"]);
  assert.ok(isRecord(body) && isRecord(body.session) && typeof body.session.sessionId === "string");
  assert.equal((await server.post("messages", { text: "First message" }, body.session.sessionId)).status, 200);
});

test("an unreadable agent directory does not block creating or reloading a conversation", async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, agentOptions: true, nativeMessages: true, nativeHistory: {}
  });
  assert.equal((await server.post("messages", { text: "Original request" })).status, 200);
  const directory = path.join(server.projectsDirectory, ".github", "agents");
  await rename(directory, `${directory}-original`);
  // A loop makes the path unreadable even when the tests run with elevated permissions.
  await symlink("agents", directory);

  const defaults = await fetch(`${server.baseUrl}/api/config`, { headers: server.headers });
  assert.equal(defaults.status, 200);
  const config: unknown = await defaults.json();
  assert.ok(isRecord(config) && Array.isArray(config.agentFileErrors));
  assert.deepEqual(config.agentFileErrors.map((error) => isRecord(error) && error.file), [".github/agents/"]);
  const reloaded = await server.post("load", { historyPaging: true });
  assert.equal(reloaded.status, 200);
  const body: unknown = await reloaded.json();
  assert.ok(isRecord(body) && isRecord(body.session));
  assert.equal(body.session.sessionId, server.sessionId);
  assert.deepEqual(body.agentFileErrors, config.agentFileErrors);
  assert.ok(!(await server.requests()).some((request) => (
    request.method === "session/close" && request.sessionId === server.sessionId
  )));
  assert.ok(await server.createSession());
  assert.equal((await server.post("messages", { text: "Continue the original conversation" })).status, 200);
});

describe("browser UI flows 5", { concurrency: 4 }, () => {
test("shows an unreadable agent file as disabled and keeps the conversation usable", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, agentOptions: true, nativeMessages: true, nativeHistory: {}
  });
  await writeTestAgent(server.projectsDirectory, "blocked");
  assert.equal((await server.post("messages", { text: "Original request" })).status, 200);

  const { evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);
  const sessionRow = `document.querySelector('[data-session-id="${server.sessionId}"]')`;
  const messages = `document.querySelector("#messages")`;
  const blockedChoice = `document.querySelector('#agent-options button[data-value="blocked"]')`;
  const errorRow = `document.querySelector("#agent-options .composer-more-agent-error")`;
  await waitFor(`Boolean(${sessionRow})`);
  await evaluate(`${sessionRow}.click()`);
  await waitFor(`Boolean(${blockedChoice}) && ${messages}?.textContent.includes("Original request")`);

  const file = path.join(server.projectsDirectory, ".github", "agents", "blocked.agent.md");
  await rm(file);
  await symlink(path.basename(file), file);
  await reload();
  await waitFor(`Boolean(${errorRow}) && ${messages}?.textContent.includes("Original request") &&
    document.querySelector("#send-prompt")?.disabled === false`);
  assert.equal(await evaluate(`Boolean(${blockedChoice})`), false);
  assert.equal(await evaluate(`document.querySelector('#agent-options button[data-value="reviewer"]').disabled`), false);
  assert.equal(await evaluate(`${errorRow}.querySelector("button").disabled`), true);
  assert.equal(await evaluate(`${errorRow}.querySelector("button span").textContent`), "blocked.agent.md");

  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#agent-toggle").click()`);
  const tooltip = await evaluate(`(() => {
    const bounds = ${errorRow}.getBoundingClientRect();
    return document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)?.title;
  })()`);
  assert.match(String(tooltip), /Unable to read:.*symbolic link/i);

  await evaluate(`
    const input = document.querySelector("#prompt-input");
    input.value = "Continue without the unreadable agent";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`${messages}?.textContent.includes("Continue without the unreadable agent") &&
    document.querySelector("#cancel-prompt")?.disabled === true`);
  assert.ok((await server.requests()).some((request) => (
    request.method === "session/prompt" && request.sessionId === server.sessionId &&
    request.text === "Continue without the unreadable agent"
  )));
});

test("updates an active conversation's argument hint on agent switch and browser refresh", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, agentOptions: true, nativeMessages: true, nativeHistory: {}
  });
  await writeTestAgent(server.projectsDirectory, "reviewer", "argument-hint: Enter a file path.\n");
  await writeTestAgent(server.projectsDirectory, "writer");
  assert.equal((await server.post("messages", { text: "Original request" })).status, 200);

  const { evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);
  const input = `document.querySelector("#prompt-input")`;
  const messages = `document.querySelector("#messages")`;
  const selectAgent = (name: string) => evaluate(`
    document.querySelector("#composer-more-button").click();
    document.querySelector("#agent-toggle").click();
    document.querySelector('#agent-options button[data-value="${name}"]').click();
  `);
  await waitFor(`Boolean(document.querySelector('[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`${messages}?.textContent.includes("Original request") &&
    document.querySelector("#agent-toggle")?.disabled === false`);
  await selectAgent("reviewer");
  await waitFor(`${input}?.placeholder === "Enter a file path."`);
  await waitFor(`document.querySelector("#agent-toggle")?.disabled === false`);

  await evaluate(`
    ${input}.value = "Keep this draft";
    ${input}.dispatchEvent(new Event("input", { bubbles: true }));
  `);
  await selectAgent("writer");
  await waitFor(`document.querySelector("#agent-current")?.textContent === "writer" &&
    document.querySelector("#agent-toggle")?.disabled === false`);
  assert.equal(await evaluate(`${input}.placeholder`), "Message Copilot...");
  assert.equal(await evaluate(`${input}.value`), "Keep this draft");
  await selectAgent("reviewer");
  await waitFor(`document.querySelector("#agent-toggle")?.disabled === false &&
    ${input}?.placeholder === "Enter a file path."`);

  const nativeLoads = async () => (await server.requests()).filter(({ method }) => method === "session/load").length;
  const loads = await nativeLoads();
  await writeTestAgent(server.projectsDirectory, "reviewer", "argument-hint: State the file and what to review.\n");
  await reload();
  await waitFor(`${messages}?.textContent.includes("Original request") &&
    ${input}?.placeholder === "State the file and what to review."`);
  assert.equal(await nativeLoads(), loads, "Changing a hint must not reopen the CLI session");

  await evaluate(`
    const body = document.querySelector(".message.user .message-body");
    ${messages}.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    const range = document.createRange();
    range.selectNodeContents(body);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  `);
  await waitFor(`document.querySelector("#selection-actions")?.hidden === false`);
  await evaluate(`
    document.querySelector("#ask-selection").click();
    document.querySelector("#selection-question").requestSubmit();
  `);
  assert.equal(await evaluate(`${input}.placeholder`), "Ask Copilot about these selections...");
  await evaluate(`document.querySelector(".selection-card-remove").click()`);
  assert.equal(await evaluate(`${input}.placeholder`), "State the file and what to review.");
});

test("refreshing the browser picks up a new repository agent in the same conversation", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, profileSessions: true, nativeMessages: true, nativeHistory: {} });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "agent-refresh-app"), { "a.txt": "a\n" });
  await writeTestAgent(repo, "reviewer");
  const created = await fetch(`${server.baseUrl}/api/sessions`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ repository: repo, configOverrides: { model: "gpt-6-luna", agent: "reviewer" } })
  });
  assert.equal(created.status, 201);
  const body: unknown = await created.json();
  assert.ok(isRecord(body) && isRecord(body.session) && typeof body.session.sessionId === "string");
  const id = body.session.sessionId;
  assert.equal((await server.post("messages", { text: "Keep this original message" }, id)).status, 200);

  const { evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);
  const row = `document.querySelector('[data-session-id="${id}"]')`;
  const pickerValues = `Array.from(document.querySelectorAll("#agent-options button"), (option) => option.dataset.value).join(",")`;
  const transcript = `document.querySelector("#messages")?.textContent.includes("Keep this original message")`;
  await waitFor(`Boolean(${row})`);
  await evaluate(`${row}.click()`);
  await waitFor(`${transcript} && ${pickerValues} === ",reviewer"`);

  await server.pausePromptCompletion(true);
  const pending = server.post("messages", { text: "Keep working during refresh" }, id);
  try {
    await server.waitForPrompt("Keep working during refresh");
    await writeTestAgent(repo, "writer");
    await reload();
    await waitFor(`${transcript} && document.querySelector("#cancel-prompt")?.disabled === false`);
    assert.equal(await evaluate(pickerValues), ",reviewer");
  } finally {
    await server.pausePromptCompletion(false);
    assert.equal((await pending).status, 200);
  }
  await waitFor(`document.querySelector("#cancel-prompt")?.disabled === true`);
  await reload();
  await waitFor(`${transcript} && ${pickerValues} === ",reviewer,writer"`);
  assert.equal(await evaluate(`document.querySelector(".session-item.active")?.dataset.sessionId`), id);
  assert.equal(await evaluate(`document.querySelectorAll(".message.user").length`), 2);
  assert.equal(await evaluate(`document.querySelector("#agent-current").textContent`), "reviewer");

  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#agent-toggle").click()`);
  await evaluate(`document.querySelector('#agent-options button[data-value="writer"]').click()`);
  await waitFor(`document.querySelector("#agent-current").textContent === "writer"`);
  assert.ok((await server.requests()).some((request) => (
    request.method === "session/set_config_option" && request.sessionId === id &&
    request.configId === "agent" && request.value === "writer"
  )));
});

test("a new conversation lists the agents of the repository picked in the Changes panel", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] }, agentOptions: true });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "agent-app"), { "a.txt": "a\n" });
  await writeTestAgent(repo, "repo-agent");
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const agentValues = `Array.from(document.querySelectorAll("#agent-options button[data-value]"), (option) => option.dataset.value).join(",")`;
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector("#new-chat").click()`);
  await waitFor(`!document.querySelector("#prompt-input").disabled && ${agentValues} === ",reviewer"`);

  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "agent-app"`);
  await waitFor(`${agentValues} === ",repo-agent"`);

  // The agent row sits in the more menu between Attach files and Terminal, which sits above Repository.
  const menu = await evaluate(`Array.from(document.querySelector("#composer-more-menu").children)
    .filter((element) => element.tagName !== "TEMPLATE").map((element) => element.id)`);
  assert.ok(Array.isArray(menu));
  const agentAt = menu.indexOf("agent-toggle");
  assert.equal(menu[agentAt - 1], "attach-files");
  assert.equal(menu[agentAt + 1], "agent-options");
  assert.equal(menu[agentAt + 2], "terminal-action");
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("picking a repository keeps the composer usable while its agents load", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] }, agentOptions: true });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "loading-agents"), { "a.txt": "a\n" });
  await writeTestAgent(repo, "repo-agent");
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      if (typeof resource === "string" && resource.includes("repository=") && !window.agentsHeld) {
        window.agentsHeld = true;
        await new Promise((resolve) => { window.releaseAgents = resolve; });
      }
      return nativeFetch(resource, init);
    };
  `);
  const agentValues = `Array.from(document.querySelectorAll("#agent-options button[data-value]"), (option) => option.dataset.value).join(",")`;
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector("#new-chat").click()`);
  await waitFor(`!document.querySelector("#prompt-input").disabled && ${agentValues} === ",reviewer"`);

  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`typeof window.releaseAgents === "function"`);
  // While the folder's agents are read, the composer stays usable and the previous folder's agents are hidden.
  assert.equal(await evaluate(`document.querySelector("#send-prompt").disabled`), false);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").disabled`), false);
  assert.equal(await evaluate(`document.querySelector("#agent-toggle").hidden`), true);

  await evaluate(`window.releaseAgents()`);
  await waitFor(`${agentValues} === ",repo-agent"`);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("a repository picked for a new conversation becomes its working directory and is not repeated in its messages", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "draft-app"), { "a.txt": "a\n" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector("#new-chat").click()`);
  await waitFor(`!document.querySelector("#prompt-input").disabled`);

  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "draft-app"`);

  // The first message creates the conversation in the picked repository; the choice carries over to it.
  await evaluate(`document.querySelector("#prompt-input").value = "draft first";
    document.querySelector("#composer").requestSubmit();`);
  await sentPromptTexts(server, 1);
  await waitFor(`!document.querySelector("#prompt-input").disabled`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "draft-app"`);

  await evaluate(`document.querySelector("#prompt-input").value = "draft second";
    document.querySelector("#composer").requestSubmit();`);
  assert.deepEqual(await sentPromptTexts(server, 2), ["draft first", "draft second"]);
  assert.equal((await listedSessions(server)).filter((session) => session.cwd === repo).length, 1);
  await waitFor(`!document.querySelector("#prompt-input").disabled`);
  assert.doesNotMatch(String(await evaluate(`document.querySelector("#messages").textContent`)), /Your working directory changed/);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("a repository picked for a new conversation stays its working directory when the context changes before the first message", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "context-app"), { "a.txt": "a\n" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      if (resource === "/api/sessions" && init?.method === "POST" && !window.creationHeld) {
        window.creationHeld = true;
        await new Promise((resolve) => { window.releaseCreation = resolve; });
      }
      return nativeFetch(resource, init);
    };
  `);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector("#new-chat").click()`);
  await waitFor(`!document.querySelector("#prompt-input").disabled`);

  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "context-app"`);

  // The creation is held while the context changes, so the conversation is replaced before its first message is sent.
  const prompt = "Question after a context change";
  await evaluate(`document.querySelector("#prompt-input").value = ${JSON.stringify(prompt)};
    document.querySelector("#composer").requestSubmit();`);
  await waitFor(`typeof window.releaseCreation === "function"`);
  await evaluate(`
    const context = document.querySelector("#context-select");
    context.value = "long_context";
    context.dispatchEvent(new Event("change"));
  `);
  await evaluate(`window.releaseCreation()`);
  assert.deepEqual(await sentPromptTexts(server, 1), [prompt]);
  await waitFor(`document.querySelector("#messages")?.textContent.includes("Done.")`);
  const activeId = await evaluate(`document.querySelector("button.session-item.active")?.dataset.sessionId ?? null`);
  assert.equal((await listedSessions(server)).find((session) => session.sessionId === activeId)?.cwd, repo);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("the user name appears only in the browser title and sidebar title, not in Copilot's own messages", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] }, webUser: "Ankit" });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "branded-app"), { "a.txt": "a\n" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Working directory changed to")`);

  assert.equal(await evaluate(`document.querySelector("#brand-name").textContent`), "Ankit's Copilot Web");
  assert.equal(await evaluate(`document.title`), "Ankit's Copilot Web");
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll("#messages article"))
    .filter((article) => article.textContent.includes("Working directory changed to"))
    .map((article) => article.querySelector(".message-label")?.textContent)`), ["Copilot"]);
  assert.doesNotMatch(String(await evaluate(`document.querySelector("#messages").textContent`)), /Ankit/);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("restored native history hides the working-directory note from user messages", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const repository = "/projects/native-app";
  const server = await startTestServer(t, {
    existingSession: true,
    nativeHistory: {
      events: [
        nativeTranscriptEvent("user.message", "repo-user", workingDirectoryNotePrompt(repository, "native question"), 0),
        nativeTranscriptEvent("assistant.message", "repo-assistant", "Native answer", 1)
      ]
    }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
    document.querySelector("#messages").textContent.includes("Native answer")`);
  const transcript = String(await evaluate(`document.querySelector("#messages").textContent`));
  assert.match(transcript, /native question/);
  assert.doesNotMatch(transcript, /Your working directory changed/);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("refreshing after a working-directory switch and New conversation keeps the new conversation", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "reload-app"), { "a.txt": "a\n" });
  const { evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`localStorage.getItem("copilot-web-active-session") === "session-1"`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);

  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Working directory changed to")`);

  await evaluate(`document.querySelector("#new-chat").click()`);
  await waitFor(`localStorage.getItem("copilot-web-active-session") === null && !document.querySelector("#prompt-input").disabled`);

  await reload();
  await waitFor(`document.querySelector("#messages")?.getAttribute("aria-busy") === "false"`);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(await evaluate(`localStorage.getItem("copilot-web-active-session")`), null);
  assert.equal(await evaluate(`Boolean(document.querySelector(".session-item.active"))`), false);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("refreshing after sending in a new conversation and starting another keeps the new composer", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 40_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const { evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);

  await evaluate(`document.querySelector("#new-chat").click()`);

  await waitFor(`!document.querySelector("#prompt-input").disabled`);

  await evaluate(`document.querySelector("#prompt-input").value = "first in new conversation";
    document.querySelector("#composer").requestSubmit();`);

  await waitFor(`document.querySelector("#messages").textContent.includes("Done.")`);

  await waitFor(`!document.querySelector("#prompt-input").disabled`);
  const created = await evaluate(`localStorage.getItem("copilot-web-active-session")`);

  assert.ok(typeof created === "string" && created.length > 0);


  await evaluate(`document.querySelector("#new-chat").click()`);

  await waitFor(`localStorage.getItem("copilot-web-active-session") === null && !document.querySelector("#prompt-input").disabled`);


  await reload();

  await waitFor(`document.querySelector("#messages")?.getAttribute("aria-busy") === "false"`);

  await new Promise((resolve) => setTimeout(resolve, 1_500));

  assert.equal(await evaluate(`localStorage.getItem("copilot-web-active-session")`), null);

  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("first in new conversation")`), false);

  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("clicking New while a reply runs in another conversation keeps the new composer after refresh", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 40_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] }, promptDelayMs: 1_500 });
  const { evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`localStorage.getItem("copilot-web-active-session") === "session-1"`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);

  await evaluate(`document.querySelector("#prompt-input").value = "question while new is clicked";
    document.querySelector("#composer").requestSubmit();`);
  await server.waitForPrompt("question while new is clicked");
  await evaluate(`document.querySelector("#new-chat").click()`);
  await waitFor(`localStorage.getItem("copilot-web-active-session") === null && !document.querySelector("#prompt-input").disabled`);
  await new Promise((resolve) => setTimeout(resolve, 3_000));

  await reload();
  await waitFor(`document.querySelector("#messages")?.getAttribute("aria-busy") === "false"`);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(await evaluate(`localStorage.getItem("copilot-web-active-session")`), null);
  assert.equal(await evaluate(`Boolean(document.querySelector(".session-item.active"))`), false);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("keeps the active composer disabled when startup defaults finish during history loading", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      const response = await nativeFetch(resource, init);
      if (resource.startsWith("/api/config") && !window.defaultsHeld) {
        window.defaultsHeld = true;
        await new Promise((resolve) => { window.releaseDefaults = resolve; });
      } else if (resource.endsWith("/load") && init?.method === "POST") {
        window.historyHeld = true;
        await new Promise((resolve) => { window.releaseHistory = resolve; });
      }
      return response;
    };
  `);
  await waitFor(`window.defaultsHeld === true &&
    Boolean(document.querySelector('[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`window.historyHeld === true`);
  await evaluate(`window.releaseDefaults();
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
  assert.equal(await evaluate(`document.querySelector("#send-prompt").disabled`), true);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").disabled`), true);
  await evaluate(`window.releaseHistory()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
    document.querySelector("#send-prompt").disabled === false &&
    document.querySelector("#prompt-input").disabled === false`);
  assert.equal((await server.requests()).some((entry) => entry.method === "session/prompt"), false);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("streams reasoning and activities in real time, grouped between visible messages", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  for (const nativeMessages of [true, false]) {
    await t.test(nativeMessages ? "native message history" : "ACP-only history", async (t) => {
      const server = await startTestServer(t, {
        nativeMessages,
        ...(nativeMessages ? { nativeHistory: { events: [] } } : {}),
        promptDelayMs: 20
      });
      await server.pauseToolRound(true);
      await server.pausePromptCompletion(true);
      registerResourceCleanup(t, async () => {
        await server.pauseToolRound(false);
        await server.pausePromptCompletion(false);
      });
      const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
      await waitFor(`Boolean(document.querySelector(
        'button.session-item[data-session-id="${server.sessionId}"]'
      ))`);
      await evaluate(`document.querySelector(
        'button.session-item[data-session-id="${server.sessionId}"]'
      ).click()`);
      await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
        document.querySelector("#prompt-input").disabled === false &&
        !document.querySelector("#send-prompt").disabled`);
      await evaluate(`
        (() => {
          const input = document.querySelector("#prompt-input");
          input.value = "interleaved-rounds";
          input.dispatchEvent(new Event("input", { bubbles: true }));
          document.querySelector("#composer").requestSubmit();
        })();
      `);

      // The first round must appear while Copilot is still working.
      await waitFor(`JSON.stringify(${conversationLayout}) === JSON.stringify([
        ["user", "interleaved-rounds"],
        ["tool", "Round one: inspect the code.", ["Inspect code:Running"]]
      ])`);
      await server.pauseToolRound(false);

      // A visible response closes the first Thinking panel; later reasoning starts a new one.
      await waitFor(`JSON.stringify(${conversationLayout}) === JSON.stringify([
        ["user", "interleaved-rounds"],
        ["tool", "Round one: inspect the code.", ["Inspect code:Completed"]],
        ["assistant", "Intermediate update."],
        ["tool", "Round two: run the tests.", ["Run tests:Completed"]]
      ])`);
      await server.pausePromptCompletion(false);

      const expected = [
        ["user", "interleaved-rounds"],
        ["tool", "Round one: inspect the code.", ["Inspect code:Completed"]],
        ["assistant", "Intermediate update."],
        ["tool", "Round two: run the tests.", ["Run tests:Completed"]],
        ["assistant", "Done."]
      ];
      await waitFor(`JSON.stringify(${conversationLayout}) === ${JSON.stringify(JSON.stringify(expected))}`);

      await evaluate("window.beforeReasoningReload = true");
      await command("Page.reload", {}, sessionId);
      await waitFor(`
        window.beforeReasoningReload !== true &&
        document.querySelector("#messages")?.textContent.includes("Done.")
      `);
      assert.deepEqual(await evaluate(conversationLayout), expected);
    });
  }
});

for (const duringHydration of [false, true]) {
  test(`preserves active Thinking panels across refresh ${duringHydration ? "while activity arrives during hydration" : "in a paged existing conversation"
    }`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const server = await startTestServer(t, {
      existingSession: true,
      nativeMessages: true,
      nativeHistory: { events: longConversationEvents(60), readDelayMs: duringHydration ? 800 : 0 },
      promptDelayMs: 20
    });
    await server.pausePromptCompletion(true);
    const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
    await command("Emulation.setDeviceMetricsOverride", {
      width: 1280, height: 1200, deviceScaleFactor: 1, mobile: false
    }, sessionId);
    await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
    await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
    await waitFor(`document.querySelector("#messages").textContent.includes("Stored message 59") &&
    document.querySelector("#send-prompt").disabled === false`);
    await evaluate(`
    document.querySelector("#prompt-input").value = "interleaved-rounds";
    document.querySelector("#composer").requestSubmit();
  `);
    const activeLayout = [
      ["user", "interleaved-rounds"],
      ["tool", "Round one: inspect the code.", ["Inspect code:Completed"]],
      ["assistant", "Intermediate update."],
      ["tool", "Round two: run the tests.", ["Run tests:Completed"]]
    ];
    const beforeRefresh = duringHydration ? [
      ["user", "interleaved-rounds"],
      ["tool", "Round one: inspect the code.", ["Inspect code:Running"]]
    ] : activeLayout;
    await waitFor(`JSON.stringify(${conversationLayout}) === ${JSON.stringify(JSON.stringify(beforeRefresh))}`);
    for (let reload = 0; reload < 2; reload += 1) {
      await evaluate(`window.beforeThinkingRefresh = true`);
      await command("Page.reload", {}, sessionId);
      await waitFor(`!window.beforeThinkingRefresh &&
      document.querySelector("#messages")?.getAttribute("aria-busy") === "false" &&
      document.querySelector("#messages").textContent.includes("Intermediate update.")`);
      assert.deepEqual(await evaluate(conversationLayout), activeLayout);
      assert.equal(await evaluate(`document.querySelector("#cancel-prompt").disabled`), false);
    }
    await server.pausePromptCompletion(false);
    await waitFor(`document.querySelector("#cancel-prompt").disabled === true &&
      sessionStorage.getItem("copilot-web-pending-sends") === null &&
      document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
      document.querySelector("#messages").textContent.includes("Done.")`);
    const completedLayout = [...activeLayout, ["assistant", "Done."]];
    assert.deepEqual(await evaluate(conversationLayout), completedLayout);
    await evaluate(`window.beforeCompletedRefresh = true`);
    await command("Page.reload", {}, sessionId);
    await waitFor(`!window.beforeCompletedRefresh &&
    document.querySelector("#messages")?.getAttribute("aria-busy") === "false" &&
    document.querySelector("#messages").textContent.includes("Done.")`);
    assert.deepEqual(await evaluate(conversationLayout), completedLayout);
    assert.equal((await server.requests()).filter((request) => request.method === "session/prompt").length, 1);
    assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
  });
}

test("restores complete persisted reasoning after its initial cached chunks are evicted", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true, nativeMessages: true,
    nativeHistory: { events: longConversationEvents(60) }, promptDelayMs: 200
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
    document.querySelector("#messages").textContent.includes("Stored message 59")`);
  await evaluate(`
    document.querySelector("#prompt-input").value = "evicted-thinking";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`document.querySelector("#messages").textContent.includes("First preserved reasoning.") &&
    document.querySelector("#messages").textContent.includes("Done.") &&
    document.querySelector("#cancel-prompt").disabled === true`);
  const persisted = await server.nativeHistory();
  assert.ok(JSON.stringify(persisted).includes("First preserved reasoning. Last reasoning fragment."));
  for (let reload = 0; reload < 2; reload += 1) {
    await evaluate(`window.beforeCacheRefresh = true`);
    await command("Page.reload", {}, sessionId);
    await waitFor(`!window.beforeCacheRefresh &&
      document.querySelector("#messages")?.getAttribute("aria-busy") === "false" &&
      document.querySelector("#messages").textContent.includes("evicted-thinking")`);
    assert.deepEqual(await evaluate(`[...document.querySelectorAll(".thinking-content-text")]
      .map((node) => node.textContent).filter((text) => text.includes("reasoning"))`),
      ["First preserved reasoning. Last reasoning fragment."]);
    assert.equal(await evaluate(`document.querySelectorAll(".message.assistant").length`), 10);
  }
  assert.equal((await server.requests()).filter((entry) => entry.text === "evicted-thinking").length, 1);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

for (const scenario of [
  {
    name: "cached suffix",
    cached: "Last reasoning fragment.",
    expected: "First preserved reasoning. Last reasoning fragment."
  },
  {
    name: "cached prefix",
    cached: "First preserved reasoning.",
    expected: "First preserved reasoning. Last reasoning fragment."
  },
  {
    name: "overlapping cached tail and later thoughts",
    cached: "Last reasoning fragment. Additional live thought.",
    expected: "First preserved reasoning. Last reasoning fragment. Additional live thought."
  },
  {
    name: "overlapping cached prefix and earlier thoughts",
    cached: "Earlier reasoning. First preserved reasoning.",
    expected: "Earlier reasoning. First preserved reasoning. Last reasoning fragment."
  },
  {
    name: "long repeated overlap",
    complete: `BEGIN ${"a".repeat(12_000)}`,
    cached: `${"a".repeat(6_000)} END`,
    expected: `BEGIN ${"a".repeat(12_000)} END`
  },
  {
    name: "a Unicode overlap",
    complete: "First \u03b1\u03b2\u03b3",
    cached: "\u03b1\u03b2\u03b3 next",
    expected: "First \u03b1\u03b2\u03b3 next"
  }
]) {
  test(`merges complete saved reasoning with ${scenario.name}`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const completeReasoning = scenario.complete ?? "First preserved reasoning. Last reasoning fragment.";
    const server = await startTestServer(t, {
      existingSession: true, nativeMessages: true,
      nativeHistory: { events: [
        ...longConversationEvents(40),
        nativeTranscriptEvent("user.message", "review-user", "Question", 42),
        nativeTranscriptEvent("assistant.message", "review-assistant", "Answer", 43, {
          reasoningText: completeReasoning
        })
      ] }
    });
    const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (resource, init) => {
        const response = await nativeFetch(resource, init);
        if (resource.endsWith("/load") && init?.method === "POST") {
          const payload = await response.json();
          const index = payload.replayUpdates.findIndex((entry) => entry.update?.messageId === "review-assistant");
          payload.replayUpdates.splice(index, 0, {
            sessionId: "session-1", afterMessageId: "review-user",
            update: { sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: ${JSON.stringify(scenario.cached)} } }
          });
          return new Response(JSON.stringify(payload), { status: 200, headers: response.headers });
        }
        return response;
      };
    `);
    await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
    await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
    await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
      document.querySelector("#messages").textContent.includes("Answer")`);
    assert.deepEqual(await evaluate(`[...document.querySelectorAll(".thinking-content-text")]
      .map((node) => node.textContent)`), [
      scenario.expected
    ]);
  });
}

for (const duringHydration of [false, true]) {
  test(`restores one activity when its completion follows another reply${
    duringHydration ? " during hydration" : ""
  }`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const server = await startTestServer(t, {
      existingSession: true, nativeMessages: true,
      nativeHistory: { events: longConversationEvents(60), readDelayMs: duringHydration ? 500 : 0 },
      promptDelayMs: 20
    });
    await server.pausePromptCompletion(true);
    const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
    await command("Emulation.setDeviceMetricsOverride", {
      width: 1280, height: 1200, deviceScaleFactor: 1, mobile: false
    }, sessionId);
    await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
    await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
    await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
      document.querySelector("#messages").textContent.includes("Stored message 59")`);
    await evaluate(`
      document.querySelector("#prompt-input").value = "crossed-tool-update";
      document.querySelector("#composer").requestSubmit();
    `);
    const active = [
      ["user", "crossed-tool-update"],
      ["tool", "Round one: inspect the code.", ["Inspect code:Completed"]],
      ["assistant", "Intermediate update."],
      ["tool", "Round two: run the tests.", ["Run tests:Completed"]]
    ];
    await waitFor(duringHydration
      ? `document.querySelector(".tool-activity-status")?.textContent === "Running"`
      : `JSON.stringify(${conversationLayout}) === ${JSON.stringify(JSON.stringify(active))}`);
    await evaluate(`window.beforeToolRefresh = true`);
    await command("Page.reload", {}, sessionId);
    await waitFor(`!window.beforeToolRefresh &&
      document.querySelector("#messages")?.getAttribute("aria-busy") === "false" &&
      document.querySelector("#messages").textContent.includes("Intermediate update.")`);
    await waitFor(`JSON.stringify(${conversationLayout}) === ${JSON.stringify(JSON.stringify(active))}`);
    await server.pausePromptCompletion(false);
    await waitFor(`document.querySelector("#messages").textContent.includes("Done.") &&
      document.querySelector("#cancel-prompt").disabled === true &&
      sessionStorage.getItem("copilot-web-pending-sends") === null`);
    const completed = [...active, ["assistant", "Done."]];
    assert.deepEqual(await evaluate(conversationLayout), completed);
    await evaluate(`window.beforeCompletedToolRefresh = true`);
    await command("Page.reload", {}, sessionId);
    await waitFor(`!window.beforeCompletedToolRefresh &&
      document.querySelector("#messages")?.getAttribute("aria-busy") === "false" &&
      document.querySelector("#messages").textContent.includes("Done.")`);
    assert.deepEqual(await evaluate(conversationLayout), completed);
    assert.equal((await server.requests()).filter((entry) => entry.text === "crossed-tool-update").length, 1);
    assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
  });
}

test("keeps persisted reasoning when a newer live message snapshot omits it", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events: [
      nativeTranscriptEvent("user.message", "reasoning-user", "A historical question", 0),
      nativeTranscriptEvent("assistant.message", "reasoning-assistant", "A historical answer", 1, {
        reasoningText: "Persisted reasoning must survive."
      })
    ] }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      const response = await nativeFetch(resource, init);
      if (resource.endsWith("/load") && init?.method === "POST") {
        const payload = await response.json();
        const assistant = payload.nativeMessages.find((message) => message.role === "assistant");
        payload.liveNativeMessages = [{
          ...assistant, revision: assistant.revision + 1, reasoningText: undefined
        }];
        return new Response(JSON.stringify(payload), { status: response.status, headers: response.headers });
      }
      return response;
    };
  `);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
    document.querySelector("#messages").textContent.includes("A historical answer")`);
  assert.equal(await evaluate(`document.querySelector(".thinking-content-text")?.textContent`),
    "Persisted reasoning must survive.");
  assert.equal(await evaluate(`document.querySelectorAll(".message.assistant").length`), 1);
});

for (const timing of ["completion", "new round", "streaming native round", "failed snapshot"]) {
  test(`retains post-snapshot native messages and activity: ${timing}`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 25_000
  }, async (t) => {
    const server = await startTestServer(t, {
      existingSession: true, nativeMessages: true,
      nativeHistory: { events: longConversationEvents(60) }, promptDelayMs: 20
    });
    await server.pausePromptCompletion(true);
    await server.pauseToolCompletion(true);
    await server.pauseToolRound(timing !== "completion");
    const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (resource, init) => {
        const response = await nativeFetch(resource, init);
        if (resource.endsWith("/load") && init?.method === "POST" &&
            sessionStorage.getItem("hold-snapshot")) {
          sessionStorage.removeItem("hold-snapshot");
          const text = await response.text();
          window.snapshotSequence = JSON.parse(text).updateSequence;
          window.snapshotHeld = true;
          await new Promise((resolve) => { window.releaseSnapshot = resolve; });
          return new Response(${JSON.stringify(timing)} === "failed snapshot"
            ? JSON.stringify({ error: "Snapshot response unavailable" }) : text,
            { status: ${timing === "failed snapshot" ? 503 : 200},
              headers: response.headers });
        }
        return response;
      };
      const NativeEventSource = window.EventSource;
      window.EventSource = class extends NativeEventSource {
        constructor(...args) {
          super(...args);
          this.addEventListener("session-update", (event) => {
            const value = JSON.parse(event.data);
            if (value.update?.toolCallId === "round-two-tool" && value.update.status === "completed") {
              window.completedToolSequence = value.updateSequence;
            }
          });
        }
      };
    `);
    try {
      await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
      await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
      await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
        document.querySelector("#messages").textContent.includes("Stored message 59")`);
      const text = timing === "streaming native round" ? "streaming-crossed-tool-update" : "crossed-tool-update";
      const prompt = server.post("messages", {
        text, clientPromptId: `snapshot-${timing.replaceAll(" ", "-")}`
      });
      await waitFor(`[...document.querySelectorAll(".tool-activity-item")].some((item) =>
        item.querySelector(".tool-activity-title")?.textContent === ${
          JSON.stringify(timing === "completion" ? "Run tests" : "Inspect code")
        } && item.querySelector(".tool-activity-status")?.textContent === "Running")`);
      await evaluate(`sessionStorage.setItem("hold-snapshot", "true")`);
      await command("Page.reload", {}, sessionId);
      await waitFor(`window.snapshotHeld === true`);
      await server.pauseToolRound(false);
      await server.pauseToolCompletion(false);
      await waitFor(`Number.isSafeInteger(window.completedToolSequence) &&
        window.completedToolSequence > window.snapshotSequence`);
      await evaluate(`window.releaseSnapshot()`);
      await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
        document.querySelector("#messages").textContent.includes("Intermediate update.")`);
      assert.equal(await evaluate(`[...document.querySelectorAll(".tool-activity-item")]
        .find((item) => item.querySelector(".tool-activity-title")?.textContent === "Run tests")
        ?.querySelector(".tool-activity-status")?.textContent`), "Completed");
      if (timing === "failed snapshot") {
        assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes(
          "Snapshot response unavailable")`), true);
        await evaluate(`window.beforeRetry = true`);
        await command("Page.reload", {}, sessionId);
        await waitFor(`!window.beforeRetry &&
          document.querySelector("#messages")?.getAttribute("aria-busy") === "false" &&
          document.querySelector("#messages").textContent.includes("Intermediate update.")`);
      }
      const activeLayout = [
        ["user", text],
        ["tool", "Round one: inspect the code.", ["Inspect code:Completed"]],
        ["assistant", "Intermediate update."],
        ["tool", "Round two: run the tests.", ["Run tests:Completed"]]
      ];
      assert.deepEqual(await evaluate(conversationLayout), activeLayout);
      await server.pausePromptCompletion(false);
      assert.equal((await prompt).status, 200);
      await waitFor(`document.querySelector("#messages").textContent.includes("Done.") &&
        document.querySelector("#cancel-prompt").disabled === true`);
      assert.deepEqual(await evaluate(conversationLayout), [...activeLayout, ["assistant", "Done."]]);
      assert.equal((await server.requests()).filter((entry) => entry.method === "session/prompt").length, 1);
      assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
    } finally {
      await server.pausePromptCompletion(false);
      await server.pauseToolRound(false);
      await server.pauseToolCompletion(false);
    }
  });
}

for (const input of ["/mcp reload", "acp-only-reply"]) {
  for (const paged of [false, true]) {
    test(`restores ${input === "/mcp reload" ? "an active command" : "an unpersisted assistant"} reply once across snapshot and completion fallback${paged ? " with paged history" : ""
      }`, {
      skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
      timeout: 20_000
    }, async (t) => {
      const server = await startTestServer(t, {
        existingSession: true, nativeMessages: true,
        nativeHistory: { events: paged ? longConversationEvents(60) : nativeHistoryEvents() }, reloadDelayMs: 20
      });
      await server.pausePromptResponse(true);
      const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(...args) {
        super(...args);
        window.commandOutputEvents = [];
        this.addEventListener("session-update", (event) => {
          const value = JSON.parse(event.data);
          if (JSON.stringify(value.update).includes(${JSON.stringify(input === "/mcp reload" ? "MCP configuration reloaded" : "OK")})) {
            window.commandOutputReceived = true;
            window.commandOutputEvents.push(value);
          }
        });
      }
    };
  `);
      try {
        await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
        await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
        await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
      document.querySelector("#messages").textContent.includes(${JSON.stringify(paged ? "Stored message 59" : "Native historical reply")
          })`);
        if (input === "/mcp reload") {
          await evaluate(`document.querySelector("#reconnect-tools").click()`);
        } else {
          await evaluate(`
        document.querySelector("#prompt-input").value = ${JSON.stringify(input)};
        document.querySelector("#composer").requestSubmit();
      `);
        }
        await waitFor(`window.commandOutputReceived === true`);
        await evaluate(`window.beforeCommandRefresh = true`);
        await command("Page.reload", {}, sessionId);
        await waitFor(`!window.beforeCommandRefresh &&
      document.querySelector("#messages")?.getAttribute("aria-busy") === "false" &&
      document.querySelector("#cancel-prompt").disabled === false`);
        const reply = input === "/mcp reload" ? "MCP configuration reloaded and servers restarted." : "OKOK";
        if (!paged && input === "/mcp reload") {
          await waitFor(`document.querySelector("#messages").textContent.includes(${JSON.stringify(reply)})`);
        }
        await server.pausePromptResponse(false);
        await waitFor(`document.querySelector("#cancel-prompt").disabled === true &&
      document.querySelector("#messages").textContent.includes(${JSON.stringify(reply)})`);
        await evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
        assert.deepEqual(await evaluate(`[...document.querySelectorAll(".message.assistant .message-body")]
      .filter((node) => node.textContent.includes(${JSON.stringify(reply)}))
      .map((node) => node.textContent)`), [reply]);
        assert.deepEqual(await evaluate(`window.commandOutputEvents.map((value) => [
      Number.isSafeInteger(value.sourceUpdateSequence),
      value.updateSequence > value.sourceUpdateSequence,
      value.${input === "/mcp reload" ? "nativeCommand" : "nativeFallback"}
    ])`), Array.from({ length: input === "/mcp reload" ? 1 : 2 }, () => [true, true, true]));
        assert.equal(await evaluate(`[...document.querySelectorAll(".message.user .message-body")]
      .filter((node) => node.textContent === ${JSON.stringify(input)}).length`), 1);
        assert.equal((await server.requests()).filter((entry) => entry.text === input).length, 1);
        await evaluate(`window.beforeCompletedReplyRefresh = true`);
        await command("Page.reload", {}, sessionId);
        await waitFor(`!window.beforeCompletedReplyRefresh &&
      document.querySelector("#messages")?.getAttribute("aria-busy") === "false" &&
      document.querySelector("#messages").textContent.includes(${JSON.stringify(reply)})`);
        await evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
        assert.deepEqual(await evaluate(`[...document.querySelectorAll(".message.assistant .message-body")]
      .filter((node) => node.textContent.includes(${JSON.stringify(reply)}))
      .map((node) => node.textContent)`), [reply]);
        assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
      } finally {
        await server.pausePromptResponse(false);
      }
    });
  }
}

test("groups persisted reasoning from consecutive tool rounds into one Thinking panel", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: {
      events: [
        nativeTranscriptEvent("user.message", "rounds-user", "Investigate", 0),
        nativeTranscriptEvent("assistant.message", "round-1", "", 1, {
          reasoningText: "Plan the search.",
          toolRequests: [{ toolCallId: "round-1-tool", name: "Search files" }]
        }),
        nativeTranscriptEvent("assistant.message", "round-2", "", 2, {
          reasoningText: "Narrow the results.",
          toolRequests: [{ toolCallId: "round-2-tool", name: "Read file" }]
        }),
        nativeTranscriptEvent("assistant.message", "round-final", "Investigation done", 3, {
          reasoningText: "Summarize the findings."
        })
      ]
    }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Investigation done")`);

  assert.deepEqual(await evaluate(`
    Array.from(document.querySelectorAll("#messages > .message"))
      .map((article) => article.classList[1])
  `), ["user", "tool", "assistant"]);
  const reasoning = await evaluate(`
    document.querySelector(".thinking-content-text").textContent
  `);
  assert.equal(typeof reasoning, "string");
  const reasoningText = String(reasoning);
  const positions = ["Plan the search.", "Narrow the results.", "Summarize the findings."]
    .map((text) => reasoningText.indexOf(text));
  assert.ok(positions.every((position) => position >= 0), reasoningText);
  assert.deepEqual(positions, [...positions].sort((left, right) => left - right));
  assert.deepEqual(await evaluate(`
    Array.from(document.querySelectorAll(".tool-activity-title"))
      .map((element) => element.textContent)
  `), ["History lookup", "Search files", "Read file"]);
});

test("keeps one Thinking panel when a refreshed turn spans history pages", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const rounds = Array.from({ length: 6 }, (_, index) => nativeTranscriptEvent(
    "assistant.message",
    `paged-round-${index + 1}`,
    "",
    index + 1,
    {
      reasoningText: `Round ${index + 1} reasoning. ${"detail ".repeat(6_000)}`,
      toolRequests: [{
        toolCallId: `paged-round-tool-${index + 1}`,
        name: `Inspect ${index + 1}`
      }]
    }
  ));
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: {
      events: [
        nativeTranscriptEvent("user.message", "paged-round-user", "Investigate", 0),
        ...rounds,
        nativeTranscriptEvent("assistant.message", "paged-round-answer", "Investigation done", 7)
      ]
    }
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const historyComplete = `
    document.querySelectorAll(".tool-activity-item").length === 6 &&
    document.querySelector(".message.user .message-body")?.textContent === "Investigate" &&
    !document.querySelector("#history-loading") &&
    !document.querySelector("#load-older-messages")
  `;
  const loadAllPages = async () => {
    for (let page = 0; page < 5; page += 1) {
      if (await evaluate(historyComplete)) {
        return;
      }
      if (!await scrollUpAndWaitForHistory(evaluate, waitFor)) {
        break;
      }
    }
    await waitFor(historyComplete);
  };

  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Investigation done")`);
  await loadAllPages();

  await evaluate("window.beforeThinkingReload = true");
  await command("Page.reload", {}, sessionId);
  await waitFor(`
    window.beforeThinkingReload !== true &&
    document.querySelector("#messages")?.textContent.includes("Investigation done")
  `);
  await loadAllPages();

  assert.equal(await evaluate(`document.querySelectorAll(".message.tool").length`), 1);
  assert.deepEqual(await evaluate(`
    Array.from(document.querySelectorAll(".tool-activity-title"))
      .map((element) => element.textContent)
  `), rounds.map((_, index) => `Inspect ${index + 1}`));
  const reasoning = String(await evaluate(`
    document.querySelector(".thinking-content-text")?.textContent ?? ""
  `));
  const reasoningPositions = rounds.map((_, index) => (
    reasoning.indexOf(`Round ${index + 1} reasoning.`)
  ));
  assert.ok(reasoningPositions.every((position) => position >= 0), reasoning);
  assert.deepEqual(
    reasoningPositions,
    [...reasoningPositions].sort((left, right) => left - right)
  );
});

test("maps queued prompts to native messages and leaves cancelled replies untimed", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, {
    nativeMessages: true,
    nativeHistory: {
      events: [],
      timestamp: "2026-10-14T10:00:00.000Z"
    },
    promptDelayMs: 500
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const promptInput = `document.querySelector("#prompt-input")`;
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`!document.querySelector("#send-prompt").disabled`);

  await evaluate(`
    (() => {
      const input = ${promptInput};
      input.value = "first native prompt";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#composer").requestSubmit();
    })();
  `);
  await server.waitForPrompt("first native prompt");
  await evaluate(`
    (() => {
      const input = ${promptInput};
      input.value = "second queued prompt";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#composer").requestSubmit();
    })();
  `);
  await server.waitForPrompt("second queued prompt");
  await waitFor(`
    [...document.querySelectorAll(".message.user .message-body")]
      .some((body) => body.textContent === "first native prompt") &&
    [...document.querySelectorAll(".message.user .message-body")]
      .some((body) => body.textContent === "second queued prompt") &&
    [...document.querySelectorAll(".message.assistant .message-body")]
      .some((body) => body.textContent === "Partial response before cancellation.") &&
    [...document.querySelectorAll(".message.assistant .message-body")]
      .some((body) => body.textContent === "Done.")
  `);
  await waitFor(`document.querySelectorAll(".message.assistant time.message-timestamp").length === 1`);

  assert.deepEqual(await evaluate(`
    [...document.querySelectorAll(".message.user .message-body")]
      .map((body) => body.textContent)
  `), ["first native prompt", "second queued prompt"]);
  assert.deepEqual(await evaluate(`
    [...document.querySelectorAll(".message.assistant .message-body")]
      .map((body) => body.textContent)
  `), ["Partial response before cancellation.", "Done."]);
  assert.equal(
    await evaluate(`document.querySelectorAll(".message.assistant time.message-timestamp").length`),
    1
  );
  assert.equal(
    await evaluate(`document.querySelector(".message.assistant time.message-timestamp").dateTime`),
    "2026-10-14T10:00:00.300Z"
  );
  assert.deepEqual(
    (await server.requests())
      .filter((request) => request.method === "session/prompt")
      .map((request) => request.text),
    ["first native prompt", "second queued prompt"]
  );
});

test("keeps the compact composer controls aligned across viewport widths", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true,
    quotaCommand: "success"
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`
    !document.querySelector('#reconnect-tools').disabled &&
    !document.querySelector('#model-select').disabled &&
    document.querySelector('#usage-quota-value').textContent === '4%'
  `);
  assert.equal(
    await evaluate(`document.querySelector('#model-current').textContent`),
    await evaluate(`document.querySelector('#model-select').selectedOptions[0].textContent`)
  );
  assert.equal(await evaluate(`document.querySelectorAll('.composer-settings > button').length`), 3);
  await evaluate(`document.querySelector('#session-usage-value').textContent = '144.04 / 1,000 cr'`);
  const noOverlap = `(() => {
    const footer = document.querySelector('.composer-footer').getBoundingClientRect();
    const credits = document.querySelector('#session-usage-value');
    const boxes = [
      ...document.querySelectorAll('.composer-settings > button'),
      document.querySelector('.composer-actions')
    ].map((element) => element.getBoundingClientRect());
    return credits.clientWidth > 0 && credits.scrollWidth <= credits.clientWidth &&
      Math.abs(boxes.at(-1).right - footer.right) < 1 && boxes.every((box) => (
      box.left >= footer.left - 1 && box.right <= footer.right + 1 &&
      box.top >= footer.top - 1 && box.bottom <= footer.bottom + 1
    )) && boxes.every((box, index) => boxes.slice(index + 1).every((other) => !(
      box.left < other.right - 1 && box.right > other.left + 1 &&
      box.top < other.bottom - 1 && box.bottom > other.top + 1
    )));
  })()`;
  assert.equal(await evaluate(`
    (() => {
      const message = document.createElement("div");
      message.className = "message";
      document.body.append(message);
      const messageWidth = getComputedStyle(message).maxWidth;
      message.remove();
      return getComputedStyle(document.querySelector(".composer")).maxWidth === messageWidth;
    })()
  `), true, "Composer and conversation history should share a maximum width");
  for (const width of [1360, 1000, 801, 768, 390, 320]) {
    await command("Emulation.setDeviceMetricsOverride", {
      width, height: 900, deviceScaleFactor: 1, mobile: false
    }, sessionId);
    assert.equal(await evaluate(noOverlap), true, `Composer should not overflow or overlap at ${width}px`);
  }
  for (const width of [320, 1360]) {
    await command("Emulation.setDeviceMetricsOverride", {
      width, height: 900, deviceScaleFactor: 1, mobile: false
    }, sessionId);
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('#model-options-summary')).display === 'none'`), width === 320);
    for (const [button, panel, focused] of [
      ["model-options-button", "model-options", "model-select"],
      ["session-usage-button", "session-usage-details", "session-usage-details"],
      ["usage-button", "usage-summary", "usage-summary"]
    ]) {
      await evaluate(`document.querySelector('#${button}').click()`);
      await waitFor(`(() => {
        const popover = document.querySelector('#${panel}');
        const bounds = popover.getBoundingClientRect();
        const trigger = document.querySelector('#${button}').getBoundingClientRect();
        const expectedLeft = Math.min(trigger.left, innerWidth - bounds.width - 8);
        return popover.matches(':popover-open') && document.activeElement.id === '${focused}' &&
          Math.abs(bounds.bottom - (trigger.top - 6)) < 1 &&
          Math.abs(bounds.left - expectedLeft) < 1 && bounds.top >= 0;
      })()`, 3_000);
      await evaluate(`document.querySelector('#${panel}').hidePopover()`);
    }
  }
});

test("pauses a running prompt, shows Resume after reopening, and keeps Cancel separate", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true, nativeMessages: true, nativeHistory: {} });
  const sessionId = server.sessionId;
  const { evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);
  const row = `document.querySelector('.session-item[data-session-id="${sessionId}"]')`;
  const pause = `document.querySelector("#pause-prompt")`;
  const cancel = `document.querySelector("#cancel-prompt")`;
  const send = (text: string) => `
    document.querySelector("#prompt-input").value = ${JSON.stringify(text)};
    document.querySelector("#composer").requestSubmit();
  `;
  await waitFor(`Boolean(${row})`);
  await evaluate(`${row}.click()`);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  assert.equal(await evaluate(`${pause}.previousElementSibling.id === "voice-input" &&
    ${pause}.nextElementSibling === ${cancel}`), true);

  await server.pausePromptCompletion(true);
  await evaluate(send("Work that can be paused"));
  await server.waitForPrompt("Work that can be paused");
  await waitFor(`!${pause}.disabled`);
  await evaluate(`${pause}.click()`);
  await waitFor(`${pause}.dataset.paused === "true" && !${pause}.disabled && ${cancel}.disabled`);
  assert.equal(await evaluate(`document.querySelector("#send-prompt").disabled`), true);
  await server.pausePromptCompletion(false);

  await reload();
  await waitFor(`${pause}?.getAttribute("aria-label") === "Resume conversation" && !${pause}.disabled`);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("Work that can be paused")`), true);
  await evaluate(`${pause}.click()`);
  await waitFor(`${pause}.dataset.paused === "false" && ${pause}.disabled && ${cancel}.disabled`);

  await server.pausePromptCompletion(true);
  await evaluate(send("Work to cancel without pausing"));
  await server.waitForPrompt("Work to cancel without pausing");
  await waitFor(`!${pause}.disabled && !${cancel}.disabled`);
  await evaluate(`${cancel}.click()`);
  await waitFor(`${pause}.dataset.paused === "false" && ${pause}.disabled && ${cancel}.disabled`);
  assert.deepEqual(await server.metadata("session-pauses.json"), {});
  assert.equal((await server.requests()).filter((request) => request.method === "session/cancel").length, 2);
});

test("sets a session credit limit before the first prompt and edits it after reloading", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true, earlyUsageCheckpointNano: 30_000_000_000 });
  const { evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);
  const trigger = `document.querySelector("#session-limit-button")`;
  const summary = `document.querySelector("#usage-aic").textContent`;
  const spend = `document.querySelector("#session-usage-value")`;
  const usage = `document.querySelector("#session-usage-button")`;
  const editLimit = () => evaluate(`${usage}.click(); ${trigger}.click()`);
  const dialog = `document.querySelector("#session-limit-dialog")`;
  const input = `document.querySelector("#session-limit-input")`;
  const submit = (value: number) => evaluate(`
    ${input}.value = "${value}";
    document.querySelector("#session-limit-form").requestSubmit();
  `);

  await waitFor(`document.querySelector("#model-select")?.disabled === false &&
    ${trigger}?.disabled === false && ${summary} === "No usage reported yet."`);
  await editLimit();
  await submit(29);
  assert.equal(await evaluate(`${dialog}.open && ${input}.validity.rangeUnderflow`), true);
  await submit(30);
  assert.equal(await evaluate(`${dialog}.open`), false);
  assert.equal(await evaluate(summary), "Limit: 30 cr");
  assert.equal(await evaluate(`${spend}.textContent`), "— / 30 cr");
  assert.equal(await evaluate(`document.activeElement === ${usage}`), true);
  await editLimit();
  assert.equal(await evaluate(`${input}.value`), "30");
  await evaluate(`${input}.value = "100"; document.querySelector("#session-limit-cancel").click()`);
  assert.equal(await evaluate(summary), "Limit: 30 cr");
  assert.equal(await evaluate(`${usage}.dataset.reached`), "false");
  await evaluate(`
    document.querySelector("#prompt-input").value = "Start with a credit cap";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`${usage}.dataset.reached === "true" && !${trigger}.disabled`);
  assert.equal(await evaluate(summary), "30 / 30 cr");
  assert.equal(await evaluate(`${spend}.textContent`), "30 / 30 cr");
  assert.match(String(await evaluate(`document.querySelector("#usage-limit-warning").textContent`)), /limit reached/i);
  const sessionId = await evaluate(`document.querySelector(".session-item.active").dataset.sessionId`);
  assert.equal(typeof sessionId, "string");
  assert.notEqual(sessionId, server.sessionId);
  const persistedUsage = await server.metadata("session-usage.json");
  assert.ok(isRecord(persistedUsage) && typeof sessionId === "string" && isRecord(persistedUsage[sessionId]));
  assert.equal(persistedUsage[sessionId].creditLimit, 30);
  await reload();
  await waitFor(`${summary} === "30 / 30 cr" && ${usage}.dataset.reached === "true" && !${trigger}.disabled`);
  await editLimit();
  await submit(100);
  await waitFor(`${summary} === "30 / 100 cr" && !${dialog}.open`);
  assert.equal(await evaluate(`${spend}.textContent`), "30 / 100 cr");
  assert.equal(await evaluate(`${usage}.dataset.reached`), "false");
  await editLimit();
  await evaluate(`document.querySelector("#session-limit-remove").click()`);
  await waitFor(`${summary} === "30 cr" && !${dialog}.open`);
  const latest = await server.metadata("session-usage.json");
  assert.ok(isRecord(latest) && isRecord(latest[sessionId]));
  assert.equal(latest[sessionId].creditLimit, undefined);
});

test("saves days off picked on the Days off calendar and applies them to the quota budget", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { quotaCommand: "success" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`document.querySelector("#usage-quota-value")?.textContent === "4%"`);
  await evaluate(`
    document.querySelector("#composer-more-button").click();
    document.querySelector("#quota-config-open").click();
  `);
  await waitFor(`document.querySelector("#quota-config-dialog").open`);
  assert.ok(await evaluate(`(() => {
    const calendar = document.querySelector("#quota-calendar").getBoundingClientRect();
    const save = document.querySelector("#quota-config-save").getBoundingClientRect();
    return save.top - calendar.bottom >= 12;
  })()`), "Days off buttons should not stick to the calendar");

  const days = monthDays(new Date().getFullYear(), new Date().getMonth());
  const weekdays = days.filter((day) => !day.weekend);
  assert.equal(
    await evaluate(`document.querySelectorAll("#quota-calendar button.quota-day").length`),
    days.length
  );
  assert.equal(
    await evaluate(`document.querySelectorAll("#quota-calendar button.quota-day:not(:disabled)").length`),
    weekdays.length
  );

  const [fullDay, halfDay] = weekdays;
  assert.ok(fullDay && halfDay);
  await evaluate(`document.querySelector('#quota-calendar button[data-date="${fullDay.date}"]').click()`);
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "h" }))`);
  await evaluate(`document.querySelector('#quota-calendar button[data-date="${halfDay.date}"]').click()`);
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keyup", { key: "h" }))`);
  assert.equal(await evaluate(`document.querySelector("#quota-days-off-summary").textContent`), "1.5 days selected");
  assert.equal(
    await evaluate(`document.querySelector('#quota-calendar button[data-date="${halfDay.date}"]').classList.contains("quota-day-half")`),
    true
  );
  await evaluate(`document.querySelector("#quota-config-form").requestSubmit()`);
  await waitFor(`!document.querySelector("#quota-config-dialog").open`);
  const dailyBudget = await evaluate(`new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(300 / ${weekdays.length - 1.5})`);
  await waitFor(`[...document.querySelectorAll("#usage-quota-details-rows tr")].some((row) => row.children[0].textContent === "Today" && row.children[2].textContent === ${JSON.stringify(dailyBudget)})`);
});

test("opens composer popovers on hover without taking focus from the prompt", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true, quotaCommand: "success" });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const input = `document.querySelector("#prompt-input")`;
  await waitFor(`${input}?.disabled === false && document.querySelector("#model-select")?.disabled === false &&
    document.querySelector("#usage-quota-value")?.textContent === "4%"`);
  await evaluate(`${input}.focus()`);

  const center = async (selector: string) => await evaluate(`(() => {
    const { left, top, width, height } = document.querySelector("${selector}").getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2, top };
  })()`) as { x: number; y: number; top: number };
  const move = (x: number, y: number) => command("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);

  for (const [trigger, panel] of [
    ["#model-options-button", "#model-options"],
    ["#session-usage-button", "#session-usage-details"],
    ["#usage-button", "#usage-summary"]
  ] as const) {
    const open = `document.querySelector("${panel}").matches(":popover-open")`;
    const button = await center(trigger);
    await move(button.x, button.y);
    assert.equal(await evaluate(open), true);
    assert.equal(await evaluate(`document.activeElement === ${input}`), true);

    const popup = await center(panel);
    await move(button.x, button.top - 3);
    await move(popup.x, popup.y);
    assert.equal(await evaluate(`new Promise((resolve) => setTimeout(() => resolve(${open}), 250))`), true);

    await move(0, 0);
    await waitFor(`!${open}`);
  }
});

test("opens and dismisses quota details with the keyboard", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { quotaCommand: "success" });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`document.querySelector("#usage-quota-value")?.textContent === "4%"`);
  const trigger = `document.querySelector("#usage-button")`;
  const open = `document.querySelector("#usage-summary").matches(":popover-open")`;
  assert.equal(await evaluate(open), false);
  await evaluate(`${trigger}.focus()`);
  await pressBrowserKey(command, sessionId, "Enter");
  await waitFor(`${open} && document.querySelector("#usage-quota-details").offsetHeight > 0`);
  await pressBrowserKey(command, sessionId, "Escape");
  await waitFor(`!${open} && document.activeElement === ${trigger}`);
});

test("keeps session credits visible and shows context usage and warnings with the session", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, nativeMessages: true, aicUsageEvents: 1, contextTokensUsed: 244_800
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const session = `document.querySelector('button.session-item[data-session-id="${server.sessionId}"]')`;
  await waitFor(`Boolean(${session})`);
  await evaluate(`${session}.click()`);
  await waitFor(`!document.querySelector("#prompt-input").disabled`);
  const warning = `document.querySelector("#usage-context-warning")`;
  assert.equal(await evaluate(`${warning}.hidden`), true);
  await evaluate(`
    document.querySelector("#prompt-input").value = "Usage details";
    document.querySelector("#composer").requestSubmit();
  `);
  await server.waitForPrompt("Usage details");
  const spend = `document.querySelector("#session-usage-value")`;
  const sessionDetails = `document.querySelector("#session-usage-details")`;
  const context = `document.querySelector("#usage-context")`;
  await waitFor(`${spend}.textContent === "1 cr" && !${warning}.hidden`);
  assert.equal(await evaluate(`${warning}.textContent`), "Context 90%");
  assert.equal(await evaluate(`${warning}.closest("button").id`), "session-usage-button");
  assert.equal(await evaluate(`${spend}.offsetHeight > 0`), true);
  await evaluate(`document.querySelector("#usage-button").click()`);
  assert.equal(await evaluate(`${sessionDetails}.matches(":popover-open")`), false);
  assert.equal(await evaluate(`${spend}.offsetHeight > 0`), true);
  assert.equal(await evaluate(`${context}.offsetHeight`), 0);
  await evaluate(`document.querySelector("#session-usage-button").click()`);
  assert.equal(await evaluate(`${context}.offsetHeight > 0 && ${context}.textContent === "244,800 / 272,000 tokens"`), true);
  assert.equal(await evaluate(`(() => {
    const heading = document.querySelector("#session-usage-details h2").getBoundingClientRect();
    const amount = document.querySelector("#usage-aic").getBoundingClientRect();
    const button = document.querySelector("#session-limit-button").getBoundingClientRect();
    return button.left >= Math.max(heading.right, amount.right) &&
      Math.abs((button.top + button.bottom) / 2 - (heading.top + amount.bottom) / 2) < 1;
  })()`), true, "The limit button is centered beside the heading and amount together");
});

test("keeps usage details available when the GitHub CLI cannot retrieve quota", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { quotaCommand: "missing" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const button = `document.querySelector("#usage-button")`;
  await waitFor(`${button}?.dataset.quotaUnavailable === "true"`);
  await evaluate(`${button}.click()`);
  assert.equal(
    await evaluate(`document.querySelector("#usage-quota-status").textContent`),
    "GitHub CLI (gh) not available or not authenticated; quota could not be retrieved."
  );
  assert.equal(await evaluate(`document.querySelector("#usage-summary").matches(":popover-open")`), true);
  assert.equal(await evaluate(`document.querySelector("#usage-quota-details").hidden`), true);
});

test("refreshes quota after each AIC usage update", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true,
    nativeMessages: true,
    quotaCommand: "success",
    aicUsageEvents: 2,
    aicNoopUsageEvent: true
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const session = `document.querySelector('button.session-item[data-session-id="${server.sessionId}"]')`;
  await waitFor(`Boolean(${session})`);
  await evaluate(`${session}.click()`);
  await waitFor(`!document.querySelector("#prompt-input").disabled`);
  await waitFor(`document.querySelector("#usage-quota-value").textContent === "4%"`);
  const details = await evaluate(`({
    title: document.querySelector("#usage-quota-details-title").textContent,
    rows: Array.from(document.querySelectorAll("#usage-quota-details-rows tr"), (row) => Array.from(row.children, (cell) => cell.textContent))
  })`) as { title: string; rows: string[][] };
  assert.equal(details.title, "Account quota · 4% used");
  assert.deepEqual(details.rows.map((row) => row[0]), ["Overall", "Today", "To date"]);
  assert.deepEqual(details.rows[0], ["Overall", "12.06", "300", "287.94"]);
  assert.equal(details.rows[1]?.[1], "0");
  assert.equal(details.rows[2]?.[1], "12.06");
  assert.equal((await server.githubCliRequests()).length, 1);

  await evaluate(`
    const input = document.querySelector("#prompt-input");
    input.value = "quota refresh test";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#composer").requestSubmit();
  `);
  await server.waitForPrompt("quota refresh test");
  await waitFor(`document.querySelector("#usage-aic").textContent === "2 cr" &&
    !document.querySelector("#usage-context-metric").hidden`);
  assert.equal(await evaluate(`document.querySelector("#usage-context-warning").hidden`), true);
  assert.equal(await evaluate(`document.querySelector("#usage-aic-details").hidden`), true);
  const deadline = Date.now() + 5_000;
  while ((await server.githubCliRequests()).length < 4) {
    assert.ok(Date.now() < deadline, "Quota was not refreshed for every AIC update");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal((await server.githubCliRequests()).length, 4);
});

test("shows a jump-to-bottom button without interrupting conversation scrolling", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    loadDelayMs: 150,
    historyText: Array.from({ length: 30 }, (_, index) => `History paragraph ${index}.`).join("\n\n")
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await command("Emulation.setDeviceMetricsOverride", {
    width: 1200, height: 900, deviceScaleFactor: 1, mobile: false
  }, sessionId);
  const button = `document.querySelector('#scroll-to-bottom')`;
  const bottomDistance = `(() => {
    const messages = document.querySelector('#messages');
    return messages.scrollHeight - messages.scrollTop - messages.clientHeight;
  })()`;
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="session-1"]'))`);
  assert.equal(await evaluate(`${button}.hidden && ${button}.disabled`), true);
  await evaluate(`
    window.sawMessagesBusy = false;
    new MutationObserver(() => {
      window.sawMessagesBusy ||= document.querySelector('#messages').getAttribute('aria-busy') === 'true';
    }).observe(document.querySelector('#messages'), { attributes: true, attributeFilter: ['aria-busy'] });
  `);
  await evaluate(`document.querySelector('button.session-item[data-session-id="session-1"]').click()`);
  // Recorded by an observer, so a short load that finishes between polls still counts.
  await waitFor(`window.sawMessagesBusy === true`);
  assert.equal(await evaluate(`${button}.hidden && ${button}.disabled`), true);
  await waitFor(`document.querySelector('#messages').textContent.includes('History paragraph 29.')`);
  await waitFor(`${bottomDistance} < 1 && ${button}.hidden`);

  await evaluate(`document.querySelector('#messages').scrollTop = 0`);
  await waitFor(`!${button}.hidden && !${button}.disabled`);
  assert.equal(await evaluate(`
    (() => {
      const arrow = ${button}.getBoundingClientRect();
      const messages = document.querySelector('#messages').getBoundingClientRect();
      const composer = document.querySelector('#composer').getBoundingClientRect();
      return arrow.width === 36 && arrow.height === 36 &&
        arrow.bottom <= messages.bottom && arrow.bottom < composer.top &&
        Math.abs((arrow.left + arrow.right - messages.left - messages.right) / 2) < 1;
    })()
  `), true);
  assert.equal((await server.post("messages", { text: "continue while reading history" })).status, 200);
  await waitFor(`document.querySelector('#messages').textContent.includes('Done.')`);
  assert.equal(await evaluate(`document.querySelector('#messages').scrollTop`), 0);
  assert.equal(await evaluate(`${button}.hidden || ${button}.disabled`), false);

  await evaluate(`${button}.click()`);
  await waitFor(`${bottomDistance} < 1 && ${button}.hidden && ${button}.disabled`);
  await evaluate(`
    (() => {
      const messages = document.querySelector('#messages');
      messages.scrollTop = messages.scrollHeight - messages.clientHeight - 79;
    })()
  `);
  await waitFor(`${button}.hidden`);
  await evaluate(`
    (() => {
      const messages = document.querySelector('#messages');
      messages.scrollTop = messages.scrollHeight - messages.clientHeight - 80;
    })()
  `);
  await waitFor(`!${button}.hidden && !${button}.disabled`);
  await command("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }]
  }, sessionId);
  assert.equal(await evaluate(`${button}.click(); ${bottomDistance} < 1 && ${button}.hidden`), true);

  assert.equal((await server.post("messages", { text: "continue at the bottom" })).status, 200);
  await waitFor(`document.querySelector('#messages').textContent.match(/Done\\./g)?.length === 2`);
  await waitFor(`${bottomDistance} < 1 && ${button}.hidden`);
  await command("Emulation.setDeviceMetricsOverride", {
    width: 390, height: 700, deviceScaleFactor: 1, mobile: false
  }, sessionId);
  await waitFor(`!${button}.hidden && !${button}.disabled`);
  assert.equal(await evaluate(`
    ${button}.getBoundingClientRect().bottom < document.querySelector('#composer').getBoundingClientRect().top
  `), true);
  await evaluate(`${button}.click()`);
  await waitFor(`${bottomDistance} < 1 && ${button}.hidden`);
  await evaluate(`document.querySelector('#messages').scrollTop = 0`);
  await waitFor(`!${button}.hidden`);
  await evaluate(`document.querySelector('#new-chat').click()`);
  await waitFor(`document.querySelector('#messages').contains(document.querySelector('#empty-state'))`);
  assert.equal(await evaluate(`${button}.hidden && ${button}.disabled`), true);
  await evaluate(`document.querySelector('button.session-item[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector('#messages').textContent.includes('History paragraph 29.')`);
  await waitFor(`document.querySelector('#messages').scrollTop === 0 &&
    !${button}.hidden && !${button}.disabled`);
});

test("keeps scroll positions independent when switching conversations", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const secondSessionId = await server.createSession();
  const historyText = Array.from(
    { length: 40 },
    (_, index) => `History paragraph ${index}.`
  ).join("\n\n");
  for (const sessionId of [server.sessionId, secondSessionId]) {
    assert.equal((await server.post("messages", { text: historyText }, sessionId)).status, 200);
  }
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const selectConversation = async (sessionId: string) => {
    const button = `document.querySelector('button.session-item[data-session-id="${sessionId}"]')`;
    await waitFor(`Boolean(${button})`);
    await evaluate(`${button}.click()`);
    await waitFor(`
      window.localStorage.getItem("copilot-web-active-session") === "${sessionId}" &&
      document.querySelector("#messages").textContent.includes("History paragraph 39.") &&
      !document.querySelector("#send-prompt").disabled
    `);
  };

  await selectConversation(server.sessionId);
  await selectConversation(secondSessionId);
  await selectConversation(server.sessionId);

  await evaluate(`(() => {
    const messages = document.querySelector("#messages");
    messages.scrollTop = 0;
    messages.dispatchEvent(new Event("scroll"));
  })()`);
  await waitFor(`document.querySelector("#messages").scrollTop === 0`);
  await selectConversation(secondSessionId);
  await waitFor(`
    document.querySelector("#messages").scrollHeight -
      document.querySelector("#messages").scrollTop -
      document.querySelector("#messages").clientHeight < 1
  `);

  await evaluate(`(() => {
    const messages = document.querySelector("#messages");
    messages.scrollTop = 150;
    messages.dispatchEvent(new Event("scroll"));
  })()`);
  await waitFor(`document.querySelector("#messages").scrollTop === 150`);
  await selectConversation(server.sessionId);
  assert.equal(await evaluate(`document.querySelector("#messages").scrollTop`), 0);
  await selectConversation(secondSessionId);
  assert.equal(await evaluate(`document.querySelector("#messages").scrollTop`), 150);
});

test("attaches multiple inline questions with Enter and sends the draft with Cmd+Enter", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    historyText: "Earlier answer with a distinctive detail. Final response has the exact selected phrase."
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, mockSpeechRecognition);
  await command("Emulation.setDeviceMetricsOverride", {
    width: 1200, height: 900, deviceScaleFactor: 1, mobile: false
  }, sessionId);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector('#messages').textContent.includes('distinctive detail')`);

  const selectText = async (selector: string, text: string) => {
    assert.equal(await evaluate(`
      (() => {
        document.querySelector("#messages").dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true })
        );
        const root = document.querySelector(${JSON.stringify(selector)});
        const selectedText = ${JSON.stringify(text)};
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const selection = window.getSelection();
        if (!selection) return false;
        let node;
        while ((node = walker.nextNode())) {
          const start = node.textContent.indexOf(selectedText);
          if (start < 0) continue;
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, start + selectedText.length);
          selection.removeAllRanges();
          selection.addRange(range);
          return selection.toString() === selectedText;
        }
        return false;
      })()
    `), true, `Expected to select "${text}" in ${selector}`);
    assert.equal(await evaluate(`document.querySelector("#selection-actions").hidden`), true);
    await evaluate(`document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))`);
    await waitFor(`!document.querySelector('#selection-actions').hidden`);
  };
  const highlightedText = `(() => {
    const highlight = window.CSS.highlights?.get("copilot-web-source-selection");
    return highlight
      ? [...highlight].map((range) => range.toString()).join("")
      : window.getSelection().toString();
  })()`;

  await evaluate(`
    (() => {
      const input = document.querySelector("#prompt-input");
      input.value = "Keep this question";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })();
  `);
  await selectText(".message.user .message-body", "GoCD");
  await evaluate(`document.querySelector("#ask-selection").click()`);
  const questionInput = `document.querySelector("#selection-question-input")`;
  assert.equal(await evaluate(`document.activeElement === ${questionInput}`), true);
  assert.equal(await evaluate(`document.querySelector("#selection-list").children.length`), 0);
  assert.equal(await evaluate(`
    [...window.CSS.highlights.get("copilot-web-selection-question")][0].toString()
  `), "GoCD");
  const hint = `document.querySelector("#selection-question-hint")`;
  const hintVisibility = `getComputedStyle(${hint}).visibility`;
  const popupLayout = `(() => {
    const field = ${questionInput}.getBoundingClientRect();
    const add = document.querySelector("#add-selection-question").getBoundingClientRect();
    const popup = document.querySelector("#selection-question").getBoundingClientRect();
    return {
      controlsBelow: add.top >= field.bottom,
      insideViewport: popup.left >= 0 && popup.right <= innerWidth && popup.top >= 0 && popup.bottom <= innerHeight,
      height: popup.height
    };
  })()`;
  const compact = await evaluate(popupLayout) as { controlsBelow: boolean; height: number };
  assert.equal(compact.controlsBelow, false);
  assert.equal(await evaluate(`(() => {
    const root = document.documentElement;
    const theme = root.getAttribute("data-theme");
    const stylesMatch = ["light", "dark"].every((mode) => {
      root.dataset.theme = mode;
      return getComputedStyle(${hint}).backgroundColor === getComputedStyle(document.querySelector("#model-options")).backgroundColor &&
        getComputedStyle(document.querySelector("#add-selection-question")).backgroundColor ===
        getComputedStyle(document.querySelector("#send-prompt")).backgroundColor;
    });
    if (theme === null) root.removeAttribute("data-theme");
    else root.dataset.theme = theme;
    return stylesMatch;
  })()`), true);
  assert.equal(await evaluate(hintVisibility), "hidden");
  const arrow = await evaluate(`(() => {
    const bounds = document.querySelector("#add-selection-question").getBoundingClientRect();
    return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  })()`) as { x: number; y: number };
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...arrow }, sessionId);
  assert.equal(await evaluate(hintVisibility), "visible");
  assert.deepEqual(await evaluate(`[...${hint}.children].map((row) => [
    row.firstChild.textContent.trim(), row.querySelectorAll("kbd").length
  ])`), [["Add to draft", 1], ["Send now", 2]]);
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 }, sessionId);
  assert.equal(await evaluate(hintVisibility), "hidden");
  await command("Input.insertText", {
    text: "Can you explain this in a different way and include an example that walks through what happens next?"
  }, sessionId);
  await waitFor(`${popupLayout}.controlsBelow`);
  const expanded = await evaluate(popupLayout) as typeof compact & { insideViewport: boolean };
  assert.equal(expanded.insideViewport, true);
  assert.ok(expanded.height > compact.height);
  await evaluate(`${questionInput}.select()`);
  await command("Input.insertText", { text: "What is GoCD?" }, sessionId);
  await waitFor(`!${popupLayout}.controlsBelow`);
  assert.deepEqual(await evaluate(popupLayout), compact);
  await evaluate(`${questionInput}.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", bubbles: true, isComposing: true
  }))`);
  assert.equal(await evaluate(`document.querySelector("#selection-question").hidden`), false);
  await pressBrowserKey(command, sessionId, "Enter");
  assert.equal(
    await evaluate(`document.querySelector("#prompt-input").value`),
    "Keep this question"
  );
  assert.equal(await evaluate(`document.querySelector("#selection-list").children.length`), 1);
  assert.equal(await evaluate(`document.querySelector(".selection-card-question").textContent`), "What is GoCD?");
  assert.equal(await evaluate(`document.querySelector("#selection-question").hidden`), true);
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", bubbles: true, repeat: true
  }))`);
  assert.equal(
    await evaluate(`document.querySelector(".selection-card-label").textContent`),
    "Selection 1"
  );

  await selectText(
    ".message.assistant .message-body",
    "Final response has the exact selected phrase."
  );
  await evaluate(`document.querySelector("#ask-selection").click()`);
  const mic = `document.querySelector("#selection-question-mic")`;
  const recognition = `window.speechRecognitionTest.instances[0]`;
  await evaluate(`${mic}.click()`);
  assert.equal(await evaluate(`${mic}.dataset.state`), "recording");
  await evaluate(`
    ${recognition}.emit([{ transcript: "What makes this", isFinal: false }]);
    ${recognition}.stop = () => {};
  `);
  assert.equal(await evaluate(`${questionInput}.value`), "What makes this");
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "Keep this question");
  await pressBrowserKey(command, sessionId, "Enter");
  assert.equal(await evaluate(`${mic}.dataset.state`), "stopping");
  assert.equal(await evaluate(`document.querySelector("#selection-list").children.length`), 1);
  await evaluate(`
    ${recognition}.emit([{ transcript: "What makes this phrase exact?", isFinal: true }]);
    ${recognition}.onend({ type: "end" });
  `);
  await waitFor(`document.querySelector("#selection-list").children.length === 2`);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "Keep this question");
  assert.deepEqual(await evaluate(`
    [...document.querySelectorAll(".selection-card-label")].map((label) => label.textContent)
  `), ["Selection 1", "Selection 2"]);

  await evaluate(`document.querySelector('[aria-label="Jump to Selection 1 at its source"]').click()`);
  await waitFor(`
    ${highlightedText} === "GoCD" &&
    (Boolean(window.CSS.highlights?.get("copilot-web-source-selection")) ||
      document.querySelector(".message.user .message-body").classList.contains("selection-flash"))
  `);
  await waitFor(`
    (() => {
      const highlight = window.CSS.highlights?.get("copilot-web-source-selection");
      const selection = window.getSelection();
      const range = highlight
        ? [...highlight][0]
        : selection?.rangeCount
          ? selection.getRangeAt(0)
          : null;
      if (!range) return false;
      const rangeBounds = range.getBoundingClientRect();
      const viewport = document.querySelector("#messages").getBoundingClientRect();
      return rangeBounds.top >= viewport.top && rangeBounds.bottom <= viewport.bottom;
    })()
  `);
  assert.equal(
    await evaluate(`
      (() => {
        const custom = Boolean(window.CSS.highlights?.get("copilot-web-source-selection"));
        const element = document.querySelector(".message.user .message-text");
        const pseudo = custom
          ? "::highlight(copilot-web-source-selection)"
          : "::selection";
        return getComputedStyle(element, pseudo).backgroundColor;
      })()
    `),
    "rgb(245, 215, 126)"
  );
  await waitFor(`
    !window.CSS.highlights?.has("copilot-web-source-selection") &&
    window.getSelection().toString() === "" &&
    !document.querySelector(".message.user .message-body").classList.contains("selection-flash")
  `);

  await evaluate(`document.querySelector('[aria-label="Jump to Selection 2 at its source"]').click()`);
  await waitFor(`
    ${highlightedText} === "Final response has the exact selected phrase." &&
    (Boolean(window.CSS.highlights?.get("copilot-web-source-selection")) ||
      document.querySelector(".message.assistant .message-body").classList.contains("selection-flash"))
  `);
  await waitFor(`
    (() => {
      const highlight = window.CSS.highlights?.get("copilot-web-source-selection");
      const range = highlight
        ? [...highlight][0]
        : window.getSelection().getRangeAt(0);
      const rangeBounds = range.getBoundingClientRect();
      const viewport = document.querySelector("#messages").getBoundingClientRect();
      return rangeBounds.top >= viewport.top && rangeBounds.bottom <= viewport.bottom;
    })()
  `);
  await waitFor(`
    !window.CSS.highlights?.has("copilot-web-source-selection") &&
    window.getSelection().toString() === "" &&
    !document.querySelector(".message.assistant .message-body").classList.contains("selection-flash")
  `);

  assert.equal((await server.requests()).filter((request) => request.method === "session/prompt").length, 0);
  await selectText(".message.assistant .message-body", "distinctive detail");
  await evaluate(`document.querySelector("#ask-selection").click()`);
  await command("Input.insertText", { text: "Which detail?" }, sessionId);
  await command("Input.dispatchKeyEvent", {
    type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 4
  }, sessionId);
  await command("Input.dispatchKeyEvent", {
    type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 4
  }, sessionId);
  await waitFor(`document.querySelector("#messages").textContent.includes("Done.")`);
  const prompts = (await server.requests()).filter((request) => request.method === "session/prompt");
  assert.deepEqual(prompts.map((prompt) => prompt.text), [
    "Keep this question\n\nSelected passages from the conversation:\n" +
    "Selection 1:\nQuestion: What is GoCD?\n> GoCD\n\n" +
    "Selection 2:\nQuestion: What makes this phrase exact?\n> Final response has the exact selected phrase.\n\n" +
    "Selection 3:\nQuestion: Which detail?\n> distinctive detail"
  ]);
  assert.equal(await evaluate(`document.querySelector("#selection-list").children.length`), 0);
  const pairs = `document.querySelectorAll(".message.user .message-selection-pair")`;
  assert.deepEqual(await evaluate(`[...${pairs}].map((pair) => [...pair.children].map((child) => child.textContent))`), [
    ["What is GoCD?", "GoCD"],
    ["What makes this phrase exact?", "Final response has the exact selected phrase."],
    ["Which detail?", "distinctive detail"]
  ]);
  await evaluate(`${pairs}[1].click()`);
  await waitFor(`
    ${highlightedText} === "Final response has the exact selected phrase." &&
    (Boolean(window.CSS.highlights?.get("copilot-web-source-selection")) ||
      document.querySelector(".message.assistant .message-body").classList.contains("selection-flash"))
  `);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

const mockSpeechSynthesis = `
  window.speechSynthesisTest = {
    spoken: [],
    utterances: [],
    cancelCalls: 0,
    holdStart: false,
    listeners: [],
    voices: [
      { name: "Google US English", lang: "en-US", localService: false, default: false },
      { name: "Albert", lang: "en-US", localService: true, default: false },
      { name: "Eddy (English (US))", lang: "en-US", localService: true, default: false },
      { name: "Daniel", lang: "en-GB", localService: true, default: false },
      { name: "Samantha", lang: "en-US", localService: true, default: false },
      { name: "Google Deutsch", lang: "de-DE", localService: false, default: true },
      { name: "Anna", lang: "de_DE", localService: true, default: false }
    ]
  };
  window.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text;
      this.voice = null;
      this.lang = "";
    }
  };
  const speechSynthesisMock = {
    current: null,
    getVoices() {
      return window.speechSynthesisTest.voices;
    },
    speak(utterance) {
      const test = window.speechSynthesisTest;
      test.spoken.push({ text: utterance.text, voice: utterance.voice?.name, lang: utterance.lang });
      test.utterances.push(utterance);
      this.current = utterance;
      if (!test.holdStart) {
        utterance.onstart?.({ type: "start" });
      }
    },
    cancel() {
      window.speechSynthesisTest.cancelCalls += 1;
      const utterance = this.current;
      this.current = null;
      utterance?.onerror?.({ type: "error", error: "interrupted" });
    },
    addEventListener(type, listener) {
      if (type === "voiceschanged") {
        window.speechSynthesisTest.listeners.push(listener);
      }
    }
  };
  window.speechSynthesisTest.changeVoices = (voices) => {
    window.speechSynthesisTest.voices = voices;
    window.speechSynthesisTest.listeners.forEach((listener) => listener({ type: "voiceschanged" }));
  };
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: speechSynthesisMock });
`;

const mockGoogleSpeech = `
  window.googleSpeechTest = { requests: [], responses: [], sources: [] };
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (String(input) !== "/api/speech") {
      return originalFetch(input, init);
    }
    window.googleSpeechTest.requests.push(JSON.parse(init.body));
    const status = window.googleSpeechTest.responses.shift() ?? 200;
    return Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { status }));
  };
  window.AudioContext = class {
    constructor() {
      this.state = "running";
      this.destination = {};
    }
    decodeAudioData(bytes) {
      return Promise.resolve({ length: bytes.byteLength });
    }
    createBufferSource() {
      const source = {
        connect() {},
        start() {
          window.googleSpeechTest.sources.push(source);
        },
        stop() {}
      };
      return source;
    }
  };
`;

const defaultGermanTone = "Clear, natural, patient, friendly and conversational. Use standard German (Hochdeutsch) pronunciation, natural intonation, clear articulation and a moderate, learner-friendly pace. Read entirely in German.";

test("reads selected text through Google Cloud, follows the Cloud TTS checkbox in Voices, and falls back silently", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    googleCredentials: true,
    historyText: "Say Guten Morgen to greet someone in the morning."
  });
  const { evaluate, waitFor } = await startTestBrowser(
    t,
    server.baseUrl,
    `${mockSpeechSynthesis}\n${mockGoogleSpeech}`
  );
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector('#messages').textContent.includes('Guten Morgen')`);
  await evaluate(`
    (() => {
      document.querySelector("#messages").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const body = document.querySelector(".message.assistant .message-body");
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const start = node.textContent.indexOf("Guten Morgen");
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + "Guten Morgen".length);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
        document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        return;
      }
    })()
  `);
  await waitFor(`!document.querySelector("#selection-actions").hidden`);
  await waitFor(`document.querySelector("#speak-selection-de").dataset.provider === "google"`);
  assert.match(String(await evaluate(`document.querySelector("#speak-selection-de").title`)), /Google Cloud voice/);

  await evaluate(`document.querySelector("#speak-selection-de").click()`);
  await waitFor(`window.googleSpeechTest.sources.length === 1`);
  assert.deepEqual(await evaluate(`window.googleSpeechTest.requests`), [
    { text: "Guten Morgen", language: "de", voice: "Achird", style: defaultGermanTone }
  ]);
  assert.equal(await evaluate(`document.querySelector("#speak-selection-de").dataset.state`), "speaking");
  assert.equal(await evaluate(`window.speechSynthesisTest.spoken.length`), 0);
  await evaluate(`window.googleSpeechTest.sources[0].onended()`);
  await waitFor(`document.querySelector("#speak-selection-de").dataset.state === "idle"`);

  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#voices-open").click()`);
  await waitFor(`document.querySelector("#voices-dialog").open`);
  assert.equal(await evaluate(`document.querySelector("#voices-cloud-enabled").checked`), true);
  await evaluate(`document.querySelector("#voices-cloud-enabled").click()`);
  assert.equal(await evaluate(`document.querySelector("#voices-cloud-enabled").checked`), false);
  await evaluate(`document.querySelector("#voices-done").click()`);
  await waitFor(`!document.querySelector("#voices-dialog").open`);
  assert.equal(await evaluate(`document.querySelector("#speak-selection-de").dataset.provider`), "browser");
  assert.doesNotMatch(String(await evaluate(`document.querySelector("#speak-selection-de").title`)), /Google/);
  await evaluate(`document.querySelector("#speak-selection-de").click()`);
  await waitFor(`window.speechSynthesisTest.spoken.length === 1`);
  assert.equal(await evaluate(`window.googleSpeechTest.requests.length`), 1);

  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#voices-open").click()`);
  await waitFor(`document.querySelector("#voices-dialog").open`);
  await evaluate(`document.querySelector("#voices-cloud-enabled").click()`);
  assert.equal(await evaluate(`document.querySelector("#voices-cloud-enabled").checked`), true);
  await evaluate(`document.querySelector("#voices-done").click()`);
  await waitFor(`!document.querySelector("#voices-dialog").open`);
  await evaluate(`document.querySelector("#speak-selection-de").click()`);
  await waitFor(`window.googleSpeechTest.sources.length === 2`);
  await evaluate(`window.googleSpeechTest.sources[1].onended()`);
  await waitFor(`document.querySelector("#speak-selection-de").dataset.state === "idle"`);

  await evaluate(`window.googleSpeechTest.responses.push(502)`);
  await evaluate(`document.querySelector("#speak-selection-en").click()`);
  await waitFor(`window.speechSynthesisTest.spoken.length === 2`);
  assert.equal(await evaluate(`window.speechSynthesisTest.spoken[1].text`), "Guten Morgen");
  assert.equal(await evaluate(`document.querySelector("#selection-status").hidden`), true);
});

test("shows Cloud TTS as disabled with setup guidance in Voices when credentials are missing", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`document.querySelector("#voices-cloud-toggle")?.title.includes("COPILOT_WEB_GOOGLE_TTS_CREDENTIALS")`);
  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#voices-open").click()`);
  await waitFor(`document.querySelector("#voices-dialog").open`);
  assert.deepEqual(await evaluate(`(() => {
    const checkbox = document.querySelector("#voices-cloud-enabled");
    return [
      checkbox.disabled,
      checkbox.checked,
      document.querySelector("#voices-cloud-toggle").title,
      document.querySelector('input[name="voice-en"]').disabled,
      document.querySelector(".voice-sample").disabled,
      document.querySelector("#voices-open").disabled
    ];
  })()`), [
    true,
    false,
    "Cloud TTS is not set. Set COPILOT_WEB_GOOGLE_TTS_CREDENTIALS to a service account key file, then restart copilot-web.",
    true,
    true,
    false
  ]);
});

test("chooses Gemini voices and tone in Voices, then uses them for samples and reads", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    googleCredentials: true,
    historyText: "Say Guten Morgen to greet someone in the morning."
  });
  const { evaluate, waitFor } = await startTestBrowser(
    t,
    server.baseUrl,
    `${mockSpeechSynthesis}\n${mockGoogleSpeech}`
  );
  await waitFor(`document.querySelector("#voices-cloud-enabled")?.disabled === false`);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector('#messages').textContent.includes('Guten Morgen')`);

  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#voices-open").click()`);
  await waitFor(`document.querySelector("#voices-dialog").open`);
  assert.equal(await evaluate(`document.querySelectorAll('input[name="voice-en"]').length`), 30);
  assert.equal(await evaluate(`document.querySelector("#voices-cloud-enabled").checked`), true);
  assert.equal(await evaluate(`document.querySelector("#voices-panel-en").hidden`), false);
  assert.equal(await evaluate(`document.querySelector("#voices-panel-de").hidden`), true);

  await evaluate(`document.querySelector("#voices-tab-de").click()`);
  assert.equal(await evaluate(`document.querySelector("#voices-tab-de").getAttribute("aria-selected")`), "true");
  assert.equal(await evaluate(`document.querySelector("#voices-panel-de").hidden`), false);
  assert.equal(await evaluate(`document.querySelector("#voices-panel-en").hidden`), true);
  assert.equal(await evaluate(`document.querySelector('input[name="voice-de"]:checked').value`), "Achird");
  await evaluate(`
    const tone = document.querySelector('#voices-panel-de input[type="text"]');
    tone.value = "calm and warm";
    tone.dispatchEvent(new Event("input", { bubbles: true }));
  `);
  await evaluate(`document.querySelector("#voices-tab-en").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))`);
  assert.equal(await evaluate(`document.querySelector("#voices-tab-de").getAttribute("aria-selected")`), "true");
  await evaluate(`document.querySelector("#voices-tab-de").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }))`);
  assert.equal(await evaluate(`document.querySelector("#voices-tab-en").getAttribute("aria-selected")`), "true");

  await evaluate(`document.querySelector('input[name="voice-en"][value="Zephyr"]').click()`);
  await evaluate(`document.querySelector('button.voice-sample[data-language="en"][data-voice="Zephyr"]').click()`);
  await waitFor(`window.googleSpeechTest.sources.length === 1`);
  assert.deepEqual(await evaluate(`window.googleSpeechTest.requests`), [{
    text: "Here is how I will read your selected text aloud.",
    language: "en",
    voice: "Zephyr",
    style: "Clear, natural, friendly and conversational. Use neutral English pronunciation, natural intonation, clear articulation and a comfortable speaking pace. Read entirely in English."
  }]);
  assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem("copilot-web-cloud-voices"))`), {
    en: { voice: "Zephyr" },
    de: { style: "calm and warm" }
  });

  await evaluate(`document.querySelector("#voices-done").click()`);
  await waitFor(`!document.querySelector("#voices-dialog").open`);
  await evaluate(`
    (() => {
      document.querySelector("#messages").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const body = document.querySelector(".message.assistant .message-body");
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const start = node.textContent.indexOf("Guten Morgen");
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + "Guten Morgen".length);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
        document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        return;
      }
    })()
  `);
  await waitFor(`!document.querySelector("#selection-actions").hidden`);
  await waitFor(`document.querySelector("#speak-selection-de").dataset.provider === "google"`);
  await evaluate(`document.querySelector("#speak-selection-de").click()`);
  await waitFor(`window.googleSpeechTest.requests.length === 2`);
  assert.deepEqual(await evaluate(`window.googleSpeechTest.requests[1]`), {
    text: "Guten Morgen",
    language: "de",
    voice: "Achird",
    style: "calm and warm"
  });

  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#voices-open").click()`);
  await waitFor(`document.querySelector("#voices-dialog").open`);
  await evaluate(`document.querySelector("#voices-reset").click()`);
  assert.equal(await evaluate(`document.querySelector('input[name="voice-en"]:checked').value`), "Sulafat");
  assert.deepEqual(await evaluate(`(() => {
    const tone = document.querySelector('#voices-panel-de input[type="text"]');
    return { value: tone.value, fits: tone.value.length <= tone.maxLength };
  })()`), { value: defaultGermanTone, fits: true });
  assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem("copilot-web-cloud-voices"))`), {});
});

test("shows a failed Voices sample under its voice row in the danger color", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { googleCredentials: true });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, mockGoogleSpeech);
  await waitFor(`document.querySelector("#voices-cloud-enabled")?.disabled === false`);
  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#voices-open").click()`);
  await waitFor(`document.querySelector("#voices-dialog").open`);
  await evaluate(`window.googleSpeechTest.responses.push(502)`);
  await evaluate(`document.querySelector('button.voice-sample[data-language="en"][data-voice="Zephyr"]').click()`);
  await waitFor(`document.querySelector('button.voice-sample[data-voice="Zephyr"]')?.closest(".voice-row")?.querySelector(".voice-feedback")?.classList.contains("is-error") === true`);
  assert.deepEqual(await evaluate(`(() => {
    const row = document.querySelector('button.voice-sample[data-voice="Zephyr"]').closest(".voice-row");
    const feedback = row.querySelector(".voice-feedback");
    const probe = document.createElement("span");
    probe.style.color = "var(--danger)";
    document.body.append(probe);
    const danger = getComputedStyle(probe).color;
    probe.remove();
    return [
      feedback.textContent,
      getComputedStyle(feedback).color === danger,
      document.querySelector("#voices-status").textContent,
      document.querySelectorAll(".voice-feedback.is-error").length
    ];
  })()`), ["The sample could not be played. Check the server log for details.", true, "", 1]);
});

test("reads selected text aloud in English or German with matching local voices", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    historyText: "Say Guten Morgen to greet someone in the morning."
  });
  const { evaluate, waitFor } = await startTestBrowser(
    t,
    server.baseUrl,
    `${mockSpeechSynthesis}\n${mockSpeechRecognition}`
  );
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector('#messages').textContent.includes('Guten Morgen')`);

  assert.equal(await evaluate(`
    (() => {
      document.querySelector("#messages").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const body = document.querySelector(".message.assistant .message-body");
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const start = node.textContent.indexOf("Guten Morgen");
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + "Guten Morgen".length);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
        document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        return window.getSelection().toString();
      }
      return null;
    })()
  `), "Guten Morgen");
  await waitFor(`!document.querySelector("#selection-actions").hidden`);

  const controlState = `(() => Object.fromEntries(
    [...document.querySelectorAll(".speak-selection")].map((button) => [
      button.dataset.speechLanguage,
      {
        state: button.dataset.state,
        pressed: button.getAttribute("aria-pressed"),
        label: button.getAttribute("aria-label"),
        title: button.title
      }
    ])
  ))()`;
  type SpeakControl = { state: string; pressed: string; label: string; title: string };
  const controls = async () => await evaluate(controlState) as Record<"en" | "de", SpeakControl>;
  assert.deepEqual(await controls(), {
    en: {
      state: "idle",
      pressed: "false",
      label: "Read selected text aloud in English",
      title: "Read selected text aloud in English (Samantha, en-US)"
    },
    de: {
      state: "idle",
      pressed: "false",
      label: "Read selected text aloud in German",
      title: "Read selected text aloud in German (Anna, de-DE)"
    }
  });

  await evaluate(`document.querySelector("#speak-selection-de").click()`);
  assert.deepEqual(await evaluate(`window.speechSynthesisTest.spoken`), [
    { text: "Guten Morgen", voice: "Anna", lang: "de-DE" }
  ]);
  assert.deepEqual((await controls()).de, {
    state: "speaking",
    pressed: "true",
    label: "Stop reading aloud in German",
    title: "Stop reading aloud in German"
  });
  assert.equal(await evaluate(`window.getSelection().toString()`), "Guten Morgen");
  assert.equal(await evaluate(`document.querySelector("#selection-actions").hidden`), false);

  await evaluate(`document.querySelector("#speak-selection-en").click()`);
  assert.deepEqual(await evaluate(`window.speechSynthesisTest.spoken[1]`), {
    text: "Guten Morgen",
    voice: "Samantha",
    lang: "en-US"
  });
  await evaluate(`window.speechSynthesisTest.utterances[0].onend?.({ type: "end" })`);
  assert.deepEqual(
    Object.values(await controls()).map((control) => control.state),
    ["speaking", "idle"]
  );

  const cancelsBeforeStop = await evaluate(`window.speechSynthesisTest.cancelCalls`) as number;
  await evaluate(`document.querySelector("#speak-selection-en").click()`);
  assert.equal((await controls()).en.state, "idle");
  assert.ok(await evaluate(`window.speechSynthesisTest.cancelCalls`) as number > cancelsBeforeStop);
  assert.equal(await evaluate(`window.speechSynthesisTest.spoken.length`), 2);

  await evaluate(`document.querySelector("#speak-selection-en").click()`);
  await evaluate(`window.speechSynthesisTest.utterances[2].onend?.({ type: "end" })`);
  assert.equal((await controls()).en.state, "idle");

  await evaluate(`document.querySelector("#speak-selection-en").click()`);
  assert.equal((await controls()).en.state, "speaking");
  await evaluate(`document.querySelector("#voice-input").click()`);
  await waitFor(`document.querySelector("#voice-input").getAttribute("aria-pressed") === "true"`);
  assert.equal((await controls()).en.state, "idle");
  await evaluate(`document.querySelector("#speak-selection-de").click()`);
  assert.equal(await evaluate(`window.speechSynthesisTest.spoken.length`), 4);
  await waitFor(`document.querySelector("#voice-input").getAttribute("aria-pressed") === "false"`);
  await evaluate(`document.querySelector("#speak-selection-de").click()`);
  assert.deepEqual(await evaluate(`window.speechSynthesisTest.spoken[4]`), {
    text: "Guten Morgen",
    voice: "Anna",
    lang: "de-DE"
  });
  await evaluate(`window.speechSynthesisTest.utterances[4].onend?.({ type: "end" })`);

  await evaluate(`window.speechSynthesisTest.changeVoices(
    window.speechSynthesisTest.voices.filter((voice) => voice.name !== "Anna")
  )`);
  assert.equal((await controls()).de.state, "unavailable");
  await evaluate(`document.querySelector("#speak-selection-de").click()`);
  assert.equal(await evaluate(`window.speechSynthesisTest.spoken.length`), 5);
  assert.equal(
    await evaluate(`document.querySelector("#selection-status").textContent`),
    "No local German voice is available. Install a German system voice and try again."
  );

  await evaluate(`window.speechSynthesisTest.holdStart = true`);
  await evaluate(`document.querySelector("#speak-selection-en").click()`);
  assert.equal((await controls()).en.state, "starting");
  assert.equal(await evaluate(`getComputedStyle(document.querySelector("#speak-selection-en")).opacity`), "1");
  await evaluate(`window.speechSynthesisTest.utterances.at(-1).onstart?.({ type: "start" })`);
  assert.equal((await controls()).en.state, "speaking");
  await evaluate(`window.speechSynthesisTest.utterances.at(-1).onend?.({ type: "end" })`);
  assert.equal((await controls()).en.state, "idle");
});

test("shows selection actions after triple-clicking a whole message paragraph", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    historyText: "Only one paragraph lives in this answer."
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await command("Emulation.setDeviceMetricsOverride", {
    width: 1200, height: 900, deviceScaleFactor: 1, mobile: false
  }, sessionId);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector('#messages').textContent.includes('Only one paragraph')`);

  const { x, y } = await evaluate(`
    (() => {
      const walker = document.createTreeWalker(
        document.querySelector(".message.assistant .message-body"),
        NodeFilter.SHOW_TEXT
      );
      let node;
      while ((node = walker.nextNode())) {
        const start = node.textContent.indexOf("paragraph");
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + 4);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
      return null;
    })()
  `) as { x: number; y: number };
  for (const clickCount of [1, 2, 3]) {
    await command("Input.dispatchMouseEvent", {
      type: "mousePressed", x, y, button: "left", buttons: 1, clickCount
    }, sessionId);
    await command("Input.dispatchMouseEvent", {
      type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount
    }, sessionId);
  }
  // The selection can briefly include the actions popover's labels, so the paragraph text is what must be selected.
  await waitFor(`window.getSelection().toString().includes("Only one paragraph lives in this answer.")`);
  await waitFor(`!document.querySelector("#selection-actions").hidden`);

  await evaluate(`
    document.querySelector("#ask-selection").click();
    document.querySelector("#selection-question").requestSubmit();
  `);
  assert.equal(
    await evaluate(`document.querySelector(".selection-card-label").textContent`),
    "Selection 1"
  );
  await evaluate(`document.querySelector('[aria-label="Jump to Selection 1 at its source"]').click()`);
  await waitFor(`(() => {
    const highlight = window.CSS.highlights?.get("copilot-web-source-selection");
    const text = highlight
      ? [...highlight].map((range) => range.toString()).join("")
      : window.getSelection().toString();
    return text.trim() === "Only one paragraph lives in this answer.";
  })()`);

  await evaluate(`
    (() => {
      document.querySelector("#messages").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const userText = document.createTreeWalker(
        document.querySelector(".message.user .message-body"),
        NodeFilter.SHOW_TEXT
      ).nextNode();
      const assistantText = document.createTreeWalker(
        document.querySelector(".message.assistant .message-body"),
        NodeFilter.SHOW_TEXT
      ).nextNode();
      const range = document.createRange();
      range.setStart(userText, 0);
      range.setEnd(assistantText, 4);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    })()
  `);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await evaluate(`document.querySelector("#selection-actions").hidden`), true);
});

test("keeps multi-block selections, Ask Copilot, and highlights through re-renders", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    promptDelayMs: 700,
    historyText: "Intro paragraph text.\n\n- First list item\n- Second list item"
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Second list item")`);

  const compact = (value: string) => value.replace(/\s+/g, "");
  const highlightedText = `(() => {
    const highlight = window.CSS.highlights?.get("copilot-web-source-selection");
    return highlight
      ? [...highlight].map((range) => range.toString()).join("")
      : window.getSelection().toString();
  })()`;
  const selectAcrossBlocks = `
    (() => {
      const body = document.querySelector(".message.assistant .message-body");
      const paragraph = [...body.querySelectorAll("p")]
        .find((element) => element.textContent.includes("paragraph text."));
      const item = [...body.querySelectorAll("li")]
        .find((element) => element.textContent.includes("Second list item"));
      const startNode = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT).nextNode();
      const endNode = document.createTreeWalker(item, NodeFilter.SHOW_TEXT).nextNode();
      document.querySelector("#messages").dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true })
      );
      const range = document.createRange();
      range.setStart(startNode, startNode.textContent.indexOf("paragraph"));
      range.setEnd(endNode, endNode.textContent.indexOf("Second") + "Second".length);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      return selection.toString();
    })()
  `;

  const selectedText = String(await evaluate(selectAcrossBlocks)).trim();
  assert.equal(compact(selectedText), "paragraphtext.FirstlistitemSecond");
  assert.match(selectedText, /\n/);
  await waitFor(`!document.querySelector("#selection-actions").hidden`);
  await evaluate(`
    document.querySelector("#ask-selection").click();
    document.querySelector("#selection-question").requestSubmit();
    document.querySelector('[aria-label="Jump to Selection 1 at its source"]').click();
  `);
  await waitFor(`${highlightedText}.replace(/\\s+/g, "") === "paragraphtext.FirstlistitemSecond"`);
  assert.equal(await evaluate(`document.querySelector("#selection-status").hidden`), true);

  assert.equal((await server.post("messages", { text: "highlight survives rendering" })).status, 200);
  await waitFor(`document.querySelector("#messages").textContent.includes("Done.")`);
  assert.equal(
    compact(String(await evaluate(highlightedText))),
    "paragraphtext.FirstlistitemSecond"
  );
  await waitFor(`
    !window.CSS.highlights?.has("copilot-web-source-selection") &&
    !document.querySelector(".message-body.selection-flash")
  `);

  await evaluate(selectAcrossBlocks);
  await waitFor(`!document.querySelector("#selection-actions").hidden`);
  const responsePosted = server.post("messages", { text: "selection survives streaming" });
  await waitFor(`document.querySelector("#messages").textContent.match(/Done\\./g)?.length === 2`);
  assert.equal((await responsePosted).status, 200);
  assert.equal(await evaluate(`document.querySelector("#selection-actions").hidden`), false);
  assert.equal(
    compact(String(await evaluate(`window.getSelection().toString()`))),
    "paragraphtext.FirstlistitemSecond"
  );
  await evaluate(`
    document.querySelector("#ask-selection").click();
    document.querySelector("#selection-question").requestSubmit();
  `);
  assert.deepEqual(await evaluate(`
    [...document.querySelectorAll(".selection-card-label")].map((label) => label.textContent)
  `), ["Selection 1", "Selection 2"]);
});

test("diff selections can be asked about, reopen their passage with a highlight, and survive a refresh", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), {
    "src/a.txt": "one\ntwo\nthree\nfour\n"
  });
  const file = path.join(repo, "src", "a.txt");
  await writeFile(file, "one\nTWO\nthree\nfour\nfive\n");
  const { command, sessionId, evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);
  await command("Emulation.setDeviceMetricsOverride", {
    width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false
  }, sessionId);
  // The panel's width is clamped to the viewport when the page loads, so reload once the wide viewport is set.
  await reload();

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]")).some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await waitFor(`document.querySelector("#changes-list").textContent.includes("Choose a repository")`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelectorAll("#changes-list [role=option]").length === 1`);
  await evaluate(`document.querySelector('[data-key="unstaged:src/a.txt"]').click()`);
  await waitFor(`document.querySelectorAll("#changes-diff-body .diff-line").length === 6`);

  // Select from the added "TWO" line through the added "five" line, starting and ending inside their code.
  await evaluate(`(() => {
    const code = (text) => [...document.querySelectorAll("#changes-diff-body .diff-code")]
      .find((cell) => cell.textContent === text).firstChild;
    const range = document.createRange();
    range.setStart(code("TWO"), 0);
    range.setEnd(code("five"), 4);
    document.querySelector("#changes-diff-body").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  })()`);
  await waitFor(`!document.querySelector("#changes-selection-actions").hidden`);
  await evaluate(`document.querySelector("#changes-ask-selection").click()`);
  await command("Input.insertText", { text: "Why did these lines change?" }, sessionId);

  const draftRange = `[...(window.CSS.highlights.get("copilot-web-selection-question") ?? [])][0]`;
  const popup = `document.querySelector("#selection-question")`;
  const sourceNotice = `document.querySelector("#selection-question-source-status")`;
  const relocated = "intro\none\nTWO\nthree\nfour\nfive\n";
  await evaluate(`window.originalDiffAnchor = ${draftRange}.startContainer`);
  await writeFile(file, relocated);
  await evaluate(`document.querySelector("#changes-refresh").click()`);
  await waitFor(`!window.originalDiffAnchor.isConnected &&
    ${draftRange}?.startContainer?.isConnected && ${draftRange}?.startContainer?.textContent === "TWO" &&
    ${draftRange}?.endContainer?.textContent === "five"`);
  assert.equal(await evaluate(`${popup}.hidden || !${sourceNotice}.hidden`), false);

  await writeFile(file, "intro\none\nREPLACED\nthree\nfour\nfive\nsix\n");
  await evaluate(`document.querySelector("#changes-refresh").click()`);
  await waitFor(`document.querySelector("#changes-diff-body").textContent.includes("REPLACED") &&
    !${sourceNotice}.hidden`);
  assert.equal(await evaluate(`${draftRange} === undefined`), true);
  assert.equal(await evaluate(`document.querySelector("#selection-question-input").value`), "Why did these lines change?");

  await writeFile(file, relocated);
  await evaluate(`document.querySelector("#changes-refresh").click()`);
  await waitFor(`${sourceNotice}.hidden && ${draftRange}?.startContainer?.textContent === "TWO"`);
  await pressBrowserKey(command, sessionId, "Enter");
  await waitFor(`document.querySelectorAll(".selection-card").length === 1`);
  assert.equal(await evaluate(`document.querySelector(".selection-card-question").textContent`), "Why did these lines change?");
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".selection-card-text")].map((text) => text.textContent)`), [
    "TWO\nthree\nfour\nfive"
  ]);
  assert.equal(await evaluate(`document.querySelector("#changes-selection-actions").hidden`), true);

  // The composer card brings the passage back into the diff, which is highlighted just as conversation text is.
  const highlightedText = `JSON.stringify([...(window.CSS.highlights?.get("copilot-web-diff-selection") ?? [])]
    .map((range) => range.toString()))`;
  const passage = JSON.stringify(["TWO", "three", "four", "five"]);
  await evaluate(`document.querySelector("#changes-diff-close").click()`);
  await waitFor(`document.querySelector("#changes-diff").hidden === true`);
  await evaluate(`document.querySelector('[aria-label="Jump to Selection 1 at its source"]').click()`);
  await waitFor(`document.querySelector("#changes-diff-title")?.textContent === "src/a.txt" &&
    Boolean(window.CSS.highlights?.get("copilot-web-diff-selection"))`);
  assert.equal(await evaluate(highlightedText), passage);
  assert.equal(await evaluate(`document.querySelector("#selection-status").hidden`), true);
  await waitFor(`!window.CSS.highlights.has("copilot-web-diff-selection")`);

  // The card travels with the message, and the sent selection opens the same passage after a refresh.
  await evaluate(`document.querySelector("#composer").requestSubmit()`);
  await server.waitForPrompt(workingDirectoryNotePrompt(repo,
    "Selected passages from the conversation:\nSelection 1:\nQuestion: Why did these lines change?\n> TWO\n> three\n> four\n> five"
  ));
  await waitFor(`document.querySelector("#messages").textContent.includes("Done.")`);
  const pair = `document.querySelector(".message.user .message-selection-pair")`;
  const hasExtraBubble = `Boolean(${pair}.closest(".message")
    .querySelector(".message-body")?.getClientRects().length)`;
  await waitFor(`Boolean(${pair})`);
  assert.equal(await evaluate(hasExtraBubble), false);
  await evaluate(`document.querySelector("#changes-diff-close").click()`);
  await waitFor(`document.querySelector("#changes-diff").hidden === true`);
  await evaluate(`${pair}.click()`);
  await waitFor(`Boolean(window.CSS.highlights?.get("copilot-web-diff-selection"))`);
  assert.equal(await evaluate(highlightedText), passage);
  await waitFor(`!window.CSS.highlights.has("copilot-web-diff-selection")`);

  await reload();
  await waitFor(`document.querySelector("#messages")?.getAttribute("aria-busy") === "false" &&
    ${pair}?.querySelector(".selection-card-question").textContent === "Why did these lines change?" &&
    document.querySelector("#changes-badge")?.textContent === "1"`);
  assert.equal(await evaluate(hasExtraBubble), false);
  await evaluate(`${pair}.click()`);
  await waitFor(`Boolean(window.CSS.highlights?.get("copilot-web-diff-selection"))`);
  assert.equal(await evaluate(highlightedText), passage);

  // A closed panel opens again for the passage.
  await waitFor(`!window.CSS.highlights.has("copilot-web-diff-selection")`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`document.querySelector("#changes-panel").hidden === true`);
  await evaluate(`${pair}.click()`);
  await waitFor(`!document.querySelector("#changes-panel").hidden &&
    Boolean(window.CSS.highlights?.get("copilot-web-diff-selection"))`);
  assert.equal(await evaluate(highlightedText), passage);

  // Without the CSS Highlight API, the browser's own selection marks the passage instead.
  await waitFor(`!window.CSS.highlights.has("copilot-web-diff-selection")`);
  await evaluate(`window.Highlight = undefined`);
  await evaluate(`${pair}.click()`);
  await waitFor(`document.querySelector("#changes-diff-body").classList.contains("selection-flash")`);
  assert.equal(await evaluate(`window.getSelection().toString().includes("TWO") &&
    window.getSelection().toString().includes("five")`), true);
  await waitFor(`!document.querySelector("#changes-diff-body").classList.contains("selection-flash") &&
    window.getSelection().isCollapsed`);

  // Once the file is back to unchanged, the sent passage cannot be shown and the user is told why.
  testGit(repo, "checkout", "--", "src/a.txt");
  await evaluate(`document.querySelector("#changes-diff-close")?.click()`);
  await evaluate(`${pair}.click()`);
  await waitFor(`document.querySelector("#selection-status").textContent.includes("no uncommitted changes")`);
  assert.equal(await evaluate(`document.querySelector("#changes-diff").hidden`), true);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("restores each question from its own prompt when another draft has the same text", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const displayText = "Explain this.";
  const withSelection = (question: string, text: string) =>
    `${displayText}\n\nSelected passages from the conversation:\nSelection 1:\nQuestion: ${question}\n> ${text}`;
  const oldPrompt = withSelection("Old question?", "old passage");
  const newPrompt = withSelection("New question?", "new passage");
  const events = [
    nativeTranscriptEvent("user.message", "original", "Read both passages.", 0),
    nativeTranscriptEvent("assistant.message", "passages", "The old passage and the new passage.", 1),
    nativeTranscriptEvent("user.message", "old-question", oldPrompt, 2),
    nativeTranscriptEvent("assistant.message", "old-answer", "An earlier answer.", 3),
    nativeTranscriptEvent("user.message", "plain", displayText, 4),
    nativeTranscriptEvent("assistant.message", "plain-answer", "Another answer.", 5),
    nativeTranscriptEvent("user.message", "new-question", newPrompt, 6)
  ];
  const server = await startTestServer(t, { existingSession: true, nativeMessages: true, nativeHistory: { events } });
  const stored = {
    [server.sessionId]: [{
      promptText: newPrompt,
      displayText,
      messageId: "new-question",
      selections: [{
        id: "selection-1", number: 1, text: "new passage", question: "New question?",
        sessionId: server.sessionId, sourceMessageId: "passages", messageIndex: 1,
        startPath: [], endPath: [], startOffset: 0, endOffset: 0
      }],
      createdAt: Date.now()
    }]
  };
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    localStorage.setItem("copilot-web-selection-messages", ${JSON.stringify(JSON.stringify(stored))});
  `);
  const session = `document.querySelector('[data-session-id="${server.sessionId}"]')`;
  await waitFor(`Boolean(${session})`);
  await evaluate(`${session}.click()`);
  const users = `document.querySelectorAll("#messages .message.user")`;
  await waitFor(`${users}.length === 4 && document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  assert.deepEqual(await evaluate(`[...${users}].slice(1).map((message) => [
    message.querySelector(".message-body").textContent,
    ...[...message.querySelectorAll(".message-selection-pair > span")].map((span) => span.textContent)
  ])`), [
    [displayText, "Old question?", "old passage"],
    [displayText],
    [displayText, "New question?", "new passage"]
  ]);
});

test("sends a selected passage without adding text to a blank prompt", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const source = "A passage to follow up on.";
  const promptIdle = `document.querySelector("#send-prompt")?.title === "Send prompt"`;
  await waitFor(`document.querySelector("#model-select")?.disabled === false &&
    document.querySelector("#send-prompt")?.disabled === false`);
  await evaluate(`
    document.querySelector("#prompt-input").value = ${JSON.stringify(source)};
    document.querySelector("#prompt-input").dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`${promptIdle} && document.querySelector("#messages").textContent.includes("Done.")`);
  await selectMessageBody(evaluate, ".message.user .message-body");
  await waitFor(`!document.querySelector("#selection-actions").hidden`);
  await evaluate(`
    document.querySelector("#ask-selection").click();
    document.querySelector("#selection-question").requestSubmit();
  `);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "");
  await evaluate(`document.querySelector("#send-prompt").click()`);
  const latest = `document.querySelectorAll(".message.user")[1]`;
  const selectionOnly = `${latest}?.querySelector(".message-selection-summary")?.textContent === "1 selection" &&
    ${latest}.querySelector(".message-body")?.textContent === ""`;
  await waitFor(`${promptIdle} && document.querySelector("#messages").textContent.match(/Done\\./g)?.length === 2`);
  const prompts = (await server.requests()).filter((request) => request.method === "session/prompt");
  assert.equal(prompts.at(-1)?.text, `Selected passages from the conversation:\nSelection 1:\n> ${source}`);
  assert.equal(await evaluate(selectionOnly), true);

  await evaluate(`window.beforeSelectionOnlyReload = true`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeSelectionOnlyReload && ${selectionOnly}`);
});

test("restores sent selection chips and source links after a page refresh", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`
    Boolean(document.querySelector("#send-prompt")) &&
    !document.querySelector("#send-prompt").disabled
  `);
  await waitFor(`
    document.querySelector("#model-select")?.disabled === false &&
    !document.querySelector("#send-prompt").disabled
  `);

  await evaluate(`
    (() => {
      const input = document.querySelector("#prompt-input");
      input.value = "The original source marker is here.";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#composer").requestSubmit();
    })();
  `);
  await waitFor(`document.querySelector("#messages").textContent.includes("Done.")`);
  assert.equal(
    await evaluate(`typeof window.localStorage.getItem("copilot-web-active-session")`),
    "string"
  );

  const askSelectionWasHidden = await evaluate(`
    (() => {
      const messages = document.querySelector("#messages");
      messages.scrollTop = 0;
      messages.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const root = document.querySelector(".message.user .message-body");
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const selection = window.getSelection();
      let node;
      while ((node = walker.nextNode())) {
        const start = node.textContent.indexOf("source marker");
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + "source marker".length);
        selection.removeAllRanges();
        selection.addRange(range);
        break;
      }
      const askSelectionWasHidden = document.querySelector("#selection-actions").hidden;
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      return askSelectionWasHidden;
    })();
  `);
  assert.equal(askSelectionWasHidden, true);
  await waitFor(`!document.querySelector("#selection-actions").hidden`);
  await evaluate(`
    document.querySelector("#ask-selection").click();
    document.querySelector("#selection-question").requestSubmit();
  `);
  assert.equal(await evaluate(`document.querySelector("#selection-list").children.length`), 1);

  await evaluate(`
    (() => {
      const input = document.querySelector("#prompt-input");
      input.value = "Explain this selected passage.";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#composer").requestSubmit();
    })();
  `);
  await waitFor(`document.querySelector("#messages").textContent.match(/Done\\./g)?.length === 2`);
  assert.equal(
    await evaluate(`Boolean(window.localStorage.getItem("copilot-web-selection-messages"))`),
    true
  );
  const activeSessionId = await evaluate(
    `window.localStorage.getItem("copilot-web-active-session")`
  );
  assert.equal(typeof activeSessionId, "string");
  const savedSession = await server.session(String(activeSessionId));
  assert.ok(isRecord(savedSession) && Array.isArray(savedSession.messages));
  assert.equal(savedSession.messages.length, 2);

  await evaluate(`window.beforeSelectionReload = true`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`
    !window.beforeSelectionReload &&
    (() => {
      const messages = document.querySelector("#messages");
      if (!messages || messages.getAttribute("aria-busy") !== "false") return false;
      const users = messages.querySelectorAll(".message.user");
      const latest = users[users.length - 1];
      return latest?.querySelector(".message-selection-summary")?.textContent === "1 selection" &&
        latest.querySelector(".message-body")?.textContent === "Explain this selected passage.";
    })()
  `);

  await evaluate(`document.querySelector(".message-selection-summary").click()`);
  await waitFor(`
    (window.CSS.highlights?.get("copilot-web-source-selection")
      ? [...window.CSS.highlights.get("copilot-web-source-selection")].map((range) => range.toString()).join("")
      : window.getSelection().toString()) === "source marker"
  `);

  await evaluate(`
    (() => {
      window.beforeStaleSelectionReload = true;
      const key = "copilot-web-selection-messages";
      const stored = JSON.parse(window.localStorage.getItem(key));
      const [activeSessionId] = Object.keys(stored);
      const entry = stored[activeSessionId][0];
      const original = entry.selections[0];
      entry.selections = [
        { ...original, messageIndex: original.messageIndex + 3, sourceOrdinal: undefined },
        {
          ...original,
          id: "selection-2",
          number: 2,
          text: "text that no longer exists",
          startPath: [],
          endPath: [],
          startOffset: 0,
          endOffset: 0
        }
      ];
      stored["ghost-session"] = [{ ...entry, createdAt: 0 }];
      window.localStorage.setItem(key, JSON.stringify(stored));
    })();
  `);
  await command("Page.reload", {}, sessionId);
  await waitFor(`
    !window.beforeStaleSelectionReload &&
    (() => {
      const messages = document.querySelector("#messages");
      const users = messages?.querySelectorAll(".message.user");
      const latest = users?.[users.length - 1];
      return messages?.getAttribute("aria-busy") === "false" &&
        users?.length === 2 &&
        latest?.querySelector(".message-body")?.textContent ===
          "Explain this selected passage.";
    })()
  `);
  const restoredSelectionState = await evaluate(`(() => {
    const stored = JSON.parse(localStorage.getItem("copilot-web-selection-messages") ?? "{}");
    const sessionId = localStorage.getItem("copilot-web-active-session");
    const users = document.querySelectorAll("#messages .message.user");
    const latest = users[users.length - 1];
    return {
      summary: latest?.querySelector(".message-selection-summary")?.textContent,
      text: latest?.querySelector(".message-body")?.textContent,
      users: [...users].map((message) => ({
        key: message.dataset.messageKey,
        summary: message.querySelector(".message-selection-summary")?.textContent,
        text: message.querySelector(".message-body")?.textContent
      })),
      entries: stored[sessionId]
    };
  })()`);
  assert.ok(isRecord(restoredSelectionState));
  assert.equal(restoredSelectionState.summary, "2 selections", JSON.stringify(restoredSelectionState));
  await waitFor(`
    !Object.hasOwn(
      JSON.parse(window.localStorage.getItem("copilot-web-selection-messages")),
      "ghost-session"
    )
  `);
  await evaluate(`document.querySelector(".message-selection-summary").click()`);
  await evaluate(`document.querySelector('[aria-label="Jump to Selection 1 at its source"]').click()`);
  await waitFor(`
    (window.CSS.highlights?.get("copilot-web-source-selection")
      ? [...window.CSS.highlights.get("copilot-web-source-selection")].map((range) => range.toString()).join("")
      : window.getSelection().toString()) === "source marker"
  `);
  assert.equal(await evaluate(`document.querySelector("#selection-status").hidden`), true);
  await evaluate(`document.querySelector(".message-selection-summary").click()`);
  await evaluate(`document.querySelector('[aria-label="Jump to Selection 2 at its source"]').click()`);
  await waitFor(`
    !document.querySelector("#selection-status").hidden &&
    document.querySelector("#selection-status").textContent ===
      "The selected text is no longer available in this conversation." &&
    document.querySelector("#selection-status").getBoundingClientRect().height > 0
  `);

  await evaluate(`
    window.beforeLegacySelectionReload = true;
    window.localStorage.removeItem("copilot-web-selection-messages");
  `);
  await command("Page.reload", {}, sessionId);
  await waitFor(`
    !window.beforeLegacySelectionReload &&
    (() => {
      const messages = document.querySelector("#messages");
      const users = messages?.querySelectorAll(".message.user");
      const latest = users?.[users.length - 1];
      return messages?.getAttribute("aria-busy") === "false" &&
        latest?.querySelector(".message-selection-summary")?.textContent === "1 selection" &&
        latest.querySelector(".message-body")?.textContent === "Explain this selected passage.";
    })()
  `);
  await evaluate(`document.querySelector(".message-selection-summary").click()`);
  await waitFor(`
    (window.CSS.highlights?.get("copilot-web-source-selection")
      ? [...window.CSS.highlights.get("copilot-web-source-selection")].map((range) => range.toString()).join("")
      : window.getSelection().toString()) === "source marker"
  `);
});

test("previews pending image attachments before sending", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`window.localStorage.getItem("copilot-web-active-session") === "${server.sessionId}" &&
    document.querySelector("#attach-files").disabled === false`);

  const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=";
  await evaluate(`
    const files = new DataTransfer();
    const image = Uint8Array.from(atob("${imageData}"), (character) => character.charCodeAt(0));
    files.items.add(new File([image], "preview.png", { type: "image/png" }));
    const fileInput = document.querySelector("#file-input");
    fileInput.files = files.files;
    fileInput.dispatchEvent(new Event("change"));
  `);
  await waitFor(`document.querySelector("#attachment-list").textContent.includes("preview.png")`);
  assert.equal(await evaluate(`
    (() => {
      const button = document.querySelector("#attachment-list .attachment-chip-image-preview");
      return button?.type === "button" &&
        button.getAttribute("aria-label") === "Preview preview.png";
    })()
  `), true);

  await evaluate(`document.querySelector("#attachment-list .attachment-chip-image-preview").click()`);
  await waitFor(`document.querySelector("#image-preview-dialog").open`);
  assert.equal(await evaluate(`document.querySelector("#image-preview-image").alt`), "preview.png");
  assert.equal(
    await evaluate(`document.querySelector("#image-preview-image").getAttribute("src")`),
    `data:image/png;base64,${imageData}`
  );

  await evaluate(`document.querySelector("#image-preview-dialog").close()`);
  await waitFor(`!document.querySelector("#image-preview-dialog").open &&
    !document.querySelector("#image-preview-image").hasAttribute("src")`);
  await evaluate(`document.querySelector("#attachment-list .attachment-remove").click()`);
  await waitFor(`document.querySelector("#attachment-list").children.length === 0`);
});

test("keeps a sent image attachment visible after a page refresh", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { nativeMessages: true, nativeHistory: {} });
  const { evaluate, waitFor, reload } = await startTestBrowser(t, server.baseUrl);
  const sessionButton = `button.session-item[data-session-id="${server.sessionId}"]`;
  await waitFor(`Boolean(document.querySelector('${sessionButton}'))`);
  await evaluate(`document.querySelector('${sessionButton}').click()`);
  await waitFor(`document.querySelector("#attach-files").disabled === false`);
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=";
  await evaluate(`
    const files = new DataTransfer();
    const bytes = Uint8Array.from(atob("${data}"), (character) => character.charCodeAt(0));
    files.items.add(new File([bytes], "diagram.png", { type: "image/png" }));
    const input = document.querySelector("#file-input");
    input.files = files.files;
    input.dispatchEvent(new Event("change"));
  `);
  await waitFor(`!document.querySelector("#send-prompt").disabled`);
  await evaluate(`document.querySelector("#send-prompt").click()`);
  const imageIsVisible = `(() => {
    const image = document.querySelector(".message.user img[alt='diagram.png']");
    return image?.getAttribute("src") === "data:image/png;base64,${data}" && image.naturalWidth > 0;
  })()`;
  await waitFor(`(${imageIsVisible}) && document.querySelector("#cancel-prompt").disabled`);
  await reload();
  await waitFor(imageIsVisible);
});

test("accepts arbitrary files from the picker and drag-and-drop", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`window.localStorage.getItem("copilot-web-active-session") === "${server.sessionId}" &&
    document.querySelector("#attach-files").disabled === false`);
  assert.equal(
    await evaluate(`document.querySelector("#file-input").hasAttribute("accept")`),
    false
  );

  await evaluate(`
    const files = new DataTransfer();
    files.items.add(new File(["picker content"], "notes.txt", { type: "text/plain" }));
    const fileInput = document.querySelector("#file-input");
    fileInput.files = files.files;
    fileInput.dispatchEvent(new Event("change"));
  `);
  await waitFor(`document.querySelector("#attachment-list").textContent.includes("notes.txt")`);
  assert.equal(
    await evaluate(`document.querySelector("#attachment-list .attachment-chip-preview").textContent`),
    "FILE"
  );
  await evaluate(`document.querySelector("#attachment-list .attachment-remove").click()`);
  await waitFor(`document.querySelector("#attachment-list").children.length === 0`);

  await evaluate(`
    (() => {
      const files = new DataTransfer();
      files.items.add(new File(["drop content"], "document.odt", {
        type: "application/vnd.oasis.opendocument.text"
      }));
      const composer = document.querySelector("#composer");
      composer.dispatchEvent(new DragEvent("dragenter", {
        bubbles: true, cancelable: true, dataTransfer: files
      }));
      composer.dispatchEvent(new DragEvent("dragover", {
        bubbles: true, cancelable: true, dataTransfer: files
      }));
      composer.dispatchEvent(new DragEvent("drop", {
        bubbles: true, cancelable: true, dataTransfer: files
      }));
    })();
  `);
  await waitFor(`document.querySelector("#attachment-list").textContent.includes("document.odt")`);
  assert.equal(await evaluate(`document.querySelector("#drop-hint").hidden`), true);
  await evaluate(`
    const input = document.querySelector("#prompt-input");
    input.value = "Review this file";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#send-prompt").click();
  `);
  await server.waitForPrompt("Review this file");
  await waitFor(`document.querySelector("#messages").textContent.includes("Done.")`);
  assert.equal(
    await evaluate(`document.querySelector("#messages .message-attachment-file")?.textContent`),
    "File: document.odt"
  );

  const prompt = (await server.requests()).find((request) => request.method === "session/prompt");
  assert.ok(prompt && Array.isArray(prompt.prompt));
  const fileBlock = prompt.prompt[1];
  assert.ok(isRecord(fileBlock) && isRecord(fileBlock.resource));
  assert.equal(fileBlock.type, "resource");
  assert.equal(fileBlock.resource.mimeType, "application/vnd.oasis.opendocument.text");
  assert.equal(
    Buffer.from(String(fileBlock.resource.blob), "base64").toString(),
    "drop content"
  );
});

test("selects Gemini Neon and applies its reasoning options despite a Max default", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  assert.equal((await server.post("config", { configId: "reasoning_effort", value: "max" })).status, 200);
  assert.equal((await server.post("messages", { text: "An existing conversation" })).status, 200);
  await server.copilotSettings({ model: "gpt-6-luna", contextTier: "long_context", effortLevel: "max" });

  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const model = `document.querySelector("#model-select")`;
  const reasoning = `document.querySelector("#reasoning-select")`;
  const ready = `${model}?.disabled === false && ${reasoning}?.disabled === false`;
  const choose = (select: string, value: string) => evaluate(`
    (() => {
      const select = ${select};
      select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event("change"));
    })()
  `);
  const selectNeon = async () => {
    await waitFor(`${ready} && ${model}.value === "gpt-6-luna" && ${reasoning}.value === "max"`);
    await choose(model, "gemini-4-neon");
    await waitFor(`${ready} && ${model}.value === "gemini-4-neon"`);
    assert.deepEqual(
      await evaluate(`[...${reasoning}.options].map((option) => option.value)`),
      ["low", "medium", "high", "xhigh"]
    );
    assert.equal(await evaluate(`${reasoning}.value`), "medium");
    await choose(reasoning, "high");
    await waitFor(`${ready} && ${reasoning}.value === "high"`);
    assert.match(String(await evaluate(`document.querySelector("#model-options-summary").textContent`)), / · high$/i);
  };
  const send = async (text: string) => {
    await evaluate(`
      document.querySelector("#prompt-input").value = ${JSON.stringify(text)};
      document.querySelector("#composer").requestSubmit();
    `);
    await waitFor(`${ready} && document.querySelector("#messages").textContent.includes("Done.")`);
  };

  await selectNeon();
  await send("First message with Neon");
  const newId = await evaluate(`document.querySelector(".session-item.active").dataset.sessionId`);
  assert.ok(typeof newId === "string" && newId !== server.sessionId);
  const newSession = await server.session(newId);
  assert.ok(isRecord(newSession));
  assert.equal(newSession.model, "gemini-4-neon");
  assert.equal(newSession.context, "long_context");
  assert.equal(newSession.reasoningEffort, "high");

  await evaluate(`document.querySelector('[data-session-id="${server.sessionId}"]').click()`);
  await selectNeon();
  await send("Existing conversation with Neon");
  const existing = await server.session(server.sessionId);
  assert.ok(isRecord(existing));
  assert.deepEqual(existing.messages, ["An existing conversation", "Existing conversation with Neon"]);
  assert.equal(existing.model, "gemini-4-neon");
  assert.equal(existing.context, "default");
  assert.equal(existing.reasoningEffort, "high");
});

test("preserves the draft and attachments when an empty conversation changes model and context", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true, context: "long_context" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const activeId = `window.localStorage.getItem("copilot-web-active-session")`;
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await waitFor(`document.querySelector('#model-select').disabled === false`);
  await evaluate(`
    (() => {
      const context = document.querySelector('#context-select');
      context.value = "long_context";
      context.dispatchEvent(new Event("change"));
    })();
  `);
  await waitFor(`document.querySelector('#model-select').disabled === false`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`${activeId} === "${server.sessionId}" && document.querySelector('#model-select').disabled === false`);
  const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=";
  await evaluate(`
    const input = document.querySelector("#prompt-input");
    input.value = "keep this draft";
    input.dispatchEvent(new Event("input"));
    const files = new DataTransfer();
    const image = Uint8Array.from(atob("${imageData}"), (character) => character.charCodeAt(0));
    files.items.add(new File([image], "draft.png", { type: "image/png" }));
    const fileInput = document.querySelector("#file-input");
    fileInput.files = files.files;
    fileInput.dispatchEvent(new Event("change"));
  `);
  await waitFor(`document.querySelector('#attachment-list').textContent.includes('draft.png')`);
  await evaluate(`
    const model = document.querySelector("#model-select");
    model.value = "claude-opus-5.5";
    model.dispatchEvent(new Event("change"));
  `);
  await waitFor(`${activeId} !== "${server.sessionId}" && document.querySelector('#model-select').disabled === false`);
  const opusId = await evaluate(activeId);
  assert.equal(typeof opusId, "string");
  assert.equal(await evaluate(`document.querySelector('#prompt-input').value`), "keep this draft");
  assert.equal(await evaluate(`document.querySelector('#attachment-list').textContent.includes('draft.png')`), true);
  assert.equal(await evaluate(`document.querySelector('#model-select').value`), "claude-opus-5.5");
  assert.equal(await evaluate(`document.querySelector('#reasoning-select').value`), "low");
  await evaluate(`
    (() => {
      const context = document.querySelector('#context-select');
      context.value = "default";
      context.dispatchEvent(new Event("change"));
    })();
  `);
  await waitFor(`${activeId} !== "${opusId}" && document.querySelector('#model-select').disabled === false`);
  const defaultId = await evaluate(activeId);
  await evaluate(`
    (() => {
      const context = document.querySelector('#context-select');
      context.value = "long_context";
      context.dispatchEvent(new Event("change"));
    })();
  `);
  await waitFor(`${activeId} !== "${defaultId}" && document.querySelector('#model-select').disabled === false`);
  const longId = await evaluate(activeId);
  assert.equal(typeof longId, "string");
  assert.equal(await evaluate(`document.querySelectorAll('button.session-item').length`), 1);
  assert.equal(await evaluate(`document.querySelector('#prompt-input').value`), "keep this draft");
  assert.equal(await evaluate(`document.querySelector('#attachment-list').textContent.includes('draft.png')`), true);
  await evaluate(`document.querySelector('#send-prompt').click()`);
  await waitFor(`document.querySelector('#messages').textContent.includes('Done.') &&
    document.querySelector('#model-select').disabled === false`);
  const saved = await server.session(String(longId));
  assert.ok(isRecord(saved));
  assert.deepEqual(saved.messages, ["keep this draft"]);
  assert.equal(saved.model, "claude-opus-5.5");
  assert.equal(saved.context, "long_context");
  assert.equal(saved.reasoningEffort, "low");
  const prompt = (await server.requests()).find((request) => request.method === "session/prompt");
  assert.ok(prompt && Array.isArray(prompt.prompt) && isRecord(prompt.prompt[1]));
  assert.equal(prompt.prompt[1].type, "image");
  assert.equal(prompt.prompt[1].data, imageData);
  assert.equal(await evaluate(`document.querySelector('#usage-context').textContent`), "100 / 968,000 tokens");
});

test("disables MCP recovery across conversations and restores it when background work finishes", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true, promptDelayMs: 3_000 });
  const idleSessionId = await server.createSession();
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${idleSessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${idleSessionId}"]'
  ).click()`);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
  await evaluate(`
    (() => {
      const input = document.querySelector('#prompt-input');
      input.value = 'mcp-failure';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#composer').dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })
      );
    })()
  `);
  await waitFor(`document.querySelector('#reconnect-tools').disabled`);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
  assert.equal(await evaluate(
    `document.querySelectorAll('#messages button:not(.message-copy)').length`
  ), 0);

  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
  await evaluate(`
    (() => {
      const input = document.querySelector('#prompt-input');
      input.value = 'working in another conversation';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#composer').dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })
      );
    })()
  `);
  await server.waitForPrompt("working in another conversation");
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${idleSessionId}"]'
  ).click()`);
  await waitFor(`
    document.querySelector('button.session-item.active')?.dataset.sessionId === "${idleSessionId}" &&
    document.querySelector('#reconnect-tools').disabled
  `);
  await evaluate(`
    (() => {
      const button = document.querySelector('#reconnect-tools');
      button.disabled = false;
      button.click();
      button.disabled = true;
    })()
  `);
  assert.equal(await evaluate(
    `document.querySelectorAll('#messages button:not(.message-copy)').length`
  ), 0);
  assert.equal(await evaluate(`document.querySelector('#messages').textContent.includes('/mcp reload')`), false);
  assert.equal((await server.requests()).some((request) => request.text === "/mcp reload"), false);
  await waitFor(`
    !document.querySelector('#reconnect-tools').disabled
  `);

  const externalPrompt = server.post("messages", { text: "prompt from another tab" });
  await waitFor(`
    document.querySelector('#reconnect-tools').disabled
  `);
  await evaluate("window.beforeBusyRefresh = true");
  await command("Page.reload", {}, sessionId);
  await waitFor(`
    window.beforeBusyRefresh !== true &&
    document.querySelector('button.session-item.active')?.dataset.sessionId === "${idleSessionId}" &&
    document.querySelector(
      'button.session-item[data-session-id="${server.sessionId}"] .session-status'
    )?.textContent.includes('Working') &&
    document.querySelector('#reconnect-tools')?.disabled === true
  `);
  assert.equal((await externalPrompt).status, 200);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
});

test("reconnect tools on a new conversation creates it in the picked repository and keeps the draft", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { nativeMessages: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "reconnect-app"), { "a.txt": "a\n" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector("#new-chat").click()`);
  await waitFor(`!document.querySelector("#prompt-input").disabled`);

  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "reconnect-app"`);

  await evaluate(`
    (() => {
      const input = document.querySelector("#prompt-input");
      input.value = "unsent draft";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()
  `);
  await waitFor(`!document.querySelector("#reconnect-tools").disabled`);
  await evaluate(`document.querySelector("#reconnect-tools").click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("/mcp reload")`);
  await waitFor(`!document.querySelector("#reconnect-tools").disabled`);

  const requests = await server.requests();
  assert.equal(requests.filter((request) => (
    request.method === "session/prompt" && request.text === "/mcp reload"
  )).length, 1);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "unsent draft");
  const activeId = await evaluate(`document.querySelector("button.session-item.active")?.dataset.sessionId ?? null`);
  assert.ok(typeof activeId === "string" && activeId !== server.sessionId);
  assert.equal((await listedSessions(server)).find((session) => session.sessionId === activeId)?.cwd, repo);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("reconnect tools on a new conversation is enabled again when creating the conversation fails", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { nativeMessages: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "removed-app"), { "a.txt": "a\n" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector("#new-chat").click()`);
  await waitFor(`!document.querySelector("#prompt-input").disabled`);

  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`document.querySelector("#changes-repository-menu").hidden === false`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "removed-app"`);
  // The agent list of the picked folder is read before the folder is removed.
  const readBy = Date.now() + 5_000;
  while (!(await server.requests()).some((request) => request.method === "session/new" && request.cwd === repo) &&
    Date.now() < readBy) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // The picked repository is gone, so the server refuses to create the conversation in it.
  await rm(repo, { recursive: true, force: true });

  await waitFor(`!document.querySelector("#reconnect-tools").disabled`);
  await evaluate(`document.querySelector("#reconnect-tools").click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("outside the allowed roots")`);
  await waitFor(`!document.querySelector("#reconnect-tools").disabled`);
  assert.equal((await listedSessions(server)).some((session) => session.cwd === repo), false);
  assert.equal((await server.requests()).some((request) => request.text === "/mcp reload"), false);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("keeps MCP recovery disabled when local cleanup overlaps a newer remote prompt", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true, promptDelayMs: 1_500 });
  const idleSessionId = await server.createSession();
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, trackPromptEvents);
  await waitFor(`Boolean(window.testEventSource)`);
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${idleSessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${idleSessionId}"]'
  ).click()`);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
  await evaluate(`
    (() => {
      const input = document.querySelector('#prompt-input');
      input.value = 'mcp-failure';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#composer').dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })
      );
    })()
  `);
  await waitFor(`document.querySelector('#reconnect-tools').disabled`);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
  assert.equal(await evaluate(
    `document.querySelectorAll('#messages button:not(.message-copy)').length`
  ), 0);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
  await evaluate(holdSessionListResponse);
  await evaluate(`
    (() => {
      const input = document.querySelector('#prompt-input');
      input.value = 'local prompt awaiting cleanup';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#composer').dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })
      );
    })()
  `);
  await waitFor(`Boolean(window.heldSessionList)`);
  assert.equal(await evaluate(`window.heldSessionList.sessions.find((session) => (
    session.sessionId === "${server.sessionId}"
  )).busy`), false);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${idleSessionId}"]'
  ).click()`);

  const remotePrompt = server.post("messages", { text: "newer remote prompt" });
  await waitFor(`window.promptEvents.filter((event) => (
    event.type === 'session-prompt-started' && event.sessionId === "${server.sessionId}"
  )).length === 2`);
  await evaluate(`window.releaseSessionList()`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`document.querySelector('#cancel-prompt').disabled`);
  assert.equal(await evaluate(`document.querySelector('#reconnect-tools').disabled`), true);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${idleSessionId}"]'
  ).click()`);
  assert.equal(await evaluate(`document.querySelector('#reconnect-tools').disabled`), true);
  assert.equal(await evaluate(
    `document.querySelectorAll('#messages button:not(.message-copy)').length`
  ), 0);
  assert.equal((await remotePrompt).status, 200);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
});

test("merges delayed session snapshots without overriding newer prompt events", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true, promptDelayMs: 1_500 });
  const idleSessionId = await server.createSession();
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, trackPromptEvents);
  await waitFor(`Boolean(window.testEventSource)`);
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${idleSessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${idleSessionId}"]'
  ).click()`);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
  await evaluate(`
    (() => {
      const input = document.querySelector('#prompt-input');
      input.value = 'mcp-failure';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#composer').dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })
      );
    })()
  `);
  await waitFor(`document.querySelector('#reconnect-tools').disabled`);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
  assert.equal(await evaluate(
    `document.querySelectorAll('#messages button:not(.message-copy)').length`
  ), 0);
  await evaluate(`window.markerSessionId = "${server.sessionId}"`);

  for (const busySnapshot of [true, false]) {
    const marker = busySnapshot ? "Completed snapshot applied" : "Started snapshot applied";
    let remotePrompt: Promise<Response> | undefined;
    if (busySnapshot) {
      remotePrompt = server.post("messages", { text: "complete before snapshot arrives" });
      await waitFor(`document.querySelector('#reconnect-tools').disabled`);
    }
    await evaluate(holdSessionListResponse);
    await evaluate(`
      window.snapshotMarker = ${JSON.stringify(marker)};
      window.testEventSource.dispatchEvent(new MessageEvent('session-activity', {
        data: JSON.stringify({
          sessionId: 'session-refresh-probe',
          lastActivityAt: new Date().toISOString()
        })
      }));
    `);
    await waitFor(`Boolean(window.heldSessionList)`);
    assert.equal(await evaluate(`window.heldSessionList.sessions.find((session) => (
      session.sessionId === "${server.sessionId}"
    )).busy`), busySnapshot);

    if (busySnapshot) {
      assert.equal((await remotePrompt)?.status, 200);
      await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
    } else {
      remotePrompt = server.post("messages", { text: "start after snapshot was captured" });
      await waitFor(`document.querySelector('#reconnect-tools').disabled`);
    }
    await evaluate(`window.releaseSessionList()`);
    await waitFor(`document.querySelector(
      'button.session-item[data-session-id="${server.sessionId}"] .session-title'
    )?.textContent === ${JSON.stringify(marker)}`);
    assert.equal(await evaluate(`document.querySelector('#reconnect-tools').disabled`), !busySnapshot);
    if (!busySnapshot) {
      assert.equal((await remotePrompt)?.status, 200);
      await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
    }
  }
});

test("keeps tools recovery available for successful refusals and after page refresh", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);

  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector('#messages').textContent.includes('GoCD tools are unavailable.')`);
  assert.equal(await evaluate(
    `document.querySelectorAll('#messages button:not(.message-copy)').length`
  ), 0);
  assert.equal(await evaluate(`document.querySelector('#reconnect-tools')?.disabled`), false);
  await evaluate(`
    const input = document.querySelector('#prompt-input');
    input.value = 'keep my draft';
    input.dispatchEvent(new Event('input'));
    document.querySelector('#reconnect-tools').click();
  `);
  await waitFor(`document.querySelector('#reconnect-tools').disabled`);
  await waitFor(`document.querySelector('#messages').textContent.includes('MCP configuration reloaded')`);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
  assert.equal(await evaluate(`document.querySelector('#prompt-input').value`), "keep my draft");
  assert.equal(await server.starts(), "1");
  assert.equal(
    (await server.requests()).filter((request) => request.text === "/mcp reload").length,
    1
  );

  await evaluate("window.beforeRefresh = true");
  await command("Page.reload", {}, sessionId);
  await waitFor(`
    window.beforeRefresh !== true &&
    document.querySelector('#messages')?.textContent.includes('GoCD tools are unavailable.') &&
    document.querySelector('#reconnect-tools')?.disabled === false
  `);
  await evaluate(`document.querySelector('#reconnect-tools').click()`);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
  assert.equal(
    (await server.requests()).filter((request) => request.text === "/mcp reload").length,
    2
  );
  assert.equal(await server.starts(), "1");

  assert.equal((await server.post("messages", { text: "crash" })).status, 500);
  await evaluate(`document.querySelector('#reconnect-tools').click()`);
  await waitFor(`!document.querySelector('#reconnect-tools').disabled`);
  assert.equal(
    await evaluate(`document.querySelector('#messages').textContent.match(/GoCD tools are unavailable\\./g)?.length`),
    1
  );
  assert.equal(await server.starts(), "2");
  await evaluate("window.beforeCrashRefresh = true");
  await command("Page.reload", {}, sessionId);
  await waitFor(`
    window.beforeCrashRefresh !== true &&
    document.querySelector('#messages')?.textContent.includes('GoCD tools are unavailable.') &&
    document.querySelector('#reconnect-tools')?.disabled === false
  `);
  assert.equal(
    await evaluate(`document.querySelector('#messages').textContent.match(/GoCD tools are unavailable\\./g)?.length`),
    1
  );

  await evaluate(`
    (() => {
      const nativeFetch = window.fetch.bind(window);
      window.originalFetchForPromptTest = nativeFetch;
      window.fetch = (resource, init) => {
        const url = typeof resource === "string" ? resource : resource.url;
        if (url.includes("/api/sessions/session-1/messages")) {
          return Promise.resolve(new Response(
            JSON.stringify({ error: "Conversation is already processing a prompt" }),
            { status: 409, headers: { "Content-Type": "application/json" } }
          ));
        }
        return nativeFetch(resource, init);
      };
      const input = document.querySelector("#prompt-input");
      input.value = "ordinary prompt";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#composer").dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
    })();
  `);
  await waitFor(
    `document.querySelector('#messages')?.textContent.includes('Conversation is already processing a prompt')`
  );
  assert.equal(await evaluate(
    `document.querySelectorAll('#messages button:not(.message-copy)').length`
  ), 0);

  await evaluate(`window.fetch = window.originalFetchForPromptTest`);
  for (const [prompt, expectedDetail] of [
    ["tool-failure", "ENOENT: no such file or directory, open mcp.json"],
    ["shell-failure", "Test assertion failed in mcp.test.ts"],
    ["file-request-failure", "ENOENT: no such file or directory, open mcp.json"]
  ]) {
    await evaluate(`
      (() => {
        const input = document.querySelector("#prompt-input");
        input.value = ${JSON.stringify(prompt)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector("#composer").dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true })
        );
      })();
    `);
    await waitFor(`
      document.querySelector('#messages')?.textContent.includes(${JSON.stringify(prompt)}) &&
      document.querySelector('#messages')?.textContent.includes(${JSON.stringify(expectedDetail)}) &&
      document.querySelector('#cancel-prompt')?.disabled
    `);
    assert.equal(await evaluate(
      `document.querySelectorAll('#messages button:not(.message-copy)').length`
    ), 0);
  }

  const reloadCountBeforeFailures = (await server.requests())
    .filter((request) => request.text === "/mcp reload").length;
  for (const prompt of [
    "mcp-failure",
    "mcp-colon-failure",
    "mcp-request-tool-failure",
    "mcp-multiline-failure",
    "mcp-request-failure",
    "mcp-colon-request-failure",
    "mcp-failed-request",
    "mcp-multiline-request-failure"
  ]) {
    await evaluate(`
      (() => {
        const input = document.querySelector("#prompt-input");
        input.value = ${JSON.stringify(prompt)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector("#composer").dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true })
        );
      })();
    `);
    await waitFor(`
      document.querySelector('#messages')?.textContent.includes(${JSON.stringify(prompt)}) &&
      document.querySelector('#cancel-prompt')?.disabled &&
      !document.querySelector('#reconnect-tools').disabled
    `);
    assert.equal(await evaluate(
      `document.querySelectorAll('#messages button:not(.message-copy)').length`
    ), 0);
  }
  assert.equal(
    (await server.requests()).filter((request) => request.text === "/mcp reload").length,
    reloadCountBeforeFailures
  );
});
});

function composerHelpers(command: Awaited<ReturnType<typeof startTestBrowser>>["command"], sessionId: string) {
  const type = async (text: string) => {
    for (const character of text) {
      await command("Input.insertText", { text: character }, sessionId);
    }
  };
  const press = async (key: string, modifiers = 0, code = key) => {
    const keyCodes: Record<string, number> = { Enter: 13, Tab: 9, Backspace: 8, z: 90 };
    const base = { key, code, modifiers, windowsVirtualKeyCode: keyCodes[key] ?? 0 };
    await command("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base }, sessionId);
    await command("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sessionId);
  };
  return { type, press, shift: 8, meta: process.platform === "darwin" ? 4 : 2 };
}

describe("browser UI flows 6", { concurrency: 4 }, () => {
for (const originalActivity of ["2026-10-01T10:00:00.000Z", null]) {
  test(`keeps conversation times and ordering unchanged when selecting and restoring history${
    originalActivity ? "" : " without a known timestamp"
  }`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const events = nativeHistoryEvents();
    const server = await startTestServer(t, {
      existingSession: true,
      nativeMessages: true,
      nativeHistory: { events },
      ...(originalActivity ? { sessionActivity: { "session-1": originalActivity } } : {}),
      loadResumeNotifications: true
    });
    if (originalActivity === null) {
      await writeFile(path.join(server.projectsDirectory, "native-history.json"), JSON.stringify({
        "session-0": [], "session-1": events
      }));
    }
    const createdResponse = await fetch(`${server.baseUrl}/api/sessions`, {
      method: "POST", headers: server.headers, body: "{}"
    });
    assert.equal(createdResponse.status, 201);
    const created: unknown = await createdResponse.json();
    assert.ok(isRecord(created) && isRecord(created.session));
    const newerId = String(created.session.sessionId);
    const initialOrder = originalActivity === null
      ? [newerId, "session-0", "session-1"]
      : [newerId, "session-1"];
    const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
    await waitFor(`document.querySelectorAll(".session-item").length === ${initialOrder.length}`);
    const order = `[...document.querySelectorAll(".session-item")].map((item) => item.dataset.sessionId)`;
    const oldTime = `document.querySelector('[data-session-id="session-1"] .session-meta')?.textContent`;
    const historyReady = `document.querySelector("#messages")?.textContent.includes("Native historical reply") &&
      document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
      !document.querySelector("#usage-context-metric").hidden &&
      document.querySelector("#session-usage-value").textContent === "1 cr"`;
    assert.deepEqual(await evaluate(order), initialOrder);
    const originalLabel = await evaluate(oldTime);
    if (originalActivity === null) {
      assert.equal(originalLabel, "No activity time");
    } else {
      assert.notEqual(originalLabel, "just now");
    }
    await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
    await waitFor(historyReady);
    assert.equal(await evaluate(oldTime), originalLabel);
    assert.deepEqual(await evaluate(order), initialOrder);
    assert.equal(await evaluate(`document.querySelector("#composer-hint").hidden`), true);
    const listing = await fetch(`${server.baseUrl}/api/sessions`, { headers: server.headers });
    assert.equal(listing.status, 200);
    const body: unknown = await listing.json();
    assert.ok(isRecord(body) && Array.isArray(body.sessions));
    const listed = body.sessions.filter(isRecord).find((session) => session.sessionId === "session-1");
    assert.ok(listed && typeof listed.updatedAt === "string");
    assert.equal(listed.lastActivityAt, originalActivity);
    const persistedActivity = await server.metadata("session-activity.json");
    assert.ok(isRecord(persistedActivity));
    assert.equal(persistedActivity["session-1"], originalActivity);
    await evaluate(`window.beforeRefresh = true`);
    await command("Page.reload", {}, sessionId);
    await waitFor(`!window.beforeRefresh && ${historyReady}`);
    assert.equal(await evaluate(oldTime), originalLabel);
    assert.deepEqual(await evaluate(order), initialOrder);
    await evaluate(`
      document.querySelector("#prompt-input").value = "A genuine new activity";
      document.querySelector("#composer").requestSubmit();
    `);
    await waitFor(`document.querySelector(".session-item")?.dataset.sessionId === "session-1" &&
      document.querySelector('[data-session-id="session-1"] .session-meta')?.textContent === "just now" &&
      document.querySelector("#messages")?.textContent.includes("Done.")`);
    await server.waitForPrompt("A genuine new activity");
  });
}
});

test("keeps historical usage replay read-only while accepting genuine new usage", async (t) => {
  const originalActivity = "2026-10-01T10:00:00.000Z";
  const history: JsonObject[] = [
    ...nativeHistoryEvents(),
    { type: "assistant.usage", id: "old-usage", timestamp: originalActivity,
      data: { copilotUsage: { totalNanoAiu: 2_000_000_000 } } },
    { type: "session.usage_checkpoint", id: "old-checkpoint", timestamp: originalActivity,
      data: { totalNanoAiu: 9_000_000_000 } },
    { type: "session.session_limits_changed", id: "old-limit", timestamp: originalActivity,
      data: { sessionLimits: { maxAiCredits: 100 } } }
  ];
  const server = await startTestServer(t, {
    existingSession: true, nativeMessages: true, nativeReplay: true,
    sessionActivity: { "session-1": originalActivity },
    nativeHistory: { events: history }, aicUsageEvents: 1
  });
  const stream = openEventStream(server.baseUrl, server.headers);
  t.after(() => stream.close());
  const deadline = Date.now() + 5_000;
  while (!stream.events.some((event) => event.event === "ready")) {
    assert.ok(Date.now() < deadline, "Event stream was not ready");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const response = await server.post("load", { historyPaging: true });
  assert.equal(response.status, 200);
  const loaded: unknown = await response.json();
  assert.ok(isRecord(loaded) && isRecord(loaded.session));
  assert.equal(loaded.session.lastActivityAt, originalActivity);
  assert.equal(loaded.usage, null);
  assert.equal(stream.events.some((event) => event.event === "session-activity"), false);
  assert.equal(stream.events.some((event) => {
    const data = event.data;
    return event.event === "session-event" && isRecord(data) &&
      history.some((old) => old.type === data.type);
  }), false);
  const listingResponse = await fetch(`${server.baseUrl}/api/sessions`, { headers: server.headers });
  const listing: unknown = await listingResponse.json();
  assert.ok(isRecord(listing) && Array.isArray(listing.sessions));
  assert.equal(listing.sessions.find((session) => isRecord(session) &&
    session.sessionId === server.sessionId)?.lastActivityAt, originalActivity);
  assert.equal((await server.post("messages", { text: "Genuine new activity" })).status, 200);
  const liveResponse = await server.post("load", { historyPaging: true });
  assert.equal(liveResponse.status, 200);
  const liveSnapshot: unknown = await liveResponse.json();
  assert.ok(isRecord(liveSnapshot) && isRecord(liveSnapshot.usage) && isRecord(liveSnapshot.session));
  assert.equal(liveSnapshot.usage.aicNano, 1_000_000_000);
  assert.notEqual(liveSnapshot.session.lastActivityAt, originalActivity);
  const switched = await server.post("load", { historyPaging: true, context: "long_context" });
  assert.equal(switched.status, 200);
  const afterReplay: unknown = await switched.json();
  assert.ok(isRecord(afterReplay) && isRecord(afterReplay.session));
  assert.equal(afterReplay.session.lastActivityAt, liveSnapshot.session.lastActivityAt);
  assert.deepEqual(afterReplay.usage, { aicNano: 1_000_000_000, aicLimit: null });
  assert.equal((await server.requests()).filter((request) => request.method === "session/prompt").length, 1);
});

describe("browser UI flows 7", { concurrency: 4 }, () => {
test("preserves newer activity when a delayed history response arrives", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events: nativeHistoryEvents() },
    sessionActivity: { "session-1": "2026-10-01T10:00:00.000Z" },
    promptDelayMs: 1_500
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      const response = await nativeFetch(resource, init);
      if (resource.endsWith("/load") && init?.method === "POST") {
        const body = await response.text();
        window.historyResponseHeld = true;
        await new Promise((resolve) => { window.releaseHistory = resolve; });
        return new Response(body, { status: response.status, headers: response.headers });
      }
      return response;
    };
  `);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`window.historyResponseHeld === true`);
  const remote = server.post("messages", { text: "New activity after the history snapshot" });
  await server.waitForPrompt("New activity after the history snapshot");
  await waitFor(`document.querySelector('[data-session-id="session-1"] .session-meta').textContent === "just now"`);
  await evaluate(`window.releaseHistory()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  const label = await evaluate(`document.querySelector('[data-session-id="session-1"] .session-meta').textContent`);
  assert.equal((await remote).status, 200);
  assert.equal(label, "just now");
});

test("respects opening a new conversation while pending-send recovery waits for the session list", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true,
    nativeMessages: true,
    nativeHistory: {},
    promptDelayMs: 2_500
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      if (resource.endsWith("/messages") && init?.method === "POST" &&
          sessionStorage.getItem("hold-recovery-list")) {
        window.recoveryPosted = true;
      }
      const response = await nativeFetch(resource, init);
      if (resource === "/api/sessions" && (init?.method ?? "GET") === "GET" &&
          window.recoveryPosted && sessionStorage.getItem("hold-recovery-list")) {
        sessionStorage.removeItem("hold-recovery-list");
        const body = await response.text();
        window.recoveryListHeld = true;
        await new Promise((resolve) => { window.releaseRecoveryList = resolve; });
        return new Response(body, { status: response.status, headers: response.headers });
      }
      return response;
    };
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  await evaluate(`
    document.querySelector("#prompt-input").value = "Recover in the background";
    document.querySelector("#composer").requestSubmit();
  `);
  await server.waitForPrompt("Recover in the background");
  await evaluate(`sessionStorage.setItem("hold-recovery-list", "true")`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`window.recoveryListHeld === true`);
  await evaluate(`
    document.querySelector("#new-chat").click();
    document.querySelector("#prompt-input").value = "My new unsent draft";
    document.querySelector("#prompt-input").dispatchEvent(new Event("input", { bubbles: true }));
    window.releaseRecoveryList();
  `);
  await waitFor(`sessionStorage.getItem("copilot-web-pending-sends") === null`);
  assert.equal(await evaluate(`localStorage.getItem("copilot-web-active-session")`), null);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "My new unsent draft");
});

for (const edit of ["later text", "same text retyped", "programmatic edit", "queued follow-up"]) {
  test(`keeps the original send and later composer edits distinct: ${edit}`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const server = await startTestServer(t, {
      profileSessions: true, nativeMessages: true, nativeHistory: {}
    });
    const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (resource, init) => {
        const response = await nativeFetch(resource, init);
        if (resource === "/api/sessions" && init?.method === "POST") {
          window.creationHeldForTyping = true;
          await new Promise((resolve) => { window.releaseCreationForTyping = resolve; });
        }
        return response;
      };
    `);
    await waitFor(`document.querySelector("#model-select")?.disabled === false`);
    await evaluate(`
      document.querySelector("#prompt-input").value = "Original prompt";
      document.querySelector("#prompt-input").dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#composer").requestSubmit();
    `);
    await waitFor(`window.creationHeldForTyping === true`);
    if (edit === "queued follow-up") {
      await evaluate(`
        document.querySelector("#prompt-input").value = "Queued prompt";
        document.querySelector("#prompt-input").dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector("#composer").requestSubmit();
      `);
    }
    if (edit === "same text retyped") {
      await evaluate(`
        document.querySelector("#prompt-input").value = "Temporary edit";
        document.querySelector("#prompt-input").dispatchEvent(new Event("input", { bubbles: true }));
      `);
    }
    const expectedDraft = edit === "same text retyped" ? "Original prompt" : "My next unsent prompt";
    await evaluate(`
      document.querySelector("#prompt-input").value = ${JSON.stringify(expectedDraft)};
      ${edit === "programmatic edit" ? "" :
        'document.querySelector("#prompt-input").dispatchEvent(new Event("input", { bubbles: true }));'}
      window.releaseCreationForTyping();
    `);
    await waitFor(`sessionStorage.getItem("copilot-web-pending-sends") === null &&
      document.querySelector("#messages").textContent.includes("Done.") &&
      document.querySelector("#cancel-prompt").disabled === true`);
    assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), expectedDraft);
    const prompts = (await server.requests()).filter((entry) => entry.method === "session/prompt");
    assert.deepEqual(prompts.map((entry) => entry.text), edit === "queued follow-up"
      ? ["Original prompt", "Queued prompt"] : ["Original prompt"]);
    const id = await evaluate(`localStorage.getItem("copilot-web-active-session")`);
    await evaluate(`document.querySelector("#new-chat").click()`);
    await evaluate(`document.querySelector('[data-session-id="${String(id)}"]').click()`);
    await waitFor(`localStorage.getItem("copilot-web-active-session") === ${JSON.stringify(id)}`);
    assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), expectedDraft);
    assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
  });
}

for (const failure of ["transport", "server rejection"]) {
  test(`does not reroute a background send after ${failure}`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const server = await startTestServer(t, {
      profileSessions: true, nativeMessages: true, nativeHistory: {}
    });
    const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (resource, init) => {
        if (resource === "/api/sessions" && init?.method === "POST") {
          if (${JSON.stringify(failure)} === "server rejection") {
            const body = JSON.parse(init.body);
            body.configOverrides = { unsupported: "value" };
            init = { ...init, body: JSON.stringify(body) };
          }
          const response = await nativeFetch(resource, init);
          window.creationWillFail = true;
          await new Promise((resolve) => { window.failCreation = resolve; });
          window.creationFailureDelivered = true;
          if (${JSON.stringify(failure)} === "transport") {
            throw new TypeError("Creation response lost");
          }
          return response;
        }
        return nativeFetch(resource, init);
      };
    `);
    await waitFor(`document.querySelector("#model-select")?.disabled === false &&
      Boolean(document.querySelector('[data-session-id="${server.sessionId}"]'))`);
    await evaluate(`
      document.querySelector("#prompt-input").value = "For the original conversation only";
      document.querySelector("#composer").requestSubmit();
    `);
    await waitFor(`window.creationWillFail === true`);
    await evaluate(`document.querySelector('[data-session-id="${server.sessionId}"]').click()`);
    await waitFor(`localStorage.getItem("copilot-web-active-session") === "${server.sessionId}" &&
      document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
      document.querySelector("#send-prompt").disabled === false`);
    await evaluate(`
      document.querySelector("#prompt-input").value = "Keep this other conversation draft";
      document.querySelector("#prompt-input").dispatchEvent(new Event("input", { bubbles: true }));
      window.failCreation();
    `);
    await waitFor(`window.creationFailureDelivered === true`);
    await evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    assert.deepEqual((await server.requests()).filter((entry) => entry.method === "session/prompt"), []);
    assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "Keep this other conversation draft");
    assert.equal(await evaluate(`localStorage.getItem("copilot-web-active-session")`), server.sessionId);
    assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
  });
}

for (const delayedRead of [false, true]) {
  test(`retains follow-up attachments added during conversation creation${delayedRead ? " with a delayed read" : ""}`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const server = await startTestServer(t, { profileSessions: true });
    const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (resource, init) => {
        const response = await nativeFetch(resource, init);
        if (resource === "/api/sessions" && init?.method === "POST") {
          window.creationHeldForFiles = true;
          await new Promise((resolve) => { window.releaseFileCreation = resolve; });
        }
        return response;
      };
      const nativeRead = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function(file) {
        if (file.name === "future.txt" && ${delayedRead}) {
          window.futureReadHeld = true;
          window.releaseFutureRead = () => nativeRead.call(this, file);
        } else {
          nativeRead.call(this, file);
        }
      };
    `);
    await waitFor(`document.querySelector("#model-select")?.disabled === false`);
    const attach = (name: string) => evaluate(`
      (() => {
        const files = new DataTransfer();
        files.items.add(new File([${JSON.stringify(name)}], ${JSON.stringify(name)}, { type: "text/plain" }));
        document.querySelector("#file-input").files = files.files;
        document.querySelector("#file-input").dispatchEvent(new Event("change"));
      })()
    `);
    await attach("sent.txt");
    await waitFor(`document.querySelector("#attachment-list").textContent.includes("sent.txt") &&
      document.querySelector("#send-prompt").disabled === false`);
    await evaluate(`
      document.querySelector("#prompt-input").value = "Send the first file";
      document.querySelector("#composer").requestSubmit();
    `);
    await waitFor(`window.creationHeldForFiles === true`);
    await attach("future.txt");
    await waitFor(delayedRead ? `window.futureReadHeld === true` :
      `document.querySelector("#attachment-list").textContent.includes("future.txt")`);
    await evaluate(`window.releaseFileCreation()`);
    await server.waitForPrompt("Send the first file");
    if (delayedRead) {
      await evaluate(`window.releaseFutureRead()`);
    }
    await waitFor(`document.querySelector("#attachment-list").textContent.includes("future.txt") &&
      document.querySelector("#send-prompt").disabled === false`);
    assert.equal(await evaluate(`document.querySelector("#attachment-list").textContent.includes("sent.txt")`), false);
    const prompt = (await server.requests()).find((entry) => entry.method === "session/prompt");
    assert.ok(prompt && Array.isArray(prompt.prompt));
    assert.equal(prompt.prompt.length, 2);
    assert.ok(JSON.stringify(prompt.prompt).includes(Buffer.from("sent.txt").toString("base64")));
    assert.equal(JSON.stringify(prompt.prompt).includes(Buffer.from("future.txt").toString("base64")), false);
    assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "");
    assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
  });
}

for (const target of ["new", "existing"]) {
  test(`preserves the ${target} conversation draft while another creation finishes`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const server = await startTestServer(t, {
      profileSessions: true, nativeMessages: true, nativeHistory: {}
    });
    const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (resource, init) => {
        const response = await nativeFetch(resource, init);
        if (resource === "/api/sessions" && init?.method === "POST") {
          window.creationHeld = true;
          await new Promise((resolve) => { window.releaseCreation = resolve; });
        }
        return response;
      };
    `);
    await waitFor(`document.querySelector("#model-select")?.disabled === false &&
      Boolean(document.querySelector('[data-session-id="${server.sessionId}"]'))`);
    await evaluate(`
      document.querySelector("#prompt-input").value = "Send in the original conversation";
      document.querySelector("#composer").requestSubmit();
    `);
    await waitFor(`window.creationHeld === true`);
    await evaluate(target === "new"
      ? `document.querySelector("#new-chat").click()`
      : `document.querySelector('[data-session-id="${server.sessionId}"]').click()`);
    await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
      document.querySelector("#model-select").disabled === false &&
      document.querySelector("#send-prompt").disabled === false`);
    await evaluate(`
      document.querySelector("#prompt-input").value = "Do not erase this unsent draft";
      document.querySelector("#prompt-input").dispatchEvent(new Event("input", { bubbles: true }));
      window.releaseCreation();
    `);
    await server.waitForPrompt("Send in the original conversation");
    await waitFor(`sessionStorage.getItem("copilot-web-pending-sends") === null`);
    assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "Do not erase this unsent draft");
    assert.equal(await evaluate(`localStorage.getItem("copilot-web-active-session")`),
      target === "new" ? null : server.sessionId);
    assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
  });
}

test("recovers independent conversations concurrently but keeps each conversation queue ordered", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, nativeMessages: true, nativeHistory: {}
  });
  await server.pausePromptCompletion(true);
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      const response = await nativeFetch(resource, init);
      if (resource === "/api/sessions" && init?.method === "POST" && window.holdCreationResponse) {
        window.holdCreationResponse = false;
        window.independentCreationHeld = true;
        return new Promise(() => {});
      }
      return response;
    };
  `);
  try {
    await waitFor(`document.querySelector("#model-select")?.disabled === false`);
    await evaluate(`
      document.querySelector("#prompt-input").value = "Long-running first conversation";
      document.querySelector("#composer").requestSubmit();
    `);
    await server.waitForPrompt("Long-running first conversation");
    await evaluate(`document.querySelector("#new-chat").click()`);
    await waitFor(`document.querySelector("#model-select").disabled === false &&
      document.querySelector("#send-prompt").disabled === false`);
    await evaluate(`
      window.holdCreationResponse = true;
      document.querySelector("#prompt-input").value = "Independent second conversation";
      document.querySelector("#composer").requestSubmit();
    `);
    await waitFor(`window.independentCreationHeld === true`);
    await evaluate(`
      document.querySelector("#prompt-input").value = "Follow-up in second conversation";
      document.querySelector("#composer").requestSubmit();
    `);
    await waitFor(`JSON.parse(sessionStorage.getItem("copilot-web-pending-sends")).length === 3`);
    await command("Page.reload", {}, sessionId);
    await server.waitForPrompt("Independent second conversation");
    const activeRequests = await server.requests();
    assert.equal(activeRequests.filter((entry) => entry.text === "Long-running first conversation").length, 1);
    assert.equal(activeRequests.filter((entry) => entry.text === "Independent second conversation").length, 1);
    assert.equal(activeRequests.some((entry) => entry.text === "Follow-up in second conversation"), false);
    await server.pausePromptCompletion(false);
    await server.waitForPrompt("Follow-up in second conversation");
    await waitFor(`sessionStorage.getItem("copilot-web-pending-sends") === null`);
    const requests = (await server.requests()).filter((entry) => entry.method === "session/prompt");
    assert.equal(requests.length, 3);
    const second = requests.find((entry) => entry.text === "Independent second conversation");
    const followup = requests.find((entry) => entry.text === "Follow-up in second conversation");
    assert.ok(second && followup);
    assert.equal(second.sessionId, followup.sessionId);
    assert.ok(requests.indexOf(second) < requests.indexOf(followup));
    assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
  } finally {
    await server.pausePromptCompletion(false);
  }
});

test("keeps a send when reloading aborts the actual in-flight creation request", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, nativeMessages: true, nativeHistory: {}, creationDelayMs: 400
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  const creationsBeforeSend = (await server.requests())
    .filter((request) => request.method === "session/new").length;
  await evaluate(`
    document.querySelector("#prompt-input").value = "Preserve the send when its request is aborted";
    document.querySelector("#composer").requestSubmit();
  `);
  const deadline = Date.now() + 5_000;
  while ((await server.requests()).filter((request) => request.method === "session/new").length ===
    creationsBeforeSend) {
    assert.ok(Date.now() < deadline, "Conversation creation did not start");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await command("Page.reload", {}, sessionId);
  await waitFor(`document.querySelector("#messages")?.textContent.includes(
    "Preserve the send when its request is aborted") &&
    document.querySelector(".message.assistant")?.textContent.includes("Done.")`);
  assert.equal((await server.requests()).filter((request) => request.method === "session/new").length,
    creationsBeforeSend + 1);
  assert.equal((await server.requests()).filter((request) =>
    request.text === "Preserve the send when its request is aborted").length, 1);
  assert.equal(await evaluate(`document.querySelectorAll(".message.user").length`), 1);
  await waitFor(`sessionStorage.getItem("copilot-web-pending-sends") === null`);
  assert.equal(await evaluate(`document.querySelectorAll(".message.system").length`), 0);
});

test("shows a new conversation's first message while the conversation is being created", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      if (resource === "/api/sessions" && init?.method === "POST" && !window.creationHeld) {
        window.creationHeld = true;
        await new Promise((resolve) => { window.releaseCreation = resolve; });
      }
      return nativeFetch(resource, init);
    };
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  const creationsBeforeSend = (await server.requests())
    .filter((request) => request.method === "session/new").length;
  const prompt = "Show me right away while the conversation starts";
  await evaluate(`
    document.querySelector("#prompt-input").value = ${JSON.stringify(prompt)};
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`window.creationHeld === true &&
    document.querySelectorAll(".message.user").length === 1 &&
    document.querySelector("#composer").classList.contains("is-starting")`);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "");
  assert.equal((await server.requests()).filter((request) => request.method === "session/new").length,
    creationsBeforeSend);

  await evaluate(`window.releaseCreation()`);
  assert.deepEqual(await sentPromptTexts(server, 1), [prompt]);
  await waitFor(`document.querySelector("#messages")?.textContent.includes("Done.")`);
  assert.equal(await evaluate(`document.querySelectorAll(".message.user").length`), 1);
  assert.equal(await evaluate(`document.querySelector("#composer").classList.contains("is-starting")`), false);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "");
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("removes an unsent first message when its conversation cannot be created and keeps its draft and attachments", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      if (resource === "/api/sessions" && init?.method === "POST" && !window.creationFailed) {
        window.creationFailed = true;
        return new Response(JSON.stringify({ error: "Copilot is unavailable" }), {
          status: 500,
          headers: { "Content-Type": "application/json" }
        });
      }
      return nativeFetch(resource, init);
    };
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  await evaluate(`
    const files = new DataTransfer();
    files.items.add(new File(["notes"], "notes.txt", { type: "text/plain" }));
    const fileInput = document.querySelector("#file-input");
    fileInput.files = files.files;
    fileInput.dispatchEvent(new Event("change"));
  `);
  await waitFor(`document.querySelector("#attachment-list").textContent.includes("notes.txt") &&
    document.querySelector("#attach-files").disabled === false`);
  const prompt = "Keep this draft when the conversation fails to start";
  await evaluate(`
    document.querySelector("#prompt-input").value = ${JSON.stringify(prompt)};
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`document.querySelector("#messages")?.textContent.includes("Copilot is unavailable")`);
  assert.equal(await evaluate(`document.querySelectorAll(".message.user").length`), 0);
  assert.equal(await evaluate(`document.querySelector("#composer").classList.contains("is-starting")`), false);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), prompt);
  assert.equal(await evaluate(`document.querySelector("#attachment-list").textContent.includes("notes.txt")`), true);

  await evaluate(`document.querySelector("#composer").requestSubmit()`);
  assert.deepEqual(await sentPromptTexts(server, 1), [prompt]);
  await waitFor(`document.querySelector("#messages")?.textContent.includes("Done.")`);
  assert.equal(await evaluate(`document.querySelectorAll(".message.user").length`), 1);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("keeps an unsent first message for review when new text was typed before its conversation fails", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      if (resource === "/api/sessions" && init?.method === "POST" && !window.creationFailed) {
        window.creationFailed = true;
        await new Promise((resolve) => { window.releaseCreation = resolve; });
        return new Response(JSON.stringify({ error: "Copilot is unavailable" }), {
          status: 500,
          headers: { "Content-Type": "application/json" }
        });
      }
      return nativeFetch(resource, init);
    };
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  const prompt = "Keep this message for review when its conversation fails";
  const typedDuringCreation = "Typed while the conversation starts";
  await evaluate(`
    document.querySelector("#prompt-input").value = ${JSON.stringify(prompt)};
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`window.creationFailed === true && document.querySelectorAll(".message.user").length === 1`);
  await evaluate(`
    const input = document.querySelector("#prompt-input");
    input.value = ${JSON.stringify(typedDuringCreation)};
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
  `);
  await evaluate(`window.releaseCreation()`);
  await waitFor(`document.querySelector("#messages")?.textContent.includes("Copilot is unavailable")`);
  assert.equal(await evaluate(`document.querySelectorAll(".message.user").length`), 0);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), typedDuringCreation);
  assert.equal(await evaluate(`
    document.querySelector("#pending-send-reviews").hidden === false &&
      document.querySelector("#pending-send-reviews").textContent.includes(${JSON.stringify(prompt)})
  `), true);
  assert.deepEqual(await sentPromptTexts(server, 0), []);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

for (const working of [false, true]) {
  test(`restores a new ${working ? "working" : "completed"} conversation before the CLI lists it`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const server = await startTestServer(t, {
      profileSessions: true,
      nativeMessages: true,
      nativeHistory: {},
      promptDelayMs: working ? 2_500 : 20
    });
    const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
    await waitFor(`document.querySelector("#model-select")?.disabled === false`);
    const text = `New ${working ? "working" : "completed"} conversation with delayed listing`;
    await evaluate(`
      document.querySelector("#prompt-input").value = ${JSON.stringify(text)};
      document.querySelector("#composer").requestSubmit();
    `);
    await server.waitForPrompt(text);
    const id = String(await evaluate(`localStorage.getItem("copilot-web-active-session")`));
    if (!working) {
      await waitFor(`sessionStorage.getItem("copilot-web-pending-sends") === null`);
    }
    await server.sessionListed(id, false);
    await evaluate(`window.beforeRefresh = true`);
    await command("Page.reload", {}, sessionId);
    await waitFor(`!window.beforeRefresh &&
      document.querySelector(".session-item.active")?.dataset.sessionId === ${JSON.stringify(id)} &&
      document.querySelector("#messages")?.textContent.includes(${JSON.stringify(text)})`);
    assert.equal(await evaluate(`localStorage.getItem("copilot-web-active-session")`), id);
    assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("Conversation not found")`),
      false);
    await server.sessionListed(id, true);
    await evaluate(`window.beforeSecondRefresh = true`);
    await command("Page.reload", {}, sessionId);
    await waitFor(`!window.beforeSecondRefresh &&
      document.querySelector(".session-item.active")?.dataset.sessionId === ${JSON.stringify(id)} &&
      document.querySelector("#messages")?.textContent.includes(${JSON.stringify(text)})`);
    await waitFor(`sessionStorage.getItem("copilot-web-pending-sends") === null`);
    assert.equal((await server.requests()).filter((request) => request.text === text).length, 1);
    assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
  });
}

test("restores the selected conversation from its ID when the first list snapshot is stale", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, nativeMessages: true, nativeHistory: {}
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
  const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      const response = await nativeFetch(resource, init);
      if (resource === "/api/sessions" && (init?.method ?? "GET") === "GET") {
        const hidden = sessionStorage.getItem("hide-from-list");
        if (hidden) {
          const payload = await response.json();
          payload.sessions = payload.sessions.filter((session) => session.sessionId !== hidden);
          return new Response(JSON.stringify(payload), { status: 200 });
        }
      }
      return response;
    };
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  await evaluate(`
    document.querySelector("#prompt-input").value = "Restore directly by session ID";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`sessionStorage.getItem("copilot-web-pending-sends") === null &&
    document.querySelector("#messages").textContent.includes("Done.")`);
  const id = String(await evaluate(`localStorage.getItem("copilot-web-active-session")`));
  const creationsBeforeRefresh = (await server.requests())
    .filter((request) => request.method === "session/new").length;
  await evaluate(`
    sessionStorage.setItem("hide-from-list", ${JSON.stringify(id)});
    window.beforeRefresh = true;
  `);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeRefresh &&
    document.querySelector(".session-item.active")?.dataset.sessionId === ${JSON.stringify(id)} &&
    document.querySelector("#messages")?.textContent.includes("Restore directly by session ID")`);
  const requests = await server.requests();
  assert.equal(requests.filter((request) => request.text === "Restore directly by session ID").length, 1);
  assert.equal(requests.filter((request) => request.method === "session/new").length, creationsBeforeRefresh);
  assert.equal(await evaluate(`document.querySelectorAll(".message.user").length`), 1);
  assert.equal(await evaluate(`document.querySelectorAll(".message.system").length`), 0);
});

test("keeps the saved selection when restoring its transcript temporarily fails", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, nativeMessages: true, nativeHistory: {}
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (resource, init) => {
      if (resource.endsWith("/load") && init?.method === "POST" &&
          sessionStorage.getItem("fail-next-load")) {
        sessionStorage.removeItem("fail-next-load");
        return Promise.resolve(new Response(JSON.stringify({ error: "History temporarily unavailable" }),
          { status: 503 }));
      }
      return nativeFetch(resource, init);
    };
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  await evaluate(`
    document.querySelector("#prompt-input").value = "Keep the selected session after a load error";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`sessionStorage.getItem("copilot-web-pending-sends") === null &&
    document.querySelector("#messages").textContent.includes("Done.")`);
  const id = String(await evaluate(`localStorage.getItem("copilot-web-active-session")`));
  await evaluate(`
    sessionStorage.setItem("fail-next-load", "true");
    window.beforeRefresh = true;
  `);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeRefresh &&
    document.querySelector("#messages")?.textContent.includes("History temporarily unavailable")`);
  assert.equal(await evaluate(`localStorage.getItem("copilot-web-active-session")`), id);
  await evaluate(`window.beforeRetry = true`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeRetry &&
    document.querySelector(".session-item.active")?.dataset.sessionId === ${JSON.stringify(id)} &&
    document.querySelector("#messages")?.textContent.includes("Keep the selected session after a load error")`);
});

test("forgets a saved selection whose conversation no longer exists", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  await evaluate(`
    localStorage.setItem("copilot-web-active-session", "missing-conversation");
    window.beforeRefresh = true;
  `);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeRefresh &&
    document.querySelector("#messages")?.textContent.includes("Conversation not found")`);
  assert.equal(await evaluate(`localStorage.getItem("copilot-web-active-session")`), null);
});

test("discards unreadable pending sends and keeps saving new ones", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (resource, init) => {
      if (resource.endsWith("/messages") && init?.method === "POST") {
        window.messageRequestHeld = true;
        return new Promise(() => {});
      }
      return nativeFetch(resource, init);
    };
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  await evaluate(`
    sessionStorage.setItem("copilot-web-pending-sends", JSON.stringify([{ id: 1 }]));
    window.beforeRefresh = true;
  `);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeRefresh &&
    document.querySelector("#messages")?.textContent.includes("could not be read and were discarded") &&
    document.querySelector("#model-select")?.disabled === false`);
  assert.equal(await evaluate(`sessionStorage.getItem("copilot-web-pending-sends")`), null);
  await evaluate(`
    document.querySelector("#prompt-input").value = "Save after discarding unreadable records";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`window.messageRequestHeld === true`);
  assert.deepEqual(await evaluate(`JSON.parse(sessionStorage.getItem("copilot-web-pending-sends"))
    .map((entry) => entry.displayText)`), ["Save after discarding unreadable records"]);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes(
    "Unable to preserve this message")`), false);
});

test("creates the conversation in a context selected while the first creation is pending", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      if (resource === "/api/sessions" && init?.method === "POST" && !window.creationHeld) {
        window.creationHeld = true;
        await new Promise((resolve) => { window.releaseCreation = resolve; });
      }
      return nativeFetch(resource, init);
    };
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  const prompt = "Use the context selected during creation";
  await evaluate(`
    document.querySelector("#prompt-input").value = ${JSON.stringify(prompt)};
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`typeof window.releaseCreation === "function"`);
  await evaluate(`
    const context = document.querySelector("#context-select");
    context.value = "long_context";
    context.dispatchEvent(new Event("change"));
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  await evaluate(`window.releaseCreation()`);
  await waitFor(`document.querySelector("#messages")?.textContent.includes("Done.")`);
  const sent = (await server.requests())
    .find((request) => request.method === "session/prompt" && request.text === prompt);
  assert.ok(sent && typeof sent.sessionId === "string");
  const saved = await server.session(sent.sessionId);
  assert.ok(isRecord(saved));
  assert.equal(saved.context, "long_context");
});

for (const phase of ["before creation", "after creation", "during reply", "after reply"]) {
  test(`keeps the first message when refreshed ${phase}`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const server = await startTestServer(t, {
      profileSessions: true,
      promptDelayMs: phase === "during reply" ? 1_500 : 20,
      ...(phase === "during reply" ? { nativeMessages: true, nativeHistory: {} } : {})
    });
    const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      const phase = ${JSON.stringify(phase)};
      const match = init?.method === "POST" && (phase.includes("creation")
        ? resource === "/api/sessions"
        : resource.endsWith("/messages"));
      if (match && !sessionStorage.getItem("send-race-held")) {
        sessionStorage.setItem("send-race-held", "true");
        if (phase === "after creation" || phase === "after reply") {
          await nativeFetch(resource, init);
        } else if (phase === "during reply") {
          nativeFetch(resource, init).catch((error) => { window.promptFetchError = String(error); });
        }
        window.sendRaceHeld = true;
        return new Promise(() => {});
      }
      return nativeFetch(resource, init);
    };
  `);
    await waitFor(`document.querySelector("#model-select")?.disabled === false`);
    const prompt = "Keep my first message through an immediate refresh.";
    await evaluate(`
    const input = document.querySelector("#prompt-input");
    input.value = ${JSON.stringify(prompt)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#composer").requestSubmit();
  `);
    await waitFor(`window.sendRaceHeld === true`);
    assert.equal(await evaluate(`JSON.parse(sessionStorage.getItem("copilot-web-pending-sends")).length`), 1);
    if (phase.includes("reply")) {
      await server.waitForPrompt(prompt);
    }
    const creationsBeforeRefresh = (await server.requests())
      .filter((request) => request.method === "session/new").length;
    assert.equal((await server.requests()).some((request) => request.text === prompt),
      phase.includes("reply"));
    await command("Page.reload", {}, sessionId);
    if (phase === "during reply") {
      await waitFor(`!window.sendRaceHeld &&
      document.querySelector("#messages")?.textContent.includes(${JSON.stringify(prompt)}) &&
      document.querySelector("#cancel-prompt")?.disabled === false`);
      await command("Page.reload", {}, sessionId);
    }
    await waitFor(`!window.sendRaceHeld &&
    document.querySelector("#messages")?.textContent.includes(${JSON.stringify(prompt)}) &&
    document.querySelector("#cancel-prompt")?.disabled === true &&
    sessionStorage.getItem("copilot-web-pending-sends") === null`);
    const requests = await server.requests();
    assert.equal(requests.filter((request) => request.method === "session/new").length,
      creationsBeforeRefresh + (phase === "before creation" ? 1 : 0));
    assert.deepEqual(requests.filter((request) => request.method === "session/prompt")
      .map((request) => request.text), [prompt]);
    assert.equal(await evaluate(`document.querySelectorAll(".message.user").length`), 1);
    await waitFor(`sessionStorage.getItem("copilot-web-pending-sends") === null`);
    assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
  });
}

test("recovers a pending message and attachment in an existing conversation", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (resource, init) => {
      if (resource.endsWith("/messages") && init?.method === "POST" &&
          !sessionStorage.getItem("message-request-held")) {
        sessionStorage.setItem("message-request-held", "true");
        window.messageRequestHeld = true;
        return new Promise(() => {});
      }
      return nativeFetch(resource, init);
    };
  `);
  await waitFor(`Boolean(document.querySelector('[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`document.querySelector("#attach-files").disabled === false`);
  await evaluate(`
    const transfer = new DataTransfer();
    transfer.items.add(new File(["Keep this attachment"], "notes.txt", { type: "text/plain" }));
    document.querySelector("#file-input").files = transfer.files;
    document.querySelector("#file-input").dispatchEvent(new Event("change"));
  `);
  await waitFor(`document.querySelector("#attachment-list").textContent.includes("notes.txt") &&
    document.querySelector("#send-prompt").disabled === false`);
  await evaluate(`
    document.querySelector("#prompt-input").value = "Keep this existing conversation";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`window.messageRequestHeld === true`);
  const creationsBeforeRefresh = (await server.requests())
    .filter((request) => request.method === "session/new").length;
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.messageRequestHeld &&
    document.querySelector("#messages")?.textContent.includes("Keep this existing conversation") &&
    sessionStorage.getItem("copilot-web-pending-sends") === null`);
  const requests = await server.requests();
  assert.equal(requests.filter((request) => request.method === "session/new").length,
    creationsBeforeRefresh);
  const prompts = requests.filter((request) => request.method === "session/prompt");
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]?.sessionId, server.sessionId);
  assert.deepEqual(prompts[0]?.prompt, [
    { type: "text", text: "Keep this existing conversation" },
    { type: "resource", resource: {
      uri: attachmentUriFor(
        "notes.txt",
        "text/plain",
        Buffer.from("Keep this attachment").toString("base64")
      ),
      blob: Buffer.from("Keep this attachment").toString("base64"),
      mimeType: "text/plain"
    } }
  ]);
});

test("warns when pending sends cannot be stored without blocking message delivery", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === "copilot-web-pending-sends") {
        throw new DOMException("Storage is full", "QuotaExceededError");
      }
      return nativeSetItem.call(this, key, value);
    };
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  await evaluate(`
    document.querySelector("#prompt-input").value = "Send even when storage is full";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`document.querySelector("#messages")?.textContent.includes("Done.")`);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes(
    "Unable to preserve this message across a refresh. Keep this page open until sending finishes"
  )`), true);
  assert.equal((await server.requests()).filter((request) =>
    request.text === "Send even when storage is full").length, 1);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("keeps the selected conversation while recovering a background send", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const selectedId = await server.createSession();
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (resource, init) => {
      if (resource.endsWith("/messages") && init?.method === "POST" &&
          !sessionStorage.getItem("background-send-held")) {
        sessionStorage.setItem("background-send-held", "true");
        window.backgroundSendHeld = true;
        return new Promise(() => {});
      }
      return nativeFetch(resource, init);
    };
  `);
  const select = async (id: string) => {
    await waitFor(`Boolean(document.querySelector('[data-session-id="${id}"]'))`);
    await evaluate(`document.querySelector('[data-session-id="${id}"]').click()`);
    await waitFor(`localStorage.getItem("copilot-web-active-session") === "${id}" &&
      document.querySelector("#messages").getAttribute("aria-busy") === "false" &&
      document.querySelector("#model-select").disabled === false &&
      document.querySelector("#send-prompt").disabled === false`);
  };
  await select(server.sessionId);
  await evaluate(`
    document.querySelector("#prompt-input").value = "Recover this in the background";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`window.backgroundSendHeld === true`);
  await select(selectedId);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.backgroundSendHeld &&
    document.querySelector(".session-item.active")?.dataset.sessionId === "${selectedId}" &&
    sessionStorage.getItem("copilot-web-pending-sends") === null`);
  assert.equal((await server.requests()).filter((request) =>
    request.text === "Recover this in the background").length, 1);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes(
    "Recover this in the background")`), false);
});

test("requires explicit restoration of an uncertain send from an earlier server", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (resource, init) => {
      if (resource === "/api/sessions" && init?.method === "POST" &&
          !sessionStorage.getItem("old-server-send-held")) {
        sessionStorage.setItem("old-server-send-held", "true");
        window.oldServerSendHeld = true;
        return new Promise(() => {});
      }
      return nativeFetch(resource, init);
    };
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  await evaluate(`
    document.querySelector("#prompt-input").value = "Review before resending";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`window.oldServerSendHeld === true`);
  await evaluate(`
    const entries = JSON.parse(sessionStorage.getItem("copilot-web-pending-sends"));
    entries[0].scope = "previous-server";
    sessionStorage.setItem("copilot-web-pending-sends", JSON.stringify(entries));
  `);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.oldServerSendHeld &&
    document.querySelector("#messages")?.textContent.includes("The server restarted") &&
    document.querySelector("#pending-send-reviews button")?.textContent === "Restore draft"`);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "");
  assert.equal((await server.requests()).filter((request) => request.method === "session/prompt").length, 0);
  await evaluate(`
    document.querySelector("#prompt-input").value = "Keep my current draft";
    document.querySelector("#pending-send-reviews button").click();
  `);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "Keep my current draft");
  await evaluate(`
    document.querySelector("#prompt-input").value = "";
    document.querySelector("#pending-send-reviews button").click();
  `);
  await waitFor(`document.querySelector("#prompt-input").value === "Review before resending" &&
    document.querySelector("#send-prompt").disabled === false`);
  await evaluate(`document.querySelector("#composer").requestSubmit()`);
  await waitFor(`document.querySelector("#messages")?.textContent.includes("Done.") &&
    sessionStorage.getItem("copilot-web-pending-sends") === null`);
  assert.equal((await server.requests()).filter((request) => request.method === "session/prompt").length, 1);
});

test("recovers a new send despite an older restart entry and shows its warning only once", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, nativeMessages: true, nativeHistory: {}
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (resource, init) => {
      if (resource.endsWith("/messages") && init?.method === "POST" &&
          sessionStorage.getItem("hold-next-send")) {
        sessionStorage.removeItem("hold-next-send");
        window.newSendHeld = true;
        return new Promise(() => {});
      }
      return nativeFetch(resource, init);
    };
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  await evaluate(`
    document.querySelector("#prompt-input").value = "Original conversation";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`sessionStorage.getItem("copilot-web-pending-sends") === null &&
    document.querySelector("#messages")?.textContent.includes("Done.")`);
  await evaluate(`
    sessionStorage.setItem("copilot-web-pending-sends", JSON.stringify([{
      id: "uncertain-old-send", scope: "previous-server",
      creation: { id: "old-creation", body: { context: "default" } },
      text: "Keep this uncertain draft", displayText: "Keep this uncertain draft",
      attachments: [], selections: []
    }]));
    sessionStorage.setItem("hold-next-send", "true");
    document.querySelector("#prompt-input").value = "hi";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`window.newSendHeld === true`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.newSendHeld &&
    [...document.querySelectorAll(".message.user .message-body")].some((body) => body.textContent === "hi") &&
    JSON.parse(sessionStorage.getItem("copilot-web-pending-sends") ?? "[]").length === 1`);
  assert.equal((await server.requests()).filter((request) => request.text === "hi").length, 1);
  assert.equal((await server.requests()).filter((request) => request.text === "Keep this uncertain draft").length, 0);
  await evaluate(`window.beforeRefresh = true`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeRefresh &&
    [...document.querySelectorAll(".message.user .message-body")].some((body) => body.textContent === "hi") &&
    document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("The server restarted")`), false);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "");
  assert.equal(await evaluate(`JSON.parse(sessionStorage.getItem("copilot-web-pending-sends"))[0].displayText`),
    "Keep this uncertain draft");
  await evaluate(`document.querySelectorAll("#pending-send-reviews button")[1].click()`);
  assert.equal(await evaluate(`sessionStorage.getItem("copilot-web-pending-sends")`), null);
  await evaluate(`window.beforeDismissRefresh = true`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeDismissRefresh &&
    document.querySelector("#messages")?.textContent.includes("Original conversation") &&
    document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  assert.equal(await evaluate(`document.querySelector("#pending-send-reviews").hidden`), true);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "");
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

test("does not warn or resend a natively accepted prompt after the server changes", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, nativeMessages: true, nativeHistory: {}
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      const response = await nativeFetch(resource, init);
      if (resource.endsWith("/messages") && init?.method === "POST" &&
          !sessionStorage.getItem("accepted-response-held")) {
        sessionStorage.setItem("accepted-response-held", "true");
        window.acceptedResponseHeld = true;
        return new Promise(() => {});
      }
      return response;
    };
  `);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  await evaluate(`
    document.querySelector("#prompt-input").value = "Already accepted before restart";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`window.acceptedResponseHeld === true &&
    document.querySelector(".message.user time") !== null`);
  await evaluate(`
    const entries = JSON.parse(sessionStorage.getItem("copilot-web-pending-sends"));
    entries[0].scope = "previous-server";
    sessionStorage.setItem("copilot-web-pending-sends", JSON.stringify(entries));
  `);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.acceptedResponseHeld &&
    document.querySelector("#messages")?.textContent.includes("Already accepted before restart") &&
    sessionStorage.getItem("copilot-web-pending-sends") === null`);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("The server restarted")`), false);
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "");
  assert.equal((await server.requests()).filter((request) => request.text === "Already accepted before restart").length, 1);
});

test("refreshes during Thinking without repeating a reviewed restart warning or the active prompt", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true, nativeMessages: true, nativeHistory: {}, promptDelayMs: 2_500
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`document.querySelector("#model-select")?.disabled === false`);
  await evaluate(`
    sessionStorage.setItem("copilot-web-pending-sends", JSON.stringify([{
      id: "reviewed-old-send", scope: "previous-server", reviewRequired: true,
      creation: { id: "old-creation", body: { context: "default" } },
      text: "Draft retained for review", displayText: "Draft retained for review",
      attachments: [], selections: []
    }]));
    document.querySelector("#prompt-input").value = "stream-progress";
    document.querySelector("#composer").requestSubmit();
  `);
  await waitFor(`document.querySelector(".thinking-content-text")?.textContent.includes(
    "Live reasoning: checking the request.") &&
    document.querySelector("#cancel-prompt").disabled === false`);
  for (let reload = 0; reload < 2; reload += 1) {
    await evaluate(`window.beforeThinkingRefresh = true`);
    await command("Page.reload", {}, sessionId);
    await waitFor(`!window.beforeThinkingRefresh &&
      document.querySelector(".thinking-content-text")?.textContent.includes(
        "Live reasoning: checking the request.") &&
      document.querySelector("#cancel-prompt").disabled === false &&
      document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
    assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("The server restarted")`),
      false);
    assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "");
  }
  await waitFor(`document.querySelector(".message.assistant")?.textContent.includes("Done.") &&
    document.querySelector("#cancel-prompt").disabled === true`);
  assert.equal((await server.requests()).filter((request) => request.text === "stream-progress").length, 1);
  assert.equal(await evaluate(`document.querySelectorAll(".message.user").length`), 1);
  assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
});

for (const failure of ["lost response", "failed request", "server rejection"]) {
  test(`retries conversation creation safely after ${failure}`, {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const server = await startTestServer(t, { profileSessions: true });
    const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
      const nativeFetch = window.fetch.bind(window);
      window.creationRequestIds = [];
      window.fetch = async (resource, init) => {
        if (resource === "/api/sessions" && init?.method === "POST") {
          window.creationRequestIds.push(new Headers(init.headers).get("X-Copilot-Request-Id"));
          if (window.creationRequestIds.length === 1) {
            if (${JSON.stringify(failure)} === "server rejection") {
              return new Response(JSON.stringify({ error: "Creation rejected" }), { status: 400 });
            }
            if (${JSON.stringify(failure)} === "lost response") {
              await nativeFetch(resource, init);
            }
            throw new TypeError("Failed to fetch");
          }
        }
        return nativeFetch(resource, init);
      };
    `);
    await waitFor(`document.querySelector("#model-select")?.disabled === false`);
    const before = (await server.requests()).filter((entry) => entry.method === "session/new").length;
    await evaluate(`
      document.querySelector("#prompt-input").value = "Retry after creation failed";
      document.querySelector("#composer").requestSubmit();
    `);
    await waitFor(`document.querySelector("#messages").textContent.includes(
      ${JSON.stringify(failure === "server rejection" ? "Creation rejected" : "Failed to fetch")})`);
    await evaluate(`document.querySelector("#composer").requestSubmit()`);
    await waitFor(`document.querySelector("#messages").textContent.includes("Done.") &&
      sessionStorage.getItem("copilot-web-pending-sends") === null`);
    const ids = await evaluate(`window.creationRequestIds`);
    assert.ok(Array.isArray(ids));
    assert.equal(ids.length, 2);
    assert.equal(ids[0] === ids[1], failure !== "server rejection");
    const requests = await server.requests();
    assert.equal(requests.filter((entry) => entry.method === "session/new").length - before, 1);
    assert.equal(requests.filter((entry) => entry.method === "session/prompt").length, 1);
    assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
  });
}

test("deduplicates repeated submits, shares session creation, and normalizes generated titles", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { profileSessions: true });
  const delaySessionCreation = `
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(...args) {
        super(...args);
        window.testEventSource = this;
      }
    };
    window.sessionCreationRequests = 0;
    window.sessionCreationResponses = 0;
    window.promptRequests = 0;
    window.promptResponses = 0;
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (resource, init) => {
      const url = typeof resource === "string" ? resource : resource.url;
      if (url.endsWith("/api/sessions") && init?.method === "POST") {
        window.sessionCreationRequests += 1;
        await new Promise((resolve) => setTimeout(resolve, 200));
        const response = await nativeFetch(resource, init);
        window.sessionCreationResponses += 1;
        return response;
      }
      if (
        url.includes("/api/sessions/") &&
        url.endsWith("/messages") &&
        init?.method === "POST"
      ) {
        window.promptRequests += 1;
        const response = await nativeFetch(resource, init);
        window.promptResponses += 1;
        return response;
      }
      return nativeFetch(resource, init);
    };
  `;
  const { evaluate, waitFor } = await startTestBrowser(
    t,
    server.baseUrl,
    delaySessionCreation
  );
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector("#new-chat").click()`);
  await waitFor(`document.querySelector("#model-select").disabled === false`);
  const firstPrompt =
    "```\nTrinityVirusScanServiceInterface\ninitial request\n```";
  const secondPrompt =
    "```\nTrinityVirusScanServiceInterface\nfollow-up request\n```";
  await evaluate(`
    (() => {
      const input = document.querySelector("#prompt-input");
      input.value = ${JSON.stringify(firstPrompt)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const form = document.querySelector("#composer");
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      input.value = ${JSON.stringify(secondPrompt)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    })()
  `);
  await waitFor(`
    window.sessionCreationRequests > 0 &&
    window.sessionCreationResponses === window.sessionCreationRequests &&
    window.promptRequests === 2 &&
    window.promptResponses === window.promptRequests &&
    document.querySelector("#messages")?.textContent.includes("Done.")
  `);

  assert.equal(await evaluate(`window.sessionCreationRequests`), 1);
  assert.equal(await evaluate(`window.promptRequests`), 2);
  const requests = await server.requests();
  const promptRequests = requests.filter((request) => request.method === "session/prompt");
  assert.equal(promptRequests.length, 2);
  assert.deepEqual(
    promptRequests.map((request) => request.text).sort(),
    [firstPrompt, secondPrompt].sort()
  );
  assert.equal(promptRequests[0]?.sessionId, promptRequests[1]?.sessionId);
  const title = await evaluate(
    `document.querySelector(".session-item.active .session-title")?.textContent`
  );
  assert.equal(typeof title, "string");
  assert.ok(String(title).startsWith("TrinityVirusScanServiceInterface"));
  assert.equal(String(title).includes("```"), false);

  await waitFor(`Boolean(window.testEventSource)`);
  const generatedTitleEvent = {
    sessionId: server.sessionId,
    update: {
      sessionUpdate: "session_info_update",
      title: "```\nGenerated title from Copilot\n```"
    }
  };
  await evaluate(`
    window.testEventSource.dispatchEvent(new MessageEvent("session-update", {
      data: ${JSON.stringify(JSON.stringify(generatedTitleEvent))}
    }));
  `);
  await waitFor(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"] .session-title'
  )?.textContent === "Generated title from Copilot"`);

  const customTitle = "``` custom title";
  await evaluate(`
    window.testEventSource.dispatchEvent(new MessageEvent("session-renamed", {
      data: ${JSON.stringify(JSON.stringify({
        sessionId: server.sessionId,
        title: customTitle
      }))}
    }));
  `);
  await waitFor(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"] .session-title'
  )?.textContent === ${JSON.stringify(customTitle)}`);
});

test("formats Markdown while typing in the composer and sends it as Markdown", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const { type, press, shift, meta } = composerHelpers(command, sessionId);
  const input = `document.querySelector("#prompt-input")`;
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await waitFor(`!${input}.disabled`);
  await evaluate(`${input}.focus()`);

  await type("**Follow these rules:**");
  assert.equal(await evaluate(`${input}.querySelector("strong")?.textContent`), "Follow these rules:");
  assert.equal(await evaluate(`${input}.textContent.includes("**")`), false);
  await press("z", meta, "KeyZ");
  assert.equal(await evaluate(`${input}.querySelector("strong")`), null);
  assert.equal(await evaluate(`${input}.textContent`), "**Follow these rules:**");
  assert.equal(await evaluate(`${input}.value`), String.raw`\*\*Follow these rules:\*\*`);
  await press("z", meta | shift, "KeyZ");
  assert.equal(await evaluate(`${input}.querySelector("strong")?.textContent`), "Follow these rules:");

  await press("Enter", shift);
  await press("Enter", shift);
  await type("1. *One* sentence with `code`");
  await press("Enter", shift);
  await type("Daily life");
  await press("Tab");
  await type(" ~~old~~ done");
  await press("Enter", shift);
  await press("Enter", shift);
  await press("Enter", shift);
  await type("# Heading");
  await press("Enter", shift);
  await type("- point");

  const expected = [
    "**Follow these rules:**",
    "",
    "1. *One* sentence with `code`",
    "   1. Daily life ~~old~~ done",
    "# Heading",
    "- point"
  ].join("\n");
  assert.equal(await evaluate(`${input}.value`), expected);
  assert.deepEqual(await evaluate(`
    [...${input}.querySelectorAll("strong, em, code, s, ol, ol ol, h1, ul")]
      .map((element) => element.tagName)
  `), ["STRONG", "OL", "EM", "CODE", "OL", "S", "H1", "UL"]);
  assert.equal(await evaluate(`${input}.textContent.includes("\\u200b")`), false);

  await evaluate(`${input}.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", isComposing: true, bubbles: true, cancelable: true
  }))`);
  assert.equal((await server.requests()).some((request) => request.text === expected), false);
  assert.equal(await evaluate(`${input}.value`), expected);

  await press("Enter");
  await server.waitForPrompt(expected);
  await waitFor(`${input}.value === "" && ${input}.classList.contains("is-empty")`);

  await type("```js");
  await press("Enter", shift);
  assert.equal(await evaluate(`${input}.querySelector("pre")?.dataset.language`), "js");
  await type("const value = 1;");
  await press("Enter", shift);
  await type("value++;");
  await press("Enter", shift);
  await press("Enter", shift);
  await type("> quote");
  await press("Enter", shift);
  await press("Enter", shift);
  await type("- first");
  await press("Enter", shift);
  await type("second");
  await press("Tab");
  await press("Tab", shift);
  assert.equal(await evaluate(`${input}.querySelector("ul ul")`), null);
  assert.equal(await evaluate(`${input}.value`), "```js\nconst value = 1;\nvalue++;\n```\n> quote\n- first\n- second");
});

test("pastes rich HTML and Markdown text into the composer as formatted content", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const input = `document.querySelector("#prompt-input")`;
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await waitFor(`!${input}.disabled`);
  const paste = (data: Record<string, string>, setup = `${input}.value = ""; ${input}.focus();`) => evaluate(`
    (() => {
      ${setup}
      const transfer = new DataTransfer();
      for (const [type, value] of Object.entries(${JSON.stringify(data)})) {
        transfer.setData(type, value);
      }
      ${input}.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
      return ${input}.value;
    })()
  `);

  assert.equal(await paste({
    "text/plain": "Act as my tutor.\n**Follow these rules:**\n\n1. **One sentence at a time:** Give me one.\n2. **Daily-life situations:** Use practical sentences."
  }), "Act as my tutor.\n**Follow these rules:**\n\n1. **One sentence at a time:** Give me one.\n2. **Daily-life situations:** Use practical sentences.");
  assert.deepEqual(await evaluate(`[...${input}.querySelectorAll("ol > li > strong")].map((node) => node.textContent)`), [
    "One sentence at a time:",
    "Daily-life situations:"
  ]);
  assert.equal(await evaluate(`${input}.textContent.includes("**")`), false);
  assert.equal(await evaluate(`document.querySelector("#composer").contains(${input})`), true);

  assert.equal(await paste({
    "text/html": "<meta charset='utf-8'><h2>Shopping</h2><p>Buy <script>alert(1)</script>these:</p><ul><li>Milk</li><li>Eggs <b>fresh</b><ul><li>brown</li></ul></li></ul><p><a href='javascript:alert(1)'>bad</a> <a href='https://example.com'>good</a></p>",
    "text/plain": "ignored"
  }), "## Shopping\n\nBuy these:\n\n- Milk\n- Eggs **fresh**\n  - brown\n\nbad [good](https://example.com)");
  assert.equal(await evaluate(`${input}.querySelector("script, [href^='javascript']")`), null);

  assert.equal(await paste({
    "text/html": "<b style='font-weight:normal' id='docs-internal-guid-1'><p><span style='font-weight:700'>Bold</span><span> text</span></p><ul><li><p><span style='font-style:italic'>item</span></p></li></ul></b>",
    "text/plain": "ignored"
  }), "**Bold** text\n\n- *item*");

  assert.equal(await paste({ "text/plain": "• apples\n• pears" }), "- apples\n- pears");
  assert.equal(await paste({ "text/plain": "MID" }, `${input}.value = "abcd"; ${input}.focus(); ${input}.setSelectionRange(2, 2);`), "abMIDcd");
  assert.equal(await paste({ "text/plain": "X\n- y\nZ" }, `${input}.value = "abcd"; ${input}.focus(); ${input}.setSelectionRange(2, 2);`), "abX\n- y\nZcd");
  assert.equal(await paste({ "text/html": "<div>HTML-only text</div>" }), "HTML-only text");
  assert.equal(await paste({
    "text/html": "<div style='font-family:monospace;white-space:pre'><span>const x = 1;</span><br><span>  x++;</span></div>",
    "text/plain": "const x = 1;\n  x++;",
    "vscode-editor-data": "{}"
  }), "```\nconst x = 1;\n  x++;\n```");
  assert.equal(await evaluate(`${input}.querySelector("pre")?.textContent`), "const x = 1;\n  x++;");
  assert.equal(await paste({
    "text/plain": "___both___ and __bold _italic___"
  }), "___both___ and __bold _italic___");
  assert.equal(await evaluate(`${input}.querySelectorAll("strong em").length`), 2);
  assert.equal(await paste({ "text/plain": "**** and **unfinished" }), String.raw`\*\*\*\* and \*\*unfinished`);
  assert.equal(await evaluate(`${input}.textContent`), "**** and **unfinished");

  const richCases = [
    {
      html: "<p><strong><em>Bold italic</em></strong> and <em>italic <strong>bold</strong></em></p>",
      markdown: "***Bold italic*** and *italic **bold***",
      selectors: ["strong em", "em strong"]
    },
    {
      html: "<ol start='3'><li>First<br>continued<ul><li>Nested</li></ul></li><li>Second</li></ol>",
      markdown: "3. First\n   continued\n   - Nested\n4. Second",
      selectors: ["ol[start='3'] > li", "ol > li > ul > li"]
    },
    {
      html: "<p>Use <code>**literal** and `ticks`</code></p>",
      markdown: "Use `` **literal** and `ticks` ``",
      selectors: ["code"]
    },
    {
      html: "<p>Keep <code>  spaces  </code> and <code>`</code></p>",
      markdown: "Keep `   spaces   ` and `` ` ``",
      selectors: ["code"]
    },
    {
      html: "<p><strong>*not italic*</strong> and <em>**not bold**</em></p>",
      markdown: String.raw`**\*not italic\*** and *\*\*not bold\*\**`,
      selectors: ["strong", "em"]
    }
  ];
  for (const { html, markdown, selectors } of richCases) {
    assert.equal(await paste({ "text/html": html }), markdown, html);
    const before = await evaluate(`${input}.textContent`);
    await evaluate(`${input}.value = ${input}.value`);
    assert.equal(await evaluate(`${input}.value`), markdown, `Restoring Markdown: ${html}`);
    assert.equal(await evaluate(`${input}.textContent`), before, `Restoring visible text: ${html}`);
    for (const selector of selectors) {
      assert.equal(await evaluate(`Boolean(${input}.querySelector(${JSON.stringify(selector)}))`), true, selector);
    }
  }
  await evaluate(`
    ${input}.innerHTML = '<p><span style="font-weight:bold;font-style:italic">Both</span></p>';
    ${input}.dispatchEvent(new InputEvent("input", { inputType: "formatBold", bubbles: true }));
  `);
  assert.equal(await evaluate(`${input}.value`), "***Both***");
  assert.equal(await evaluate(`${input}.querySelector("strong em")?.textContent`), "Both");

  const tableMarkdown = "| Group | Decision |\n| --- | :---: |\n| **9 modules** | Uses a \\| pipe |";
  const tableHtml = "<table><thead><tr><th>Group</th><th style=\"text-align:center\">Decision</th></tr></thead>" +
    "<tbody><tr><td><strong>9 modules</strong></td><td style=\"text-align:center\">Uses a | pipe</td></tr></tbody></table>";
  const tableCells = `[...${input}.querySelectorAll("table tr")].map((row) => [...row.cells].map((cell) => cell.textContent))`;
  for (const data of [{ "text/html": tableHtml, "text/plain": tableMarkdown }, { "text/plain": tableMarkdown }]) {
    assert.equal(await paste(data), `${tableMarkdown}\n`, JSON.stringify(data));
    assert.deepEqual(await evaluate(tableCells), [["Group", "Decision"], ["9 modules", "Uses a | pipe"]]);
    assert.equal(await evaluate(`${input}.querySelector("td strong")?.textContent`), "9 modules");
    assert.equal(await evaluate(`${input}.querySelector("th[data-align='center']")?.textContent`), "Decision");
  }
  await evaluate(`${input}.insertClipboard({ text: "After" })`);
  assert.equal(await evaluate(`${input}.value`), `${tableMarkdown}\nAfter`);
  await evaluate(`
    (() => {
      const cell = ${input}.querySelectorAll("td")[1];
      window.getSelection().collapse(cell.firstChild, 4);
      ${input}.insertClipboard({ html: "<p>One</p><p>Two</p>" });
      ${input}.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
      ${input}.insertClipboard({ text: "Below" });
    })()
  `);
  assert.equal(await evaluate(`${input}.querySelectorAll("td")[1].textContent`), "UsesOne Two a | pipe");
  assert.equal(await evaluate(`${input}.value`),
    "| Group | Decision |\n| --- | :---: |\n| **9 modules** | UsesOne Two a \\| pipe |\nBelow\nAfter");
});

test("indents list subtrees without flattening their descendants", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const { press, shift } = composerHelpers(command, sessionId);
  const input = `document.querySelector("#prompt-input")`;
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await waitFor(`!${input}.disabled`);
  const cases = [
    {
      original: "- A\n- B\n  - C\n    1. Grandchild\n- D",
      indented: "- A\n  - B\n    - C\n      1. Grandchild\n- D"
    },
    {
      original: "- A\n  - Existing\n- B\n  3. C\n     - Grandchild\n- D",
      indented: "- A\n  - Existing\n  - B\n    3. C\n       - Grandchild\n- D"
    },
    {
      original: "3. A\n4. B\n   7. C\n      - Grandchild\n5. D",
      indented: "3. A\n   1. B\n      7. C\n         - Grandchild\n4. D"
    }
  ];
  for (const { original, indented } of cases) {
    await evaluate(`
      ${input}.value = ${JSON.stringify(original)};
      ${input}.focus();
      ${input}.setSelectionRange(${input}.value.indexOf("B"), ${input}.value.indexOf("B"));
    `);
    const children = await evaluate(`${input}.querySelectorAll(":scope > ul > li, :scope > ol > li")[1].innerHTML`);
    await press("Tab");
    assert.equal(await evaluate(`${input}.value`), indented);
    assert.equal(await evaluate(`[...${input}.querySelectorAll("li")].find((item) => item.firstChild.textContent === "B").innerHTML`), children);
    await evaluate(`${input}.undo()`);
    assert.equal(await evaluate(`${input}.value`), original);
    await evaluate(`${input}.redo()`);
    assert.equal(await evaluate(`${input}.value`), indented);
    await press("Tab", shift);
    assert.equal(await evaluate(`${input}.value`), original);
  }
});

test("preserves literal Markdown and its selection offsets through draft and history round trips", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true, nativeMessages: true, nativeHistory: { events: [] }
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const input = `document.querySelector("#prompt-input")`;
  const session = `document.querySelector('button.session-item[data-session-id="${server.sessionId}"]')`;
  await waitFor(`Boolean(${session})`);
  await evaluate(`${session}.click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false" && !${input}.disabled`);
  const html = [
    "<p><strong>Example:</strong> literally **not bold** and _underscores_ and ~~not struck~~.</p>",
    "<p># Not a heading<br>- Not a list<br>1. Not numbered<br>&gt; Not a quote<br>---<br>[not a link](https://example.com)<br>literal \\ * `</p>",
    "<p><code>**code** _raw_ \\</code></p>"
  ].join("");
  const markdown = [
    String.raw`**Example:** literally \*\*not bold\*\* and \_underscores\_ and \~\~not struck\~\~.`,
    "",
    String.raw`\# Not a heading`,
    String.raw`\- Not a list`,
    String.raw`1\. Not numbered`,
    String.raw`\> Not a quote`,
    String.raw`\---`,
    String.raw`\[not a link\](https://example.com)`,
    "literal \\\\ \\* \\`",
    "",
    "`**code** _raw_ \\`"
  ].join("\n");
  await evaluate(`
    ${input}.focus();
    ${input}.insertClipboard({ html: ${JSON.stringify(html)} });
    ${input}.dispatchEvent(new Event("input", { bubbles: true }));
  `);
  assert.equal(await evaluate(`${input}.value`), markdown);
  const visible = await evaluate(`${input}.textContent`);
  await evaluate(`${input}.value = ${input}.value`);
  assert.equal(await evaluate(`${input}.textContent`), visible);
  assert.equal(await evaluate(`${input}.querySelectorAll("strong").length`), 1);
  assert.equal(await evaluate(`${input}.querySelector("h1, ul, ol, blockquote, hr, a, em, del, s")`), null);
  assert.equal(await evaluate(`${input}.value`), markdown);
  await evaluate(`document.querySelector("#new-chat").click()`);
  await waitFor(`${input}.value === ""`);
  await evaluate(`${session}.click()`);
  await waitFor(`${input}.value === ${JSON.stringify(markdown)} && !${input}.disabled`);
  assert.equal(await evaluate(`${input}.textContent`), visible);
  await evaluate(`document.querySelector("#composer").requestSubmit()`);
  await server.waitForPrompt(markdown);
  const message = `document.querySelector(".message.user .message-text")`;
  await waitFor(`document.querySelector("#messages").textContent.includes("Done.")`);
  assert.equal(await evaluate(`${message}.textContent`), visible);
  assert.equal(await evaluate(`${message}.querySelectorAll("strong").length`), 1);
  assert.equal(await evaluate(`${message}.querySelector("h1, ul, ol, blockquote, hr, a, em, del, s")`), null);
  const historyHtml = await evaluate(`${message}.innerHTML`);
  await evaluate(`window.beforeLiteralReload = true`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeLiteralReload && Boolean(${message}) &&
    document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  assert.equal(await evaluate(`${message}.innerHTML`), historyHtml);

  const suffix = " a*b_c\\d";
  await evaluate(`
    ${input}.value = "";
    ${input}.focus();
    ${input}.insertClipboard({ html: ${JSON.stringify(`<p><strong>Title</strong>${suffix}</p>`)} });
  `);
  for (let offset = 0; offset <= suffix.length; offset += 1) {
    const expectedOffset = "**Title**".length + suffix.slice(0, offset).replace(/[\\*_]/g, "\\$&").length;
    await evaluate(`window.getSelection().collapse(${input}.querySelector("p").lastChild, ${offset})`);
    assert.equal(await evaluate(`${input}.selectionStart`), expectedOffset, `DOM offset ${offset}`);
    await evaluate(`${input}.setSelectionRange(${expectedOffset}, ${expectedOffset})`);
    assert.equal(await evaluate(`${input}.selectionStart`), expectedOffset, `Markdown offset ${expectedOffset}`);
  }
  await evaluate(`
    const node = ${input}.querySelector("p").lastChild;
    window.getSelection().setBaseAndExtent(node, 2, node, 3);
    ${input}.setRangeText("X", ${input}.selectionStart, ${input}.selectionEnd, "end");
  `);
  assert.equal(await evaluate(`${input}.textContent`), "Title aXb_c\\d");
  assert.equal(await evaluate(`${input}.value`), String.raw`**Title** aXb\_c\\d`);
});

test("keeps dictation outside completed inline formatting at DOM and Markdown boundaries", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, mockSpeechRecognition);
  const input = `document.querySelector("#prompt-input")`;
  const button = `document.querySelector("#voice-input")`;
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await waitFor(`!${input}.disabled && ${button}.dataset.state === "idle"`);
  const cases = [
    { html: "<strong>Bold</strong>", markdown: "**Bold**" },
    { html: "<em>Italic</em>", markdown: "*Italic*" },
    { html: "<s>Old</s>", markdown: "~~Old~~" },
    { html: "<code>code</code>", markdown: "`code`" },
    { html: '<a href="https://example.com">Link</a>', markdown: "[Link](https://example.com)" },
    { html: "<strong><em>Both</em></strong>", markdown: "***Both***" }
  ];
  for (const { html, markdown } of cases) {
    await evaluate(`
      ${input}.value = "";
      ${input}.focus();
      ${input}.insertClipboard({ html: ${JSON.stringify(`<p>${html}</p>`)} });
    `);
    assert.equal(await evaluate(`${input}.selectionStart`), markdown.length, `After pasting ${html}`);
    assert.equal(await evaluate(`${input}.selectionEnd`), markdown.length);
    await evaluate(`${input}.value = ${input}.value; ${input}.setSelectionRange(${markdown.length}, ${markdown.length})`);
    assert.equal(await evaluate(`${input}.selectionStart`), markdown.length, `After restoring ${html}`);
    await evaluate(`${button}.click()`);
    await waitFor(`${button}.dataset.state === "recording"`);
    await evaluate(`window.speechRecognitionTest.instances.at(-1).emit([{ transcript: "more", isFinal: false }])`);
    assert.equal(await evaluate(`${input}.value`), `${markdown} more`);
    await evaluate(`window.speechRecognitionTest.instances.at(-1).emit([{ transcript: "more words", isFinal: true }])`);
    assert.equal(await evaluate(`${input}.value`), `${markdown} more words`);
    assert.equal(await evaluate(`${input}.querySelector("p").lastChild.data`), " more words");
    await evaluate(`${button}.click()`);
    await waitFor(`${button}.dataset.state === "idle"`);
  }
  await evaluate(`
    ${input}.value = "***Both***";
    ${input}.focus();
    window.getSelection().collapse(${input}.querySelector("em").firstChild, 4);
  `);
  assert.equal(await evaluate(`${input}.selectionStart`), 7);
  await evaluate(`window.getSelection().collapse(${input}.querySelector("strong"), 1)`);
  assert.equal(await evaluate(`${input}.selectionStart`), 8);
  await evaluate(`window.getSelection().collapse(${input}.querySelector("p"), 1)`);
  assert.equal(await evaluate(`${input}.selectionStart`), 10);
  await evaluate(`${input}.setSelectionRange(0, 0)`);
  assert.equal(await evaluate(`${input}.selectionStart`), 0);
});

test("preserves rich composer drafts through switching, dictation, replacement, and file paste", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, mockSpeechRecognition);
  const input = `document.querySelector("#prompt-input")`;
  const session = `document.querySelector('button.session-item[data-session-id="${server.sessionId}"]')`;
  await waitFor(`Boolean(${session})`);
  await evaluate(`${session}.click()`);
  await waitFor(`!${input}.disabled && document.querySelector("#messages").textContent.includes("GoCD")`);
  const draft = "**Intro**\n\n3. First\n   continued\n   - Nested\n4. Second";
  await evaluate(`
    ${input}.value = ${JSON.stringify(draft)};
    ${input}.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#new-chat").click();
  `);
  await waitFor(`${input}.value === ""`);
  await evaluate(`${session}.click()`);
  await waitFor(`${input}.value === ${JSON.stringify(draft)} && !${input}.disabled`);
  assert.equal(await evaluate(`${input}.querySelector("strong")?.textContent`), "Intro");
  assert.equal(await evaluate(`${input}.querySelector("ol > li > ul > li")?.textContent`), "Nested");

  await evaluate(`
    ${input}.setSelectionRange(${input}.value.length, ${input}.value.length);
    document.querySelector("#voice-input").click();
  `);
  await waitFor(`document.querySelector("#voice-input").dataset.state === "recording"`);
  await evaluate(`window.speechRecognitionTest.instances[0].emit([
    { transcript: "more detail", isFinal: true }
  ])`);
  assert.equal(await evaluate(`${input}.value`), `${draft} more detail`);
  assert.equal(await evaluate(`${input}.querySelector("strong")?.textContent`), "Intro");
  await evaluate(`document.querySelector("#voice-input").click()`);
  await waitFor(`document.querySelector("#voice-input").dataset.state === "idle"`);

  await evaluate(`
    (() => {
      const input = ${input};
      input.focus();
      input.setSelectionRange(0, input.value.length);
      const transfer = new DataTransfer();
      transfer.setData("text/html", "<p><b>Attached</b> note</p>");
      transfer.setData("text/plain", "Attached note");
      transfer.items.add(new File(["file content"], "pasted.txt", { type: "text/plain" }));
      input.dispatchEvent(new ClipboardEvent("paste", {
        clipboardData: transfer, bubbles: true, cancelable: true
      }));
    })()
  `);
  await waitFor(`document.querySelector("#attachment-list").textContent.includes("pasted.txt")`);
  assert.equal(await evaluate(`${input}.value`), "**Attached** note");
  await evaluate(`${input}.undo()`);
  assert.equal(await evaluate(`${input}.value`), `${draft} more detail`);
  await evaluate(`${input}.redo()`);
  assert.equal(await evaluate(`${input}.value`), "**Attached** note");
  await evaluate(`document.querySelector("#composer").requestSubmit()`);
  await server.waitForPrompt("**Attached** note");
  await waitFor(`document.querySelector("#messages").textContent.includes("Done.")`);
});

test("renders user Markdown in live and restored history, rich copies, and selection sources", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const nestedEmphasisMarkdown = "**bold *italic*** and *italic **bold*** and __bold _italic___ and _italic __bold___";
  const historicalPrompt = [
    "# Instructions",
    "",
    "**Rules:**",
    "",
    "3. **English:** Translate `word`.",
    "   - **Informal:** *du / ihr*",
    "   - **Formal:** *Sie*",
    "4. Continue",
    "   on a second line.",
    "",
    "> Keep it simple.",
    "",
    "```js",
    "const value = '<script>literal</script>';",
    "```",
    "",
    "***Bold italic*** and `` `ticks` ``.",
    nestedEmphasisMarkdown,
    "",
    "[Reference](https://example.com)",
    "<script>window.userMarkupExecuted = true</script>",
    "[Unsafe](javascript:alert(1))"
  ].join("\n");
  const assistantCode = [
    "gh api \\",
    "  -H 'X-GitHub-Api-Version: 2026-03-10' \\",
    '  "/users/$(gh api user --jq .login)/settings/billing/ai_credit/usage" \\',
    "  -f year=2026 -f month=10 \\",
    "  --jq '[.usageItems[].grossQuantity] | add // 0'"
  ].join("\n");
  const assistantTable = "| Group | Decision |\n| --- | ---: |\n| **9 modules** | Enabled `a|b` and \\| pipes |";
  const events = nativeHistoryEvents().map((event) => {
    if (event.id === "persisted-assistant-event") {
      assert.ok(isRecord(event.data));
      return {
        ...event,
        data: {
          ...event.data,
          content: `Native historical reply\n\n${nestedEmphasisMarkdown}\n\n\`\`\`sh\n${assistantCode}\n\`\`\`\n\n${assistantTable}`
        }
      };
    }
    if (event.type !== "user.message") return event;
    assert.ok(isRecord(event.data));
    return { ...event, data: { ...event.data, content: historicalPrompt } };
  });
  const server = await startTestServer(t, {
    existingSession: true, nativeMessages: true, nativeHistory: { events }
  });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    window.clipboardWrites = [];
    Object.defineProperty(navigator, "clipboard", {
      value: {
        async write(items) {
          const item = items[0];
          window.clipboardWrites.push({
            text: await (await item.getType("text/plain")).text(),
            html: await (await item.getType("text/html")).text()
          });
        }
      }
    });
  `);
  await command("Emulation.setDeviceMetricsOverride", {
    width: 1200, height: 900, deviceScaleFactor: 1, mobile: false
  }, sessionId);
  const users = `[...document.querySelectorAll(".message.user .message-text")]`;
  const input = `document.querySelector("#prompt-input")`;
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Native historical reply")`);
  await evaluate(`${input}.value = ${JSON.stringify(nestedEmphasisMarkdown)}`);
  const nestedText = ["italic", "bold", "italic", "bold"];
  assert.deepEqual(await evaluate(`[...${input}.querySelectorAll("strong em, em strong")].map((node) => node.textContent)`), nestedText);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".message.assistant .message-body strong em, .message.assistant .message-body em strong")].map((node) => node.textContent)`), nestedText);
  await evaluate(`${input}.value = ""`);
  assert.deepEqual(await evaluate(`
    (() => {
      const text = ${users}[0];
      return {
        heading: text.querySelector("h1")?.textContent,
        title: text.querySelector("p > strong")?.textContent,
        start: text.querySelector("ol")?.getAttribute("start"),
        nested: [...text.querySelectorAll("ol > li > ul > li")]
          .map((item) => item.textContent),
        continuation: text.querySelector("ol > li:last-child")?.innerHTML,
        code: [...text.querySelectorAll("code")].map((code) => code.textContent),
        combined: text.querySelector("strong em")?.textContent,
        nestedEmphasis: [...text.querySelectorAll("strong em, em strong")].map((node) => node.textContent),
        quote: text.querySelector("blockquote")?.textContent,
        link: text.querySelector("a")?.getAttribute("href"),
        unsafe: Boolean(text.querySelector("script, [href^='javascript:']")) ||
          Boolean(window.userMarkupExecuted),
        whitespace: getComputedStyle(text).whiteSpace,
        lastMargin: getComputedStyle(text.lastElementChild).marginBottom
      };
    })()
  `), {
    heading: "Instructions", title: "Rules:", start: "3",
    nested: ["Informal: du / ihr", "Formal: Sie"],
    continuation: "Continue<br>on a second line.",
    code: ["word", "const value = '<script>literal</script>';", "`ticks`"],
    combined: "Bold italic", nestedEmphasis: ["Bold italic", "italic", "bold", "italic", "bold"],
    quote: "Keep it simple.", link: "https://example.com/",
    unsafe: false, whitespace: "normal", lastMargin: "0px"
  });
  assert.equal(await evaluate(`document.querySelector(".message.user .message-attachment-image")?.alt`), "diagram.png");
  const historicalHtml = await evaluate(`${users}[0].innerHTML`);
  await evaluate(`document.querySelector(".message.user .message-copy").click()`);
  await waitFor(`window.clipboardWrites.length === 1`);
  assert.equal(await evaluate(`window.clipboardWrites[0].text`), `${historicalPrompt}\n\nAttachments: diagram.png`);
  assert.equal(await evaluate(`window.clipboardWrites[0].html.includes("<strong>Rules:</strong>")`), true);
  assert.equal(await evaluate(`window.clipboardWrites[0].html.includes("code-copy")`), false);
  await evaluate(`document.querySelector(".message.assistant .code-copy").click()`);
  await waitFor(`window.clipboardWrites.length === 2`);
  assert.equal(await evaluate(`window.clipboardWrites[1].text`), assistantCode);
  assert.equal(await evaluate(`window.clipboardWrites[1].html.includes("<pre><code>")`), true);
  assert.equal(await evaluate(`window.clipboardWrites[1].html.includes("code-copy")`), false);
  assert.equal(await evaluate(`document.querySelector(".message.assistant .code-copy").getAttribute("aria-label")`), "Code copied");
  await evaluate(`document.querySelector(".message.assistant .message-copy").click()`);
  await waitFor(`window.clipboardWrites.length === 3`);
  assert.equal(await evaluate(`window.clipboardWrites[2].text.includes(${JSON.stringify(assistantCode)})`), true);
  assert.equal(await evaluate(`window.clipboardWrites[2].html.includes("code-copy")`), false);
  assert.equal(await evaluate(`window.clipboardWrites[2].html.includes("table-copy")`), false);
  assert.equal(await evaluate(`
    (() => {
      const block = document.querySelector(".message.assistant .code-block");
      return block.querySelector(".code-copy").getBoundingClientRect().bottom <=
        block.querySelector("pre").getBoundingClientRect().top;
    })()
  `), true);
  await evaluate(`document.querySelector(".message.assistant .table-copy").click()`);
  await waitFor(`window.clipboardWrites.length === 4`);
  assert.equal(await evaluate(`window.clipboardWrites[3].text`),
    "| Group | Decision |\n| --- | ---: |\n| 9 modules | Enabled a\\|b and \\| pipes |");
  assert.equal(await evaluate(`window.clipboardWrites[3].html.startsWith("<table>")`), true);
  assert.equal(await evaluate(`document.querySelector(".message.assistant .table-copy").getAttribute("aria-label")`), "Table copied");
  assert.equal(await evaluate(`
    (() => {
      ${input}.value = "";
      ${input}.focus();
      ${input}.insertClipboard(window.clipboardWrites[3]);
      return ${input}.value;
    })()
  `), `${assistantTable}\n`);
  assert.equal(await evaluate(`${input}.querySelectorAll("table th, table td").length`), 4);
  await evaluate(`${input}.value = ""`);

  await evaluate(`
    (() => {
      const input = ${input};
      input.focus();
      const transfer = new DataTransfer();
      transfer.setData("text/html",
        "<h2>Live prompt</h2><p><b>Keep</b> this formatting</p><ol><li>First<ul><li>Nested</li></ul></li><li>Second</li></ol>");
      input.dispatchEvent(new ClipboardEvent("paste", {
        clipboardData: transfer, bubbles: true, cancelable: true
      }));
      window.sentRichPrompt = input.value;
      document.querySelector("#composer").requestSubmit();
    })()
  `);
  const sentPrompt = await evaluate(`window.sentRichPrompt`);
  assert.equal(typeof sentPrompt, "string");
  await server.waitForPrompt(String(sentPrompt));
  await waitFor(`${users}.length === 2 && document.querySelector("#messages").textContent.includes("Done.")`);
  assert.equal(await evaluate(`${users}[1].querySelector("h2")?.textContent`), "Live prompt");
  assert.equal(await evaluate(`${users}[1].querySelector("p > strong")?.textContent`), "Keep");
  assert.equal(await evaluate(`${users}[1].querySelector("ol > li > ul > li")?.textContent`), "Nested");
  const liveHtml = await evaluate(`${users}[1].innerHTML`);

  await evaluate(`window.beforeRichHistoryReload = true`);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeRichHistoryReload && ${users}.length === 2 &&
    document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  assert.equal(await evaluate(`${users}[0].innerHTML`), historicalHtml);
  assert.equal(await evaluate(`${users}[1].innerHTML`), liveHtml);
  assert.equal(await evaluate(`document.querySelector(".message.user .message-attachment-image")?.alt`), "diagram.png");

  await evaluate(`
    (() => {
      const paragraph = ${users}[1].querySelector("p");
      paragraph.scrollIntoView({ block: "center" });
      document.querySelector("#messages").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    })()
  `);
  await waitFor(`!document.querySelector("#selection-actions").hidden`);
  const question = "Explain this.\nGive an example.";
  await evaluate(`
    document.querySelector("#ask-selection").click();
  `);
  await command("Input.insertText", { text: "Explain this." }, sessionId);
  await command("Input.dispatchKeyEvent", {
    type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 8, text: "\r"
  }, sessionId);
  await command("Input.dispatchKeyEvent", {
    type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 8
  }, sessionId);
  await command("Input.insertText", { text: "Give an example." }, sessionId);
  assert.equal(await evaluate(`document.querySelector("#selection-question-input").value`), question);
  const promptCount = (await server.requests()).filter((request) => request.method === "session/prompt").length;
  await evaluate(`document.querySelector("#add-selection-question").click()`);
  assert.equal(await evaluate(`document.querySelector("#selection-list .selection-card-question")?.textContent`), question);
  assert.equal((await server.requests()).filter((request) => request.method === "session/prompt").length, promptCount);
  await evaluate(`document.querySelector("#composer").requestSubmit()`);
  await server.waitForPrompt("Selected passages from the conversation:\nSelection 1:\nQuestion: Explain this.\n  Give an example.\n> Keep this formatting");
  await waitFor(`document.querySelectorAll(".message.assistant").length === 3 &&
    document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`
    localStorage.removeItem("copilot-web-selection-messages");
    window.beforeSelectionSourceReload = true;
  `);
  await command("Page.reload", {}, sessionId);
  await waitFor(`!window.beforeSelectionSourceReload &&
    document.querySelector(".message-selection-pair .selection-card-question")?.textContent === ${JSON.stringify(question)}`);
  await evaluate(`document.querySelector(".message-selection-pair").click()`);
  await waitFor(`(window.CSS.highlights?.get("copilot-web-source-selection")
    ? [...window.CSS.highlights.get("copilot-web-source-selection")].map((range) => range.toString()).join("")
    : window.getSelection().toString()) === "Keep this formatting"`);
});

test("keeps the rich composer readable and bounded in light and dark themes", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const server = await startTestServer(t);
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const input = `document.querySelector("#prompt-input")`;
  const ready = `Boolean(customElements.get("prompt-editor")) &&
    Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]')) &&
    !${input}.disabled`;
  await waitFor(ready);
  const text = "**Follow these rules**\n\n1. *One* sentence with `code`\n   - Nested point\n2. Next point\n\n> A useful quote\n\n```js\nconst value = 1;\n```";
  for (const theme of ["light", "dark"]) {
    await evaluate(`
      localStorage.setItem("copilot-web-theme", ${JSON.stringify(theme)});
      window.beforeComposerThemeReload = true;
    `);
    await command("Page.reload", {}, sessionId);
    await waitFor(`!window.beforeComposerThemeReload && (${ready})`);
    assert.equal(await evaluate(`document.documentElement.dataset.theme`), theme);
    for (const width of [1280, 390]) {
      await command("Emulation.setDeviceMetricsOverride", {
        width, height: 900, deviceScaleFactor: 1, mobile: false
      }, sessionId);
      await evaluate(`
        ${input}.value = ${JSON.stringify(text)};
        ${input}.dispatchEvent(new Event("input", { bubbles: true }));
        ${input}.scrollTop = 0;
      `);
      assert.deepEqual(await evaluate(`
        (() => {
          const input = ${input};
          const bounds = input.getBoundingClientRect();
          const composer = document.querySelector("#composer").getBoundingClientRect();
          const styles = getComputedStyle(input);
          return {
            boundedHeight: bounds.height <= 130 && bounds.height >= 36,
            contained: bounds.left >= composer.left && bounds.right <= composer.right,
            fitsViewport: composer.left >= 0 && composer.right <= innerWidth,
            scrollable: styles.overflowY === "auto" && input.scrollHeight > input.clientHeight,
            bold: getComputedStyle(input.querySelector("strong")).fontWeight >= 600,
            italic: getComputedStyle(input.querySelector("em")).fontStyle === "italic",
            listMarkers: getComputedStyle(input.querySelector("ul")).listStyleType !== "none",
            color: styles.color
          };
        })()
      `), {
        boundedHeight: true, contained: true, fitsViewport: true, scrollable: true,
        bold: true, italic: true, listMarkers: true,
        color: theme === "light" ? "rgb(29, 34, 48)" : "rgb(241, 243, 245)"
      }, `${theme}, ${width}px`);
      await evaluate(`
        ${input}.value = "";
        ${input}.dispatchEvent(new Event("input", { bubbles: true }));
      `);
      assert.equal(await evaluate(`${input}.classList.contains("is-empty") &&
        getComputedStyle(${input}, "::before").content.includes("Message Copilot") &&
        ${input}.getBoundingClientRect().height === 36`), true);
    }
  }
});
});

function turnEvent(type: "assistant.turn_start" | "assistant.turn_end", turnId: string): JsonObject {
  return {
    id: `${turnId}-${type.slice("assistant.turn_".length)}`,
    type,
    parentId: null,
    data: { turnId }
  };
}

// One prompt answered by two model turns: the first requests a tool, the second is the final reply.
// The copied history carries 1.75 credits of usage and a 5-credit session limit.
function branchingConversationEvents({ runningPrompt = false }: { runningPrompt?: boolean } = {}): JsonObject[] {
  return [
    nativeTranscriptEvent("user.message", "branch-question", "Question", 0),
    turnEvent("assistant.turn_start", "turn-1"),
    nativeTranscriptEvent("assistant.message", "branch-tool-reply", "Checking", 1, {
      toolRequests: [{ toolCallId: "branch-call", name: "bash" }]
    }),
    { id: "branch-tool-done", type: "tool.execution_complete", parentId: null, data: { toolCallId: "branch-call", success: true } },
    turnEvent("assistant.turn_end", "turn-1"),
    { id: "branch-limit", type: "session.session_limits_changed", parentId: null, data: { sessionLimits: { maxAiCredits: 5 } } },
    { id: "branch-checkpoint", type: "session.usage_checkpoint", parentId: null, data: { totalNanoAiu: 1_500_000_000 } },
    { id: "branch-record", type: "session.usage_record", parentId: null, data: { usage: { copilotUsage: { totalNanoAiu: 250_000_000 } } } },
    turnEvent("assistant.turn_start", "turn-2"),
    nativeTranscriptEvent("assistant.message", "branch-final-reply", "Final answer", 2),
    turnEvent("assistant.turn_end", "turn-2"),
    { id: "branch-usage", type: "session.usage_checkpoint", parentId: null, data: {} },
    ...(runningPrompt ? [
      nativeTranscriptEvent("user.message", "branch-running", "Keep going", 3),
      turnEvent("assistant.turn_start", "turn-3")
    ] : [])
  ];
}

function twoAnswerConversationEvents(): JsonObject[] {
  return [
    nativeTranscriptEvent("user.message", "earlier-question", "First question", 0),
    turnEvent("assistant.turn_start", "turn-a"),
    nativeTranscriptEvent("assistant.message", "earlier-final", "Earlier answer about parsing", 1),
    turnEvent("assistant.turn_end", "turn-a"),
    { id: "earlier-usage", type: "session.usage_checkpoint", parentId: null, data: {} },
    nativeTranscriptEvent("user.message", "latest-question", "Second question", 2),
    turnEvent("assistant.turn_start", "turn-b"),
    nativeTranscriptEvent("assistant.message", "latest-final", "Latest answer", 3),
    turnEvent("assistant.turn_end", "turn-b"),
    { id: "latest-usage", type: "session.usage_checkpoint", parentId: null, data: {} }
  ];
}

async function selectMessageBody(evaluate: (expression: string) => Promise<unknown>, bodySelector: string): Promise<void> {
  await evaluate(`(() => {
    const body = document.querySelector(${JSON.stringify(bodySelector)});
    document.querySelector("#messages").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    const range = document.createRange();
    range.selectNodeContents(body);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  })()`);
}

function longConversationEvents(count: number, content = "Stored message"): JsonObject[] {
  return Array.from({ length: count }, (_, index) => nativeTranscriptEvent(
    index % 2 === 0 ? "user.message" : "assistant.message",
    `paged-${index}`,
    `${content} ${index}`,
    index
  ));
}

async function scrollUpAndWaitForHistory(
  evaluate: (expression: string) => Promise<unknown>,
  waitFor: (expression: string) => Promise<void>
): Promise<boolean> {
  await evaluate(`(() => {
    window.historyLoadObserved = false;
    window.historyLoadComplete = false;
    const messages = document.querySelector("#messages");
    const observer = new MutationObserver(() => {
      if (messages.querySelector("#history-loading")) {
        window.historyLoadObserved = true;
      } else if (window.historyLoadObserved) {
        observer.disconnect();
        window.clearTimeout(window.historyLoadTimeout);
        window.historyLoadComplete = true;
      }
    });
    window.historyLoadTimeout = window.setTimeout(() => {
      observer.disconnect();
      window.historyLoadComplete = true;
    }, 500);
    if (messages.querySelector("#history-loading")) {
      window.historyLoadObserved = true;
    }
    observer.observe(messages, { childList: true, subtree: true });
    messages.scrollTop = messages.scrollHeight;
    messages.dispatchEvent(new Event("scroll"));
    messages.scrollTop = Math.min(120, Math.floor(messages.scrollTop / 2));
    messages.dispatchEvent(new Event("scroll"));
  })()`);
  await waitFor("window.historyLoadComplete");
  return await evaluate("window.historyLoadObserved === true") === true;
}

test("pages display history without changing the native transcript, session ID, or prompt", async (t) => {
  const events = longConversationEvents(240);
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeReplay: true,
    nativeHistory: { events }
  });
  const before = await server.nativeHistory();
  const stream = openEventStream(server.baseUrl, server.headers);
  t.after(stream.close);
  const streamDeadline = Date.now() + 2000;
  while (!stream.events.some((event) => event.event === "ready")) {
    assert.ok(Date.now() < streamDeadline, "The event stream did not connect");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const loadedResponse = await server.post("load", { historyPaging: true, context: "default" });
  assert.equal(loadedResponse.status, 200);
  const loaded: unknown = await loadedResponse.json();
  assert.ok(isRecord(loaded) && isRecord(loaded.history) && Array.isArray(loaded.nativeMessages));
  assert.equal(loaded.nativeMessages.length, 20);
  assert.equal(loaded.nativeMessages[0]?.messageId, "paged-220");
  assert.equal(loaded.history.hasMore, true);
  assert.equal(loaded.history.replayMode, "native");
  const nativeReads = (await server.historyReads()).filter((request) => (
    isRecord(request) && request.sessionId === server.sessionId
  ));
  assert.equal(nativeReads.length, 1, "Initial hydration must only read one native page");
  assert.equal(isRecord(nativeReads[0]) && nativeReads[0].direction, "backward");
  assert.equal(stream.events.some((event) => event.event === "session-update" &&
    isRecord(event.data) && event.data._replay === true), false);
  assert.equal(stream.events.some((event) => event.event === "native-message"), false);
  assert.deepEqual(loaded.liveNativeMessages, []);

  let cursor = String(loaded.history.cursor);
  const ids = loaded.nativeMessages.filter(isRecord).map((message) => message.messageId);
  for (let index = 0; index < 10; index += 1) {
    const response = await fetch(`${server.baseUrl}/api/sessions/${server.sessionId}/history?${
      new URLSearchParams({ cursor })
    }`, { headers: server.headers });
    assert.equal(response.status, 200);
    const page: unknown = await response.json();
    assert.ok(isRecord(page) && isRecord(page.history) && Array.isArray(page.nativeMessages));
    ids.unshift(...page.nativeMessages.filter(isRecord).map((message) => message.messageId));
    cursor = String(page.history.cursor);
  }
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(await server.nativeHistory(), before);
  const callsBeforePrompt = await server.requests();
  assert.equal(callsBeforePrompt.filter((request) => request.method === "session/load").length, 1);
  assert.equal(callsBeforePrompt.some((request) => request.method === "session/new"), false);
  assert.equal(callsBeforePrompt.some((request) => request.method === "session/close"), false);
  const text = "Use the original conversation, including its oldest decisions.";
  assert.equal((await server.post("messages", { text })).status, 200);
  const prompts = (await server.requests()).filter((request) => request.method === "session/prompt");
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]?.sessionId, server.sessionId);
  assert.equal(prompts[0]?.text, text);
  assert.equal(prompts[0]?.prompt, undefined, "No browser transcript may be appended to the prompt");
});

test("falls back to persisted chat when a complete ACP replay has no alignable messages", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const events = [
    nativeTranscriptEvent("user.message", "native-user", "Persisted user message", 0, {
      testAcpHidden: true
    }),
    nativeTranscriptEvent("assistant.message", "native-assistant", "Persisted Copilot answer", 1, {
      testAcpHidden: true
    }),
    nativeTranscriptEvent("assistant.message", "acp-empty-assistant", "", 2, {
      testNativeHidden: true,
      testAcpEmptyMessage: true,
      toolRequests: [{ toolCallId: "acp-empty-tool", name: "read_file" }]
    })
  ];
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Persisted user message") &&
    document.querySelector("#messages").textContent.includes("Persisted Copilot answer")`);
  assert.equal(await evaluate(`document.querySelectorAll(".message.user").length`), 1);
  assert.equal(await evaluate(`document.querySelectorAll(".message.assistant").length`), 1);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("replays the complete same session when both paged and full native history reads fail", async (t) => {
  const events = longConversationEvents(600, "Complete ACP fallback ".repeat(25));
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events }
  });
  assert.equal((await server.post("load", { historyPaging: true })).status, 200);
  await server.historyReadFailure(true);
  const response = await server.post("load", { historyPaging: true });
  assert.equal(response.status, 200);
  const loaded: unknown = await response.json();
  assert.ok(isRecord(loaded) && Array.isArray(loaded.replayUpdates));
  assert.equal(loaded.history, undefined);
  assert.equal(loaded.nativeMessagesActive, false);
  const oldestMessage = isRecord(events[0]?.data) ? events[0].data.content : undefined;
  assert.equal(typeof oldestMessage, "string");
  assert.ok(
    JSON.stringify(loaded.replayUpdates).includes(String(oldestMessage)),
    JSON.stringify({
      historyWarning: loaded.historyWarning,
      replayCount: loaded.replayUpdates.length,
      hasOldest: JSON.stringify(loaded.replayUpdates).includes("Complete ACP fallback"),
      loads: (await server.requests()).filter((request) => request.method === "session/load").length,
      closes: (await server.requests()).filter((request) => request.method === "session/close").length
    })
  );
  assert.ok(loaded.replayUpdates.length >= events.length);
  const requests = await server.requests();
  assert.equal(requests.filter((request) => request.method === "session/close").length, 1);
  assert.equal(requests.filter((request) => request.method === "session/load").length, 2);
  assert.equal(requests.some((request) => request.method === "session/new"), false);
  assert.equal(requests.some((request) => request.method === "session/prompt"), false);
  assert.deepEqual(await server.nativeHistory(), { "session-1": events });
});

test("keeps ACP-only command replies when requesting an older native-history page", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events: longConversationEvents(240) }
  });
  const initial = await (await server.post("load", { historyPaging: true })).json();
  assert.ok(isRecord(initial) && isRecord(initial.history) &&
    typeof initial.history.cursor === "string");
  assert.equal((await server.post("messages", {
    text: "/mcp reload",
    clientPromptId: "paged-command",
    reconnect: true
  })).status, 200);
  const olderResponse = await fetch(
    `${server.baseUrl}/api/sessions/${server.sessionId}/history?${new URLSearchParams({
      cursor: initial.history.cursor
    })}`,
    { headers: server.headers }
  );
  assert.equal(olderResponse.status, 200);
  const older: unknown = await olderResponse.json();
  assert.ok(isRecord(older) && Array.isArray(older.replayUpdates));
  const updates = older.replayUpdates.filter(isRecord);
  assert.ok(updates.some((entry) => entry.nativeCommand === true &&
    isRecord(entry.update) &&
    JSON.stringify(entry.update).includes("/mcp reload")));
  assert.ok(updates.some((entry) => entry.nativeCommand === true &&
    isRecord(entry.update) &&
    JSON.stringify(entry.update).includes("MCP configuration reloaded and servers restarted.")));
  const prompts = (await server.requests()).filter((request) => request.method === "session/prompt");
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]?.sessionId, server.sessionId);
  assert.equal(prompts[0]?.text, "/mcp reload");
});

test("bounds long-message history by bytes and explicitly expires cursors", async (t) => {
  const events = longConversationEvents(40, "Long message ".repeat(3000));
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events }
  });
  const loadedResponse = await server.post("load", { historyPaging: true });
  const loaded: unknown = await loadedResponse.json();
  assert.ok(isRecord(loaded) && isRecord(loaded.history) && Array.isArray(loaded.nativeMessages));
  assert.ok(loaded.nativeMessages.length < 10);
  assert.ok(Buffer.byteLength(JSON.stringify(loaded)) < 128 * 1024);
  assert.equal(loaded.history.oversized, false);
  const response = await fetch(`${server.baseUrl}/api/sessions/${server.sessionId}/history?cursor=expired`, {
    headers: server.headers
  });
  assert.equal(response.status, 410);
  const rebased = await fetch(`${server.baseUrl}/api/sessions/${server.sessionId}/history?before=paged-38`, {
    headers: server.headers
  });
  assert.equal(rebased.status, 200);
  const older: unknown = await rebased.json();
  assert.ok(isRecord(older) && Array.isArray(older.nativeMessages));
  assert.ok(older.nativeMessages.filter(isRecord).every((message) => (
    Number(String(message.messageId).slice("paged-".length)) < 38
  )));
  assert.deepEqual(await server.nativeHistory(), { "session-1": events });
});

describe("browser UI flows 8", { concurrency: 4 }, () => {
test("merges interrupted assistant replies split across history pages", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const repeatedText = "same ".repeat(12_288);
  const olderText = repeatedText;
  const newerText = `${repeatedText}continued`;
  const timestamp = "2026-10-14T10:00:00.000Z";
  const events: JsonObject[] = [
    {
      id: "split-assistant-start",
      type: "assistant.message_start",
      timestamp,
      parentId: null,
      data: { messageId: "split-assistant" }
    },
    {
      id: "split-assistant-older-delta",
      type: "assistant.message_delta",
      timestamp: "2026-10-14T10:00:01.000Z",
      parentId: null,
      data: { messageId: "split-assistant", deltaContent: olderText }
    },
    {
      id: "split-assistant-newer-delta",
      type: "assistant.message_delta",
      timestamp: "2026-10-14T10:00:02.000Z",
      parentId: null,
      data: { messageId: "split-assistant", deltaContent: newerText }
    }
  ];
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`document.querySelector(".message.assistant .message-body")?.textContent.length === ${
    newerText.length
  }`);

  assert.deepEqual(await evaluate(`(() => {
    const text = document.querySelector(".message.assistant .message-body").textContent;
    return {
      length: text.length,
      matchesNewerPage: text === "same ".repeat(${repeatedText.length / "same ".length}) + "continued"
    };
  })()`), {
    length: newerText.length,
    matchesNewerPage: true
  });
  assert.equal(await scrollUpAndWaitForHistory(evaluate, waitFor), true);
  await waitFor(`document.querySelector(".message.assistant .message-body")?.textContent.length === ${
    olderText.length + newerText.length
  }`);
  assert.deepEqual(await evaluate(`(() => {
    const text = document.querySelector(".message.assistant .message-body").textContent;
    return {
      length: text.length,
      startsWithOlder: text.startsWith("same ".repeat(${repeatedText.length / "same ".length})),
      endsWithNewer: text.endsWith("continued")
    };
  })()`), {
    length: olderText.length + newerText.length,
    startsWithOlder: true,
    endsWithNewer: true
  });
  assert.equal(await evaluate(`document.querySelectorAll("#messages > .message.assistant").length`), 1);
  assert.equal(await evaluate("window.testBrowserErrors.length"), 0);
});

test("loads older messages on upward scroll and preserves the full transcript and viewport anchor", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const events = longConversationEvents(240, "A paragraph of **formatted conversation history**. ".repeat(8));
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events, readDelayMs: 30 }
  });
  const originalHistory = await server.nativeHistory();
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("239") &&
    !document.querySelector("#send-prompt").disabled`);
  const requestsBeforePaging = await server.requests();
  assert.equal(await evaluate(`document.querySelector("#load-older-messages") === null`), true);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("One large history entry")`), false);
  assert.equal(await evaluate(`document.querySelectorAll("#messages > .message").length`), 20);
  assert.equal(await evaluate(`Array.from({ length: 20 }, (_, index) =>
    Boolean(document.querySelector(
      '[data-message-key="native:' +
        (index % 2 === 0 ? "user" : "assistant") +
        ':paged-' + (220 + index) + '"]'
    ))
  ).every(Boolean)`), true);
  assert.equal(await evaluate(`document.querySelector("#messages").scrollTop > 160`), true,
    "An opened conversation must start at its latest messages");
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("history**. 0")`), false);
  await evaluate(`(() => {
    const messages = document.querySelector("#messages");
    messages.scrollTop = 20;
    window.oldestVisibleArticle = [...messages.querySelectorAll(".message")]
      .find((article) => article.getBoundingClientRect().bottom > messages.getBoundingClientRect().top);
    window.oldestVisibleKey = window.oldestVisibleArticle?.dataset.messageKey;
    window.oldestVisibleTop = window.oldestVisibleArticle?.getBoundingClientRect().top;
  })()`);
  await waitFor(`document.querySelectorAll("#messages > .message").length > 20`);
  const preservedAnchor = await evaluate(`(() => {
    const article = [...document.querySelectorAll("#messages > .message")]
      .find((item) => item.dataset.messageKey === window.oldestVisibleKey);
    return {
      sameArticle: article === window.oldestVisibleArticle,
      delta: article ? article.getBoundingClientRect().top - window.oldestVisibleTop : null,
      scrollTop: document.querySelector("#messages").scrollTop,
      loading: Boolean(document.querySelector("#history-loading"))
    };
  })()`);
  assert.ok(isRecord(preservedAnchor));
  assert.equal(preservedAnchor.sameArticle, true, JSON.stringify(preservedAnchor));
  assert.ok(typeof preservedAnchor.delta === "number" && Math.abs(preservedAnchor.delta) < 3,
    `Prepending must retain the visible message's pixel position: ${JSON.stringify(preservedAnchor)}`);
  for (let index = 0; index < 8; index += 1) {
    await scrollUpAndWaitForHistory(evaluate, waitFor);
    assert.equal(await evaluate(`document.querySelector("#messages .transcript-spacer") === null`), true);
  }
  assert.equal(await evaluate(`document.querySelectorAll("#messages > .message").length`), 200);
  await command("Emulation.setDeviceMetricsOverride", {
    width: 390, height: 900, deviceScaleFactor: 1, mobile: false
  }, sessionId);
  await waitFor(`document.querySelectorAll("#messages > .message").length === 200`);
  await evaluate(`(() => {
    const messages = document.querySelector("#messages");
    messages.scrollTop = messages.scrollHeight;
    messages.dispatchEvent(new Event("scroll"));
  })()`);
  await waitFor(`document.querySelector("#messages").scrollHeight -
      document.querySelector("#messages").scrollTop -
      document.querySelector("#messages").clientHeight < 80`);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("239")`), true);
  assert.deepEqual(await server.nativeHistory(), originalHistory,
    "Paging must not modify the transcript Copilot uses as its session history");
  const prompt = "Continue from the original conversation.";
  await evaluate(`(() => {
    const input = document.querySelector("#prompt-input");
    input.value = ${JSON.stringify(prompt)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#composer").requestSubmit();
  })()`);
  await server.waitForPrompt(prompt);
  await waitFor(`document.querySelector("#messages").textContent.includes("Done.")`);
  const promptRequests = (await server.requests()).filter((request) => (
    request.method === "session/prompt"
  ));
  assert.equal(promptRequests.length, 1);
  assert.equal(promptRequests[0]?.sessionId, server.sessionId);
  assert.equal(promptRequests[0]?.text, prompt);
  assert.equal(promptRequests[0]?.prompt, undefined);
  const requestsAfterPrompt = await server.requests();
  assert.equal(requestsAfterPrompt.filter((request) => request.method === "session/load").length, 1);
  assert.equal(
    requestsAfterPrompt.filter((request) => request.method === "session/new").length,
    requestsBeforePaging.filter((request) => request.method === "session/new").length
  );
  assert.equal(requestsAfterPrompt.some((request) => (
    request.method === "session/close" && request.sessionId === server.sessionId
  )), false);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("renders oversized history entries without leaving a blank spacer", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const events = [
    nativeTranscriptEvent(
      "assistant.message", "oversized-before-viewport", "Large old response ".repeat(12_000), 0
    ),
    ...longConversationEvents(20)
  ];
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events, readDelayMs: 30 }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Stored message 19") &&
    !document.querySelector("#send-prompt").disabled`);
  await scrollUpAndWaitForHistory(evaluate, waitFor);
  await evaluate(`(() => {
    const messages = document.querySelector("#messages");
    messages.scrollTop = messages.scrollHeight;
    messages.dispatchEvent(new Event("scroll"));
  })()`);
  await waitFor(`Boolean(document.querySelector('[data-message-key="native:assistant:oversized-before-viewport"]'))`);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("One large history entry")`), false);
  assert.equal(await evaluate(`document.querySelector("#messages .transcript-spacer") === null`), true);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("Stored message 1")`), true);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("keeps inactive transcripts and drafts without replacing native sessions", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, {
    profileSessions: true,
    nativeMessages: true,
    nativeHistory: { events: [] }
  });
  const ids = [server.sessionId];
  for (let index = 0; index < 5; index += 1) {
    ids.push(await server.createSession());
  }
  for (const [index, id] of ids.entries()) {
    const response = await fetch(`${server.baseUrl}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: server.headers,
      body: JSON.stringify({ text: `Conversation ${index}` })
    });
    assert.equal(response.status, 200);
  }
  const before = await server.nativeHistory();
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  for (const [index, id] of ids.entries()) {
    await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${id}"]'))`);
    await evaluate(`document.querySelector('button.session-item[data-session-id="${id}"]').click()`);
    await waitFor(`!document.querySelector("#send-prompt").disabled &&
      document.querySelector("#messages").textContent.includes("Conversation ${index}")`);
    if (index === 0) {
      await evaluate(`document.querySelector("#prompt-input").value = "Keep this unsent draft";`);
    }
  }
  const readsBefore = (await server.historyReads()).filter((read) => (
    isRecord(read) && read.sessionId === ids[0]
  )).length;
  await evaluate(`document.querySelector('button.session-item[data-session-id="${ids[0]}"]').click()`);
  await waitFor(`!document.querySelector("#send-prompt").disabled &&
    document.querySelector("#messages").textContent.includes("Conversation 0")`);
  const readsAfter = (await server.historyReads()).filter((read) => (
    isRecord(read) && read.sessionId === ids[0]
  )).length;
  assert.equal(readsAfter, readsBefore, "Switching back should reuse the loaded transcript");
  assert.equal(await evaluate(`document.querySelector("#prompt-input").value`), "Keep this unsent draft");
  assert.deepEqual(await server.nativeHistory(), before);
  const requests = await server.requests();
  assert.equal(requests.filter((request) => request.method === "session/prompt").length, ids.length);
  assert.equal(requests.some((request) => request.method === "session/close" && ids.includes(String(request.sessionId))), false);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("fetches an unloaded selected passage by stable ID and leaves AI context untouched", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const events = longConversationEvents(240);
  const source = "Stored message 4";
  const prompt = `Explain this\n\nSelected passages from the conversation:\nSelection 1:\n> ${source}`;
  events[238] = nativeTranscriptEvent("user.message", "paged-238", prompt, 238);
  const server = await startTestServer(t, {
    existingSession: true, nativeMessages: true, nativeHistory: { events }
  });
  const stored = {
    [server.sessionId]: [{
      promptText: prompt,
      displayText: "Explain this",
      messageId: "paged-238",
      selections: [{
        id: "selection-1", number: 1, text: source, sessionId: server.sessionId,
        sourceMessageId: "paged-4", messageIndex: 4,
        startPath: [], endPath: [], startOffset: 0, endOffset: 0
      }],
      createdAt: Date.now()
    }]
  };
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    localStorage.setItem("copilot-web-selection-messages", ${JSON.stringify(JSON.stringify(stored))});
  `);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`Boolean(document.querySelector(".message-selection-summary"))`);
  await evaluate(`document.querySelector(".message-selection-summary").click()`);
  await waitFor(`(window.CSS.highlights?.get("copilot-web-source-selection")
    ? [...window.CSS.highlights.get("copilot-web-source-selection")].map((range) => range.toString()).join("")
    : window.getSelection().toString()) === ${JSON.stringify(source)}`);
  assert.equal(await evaluate(`Boolean(document.querySelector("#load-latest-messages"))`), true);
  assert.deepEqual(await server.nativeHistory(), { "session-1": events });
  const requests = await server.requests();
  assert.equal(requests.filter((request) => request.method === "session/load").length, 1);
  assert.equal(requests.some((request) => request.method === "session/prompt"), false);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

for (const abortLoad of [false, true]) {
  test(abortLoad
    ? "recovers a source-page send when refresh aborts its history preparation"
    : "does not replay a failed source-page send after its explicit retry succeeds", {
    skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
    timeout: 20_000
  }, async (t) => {
    const events = longConversationEvents(60);
    const source = "Stored message 4";
    const prompt = `Explain this\n\nSelected passages from the conversation:\nSelection 1:\n> ${source}`;
    events[58] = nativeTranscriptEvent("user.message", "paged-58", prompt, 58);
    const server = await startTestServer(t, {
      existingSession: true, nativeMessages: true,
      nativeHistory: { events, readDelayMs: abortLoad ? 400 : 0 }
    });
    const stored = {
      [server.sessionId]: [{
        promptText: prompt, displayText: "Explain this", messageId: "paged-58",
        selections: [{
          id: "selection-1", number: 1, text: source, sessionId: server.sessionId,
          sourceMessageId: "paged-4", messageIndex: 4,
          startPath: [], endPath: [], startOffset: 0, endOffset: 0
        }],
        createdAt: Date.now()
      }]
    };
    const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    localStorage.setItem("copilot-web-selection-messages", ${JSON.stringify(JSON.stringify(stored))});
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (resource, init) => {
      if (resource.endsWith("/load") && init?.method === "POST" && window.failNextLoad) {
        window.failNextLoad = false;
        return Promise.resolve(new Response(JSON.stringify({ error: "History temporarily unavailable" }),
          { status: 503 }));
      }
      if (resource.endsWith("/load") && init?.method === "POST" && window.trackNextLoad) {
        window.latestLoadStarted = true;
      }
      return nativeFetch(resource, init);
    };
  `);
    await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
    await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
    await waitFor(`Boolean(document.querySelector(".message-selection-summary"))`);
    await evaluate(`document.querySelector(".message-selection-summary").click()`);
    await waitFor(`Boolean(document.querySelector("#load-latest-messages"))`);
    await evaluate(`
    window.failNextLoad = ${!abortLoad};
    window.trackNextLoad = ${abortLoad};
    document.querySelector("#prompt-input").value = "Run this action once";
    document.querySelector("#composer").requestSubmit();
  `);
    if (abortLoad) {
      await waitFor(`window.latestLoadStarted === true`);
      await command("Page.reload", {}, sessionId);
    } else {
      await waitFor(`document.querySelector("#messages").textContent.includes("History temporarily unavailable") &&
      document.querySelector("#send-prompt").disabled === false`);
      assert.equal(await evaluate(`sessionStorage.getItem("copilot-web-pending-sends")`), null);
      await evaluate(`document.querySelector("#composer").requestSubmit()`);
    }
    await waitFor(`document.querySelector("#messages")?.textContent.includes("Done.") &&
    sessionStorage.getItem("copilot-web-pending-sends") === null`);
    await evaluate(`window.beforeRetryRefresh = true`);
    await command("Page.reload", {}, sessionId);
    await waitFor(`!window.beforeRetryRefresh &&
    document.querySelector("#messages")?.textContent.includes("Run this action once") &&
    document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
    assert.equal((await server.requests()).filter((request) => request.text === "Run this action once").length, 1);
    assert.deepEqual(await evaluate(`window.testBrowserErrors`), []);
  });
}

test("retains every loaded history page beyond the former transcript byte limit", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: {
      events: longConversationEvents(20, "word ".repeat(24_000)),
      readDelayMs: 30
    }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("word word") &&
    !document.querySelector("#send-prompt").disabled`);
  assert.equal(await evaluate(`document.querySelectorAll("#messages > .message").length >= 1`), true);
  assert.equal(await evaluate(`document.querySelector("#load-older-messages") === null`), true);
  assert.equal(await evaluate(`document.querySelectorAll("#messages > .message").length`), 1);
  let loadedMessages = 1;
  while (loadedMessages < 20) {
    await scrollUpAndWaitForHistory(evaluate, waitFor);
    loadedMessages = Number(await evaluate(`document.querySelectorAll("#messages > .message").length`));
    assert.ok(loadedMessages <= 20);
  }
  assert.equal(await evaluate(`Boolean(document.querySelector(
    '[data-message-key="native:user:paged-0"]'
  ))`), true);
  assert.equal(await evaluate(`Boolean(document.querySelector(
    '[data-message-key="native:assistant:paged-19"]'
  ))`), true);
  assert.equal(await evaluate(`document.querySelector("#messages .transcript-spacer") === null`), true);
  assert.equal((await server.requests()).some((request) => request.method === "session/prompt"), false);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});
});

test("merges live output received while a paged history snapshot is loading", async (t) => {
  const events = longConversationEvents(80);
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    promptDelayMs: 600,
    nativeHistory: { events, readDelayMs: 700 }
  });
  const loading = server.post("load", { historyPaging: true });
  const deadline = Date.now() + 5_000;
  while (!(await server.historyReads()).some((read) => (
    isRecord(read) && read.sessionId === server.sessionId
  ))) {
    assert.ok(Date.now() < deadline, "The paged snapshot did not start");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const text = "stream-progress";
  assert.equal((await server.post("messages", { text, clientPromptId: "during-page" })).status, 200);
  const response = await loading;
  assert.equal(response.status, 200);
  const loaded: unknown = await response.json();
  assert.ok(isRecord(loaded) && Array.isArray(loaded.nativeMessages) &&
    Array.isArray(loaded.liveNativeMessages) && Array.isArray(loaded.replayUpdates) &&
    Array.isArray(loaded.liveReplayUpdates), JSON.stringify({
      keys: isRecord(loaded) ? Object.keys(loaded) : [],
      liveNative: isRecord(loaded) && Array.isArray(loaded.liveNativeMessages)
        ? loaded.liveNativeMessages.length : null,
      replay: isRecord(loaded) && Array.isArray(loaded.replayUpdates)
        ? loaded.replayUpdates.length : null,
      reads: (await server.historyReads()).length,
      prompts: (await server.requests()).filter((request) => request.method === "session/prompt").length
    }));
  assert.equal(loaded.nativeMessages.length, 20);
  assert.equal(loaded.nativeMessages.filter(isRecord).at(-1)?.messageId, "paged-79");
  assert.deepEqual(loaded.liveNativeMessages.filter(isRecord).map((message) => [
    message.role, message.content, message.completion, message.clientPromptId
  ]), [
    ["user", text, "completed", "during-page"],
    ["assistant", "Done.", "completed", "during-page"]
  ]);
  const replayUpdates = [...loaded.replayUpdates, ...loaded.liveReplayUpdates];
  assert.ok(replayUpdates.some((entry) =>
    isRecord(entry) && isRecord(entry.update) &&
    entry.update.sessionUpdate === "agent_thought_chunk"));
  const thoughtText = replayUpdates.map((entry) => (
    isRecord(entry) && isRecord(entry.update) && entry.update.sessionUpdate === "agent_thought_chunk" &&
    isRecord(entry.update.content) ? String(entry.update.content.text) : ""
  )).join("");
  for (const fragment of ["Live reasoning: checking ", "the request."]) {
    assert.equal(thoughtText.split(fragment).length, 2, thoughtText);
  }
  assert.ok(replayUpdates.some((entry) =>
    isRecord(entry) && isRecord(entry.update) &&
    entry.update.toolCallId === "live-history-inspection" &&
    entry.update.status === "completed"));
  assert.equal((await server.requests()).filter((request) => request.method === "session/load").length, 1);
});

test("keeps a busy turn's early activity when reasoning streams token by token", async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    promptDelayMs: 2_000,
    nativeHistory: { events: longConversationEvents(4) }
  });
  assert.equal((await server.post("load", { historyPaging: true })).status, 200);
  const sending = server.post("messages", { text: "token-reasoning", clientPromptId: "token-reasoning" });
  const expected = Array.from({ length: 1_500 }, (_, index) => `t${index} `).join("");
  const thoughtText = (updates: unknown[]): string => updates.map((entry) => (
    isRecord(entry) && isRecord(entry.update) && entry.update.sessionUpdate === "agent_thought_chunk" &&
    isRecord(entry.update.content) ? String(entry.update.content.text) : ""
  )).join("");
  let replayUpdates: unknown[] = [];
  const deadline = Date.now() + 5_000;
  do {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const loaded: unknown = await (await server.post("load", { historyPaging: true })).json();
    assert.ok(isRecord(loaded) && Array.isArray(loaded.replayUpdates));
    if (loaded.busy !== true) {
      continue;
    }
    replayUpdates = [
      ...loaded.replayUpdates,
      ...(Array.isArray(loaded.liveReplayUpdates) ? loaded.liveReplayUpdates : [])
    ];
  } while (!thoughtText(replayUpdates).endsWith("t1499 ") && Date.now() < deadline);
  assert.equal(thoughtText(replayUpdates), expected);
  assert.ok(replayUpdates.some((entry) => (
    isRecord(entry) && isRecord(entry.update) && entry.update.toolCallId === "early-tool"
  )), "The turn's first tool must not be evicted by reasoning fragments");
  assert.equal((await sending).status, 200);
});

describe("browser UI flows 9", { concurrency: 4 }, () => {
test("shows the latest text after restart when recent history contains only tool rounds", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const events: JsonObject[] = [
    nativeTranscriptEvent("user.message", "visible-user", "The latest question is visible", 0),
    nativeTranscriptEvent("assistant.message", "visible-assistant", "The latest answer is visible", 1),
    ...Array.from({ length: 400 }, (_, index) => ({
      id: `recent-tool-${index}`,
      type: "tool.execution_complete",
      timestamp: new Date(Date.UTC(2026, 9, 20, 1, index)).toISOString(),
      data: {
        toolCallId: `recent-tool-call-${index}`,
        toolTitle: `Recent activity ${index}`,
        success: true,
        result: { detailedContent: `Recent persisted tool result ${index}` }
      }
    }))
  ];
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events, pageSize: 20 }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`
    document.querySelector("#messages").textContent.includes("The latest question is visible") &&
    document.querySelector("#messages").textContent.includes("The latest answer is visible") &&
    !document.querySelector("#send-prompt").disabled
  `);
  assert.equal(await evaluate(`document.querySelectorAll(".message.user").length`), 1);
  assert.equal(await evaluate(`document.querySelectorAll(".message.assistant").length`), 1);
  assert.ok((await server.historyReads()).filter((request) => (
    isRecord(request) && request.sessionId === server.sessionId
  )).length > 8, "The restart hydration must continue behind tool-only pages");
  assert.equal((await server.requests()).filter((request) => request.method === "session/load").length, 1);
  assert.equal((await server.requests()).some((request) => request.method === "session/prompt"), false);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("preserves live reasoning and tools while the restarted transcript is hydrating", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    promptDelayMs: 1_500,
    nativeHistory: { events: longConversationEvents(80), readDelayMs: 700 }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, `
    localStorage.setItem("copilot-web-active-session", "session-1");
  `);
  const deadline = Date.now() + 5_000;
  while (!(await server.historyReads()).some((request) => (
    isRecord(request) && request.sessionId === server.sessionId
  ))) {
    assert.ok(Date.now() < deadline, "History restoration did not start");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const prompt = server.post("messages", {
    text: "stream-progress",
    clientPromptId: "restart-live-prompt"
  });
  await waitFor(`
    [...document.querySelectorAll(".thinking-content-text")]
      .some((element) => element.textContent.includes("Live reasoning: checking the request.")) &&
    [...document.querySelectorAll(".tool-activity-item")]
      .some((item) => item.querySelector(".tool-activity-title")?.textContent === "Inspect live history")
  `);
  assert.ok(await evaluate(`document.querySelector("#messages").textContent.includes("stream-progress")`));
  assert.equal((await prompt).status, 200);
  await waitFor(`document.querySelector("#messages").textContent.includes("Done.")`);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("merges historical reasoning and tool completions across byte-limited page boundaries", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 30_000
}, async (t) => {
  const events: JsonObject[] = [
    nativeTranscriptEvent("user.message", "tool-question", "Inspect the source", 0),
    nativeTranscriptEvent("assistant.message", "tool-reasoning", "", 1, {
      reasoningText: "Recorded reasoning. ".repeat(500),
      toolRequests: [{ toolCallId: "paged-tool", name: "read_file" }]
    }),
    {
      id: "tool-start", type: "tool.execution_start",
      data: { toolCallId: "paged-tool", toolTitle: "Inspect source", arguments: { padding: "x".repeat(40_000) } }
    },
    {
      id: "tool-complete", type: "tool.execution_complete",
      data: { toolCallId: "paged-tool", success: true, result: {
        content: "Short model-facing result",
        detailedContent: "Full tool output. ".repeat(4000)
      } }
    },
    nativeTranscriptEvent("assistant.message", "tool-answer", "Final answer. ".repeat(4000), 2)
  ];
  const server = await startTestServer(t, {
    existingSession: true, nativeMessages: true, nativeHistory: { events, readDelayMs: 30 }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Final answer") &&
    !document.querySelector("#send-prompt").disabled`);
  for (let page = 0; page < 4; page += 1) {
    if (await evaluate(`Boolean(document.querySelector(".tool-activity-detail"))`)) {
      break;
    }
    if (!await scrollUpAndWaitForHistory(evaluate, waitFor)) {
      break;
    }
  }
  await evaluate(`(() => {
    const messages = document.querySelector("#messages");
    messages.scrollTop = 0;
    messages.dispatchEvent(new Event("scroll"));
  })()`);
  await waitFor(`Boolean(document.querySelector(".thinking-content-text")) &&
    document.querySelector(".tool-activity-detail")?.textContent.includes("Full tool output.")`);
  assert.equal(await evaluate(`document.querySelectorAll(".tool-activity-item").length`), 1);
  assert.equal(await evaluate(`document.querySelector(".tool-activity-title").textContent`), "Inspect source");
  assert.equal(await evaluate(`document.querySelector(".tool-activity-status").textContent`), "Completed");
  assert.equal(await evaluate(`document.querySelector(".tool-activity-detail").textContent`),
    "Full tool output. ".repeat(4000).trim());
  assert.equal(await evaluate(`document.querySelector(".thinking-content-text").textContent.split("Recorded reasoning.").length - 1`), 500);
  await evaluate(`(() => {
    const messages = document.querySelector("#messages");
    messages.scrollTop = messages.scrollHeight;
    messages.dispatchEvent(new Event("scroll"));
  })()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Final answer")`);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("automatically pages past filtered events to show the latest visible messages", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const events = [
    ...longConversationEvents(2),
    ...longConversationEvents(850).map((event, index) => ({
      ...event, id: `child-${index}`, agentId: "subagent"
    }))
  ];
  const server = await startTestServer(t, {
    existingSession: true, nativeMessages: true, nativeHistory: { events }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('button.session-item[data-session-id="${server.sessionId}"]'))`);
  await evaluate(`document.querySelector('button.session-item[data-session-id="${server.sessionId}"]').click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Stored message 1") &&
    !document.querySelector("#send-prompt").disabled`);
  assert.equal(await evaluate(`document.querySelectorAll("#messages > .message").length`), 2);
  assert.equal(await evaluate(`document.querySelector("#load-older-messages") === null`), true);
  assert.ok((await server.historyReads()).filter((request) => (
    isRecord(request) && request.sessionId === server.sessionId
  )).length > 8, "The initial page must continue behind filtered events");
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("skips empty filtered pages while scrolling without blanking the transcript", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 20_000
}, async (t) => {
  const messages = (prefix: string, count: number): JsonObject[] => (
    Array.from({ length: count }, (_, index) => nativeTranscriptEvent(
      index % 2 === 0 ? "user.message" : "assistant.message",
      `${prefix}-${index}`,
      `${prefix} ${index}`,
      index
    ))
  );
  const filtered: JsonObject[] = Array.from({ length: 850 }, (_, index) => ({
    id: `filtered-${index}`,
    agentId: "subagent",
    type: "assistant.message",
    data: { messageId: `filtered-message-${index}`, content: `Hidden ${index}` }
  }));
  const events = [...messages("Older page", 20), ...filtered, ...messages("Latest page", 20)];
  const server = await startTestServer(t, {
    existingSession: true,
    nativeMessages: true,
    nativeHistory: { events }
  });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ))`);
  await evaluate(`document.querySelector(
    'button.session-item[data-session-id="${server.sessionId}"]'
  ).click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("Latest page 19") &&
    !document.querySelector("#send-prompt").disabled`);
  await scrollUpAndWaitForHistory(evaluate, waitFor);
  await waitFor(`document.querySelector("#messages").textContent.includes("Older page 19")`);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("Latest page 19")`), true);
  assert.equal(await evaluate(`document.querySelector("#messages").textContent.includes("Hidden 0")`), false);
  assert.equal(await evaluate(`document.querySelectorAll("#messages > .message").length >= 30`), true);
  assert.equal(await evaluate(`document.querySelector("#messages .transcript-spacer") === null`), true);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});
});

const terminalProtocol = "copilot-web-terminal.v1";

async function errorCode(response: Response): Promise<unknown> {
  const body: unknown = await response.json();
  return isRecord(body) ? body.code : undefined;
}

// Resolves with the HTTP status the server answers the upgrade with, or "open" when the handshake succeeds.
function upgradeOutcome(
  url: string,
  headers: Record<string, string>,
  protocol: string | undefined
): Promise<{ status: number | "open" | "destroyed"; socket?: TerminalSocket }> {
  return new Promise((resolve) => {
    const socket = protocol === undefined
      ? new TerminalSocket(url, { headers })
      : new TerminalSocket(url, protocol, { headers });
    socket.once("open", () => resolve({ status: "open", socket }));
    socket.once("unexpected-response", (_request, response) => {
      resolve({ status: response.statusCode ?? 0 });
      socket.terminate();
    });
    socket.once("error", () => resolve({ status: "destroyed" }));
  });
}

function collectTerminalMessages(socket: TerminalSocket): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  socket.on("message", (data: Buffer) => {
    const parsed: unknown = JSON.parse(data.toString("utf8"));
    if (isRecord(parsed)) {
      messages.push(parsed);
    }
  });
  return messages;
}

async function waitForTerminalMessage(
  messages: Array<Record<string, unknown>>,
  predicate: (message: Record<string, unknown>) => boolean
): Promise<Record<string, unknown>> {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    const found = messages.find(predicate);
    if (found) {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("Expected terminal message did not arrive");
}

test("interactive terminal is on by default with eight terminals and serves its xterm assets", async (t) => {
  const server = await startTestServer(t);
  const health = await fetch(`${server.baseUrl}/api/health`, { headers: server.headers });
  const body: unknown = await health.json();
  assert.ok(isRecord(body) && isRecord(body.capabilities));
  assert.deepEqual(body.capabilities.terminal, {
    enabled: true,
    max: 8,
    defaultDirectory: await realpath(server.projectsDirectory)
  });

  const terminals = await fetch(`${server.baseUrl}/api/terminals`, { headers: server.headers });
  assert.equal(terminals.status, 200);
  const listBody: unknown = await terminals.json();
  assert.ok(isRecord(listBody));
  assert.deepEqual(listBody.limits, { max: 8 });

  const vendor = await fetch(`${server.baseUrl}/vendor/xterm/xterm.mjs`);
  assert.equal(vendor.status, 200);

  const unauthenticated = await fetch(`${server.baseUrl}/api/terminals`);
  assert.equal(unauthenticated.status, 401);
});

test("terminal REST routes create, list, restart, and remove shells in the requested directory", async (t) => {
  const server = await startTestServer(t, { terminalMaximum: 2 });


  const vendor = await fetch(`${server.baseUrl}/vendor/xterm/xterm.mjs`);
  assert.equal(vendor.status, 200);
  assert.match(vendor.headers.get("content-type") ?? "", /^text\/javascript/);

  const created = await fetch(`${server.baseUrl}/api/terminals`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ cwd: server.projectsDirectory, cols: 100, rows: 40 })
  });
  assert.equal(created.status, 201);
  const terminal: unknown = await created.json();
  assert.ok(isRecord(terminal));
  assert.equal(terminal.cwd, await realpath(server.projectsDirectory));
  assert.equal(terminal.state, "running");
  assert.equal(terminal.cols, 100);
  assert.equal(typeof terminal.id, "string");
  const id = String(terminal.id);

  const listed = await fetch(`${server.baseUrl}/api/terminals`, { headers: server.headers });
  const listBody: unknown = await listed.json();
  assert.ok(isRecord(listBody) && Array.isArray(listBody.terminals));
  assert.equal(listBody.terminals.some((entry) => isRecord(entry) && entry.id === id), true);
  assert.deepEqual(listBody.limits, { max: 2 });

  const relative = await fetch(`${server.baseUrl}/api/terminals`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ cwd: "relative/path" })
  });
  assert.equal(relative.status, 400);
  assert.equal(await errorCode(relative), "invalid_cwd");

  const second = await fetch(`${server.baseUrl}/api/terminals`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ cwd: server.projectsDirectory })
  });
  assert.equal(second.status, 201);
  const secondBody: unknown = await second.json();
  assert.ok(isRecord(secondBody));
  const third = await fetch(`${server.baseUrl}/api/terminals`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ cwd: server.projectsDirectory })
  });
  assert.equal(third.status, 409);
  assert.equal(await errorCode(third), "terminal_limit");

  const running = await fetch(`${server.baseUrl}/api/terminals/${id}/restart`, { method: "POST", headers: server.headers });
  assert.equal(running.status, 409);
  assert.equal(await errorCode(running), "terminal_running");

  const removed = await fetch(`${server.baseUrl}/api/terminals/${id}`, { method: "DELETE", headers: server.headers });
  assert.equal(removed.status, 204);
  const missing = await fetch(`${server.baseUrl}/api/terminals/${id}`, { method: "DELETE", headers: server.headers });
  assert.equal(missing.status, 404);
  assert.equal(await errorCode(missing), "terminal_not_found");

  await fetch(`${server.baseUrl}/api/terminals/${String(secondBody.id)}`, { method: "DELETE", headers: server.headers });
});

test("terminal socket relays input and output and rejects unsafe handshakes", async (t) => {
  const server = await startTestServer(t);
  const created = await fetch(`${server.baseUrl}/api/terminals`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ cwd: server.projectsDirectory })
  });
  const terminal: unknown = await created.json();
  assert.ok(isRecord(terminal));
  const id = String(terminal.id);
  const socketUrl = `${server.baseUrl.replace("http", "ws")}/api/terminals/${id}/socket`;
  const origin = server.baseUrl;
  const cookie = server.headers.Cookie;

  assert.equal((await upgradeOutcome(socketUrl, { Origin: "http://evil.example", Cookie: cookie }, terminalProtocol)).status, 403);
  assert.equal((await upgradeOutcome(socketUrl, { Cookie: cookie }, terminalProtocol)).status, 403);
  assert.equal((await upgradeOutcome(socketUrl, { Origin: origin }, terminalProtocol)).status, 401);
  assert.equal((await upgradeOutcome(socketUrl, { Origin: origin, Cookie: "copilot_web_token=wrong" }, terminalProtocol)).status, 401);
  assert.equal((await upgradeOutcome(socketUrl, { Origin: origin, Cookie: cookie, Host: "evil.example" }, terminalProtocol)).status, 403);
  assert.equal((await upgradeOutcome(socketUrl, { Origin: origin, Cookie: cookie }, undefined)).status, 400);
  assert.equal((await upgradeOutcome(`${server.baseUrl.replace("http", "ws")}/api/terminals/${randomUUID()}/socket`,
    { Origin: origin, Cookie: cookie }, terminalProtocol)).status, 404);
  assert.equal((await upgradeOutcome(`${server.baseUrl.replace("http", "ws")}/api/other`,
    { Origin: origin, Cookie: cookie }, terminalProtocol)).status, 404);

  const crossSite = await fetch(`${server.baseUrl}/api/terminals`, {
    headers: { ...server.headers, "Sec-Fetch-Site": "cross-site" }
  });
  assert.equal(crossSite.status, 403);

  const outcome = await upgradeOutcome(socketUrl, { Origin: origin, Cookie: cookie }, terminalProtocol);
  assert.equal(outcome.status, "open");
  const socket = outcome.socket;
  assert.ok(socket);
  const messages = collectTerminalMessages(socket);
  await waitForTerminalMessage(messages, (message) => message.t === "snapshot");

  socket.send(JSON.stringify({ t: "in", d: "printf 'A%sB\\n' 42\r" }));
  await waitForTerminalMessage(messages, (message) => message.t === "out" && String(message.d).includes("A42B"));

  socket.send(JSON.stringify({ t: "in", d: "exit 3\r" }));
  const exit = await waitForTerminalMessage(messages, (message) => message.t === "exit");
  assert.equal(exit.code, 3);

  socket.send("not json");
  const protocolError = await waitForTerminalMessage(messages, (message) => message.t === "error");
  assert.equal(protocolError.code, "protocol_error");

  await fetch(`${server.baseUrl}/api/terminals/${id}`, { method: "DELETE", headers: server.headers });
});

describe("browser UI flows 10", { concurrency: 4 }, () => {
test("terminal opens from More actions for the selected repository and keeps its screen across reloads", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), { "a.txt": "one\n" });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl,
    `window.__cspViolations = [];
     document.addEventListener("securitypolicyviolation", (event) => window.__cspViolations.push(event.violatedDirective));`);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  assert.deepEqual(await evaluate(`[
    document.querySelector("#composer-more-button").click(),
    Array.from(document.querySelectorAll("#composer-more-menu > button:not([hidden])")).map((button) => button.id)
  ][1]`), ["eye-care-toggle", "keep-awake", "voices-open", "reconnect-tools", "attach-files", "terminal-action", "changes-toggle"]);
  await evaluate(`document.querySelector("#changes-toggle").click()`);

  await waitFor(`document.querySelector("#changes-repository").dataset.root !== undefined`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]")).some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelector("#changes-repository").dataset.root === ${JSON.stringify(repo)}`);

  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#terminal-action").click()`);
  await waitFor(`document.querySelector("#terminal-tabpanel").hidden === false &&
    document.querySelectorAll("#terminal-tabs [role=tab]").length === 1 &&
    Boolean(document.querySelector("#terminal-screen .xterm-rows")?.textContent.trim())`);
  assert.equal(await evaluate(`document.querySelector("#changes-tabpanel").hidden`), true);
  assert.equal(await evaluate(`document.querySelector("#terminal-new").hidden`), false);
  assert.equal(await evaluate(`document.querySelector("#terminal-tabs [role=tab]").textContent`), "app");
  assert.equal(await evaluate(`document.querySelector("#repository-tab-terminal").getAttribute("aria-selected")`), "true");

  // Keystrokes sent while the terminal is still attaching can be dropped, so the command is retyped until its output shows.
  const echoShown = `document.querySelector("#terminal-screen .xterm-rows").textContent.includes("cpw-42")`;
  for (let attempt = 0; attempt < 4 && !await evaluate(echoShown); attempt += 1) {
    await evaluate(`document.querySelector("#terminal-screen textarea").focus()`);
    await command("Input.insertText", { text: "echo cpw-$((6*7))" }, sessionId);
    await command("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }, sessionId);
    await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  await waitFor(echoShown);

  await command("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId);
  await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId);
  assert.equal(await evaluate(`document.querySelector("#changes-panel").hidden`), false);

  await command("Page.reload", {}, sessionId);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await waitFor(`document.querySelector("#changes-panel").hidden === false`);
  await waitFor(`document.querySelector("#changes-repository").dataset.root === ${JSON.stringify(repo)}`);
  // Full-screen Repository: the terminal replaces the changes body and fills the panel down to its bottom edge.
  await evaluate(`document.querySelector("#changes-expand").click()`);
  await evaluate(`document.querySelector("#repository-tab-terminal").click()`);
  await waitFor(`document.querySelector("#terminal-screen .xterm-rows")?.textContent.includes("cpw-42")`);
  assert.deepEqual(await evaluate(`[
    getComputedStyle(document.querySelector("#changes-tabpanel")).display,
    Math.round(document.querySelector("#terminal-tabpanel").getBoundingClientRect().bottom) ===
      Math.round(document.querySelector("#changes-panel").getBoundingClientRect().bottom)
  ]`), ["none", true]);
  await evaluate(`document.querySelector("#changes-expand").click()`);
  assert.equal(await evaluate(`document.querySelectorAll("#terminal-tabs [role=tab]").length`), 1);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
  // xterm and the terminal panel must run entirely under the page's Content-Security-Policy.
  assert.deepEqual(await evaluate(`window.__cspViolations`), []);
});

test("an exited terminal offers restart and close, and closing it leaves the repository without a terminal", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), { "a.txt": "one\n" });
  const { command, sessionId, evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`document.querySelector("#changes-repository").dataset.root !== undefined`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]")).some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#terminal-action").click()`);
  await waitFor(`document.querySelector("#terminal-screen .xterm-rows")?.textContent.trim().length > 0`);

  const type = async (text: string) => {
    await evaluate(`document.querySelector("#terminal-screen textarea").focus()`);
    await command("Input.insertText", { text }, sessionId);
    await command("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }, sessionId);
    await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
  };
  await type("exit 3");
  await waitFor(`!document.querySelector("#terminal-footer").hidden &&
    document.querySelector("#terminal-footer-status").textContent === "Process exited with code 3"`);

  await evaluate(`document.querySelector("#terminal-restart").click()`);
  await waitFor(`document.querySelector("#terminal-footer").hidden === true &&
    document.querySelector("#terminal-tabs .terminal-tab-status").classList.contains("is-running")`);
  await type("echo back-$((1+1))");
  await waitFor(`document.querySelector("#terminal-screen .xterm-rows").textContent.includes("back-2")`);

  await type("exit 0");
  await waitFor(`document.querySelector("#terminal-footer-status").textContent === "Process exited with code 0"`);
  await evaluate(`document.querySelector("#terminal-close").click()`);
  await waitFor(`document.querySelectorAll("#terminal-tabs [role=tab]").length === 0 &&
    document.querySelector("#terminal-empty-text").textContent === "No terminal is open in app."`);
  assert.equal(await evaluate(`document.querySelector("#terminal-empty-action").hidden`), false);
  // With no terminal open, the plus button is hidden; the Open terminal button is the way to start one.
  assert.equal(await evaluate(`document.querySelector("#terminal-new").hidden`), true);
  // The message sits right below the Repository tabs, not in the middle of the panel.
  assert.equal(await evaluate(`(() => {
    const gap = document.querySelector("#terminal-empty").getBoundingClientRect().top -
      document.querySelector(".repository-tabs").getBoundingClientRect().bottom;
    return gap >= 0 && gap < 24;
  })()`), true);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("hostile Markdown in a conversation cannot run script, handlers, or javascript links", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  const hostile = [
    "<img src=x onerror=\"window.__pwned = 'img'\">",
    "<script>window.__pwned = 'script'</script>",
    "<svg onload=\"window.__pwned = 'svg'\"></svg>",
    "<iframe src=\"javascript:window.__pwned = 'iframe'\"></iframe>",
    "[click me](javascript:window.__pwned = 'link')",
    "![pixel](https://example.invalid/track.png)"
  ].join("\n\n");
  const server = await startTestServer(t, { existingSession: true, historyText: hostile });
  const preload = `window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => window.__cspViolations.push(event.violatedDirective));`;
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl, preload);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").textContent.includes("click me")`);

  assert.equal(await evaluate(`window.__pwned`), undefined);
  assert.equal(await evaluate(`document.querySelectorAll("#messages [onerror], #messages [onload]").length`), 0);
  assert.equal(await evaluate(`document.querySelectorAll("#messages script, #messages iframe").length`), 0);
  assert.equal(await evaluate(`document.querySelectorAll("#messages a[href^='javascript:']").length`), 0);
  assert.match(String(await evaluate(`document.querySelector("#messages").textContent`)), /<img src=x onerror/);

  // Defense in depth: even if a script element reaches the page, the policy refuses to run it.
  await evaluate(`(() => {
    const script = document.createElement("script");
    script.textContent = "window.__injected = 'script'";
    document.body.append(script);
    const image = document.createElement("img");
    image.src = "/does-not-exist.png";
    image.setAttribute("onerror", "window.__injected = 'handler'");
    document.body.append(image);
  })()`);
  await waitFor(`window.__cspViolations.length > 0`);
  assert.equal(await evaluate(`window.__injected`), undefined);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});
});

test("the app page sends a strict Content-Security-Policy that forbids inline script and framing", async (t) => {
  const server = await startTestServer(t);
  const response = await fetch(`${server.baseUrl}/`);
  const policy = response.headers.get("content-security-policy") ?? "";
  assert.match(policy, /script-src 'self'(;|$)/);
  assert.doesNotMatch(policy, /script-src[^;]*unsafe/);
  assert.doesNotMatch(policy, /unsafe-eval/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

describe("browser UI flows 11", { concurrency: 4 }, () => {
test("selecting a repository starts no terminal; only the Terminal action does", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), { "a.txt": "one\n" });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const terminalCount = `fetch("/api/terminals").then((response) => response.json()).then((body) => body.terminals.length)`;

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]")).some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`document.querySelector("#changes-repository").dataset.root === ${JSON.stringify(repo)}`);
  assert.equal(await evaluate(terminalCount), 0);

  await evaluate(`document.querySelector("#repository-tab-terminal").click()`);
  await waitFor(`document.querySelector("#terminal-empty-text").textContent === "No terminal is open in app."`);
  assert.equal(await evaluate(terminalCount), 0);

  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#terminal-action").click()`);
  await waitFor(`document.querySelectorAll("#terminal-tabs [role=tab]").length === 1 &&
    Boolean(document.querySelector("#terminal-screen .xterm-rows")?.textContent.trim())`);
  assert.equal(await evaluate(terminalCount), 1);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("the Terminal action without a selected repository opens in the projects folder", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  const projects = await realpath(server.projectsDirectory);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#terminal-action").click()`);
  await waitFor(`document.querySelectorAll("#terminal-tabs [role=tab]").length === 1 &&
    Boolean(document.querySelector("#terminal-screen .xterm-rows")?.textContent.trim())`);
  assert.equal(await evaluate(`fetch("/api/terminals").then((response) => response.json()).then((body) => body.terminals[0].cwd)`), projects);
  assert.equal(await evaluate(`document.querySelector("#terminal-tabs .terminal-tab-title").textContent`), path.basename(projects));
});

test("the Repository action switches a terminal view back to Changes", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#terminal-action").click()`);
  await waitFor(`document.querySelector("#terminal-tabpanel").hidden === false &&
    Boolean(document.querySelector("#terminal-screen .xterm-rows")?.textContent.trim())`);

  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await waitFor(`document.querySelector("#changes-tabpanel").hidden === false &&
    document.querySelector("#terminal-tabpanel").hidden === true`);
  assert.equal(await evaluate(`document.querySelector("#changes-panel").hidden`), false);
  assert.equal(await evaluate(`document.querySelector("#repository-tab-current-changes").getAttribute("aria-selected")`), "true");
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("closing a running terminal asks in a dialog that Cancel can keep open", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl,
    `window.confirm = () => { window.__nativeConfirm = true; return true; };`);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#composer-more-button").click()`);
  await evaluate(`document.querySelector("#terminal-action").click()`);
  await waitFor(`document.querySelectorAll("#terminal-tabs [role=tab]").length === 1 &&
    Boolean(document.querySelector("#terminal-screen .xterm-rows")?.textContent.trim())`);

  await evaluate(`document.querySelector(".terminal-tab-close").click()`);
  await waitFor(`document.querySelector("#terminal-close-dialog").open === true`);
  assert.match(String(await evaluate(`document.querySelector("#terminal-close-title").textContent`)), /^Close ".+"\?$/);
  await evaluate(`document.querySelector("#terminal-close-dialog button[value=cancel]").click()`);
  await waitFor(`document.querySelector("#terminal-close-dialog").open === false`);
  assert.equal(await evaluate(`document.querySelectorAll("#terminal-tabs [role=tab]").length`), 1);

  await evaluate(`document.querySelector(".terminal-tab-close").click()`);
  await waitFor(`document.querySelector("#terminal-close-dialog").open === true`);
  await evaluate(`document.querySelector("#terminal-close-confirm").click()`);
  await waitFor(`document.querySelectorAll("#terminal-tabs [role=tab]").length === 0`);
  assert.equal(await evaluate(`window.__nativeConfirm`), undefined);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("current changes lists only the files this conversation edited, while all changes lists every change", {
  skip: !existsSync(chromePath)
    ? "Chrome is not installed; set CHROME_BIN to run browser tests"
    : gitAvailable ? false : "git is not on PATH",
  timeout: 30_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeMessages: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), {
    "edited.txt": "e\n", "other.txt": "o\n"
  });
  await writeFile(path.join(repo, "edited.txt"), "e, changed\n");
  await writeFile(path.join(repo, "other.txt"), "o, changed\n");
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);
  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector(".session-item.active")?.dataset.sessionId === "session-1"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  // Only the edit tool's file counts as the conversation's change, so the other changed file stays out of Current changes.
  const sendEdit = async (filePath: string) => {
    const deadline = Date.now() + 5_000;
    let response = await server.post("messages", { text: `edit-file:${filePath}`, clientPromptId: "current-edit" });
    while (response.status === 409 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      response = await server.post("messages", { text: `edit-file:${filePath}`, clientPromptId: "current-edit" });
    }
    assert.equal(response.status, 200);
  };
  await sendEdit(path.join(repo, "edited.txt"));
  await evaluate(`document.querySelector("#changes-refresh").click()`);
  await waitFor(`document.querySelector("#changes-repository-label").textContent === "app"`);

  const rowKeys = `Array.from(document.querySelectorAll("#changes-list [role=option]")).map((row) => row.dataset.key)`;
  await waitFor(`${rowKeys}.length === 2`);
  // The tabs show only icons, so each name is its aria-label.
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll(".repository-tab")).slice(0, 3).map((tab) => [tab.getAttribute("aria-label"), tab.textContent.trim(), Boolean(tab.querySelector("svg"))])`), [
    ["Files", "", true], ["Current changes", "", true], ["All changes", "", true]
  ]);
  assert.deepEqual(await evaluate(rowKeys), ["unstaged:edited.txt", "unstaged:other.txt"]);

  await evaluate(`document.querySelector("#repository-tab-current-changes").click()`);
  await waitFor(`${rowKeys}.length === 1`);
  assert.deepEqual(await evaluate(rowKeys), ["unstaged:edited.txt"]);
  assert.equal(await evaluate(`document.querySelector("#repository-tab-current-changes").getAttribute("aria-selected")`), "true");
  assert.equal(await evaluate(`document.querySelector("#changes-summary-text").textContent`), "1 file");
  // The toolbar badge still counts the whole repository.
  assert.equal(await evaluate(`document.querySelector("#changes-badge").textContent`), "2");

  await writeFile(path.join(repo, "edited.txt"), "e\n");
  await evaluate(`document.querySelector("#repository-tab-current-changes").click()`);
  await waitFor(`${rowKeys}.length === 0`);

  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  await waitFor(`${rowKeys}.length === 1`);
  assert.deepEqual(await evaluate(rowKeys), ["unstaged:other.txt"]);

  // Selecting Files refreshes the changes too, so the toolbar badge counts the new file.
  await writeFile(path.join(repo, "fresh.txt"), "fresh\n");
  await evaluate(`document.querySelector("#repository-tab-files").click()`);
  await waitFor(`document.querySelector("#changes-badge").textContent === "2"`);
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  await waitFor(`${rowKeys}.length === 2`);
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-key="unstaged:fresh.txt"]'))`), true);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("staging advances an open diff but leaves the diff closed when staging from the list", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), {
    "a.txt": "one\n",
    "b.txt": "two\n",
    "c.txt": "three\n"
  });
  await writeFile(path.join(repo, "a.txt"), "one\ntwo\n");
  await writeFile(path.join(repo, "b.txt"), "two\nthree\n");
  await writeFile(path.join(repo, "c.txt"), "three\nfour\n");
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]")).some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`Boolean(document.querySelector('[data-key="unstaged:a.txt"]'))`);

  await evaluate(`document.querySelector('[data-key="unstaged:a.txt"]').click()`);
  await waitFor(`document.querySelector("#changes-diff").hidden === false`);
  await evaluate(`document.querySelector("#changes-stage").click()`);
  await waitFor(`Boolean(document.querySelector('[data-key="staged:a.txt"]'))`);
  // Staging moves the diff to the next unstaged file, so the diff stays open.
  await waitFor(`document.querySelector("#changes-diff-title")?.textContent === "b.txt"`);
  assert.equal(await evaluate(`document.querySelector("#changes-diff").hidden`), false);

  await evaluate(`document.querySelector("#changes-diff-close").click()`);
  await waitFor(`document.querySelector("#changes-diff").hidden === true`);

  await evaluate(`document.querySelector('[data-key="unstaged:b.txt"] [aria-label="Stage b.txt"]').click()`);
  await waitFor(`Boolean(document.querySelector('[data-key="staged:b.txt"]'))`);
  await waitFor(`Boolean(document.querySelector('[data-key="unstaged:c.txt"]'))`);
  assert.equal(await evaluate(`document.querySelector("#changes-diff").hidden`), true);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("stage all stages the listed unstaged files, new files included, and follows the filter", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), {
    "a.txt": "one\n"
  });
  await writeFile(path.join(repo, "a.txt"), "one\ntwo\n");
  await writeFile(path.join(repo, "fresh.txt"), "fresh\n");
  await writeFile(path.join(repo, "other.txt"), "other\n");
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]")).some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`Boolean(document.querySelector('[data-key="unstaged:fresh.txt"]'))`);

  const stageAll = `document.querySelector(".changes-group-unstaged .changes-group-action")`;
  const filter = `document.querySelector("#changes-filter")`;
  assert.equal(await evaluate(`${stageAll}.textContent`), "Stage all");
  // With the filter on, Stage all stages only the file it shows.
  await evaluate(`${filter}.value = "fresh"; ${filter}.dispatchEvent(new Event("input"))`);
  await waitFor(`!document.querySelector('[data-key="unstaged:a.txt"]') && Boolean(${stageAll})`);
  await evaluate(`${stageAll}.click()`);
  await waitFor(`Boolean(document.querySelector('[data-key="staged:fresh.txt"]'))`);
  await evaluate(`${filter}.value = ""; ${filter}.dispatchEvent(new Event("input"))`);
  await waitFor(`Boolean(document.querySelector('[data-key="unstaged:other.txt"]'))`);
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-key="unstaged:a.txt"]'))`), true);

  await evaluate(`${stageAll}.click()`);
  await waitFor(`Boolean(document.querySelector('[data-key="staged:a.txt"]')) && Boolean(document.querySelector('[data-key="staged:other.txt"]'))`);
  assert.equal(await evaluate(`document.querySelector(".changes-group-unstaged .changes-group-action")`), null);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});

test("unstage all moves the listed staged files back to unstaged", {
  skip: existsSync(chromePath) ? false : "Chrome is not installed; set CHROME_BIN to run browser tests",
  timeout: 60_000
}, async (t) => {
  const server = await startTestServer(t, { existingSession: true, nativeHistory: { events: [] } });
  const repo = await createTestRepository(path.join(server.projectsDirectory, "app"), {
    "a.txt": "one\n"
  });
  await writeFile(path.join(repo, "a.txt"), "one\ntwo\n");
  await writeFile(path.join(repo, "fresh.txt"), "fresh\n");
  const { evaluate, waitFor } = await startTestBrowser(t, server.baseUrl);

  await waitFor(`Boolean(document.querySelector('[data-session-id="session-1"]'))`);
  await evaluate(`document.querySelector('[data-session-id="session-1"]').click()`);
  await waitFor(`document.querySelector("#messages").getAttribute("aria-busy") === "false"`);
  await evaluate(`document.querySelector("#changes-toggle").click()`);
  await evaluate(`document.querySelector("#repository-tab-changes").click()`);
  await evaluate(`document.querySelector("#changes-repository").click()`);
  await waitFor(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]")).some((option) => option.dataset.root === ${JSON.stringify(repo)})`);
  await evaluate(`Array.from(document.querySelectorAll("#changes-repository-menu [role=treeitem]"))
    .find((option) => option.dataset.root === ${JSON.stringify(repo)}).click()`);
  await waitFor(`Boolean(document.querySelector('[data-key="unstaged:fresh.txt"]'))`);

  await evaluate(`document.querySelector(".changes-group-unstaged .changes-group-action").click()`);
  await waitFor(`Boolean(document.querySelector('[data-key="staged:fresh.txt"]')) && Boolean(document.querySelector('[data-key="staged:a.txt"]'))`);
  assert.equal(await evaluate(`document.querySelector(".changes-group-staged .changes-group-action").textContent`), "Unstage all");

  await evaluate(`document.querySelector(".changes-group-staged .changes-group-action").click()`);
  await waitFor(`Boolean(document.querySelector('[data-key="unstaged:fresh.txt"]')) && Boolean(document.querySelector('[data-key="unstaged:a.txt"]'))`);
  assert.equal(await evaluate(`document.querySelector(".changes-group-staged .changes-group-action")`), null);
  assert.equal(await evaluate(`window.testBrowserErrors.length`), 0);
});
});
