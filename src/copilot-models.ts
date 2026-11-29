import { isRecord } from "./acp.js";
import { copilotSdkClientOptions, loadCopilotSdk } from "./history.js";

export interface ReasoningEffortSupport {
  supported: string[];
  defaultEffort?: string;
}

export interface CopilotModelCatalogOptions {
  sdkPath?: string;
  command: string;
  cwd: string;
}

/** Reads the reasoning efforts each model accepts from the Copilot SDK model list, caching a successful read. */
export class CopilotModelCatalog {
  private models: Promise<Map<string, ReasoningEffortSupport>> | undefined;

  public constructor(private readonly options: CopilotModelCatalogOptions) {}

  /** Reads the model list in the background so the first switch to another model does not wait for it. */
  public preload(): void {
    const sdkPath = this.options.sdkPath;
    if (sdkPath) {
      void this.loadedModels(sdkPath);
    }
  }

  public async reasoningEffortSupport(model: string): Promise<ReasoningEffortSupport | undefined> {
    const sdkPath = this.options.sdkPath;
    if (!sdkPath) {
      return undefined;
    }
    return (await this.loadedModels(sdkPath)).get(model);
  }

  private loadedModels(sdkPath: string): Promise<Map<string, ReasoningEffortSupport>> {
    this.models ??= this.loadModels(sdkPath).catch((error: unknown) => {
      this.models = undefined;
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[models] Unable to read model reasoning efforts: ${detail}`);
      return new Map<string, ReasoningEffortSupport>();
    });
    return this.models;
  }

  private async loadModels(sdkPath: string): Promise<Map<string, ReasoningEffortSupport>> {
    const sdk = await loadCopilotSdk(sdkPath);
    const client = new sdk.CopilotClient(copilotSdkClientOptions(sdk.RuntimeConnection, {
      path: this.options.command,
      args: [],
      workingDirectory: this.options.cwd
    }));
    try {
      await client.start();
      return parseModelEfforts(await client.rpc?.models?.list?.({}));
    } finally {
      await client.stop().catch(() => {});
    }
  }
}

/**
 * The CLI applies its saved effort to whichever model it starts, and fails when that model lacks it.
 * Returns the effort to start with instead, or undefined when the saved effort is already supported.
 */
export function fallbackReasoningEffort(
  support: ReasoningEffortSupport,
  savedEffort: string
): string | undefined {
  if (support.supported.includes(savedEffort)) {
    return undefined;
  }
  return support.defaultEffort ?? support.supported[0];
}

function parseModelEfforts(value: unknown): Map<string, ReasoningEffortSupport> {
  if (!isRecord(value) || !Array.isArray(value.models)) {
    throw new Error("The Copilot SDK returned an invalid model list");
  }
  const efforts = new Map<string, ReasoningEffortSupport>();
  for (const model of value.models) {
    if (
      !isRecord(model) ||
      typeof model.id !== "string" ||
      !Array.isArray(model.supportedReasoningEfforts)
    ) {
      continue;
    }
    const supported = model.supportedReasoningEfforts
      .filter((effort): effort is string => typeof effort === "string");
    if (supported.length > 0) {
      efforts.set(model.id, {
        supported,
        ...(typeof model.defaultReasoningEffort === "string"
          ? { defaultEffort: model.defaultReasoningEffort }
          : {})
      });
    }
  }
  return efforts;
}
