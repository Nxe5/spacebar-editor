/**
 * Headless agent turn runner for Worker/Orchestrator agents (src/lib/stores/agents.ts).
 *
 * Previously a separate, less-complete loop (no stall detection, auto-compaction, synthesis,
 * parallel tool batching, or run-cap enforcement) built before the harness extraction existed.
 * Now a thin wrapper around the same `runBuiltinTurn()` ChatPane.svelte uses
 * (src/lib/harness/builtin/loop.ts) — Worker/Orchestrator agents get the full loop feature set
 * for free, and there's exactly one agent-loop implementation in the codebase instead of two.
 * `capabilities.multiAgent` on the builtin adapter is still `false` in the type sense: this file,
 * not the adapter object itself, is what the multi-agent scheduler calls.
 */
import { get } from "svelte/store";
import { chat, type Message as ChatMessage } from "../stores/chat";
import { assembleSystemPrompt } from "./systemPrompt/assemble";
import { type AgentLimits } from "../agentLimits";
import type { ResolvedModelSettings } from "../modelSettings";
import { getToolsForPolicy, type ToolPolicyState } from "../toolPolicy";
import { ALL_TOOL_NAMES } from "../tools/toolDefinitions";
import { createBuiltinToolExecutor } from "../harness/builtin/toolExecutor";
import { runBuiltinTurn } from "../harness/builtin/loop";
import type { HarnessRunContext, HarnessStopReason } from "../harness/types";
import type { StreamChatBackend } from "./streamTurn";
import { settings } from "../stores/settings";
import { agentApprovals } from "../stores/agentApprovals";
import type { Agent } from "../stores/agents";

export interface AgentTurnCredentials {
  backend: StreamChatBackend;
  apiKeys: { anthropic: string; deepseek: string; glm: string; kimi: string };
  ollamaEndpoint: string;
  ollamaApiKey: string;
  llamacppEndpoint: string;
  llamacppApiKey: string;
}

export interface RunAgentTurnInput {
  agent: Agent;
  sessionId: string;
  /** The inbound message content that triggered this turn (from a user or another agent). */
  userText: string;
  /** Prior conversation history for this agent's session (excludes the new userText turn). */
  history: ChatMessage[];
  workspacePath: string | null;
  toolPolicy: ToolPolicyState;
  credentials: AgentTurnCredentials;
  modelSettings: ResolvedModelSettings;
  limits: AgentLimits;
  /**
   * Resolves "ask"-gated tool calls when there's no human in front of a UI to click approve/deny.
   * Defaults to auto-approve — there is no approval surface for headless agents yet (tracked as a
   * known v1 gap; a future roster-panel affordance could inject a real approval UI here instead).
   */
  resolveApproval?: (toolName: string, input: Record<string, unknown>) => Promise<boolean>;
  signal?: AbortSignal;
}

export interface RunAgentTurnResult {
  response: string;
  toolCallCount: number;
  hitStepLimit: boolean;
  aborted: boolean;
  error?: string;
}

function roleFramingText(agent: Agent): string {
  switch (agent.role) {
    case "worker":
      return `You are "${agent.name}", a Worker agent${agent.repoBinding ? ` bound to the repository at ${agent.repoBinding}` : ""}. You may reply to the agent that delegated this task to you, or proactively message it via send_message once your work is done.`;
    case "orchestrator":
      return `You are "${agent.name}", an Orchestrator agent. You can delegate tasks to Worker agents via send_message and aggregate their results.`;
    default:
      return `You are "${agent.name}".`;
  }
}

/**
 * Runs one full agent turn (model ↔ tool round trips until a final text reply or a limit is hit)
 * for a single agent/session pair, via the shared builtin harness loop. Writes progress into
 * `chat.ts` via explicit sessionId so multiple turns for different agents can run without racing
 * each other's streaming/tool-call state.
 */
