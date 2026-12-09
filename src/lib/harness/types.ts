/**
 * Harness adapter interface (spec 55 — Pluggable Harness Adapters).
 *
 * The single seam that lets Spacebar drive its own built-in agent loop OR an
 * external harness (DeepSeek Harness, OpenClaw) behind one interface. An adapter
 * turns one user turn into an async stream of normalized {@link HarnessEvent}s;
 * the chat UI renders that stream without knowing which harness produced it.
 *
 * This module is intentionally pure types — additive and inert until Phase 1
 * extracts the built-in loop out of `ChatPane.svelte` into a `BuiltinHarness`
 * that implements {@link HarnessAdapter}. See docs/specs/55-pluggable-harness-adapters.md.
 */
import type { Message as ProviderMessage, Tool, InferenceOptions } from "../providers/openaiCompat";
import type { StreamChatBackend } from "../agent/streamTurn";
import type { AgentLimits } from "../agentLimits";
import type { ResolvedModelSettings } from "../modelSettings";
import type { Message as ChatMessage, StoredToolCall } from "../stores/chat";
import type { SettingsState } from "../stores/settings";
import type { ToolPolicyState } from "../toolPolicy";

/** Everything an adapter needs to run one turn. Mirrors the inputs the current
 *  `runAgentLoop` already resolves (backend/model/tools/limits/context). */
export interface HarnessRunContext {
  backend: StreamChatBackend;
  model: string;
  workspacePath: string;
  systemPrompt: string;
  /**
   * Raw chat history (not provider-shaped) — the builtin adapter needs this, not just
   * provider-shaped messages, because auto-compaction (Phase 1) reads/writes `Message[]` the
   * same shape `chat.ts` stores, and emits a `notice.compactedMessages` the caller persists via
   * `chat.applyCompaction`. Required for the builtin adapter; external adapters that only bridge
   * already-provider-shaped history may ignore it and rely on `messages` instead.
   */
  history: ChatMessage[];
  /** Pre-built provider-shaped messages. Optional — the builtin adapter derives its own from
   *  `history` + `systemPrompt` via `buildProviderMessages`; useful for adapters that don't need
   *  per-message `Message[]` semantics (e.g. a bridge to an already provider-shaped transcript). */
  messages?: ProviderMessage[];
  /** Tools resolved by mode + policy; empty for pure chat. */
  tools: Tool[];
  modelSettings: ResolvedModelSettings;
  limits: AgentLimits;
  /**
   * Full app settings. Phase 1 trades contract purity for extraction faithfulness: the built-in
   * loop touches many cross-cutting settings (agent compaction config, extended-thinking flag,
   * read-file cap, web-fetch allowlist, footer/usage profile) that aren't worth individually
   * threading through as separate fields yet. A future phase can narrow this once an external
   * adapter actually needs a leaner contract.
   */
  settings: SettingsState;
  /** Tool policy snapshot at run start. */
  toolPolicy: ToolPolicyState;
  /**
   * Re-resolves the tool policy fresh before each tool-call round (matches the original loop's
   * "re-read policy each round so an 'Allow always' click mid-run takes effect immediately").
   * Falls back to the static `toolPolicy` snapshot above if omitted.
   */
  resolvePolicy?: () => ToolPolicyState;
  /** Needed for context-budget/auto-compaction checks; the adapter stays provider-agnostic
   *  so it takes the resolved number rather than re-deriving it from model settings. */
  contextWindow: number;
  inferenceOptions?: InferenceOptions;
  /** Cloud provider keys, indexed by provider id (empty for local backends). */
  apiKeys?: Record<string, string>;
  signal: AbortSignal;
  /**
   * Resolves "ask"-policy tool calls. Omit for non-interactive callers (e.g. the eval harness) —
   * the loop then fails closed (denies the call) and emits a `notice` instead of hanging.
   */
  resolveApproval?: (req: { id: string; tool: string; input: unknown }) => Promise<boolean>;
  /** Executes one tool call. Omit to use the built-in Tauri-IPC-backed executor; the eval
   *  harness substitutes its Node-fs stand-in here instead. */
  toolExecutor?: HarnessToolExecutor;
  /** Called on a successful `switch_mode` tool result so the caller can update its own mode
   *  store/state. The adapter has no concept of "mode" itself. */
  onSwitchMode?: (mode: string) => void;
  /**
   * Called immediately after any successful tool execution so the caller can swap the tool
   * list/system prompt the adapter uses for the rest of THIS run (e.g. after `switch_mode`)
   * without it having to start a second `runTurn()` call. Return null for no change.
   */
  onToolsChanged?: (toolName: string, args: unknown) => { tools: Tool[]; systemPrompt: string } | null;
  /** Escape hatches for callers that don't want the built-in loop's auto-compaction/synthesis
   *  behavior (e.g. the eval harness, whose existing suites predate both). */
  disableAutoCompaction?: boolean;
  disableSynthesis?: boolean;
}

