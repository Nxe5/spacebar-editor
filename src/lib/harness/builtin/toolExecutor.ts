/**
 * Default tool-execution implementation for the built-in harness adapter — extracted from
 * ChatPane.svelte's old `runOneTool`, minus every UI-only side effect (those become ChatPane's
 * reactions to `tool-call`/`tool-result` events instead: `patchLiveTurn`, `syncUiAfterFilesystemTool`,
 * `maybeNotifyNestedScaffold`). Everything here is plain TS, no Svelte dependency.
 */
import { pathExists, readFile } from "../../ipc";
import { resolveWorkspacePath } from "../../tools/pathUtils";
import { executeTool } from "../../tools/toolRunner";
import { openableFilePaths } from "../../agent/toolDisplay";
import type { ChatMode } from "../../stores/mode";
import type { HarnessToolExecutor } from "../types";

async function captureFileDiffBefore(
  toolName: string,
  args: Record<string, unknown>,
  workspacePath: string
): Promise<string | undefined> {
  if (toolName !== "write_file" && toolName !== "create_file") return undefined;
  const path = typeof args.path === "string" ? args.path.trim() : "";
  if (!path) return undefined;
  if (toolName === "create_file") return "";
  try {
    const resolved = resolveWorkspacePath(workspacePath, path);
    if (!(await pathExists(workspacePath, resolved))) return "";
    return await readFile(null, resolved);
  } catch {
    return "";
  }
}

export interface BuiltinToolExecutorDeps {
  webFetchAllowedHosts: string[];
  readFileMaxLines?: number;
  readOnly: boolean;
  webAccessEnabled: boolean;
  lspToolTimeout: number;
  lspWorkspaceSymbolTimeout: number;
  callerAgentId?: string;
  onNetworkRetryExhausted?: (message: string) => void;
  onSwitchMode?: (mode: Extract<ChatMode, "plan" | "agent">) => void;
}

/** Builds the default `HarnessToolExecutor`, closing over ChatPane's current settings/callbacks. */
export function createBuiltinToolExecutor(deps: BuiltinToolExecutorDeps): HarnessToolExecutor {
  return async (name, args, workspacePath) => {
    const fileDiffBefore = await captureFileDiffBefore(name, args, workspacePath);
    const result = await executeTool(name, args, workspacePath, {
      callerAgentId: deps.callerAgentId,
      webFetchAllowedHosts: deps.webFetchAllowedHosts,
      readFileMaxLines: deps.readFileMaxLines,
      onNetworkRetryExhausted: deps.onNetworkRetryExhausted,
      readOnly: deps.readOnly,
      webAccessEnabled: deps.webAccessEnabled,
      lspToolTimeout: deps.lspToolTimeout,
      lspWorkspaceSymbolTimeout: deps.lspWorkspaceSymbolTimeout,
      onSwitchMode: deps.onSwitchMode,
    });
    const paths = openableFilePaths(name, args, workspacePath, result.success);
    return {
      success: result.success,
      content: result.success ? result.output : `Error: ${result.output}`,
      paths,
      fileDiffBefore,
    };
  };
}
