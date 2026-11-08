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

/** Everything an adapter needs to run one turn. Mirrors the inputs the current
 *  `runAgentLoop` already resolves (backend/model/tools/limits/context). */
export interface HarnessRunContext {
  backend: StreamChatBackend;
  model: string;
  workspacePath: string;
  systemPrompt: string;
  /** Provider-shaped conversation history (same shape `buildProviderMessages` emits). */
  messages: ProviderMessage[];
  /** Tools resolved by mode + policy; empty for pure chat. */
  tools: Tool[];
  modelSettings: ResolvedModelSettings;
  limits: AgentLimits;
  inferenceOptions?: InferenceOptions;
  /** Cloud provider keys, indexed by provider id (empty for local backends). */
  apiKeys?: Record<string, string>;
  signal: AbortSignal;
}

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
  | { kind: "tool-call"; id: string; name: string; arguments: string }
  | {
      kind: "tool-result";
      id: string;
      name: string;
      success: boolean;
      content: string;
      input?: unknown;
      paths?: string[];
    }
  /** A finalized assistant message committed to history. */
  | { kind: "assistant-message"; content: string; thinking?: string }
  | { kind: "usage"; promptTokens?: number; completionTokens?: number }
  | { kind: "step"; index: number }
  /** User-facing status/notice (compaction, stall, parse-stall, etc.). */
  | { kind: "notice"; message: string }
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
