import { constants, open, realpath } from "node:fs/promises";
import path from "node:path";
import { getSystemErrorMessage } from "node:util";
import { parseDocument } from "yaml";
import { isRecord, listRepositoryAgentFiles, repositoryAgentFolder, type JsonObject } from "./acp.js";

const maximumHeaderBytes = 32 * 1024;
const frontmatterPattern = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

interface AgentProfile {
  id: string;
  name: string;
  description: string | undefined;
  hint: string | undefined;
}

interface AgentFileError {
  file: string;
  message: string;
}

interface RepositoryAgentMetadata {
  agentHints: Record<string, string>;
  agentFileErrors: AgentFileError[];
}

function oneLine(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") || undefined : undefined;
}

function readFailure(file: string, error: unknown): AgentFileError {
  const reason = isRecord(error) && typeof error.errno === "number"
    ? getSystemErrorMessage(error.errno)
    : error instanceof Error ? error.message : String(error);
  return { file, message: `Unable to read: ${reason}` };
}

async function readAgentProfile(
  directory: string,
  relativePath: string
): Promise<AgentProfile | AgentFileError | undefined> {
  const file = path.join(directory, relativePath);
  try {
    if (await realpath(file) !== file) {
      return undefined;
    }
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let frontmatter: string | undefined;
    try {
      if (!(await handle.stat()).isFile()) {
        return undefined;
      }
      const buffer = Buffer.alloc(maximumHeaderBytes);
      const { bytesRead } = await handle.read(buffer);
      frontmatter = frontmatterPattern.exec(buffer.toString("utf8", 0, bytesRead))?.[1];
    } finally {
      await handle.close();
    }
    const id = relativePath.replace(/(?:\.agent)?\.md$/, "").split(path.sep).join("--");
    if (frontmatter === undefined) {
      return { id, name: id, description: undefined, hint: undefined };
    }
    const header = parseDocument(frontmatter);
    if (header.errors.length > 0) {
      console.warn(`[agents] Invalid YAML frontmatter in ${file}`);
      return undefined;
    }
    const name = header.get("name");
    return {
      id,
      name: (typeof name === "string" && name.trim()) || id,
      description: oneLine(header.get("description")),
      hint: oneLine(header.get("argument-hint"))
    };
  } catch (error) {
    return readFailure(relativePath, error);
  }
}

export async function readRepositoryAgentMetadata(
  cwd: string,
  configOptions: readonly JsonObject[]
): Promise<RepositoryAgentMetadata> {
  const agent = configOptions.find((option) => option.id === "agent") ??
    configOptions.find((option) => option.category === "_agent");
  const choices = Array.isArray(agent?.options)
    ? agent.options.filter(isRecord).flatMap((choice) => (
      Array.isArray(choice.options) ? choice.options.filter(isRecord) : [choice]
    ))
    : [];
  const agentFileErrors: AgentFileError[] = [];
  const profiles: AgentProfile[] = [];
  let directory: string;
  let files: string[];
  try {
    const root = await realpath(cwd);
    directory = path.join(root, repositoryAgentFolder);
    if (await realpath(directory) !== directory) {
      return { agentHints: {}, agentFileErrors };
    }
    files = await listRepositoryAgentFiles(root);
  } catch (error) {
    if (!isRecord(error) || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) {
      agentFileErrors.push(readFailure(`${repositoryAgentFolder}/`, error));
    }
    return { agentHints: {}, agentFileErrors };
  }
  for (const file of files) {
    const profile = await readAgentProfile(directory, file);
    if (profile) {
      if ("message" in profile) {
        agentFileErrors.push(profile);
      } else {
        profiles.push(profile);
      }
    }
  }

  const hints = new Map<string, string>();
  for (const choice of choices) {
    const { value, name } = choice;
    if (typeof value !== "string" || value === "" || typeof name !== "string" ||
        choices.some((other) => other !== choice && other.value === value)) {
      continue;
    }
    const description = oneLine(choice.description);
    // The CLI can advertise either the display name or the file-derived ID.
    const [match, ambiguous] = profiles.filter((profile) => (
      (profile.name === name || profile.id === name) &&
      (profile.name === value || profile.id === value) &&
      (description === undefined || description === profile.description)
    ));
    if (match?.hint && !ambiguous) {
      hints.set(value, match.hint);
    }
  }
  return { agentHints: Object.fromEntries(hints), agentFileErrors };
}