/** Executes one tool call; returns its result content and any workspace paths it touched. */
export type HarnessToolExecutor = (
  name: string,
  args: Record<string, unknown>,
  workspacePath: string
) => Promise<{ success: boolean; content: string; paths?: string[]; fileDiffBefore?: string }>;

export type HarnessStopReason =
  | "stop"
  | "step-limit"
  | "run-cap"
  | "context-limit"
  | "stalled"
  | "aborted"
  | "parse-failed";

/**
 * Normalized events every adapter emits. The built-in adapter maps its loop
 * internals onto these; external adapters translate their transport (dsh's
 * append-only session log, OpenClaw's Gateway WS frames) onto the same kinds.
 */
export type HarnessEvent =
  /** Cumulative assistant text so far this turn (matches `streamOneTurn`'s onDelta). */
  | { kind: "text-delta"; content: string }
  | { kind: "thinking-delta"; thinking: string }
  | { kind: "tool-call"; id: string; name: string; arguments: string; recoveredFromText?: boolean }
  | {
      kind: "tool-result";
      id: string;
      name: string;
      success: boolean;
      content: string;
      input?: unknown;
      paths?: string[];
      /** Set to the new mode name on a successful `switch_mode` call. */
      modeChanged?: string;
    }
  /** A finalized assistant message committed to history. */
  | {
      kind: "assistant-message";
      content: string;
      thinking?: string;
      /** Set when this message precedes a round of tool calls — preserved on the chat message
       *  so history reconstruction (activity feed) can redraw the tool-call block after reload. */
      rawToolCalls?: StoredToolCall[];
    }
  | { kind: "usage"; promptTokens?: number; completionTokens?: number }
  | { kind: "step"; index: number }
  /** User-facing status/notice (compaction, stall, parse-stall, etc.). */
  | {
      kind: "notice";
      message: string;
      compactedMessages?: ChatMessage[];
      /** True only for the per-attempt text-tool-call parse error notice, which the original
       *  loop injects as a user-role chat message to nudge the model — every other notice is a
       *  toast-style, non-persisted status message. */
      asUserMessage?: boolean;
    }
  | { kind: "error"; message: string; retryable: boolean }
  | { kind: "done"; stopReason: HarnessStopReason };

export type HarnessTrustLevel = "sandboxed" | "external";

export interface HarnessCapabilities {
  nativeToolCalls: boolean;
  textFallbackTools: boolean;
  multiAgent: boolean;
  streaming: boolean;
}

export interface HarnessAdapter {
  readonly id: string;
  readonly label: string;
  /** `"external"` adapters run outside our sandbox → drives the status-bar trust badge. */
  readonly trustLevel: HarnessTrustLevel;
  readonly capabilities: HarnessCapabilities;
  runTurn(ctx: HarnessRunContext): AsyncIterable<HarnessEvent>;
  dispose?(): Promise<void>;
}