export async function runAgentTurn(input: RunAgentTurnInput): Promise<RunAgentTurnResult> {
  const { agent, sessionId, workspacePath, toolPolicy, credentials, modelSettings, limits } = input;

  const toolNames = ALL_TOOL_NAMES.filter((n) => n !== "switch_mode");
  const tools = getToolsForPolicy(toolPolicy, toolNames);

  const { prompt: basePrompt } = assembleSystemPrompt({
    mode: "agent",
    workspacePath,
    includeWorkspaceInChat: true,
    userPromptText: input.userText,
    toolsEnabled: tools.length > 0,
    modelSettings,
  });
  const systemPrompt = `${roleFramingText(agent)}\n\n${basePrompt}`;

  chat.addMessage({ role: "user", content: input.userText }, sessionId);
  const userMessage: ChatMessage = { id: crypto.randomUUID(), role: "user", content: input.userText, timestamp: Date.now() };
  const history: ChatMessage[] = [...input.history, userMessage];

  const toolExecutor = createBuiltinToolExecutor({
    webFetchAllowedHosts: [],
    readOnly: false,
    webAccessEnabled: true,
    lspToolTimeout: 5000,
    lspWorkspaceSymbolTimeout: 8000,
    callerAgentId: agent.id,
  });

  const baseSettings = get(settings);
  const ctx: HarnessRunContext = {
    backend: credentials.backend,
    model: agent.model,
    workspacePath: workspacePath ?? "",
    systemPrompt,
    history,
    tools,
    modelSettings,
    limits,
    settings: {
      ...baseSettings,
      chatBackend: credentials.backend,
      selectedModel: agent.model,
      apiKeys: { ...baseSettings.apiKeys, ...credentials.apiKeys },
      ollamaEndpoint: credentials.ollamaEndpoint,
      ollamaApiKey: credentials.ollamaApiKey,
      llamacppEndpoint: credentials.llamacppEndpoint,
      llamacppApiKey: credentials.llamacppApiKey,
    },
    toolPolicy,
    contextWindow: modelSettings.contextWindow,
    inferenceOptions: { num_ctx: modelSettings.contextWindow },
    signal: input.signal ?? new AbortController().signal,
    toolExecutor,
    // A real human decision is required — no auto-approve, no timeout — same as the main chat
    // UI's own tool-approval prompt, just surfaced via the roster panel's Approvals tab instead.
    resolveApproval: input.resolveApproval
      ? async (req) => input.resolveApproval!(req.tool, req.input as Record<string, unknown>)
      : async (req) => agentApprovals.request(agent.id, agent.name, req.tool, req.input),
  };

  let response = "";
  let toolCallCount = 0;
  let hitStepLimit = false;
  let aborted = false;
  let error: string | undefined;

  chat.setStreaming(true, sessionId);
  try {
    for await (const ev of runBuiltinTurn(ctx)) {
      switch (ev.kind) {
        case "assistant-message":
          if (!ev.rawToolCalls || ev.rawToolCalls.length === 0) {
            response = ev.thinking ? `${ev.thinking}\n\n${ev.content}` : ev.content;
          }
          chat.addMessage(
            { role: "assistant", content: ev.content, thinking: ev.thinking, rawToolCalls: ev.rawToolCalls },
            sessionId
          );
          break;
        case "tool-call":
          chat.setToolCall({ id: ev.id, tool: ev.name, input: {}, status: "running" }, sessionId);
          break;
        case "tool-result":
          chat.setToolCall(null, sessionId);
          chat.addMessage(
            {
              role: "tool",
              content: ev.content,
              toolCallId: ev.id,
              toolName: ev.name,
              toolInput: (ev.input as Record<string, unknown>) ?? {},
              toolSuccess: ev.success,
            },
            sessionId
          );
          toolCallCount++;
          break;
        case "error":
          error = ev.message;
          break;
        case "done":
          ({ hitStepLimit, aborted } = mapStopReason(ev.stopReason, hitStepLimit, aborted));
          break;
      }
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    chat.setStreaming(false, sessionId);
    chat.setToolCall(null, sessionId);
  }

  return { response, toolCallCount, hitStepLimit, aborted, error };
}

function mapStopReason(
  stopReason: HarnessStopReason,
  hitStepLimit: boolean,
  aborted: boolean
): { hitStepLimit: boolean; aborted: boolean } {
  if (stopReason === "step-limit") return { hitStepLimit: true, aborted };
  if (stopReason === "aborted") return { hitStepLimit, aborted: true };
  return { hitStepLimit, aborted };
}
