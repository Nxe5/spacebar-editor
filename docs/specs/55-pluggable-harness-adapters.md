# Spec 55 — Pluggable Harness Adapters

> **Status:** 📋 **Proposed — design draft, not scheduled.** Turns the agent runtime into a swappable component so Spacebar can drive its own built-in loop *or* an external harness (DeepSeek Harness, OpenClaw, …) behind one interface, selectable in Settings.
> **Version:** 0.1 — 2026-09-07
> **Area:** Agent runtime · Providers · Tools · Sessions · Security · Trust · Chat UX
> **Depends on:** [03-architecture.md](03-architecture.md) · [09-tool-system.md](09-tool-system.md) · [14-security.md](14-security.md) · [31-llm-eval-harness.md](31-llm-eval-harness.md) · [45-security-hardening-and-capability-expansion.md](45-security-hardening-and-capability-expansion.md) · [52-agent-run-stability.md](52-agent-run-stability.md)
> **Companion docs:** [OVERVIEW.md](../overview/OVERVIEW.md) · [17-roadmap.md](17-roadmap.md) · [56-configurable-panel-layout.md](56-configurable-panel-layout.md)

---

## Table of Contents

1. [Motivation](#1-motivation)
2. [Prior Art — the convergent shape](#2-prior-art--the-convergent-shape)
3. [The `HarnessAdapter` interface](#3-the-harnessadapter-interface)
4. [The normalized event protocol](#4-the-normalized-event-protocol)
5. [Adapter 1 — Built-in harness (extraction)](#5-adapter-1--built-in-harness-extraction)
6. [Adapter 2+ — External harnesses via process bridge](#6-adapter-2--external-harnesses-via-process-bridge)
7. [Security & Trust model](#7-security--trust-model)
8. [Settings](#8-settings)
9. [Phased rollout](#9-phased-rollout)
10. [Open questions](#10-open-questions)
11. [Files to change](#11-files-to-change)

---

## 1. Motivation

Today the agent runtime is **welded to the UI**. The loop lives in `runAgentLoop()` at `src/modules/agent/ChatPane.svelte:2001` — inside a 4,682-line Svelte component. Provider selection is a hard-coded `switch` in `src/lib/agent/streamTurn.ts` (`anthropic | deepseek | glm | kimi | ollama | llamacpp`). Tools are a static `TOOL_HANDLERS` map in `src/lib/tools/toolRunner.ts`. There is no seam at which the loop could be replaced.

Two forces push against that:

1. **A parallel loop already exists.** The eval harness (`tests/llm/run-test.ts`) reimplements the agent loop headlessly because it cannot import the one buried in `ChatPane`. We maintain the loop **twice**, and they drift.
2. **The wider ecosystem has standardized the "harness" as a replaceable unit** — DeepSeek Harness and OpenClaw both ship the agent loop as a swappable, process-hosted component (§2). Users increasingly want to bring their own.

This spec introduces a single seam — the **`HarnessAdapter`** — so that:

- the built-in loop is extracted **once**, headless, and reused by both the app and the eval harness;
- external harnesses can be **driven as local processes** behind the same interface; and
- the choice is a **Settings option**, with the built-in adapter remaining the privacy-preserving default.

**Non-goal:** reimplementing DeepSeek's Cordis plugin kernel inside our TypeScript runtime. External harnesses run as their own processes; we *bridge* to them (decision: process bridge). We do not port their code into the webview, which would reintroduce a Node runtime and break the "no Node sidecar, nothing phones home" moat for the built-in path.

## 2. Prior Art — the convergent shape

All three systems are the same abstraction with different packaging:

| Concern | Spacebar (built-in) | DeepSeek Harness (`dsh`) | OpenClaw |
|---------|---------------------|--------------------------|----------|
| Loop | `runAgentLoop()` in `ChatPane` | "loop" plugin (Cordis) | Agent Runtime (multi-turn) |
| Tools | static `TOOL_HANDLERS` | tool plugin + `dsh-plugin` registry | Plug-ins & Skills system |
| Model | provider `switch` in `streamTurn.ts` | model-adapter plugin | LLM Provider component |
| Sessions | `.sidebar/` state | append-only session log | Memory & Knowledge system |
| Config | app settings | Cordis config | markdown files in workspace |
| **Entry point** | in-process (webview) | **local HTTP/WS on `127.0.0.1:3080`** | **Gateway: single-port WS + HTTP** |

The decisive fact: **both external harnesses already expose a local HTTP/WebSocket endpoint.** That is precisely the bridge surface this spec targets — we never link their code, we speak their socket.

Sources: DeepSeek Harness (github.com/deepseek-ai/deepseek-harness); OpenClaw architecture writeups (Gateway multiplexes WS+HTTP on one port; Agent Runtime runs the multi-turn tool loop; config via workspace markdown files).

## 3. The `HarnessAdapter` interface

One interface, one method that matters. New module: `src/lib/harness/types.ts`.

```ts
export interface HarnessRunContext {
  workspacePath: string | null;
  systemPrompt: string;
  messages: ProviderMessage[];      // existing conversation.ts shape
  tools: Tool[];                    // resolved by mode + policy (unchanged)
  modelSettings: ResolvedModelSettings;
  limits: AgentLimits;              // src/lib/agentLimits.ts
  signal: AbortSignal;
}

export type HarnessEvent =
  | { kind: "text-delta"; text: string }
  | { kind: "thinking-delta"; text: string }
  | { kind: "tool-call"; id: string; name: string; args: unknown }
  | { kind: "tool-result"; id: string; ok: boolean; output: string }
  | { kind: "step"; index: number }
  | { kind: "usage"; inputTokens?: number; outputTokens?: number }
  | { kind: "error"; message: string; retryable: boolean }
  | { kind: "done"; stopReason: "stop" | "step-limit" | "aborted" | "context-limit" };

export interface HarnessAdapter {
  readonly id: string;              // "builtin" | "deepseek" | "openclaw"
  readonly label: string;
  readonly trustLevel: "sandboxed" | "external";  // drives the privacy badge (§7)
  readonly capabilities: {
    nativeToolCalls: boolean;
    textFallbackTools: boolean;
    multiAgent: boolean;
    streaming: boolean;
  };
  runTurn(ctx: HarnessRunContext): AsyncIterable<HarnessEvent>;
  dispose?(): Promise<void>;
}
```

`ChatPane` consumes the `AsyncIterable<HarnessEvent>` and renders it — it no longer knows *who* produced the stream. Tool execution for the **built-in** adapter still routes through `executeTool` (`toolRunner.ts`) and the existing policy gates; external adapters execute tools in their own process (§6, §7).

A registry (`src/lib/harness/registry.ts`) resolves the active adapter from settings; `getActiveHarness()` returns `builtin` unless the user opted into another.

## 4. The normalized event protocol

Every adapter emits the same `HarnessEvent` stream. This is the load-bearing contract:

- **Built-in** maps its existing loop internals (stream deltas, `recoverToolCallsFromText`, tool records) onto the event kinds.
- **External** adapters translate their transport (dsh's append-only session-log entries; OpenClaw's Gateway WS frames) into the same kinds.

The UI, the context-budget tracker, turn-undo checkpoints, and crash-restore ([52](52-agent-run-stability.md)) all subscribe to this one stream, so they work identically regardless of harness.

## 5. Adapter 1 — Built-in harness (extraction)

**This is Phase 1 and the prerequisite for everything else.**

Extract the loop out of `ChatPane.svelte:2001` into `src/lib/harness/builtin/loop.ts` as a pure async generator with no Svelte/UI dependencies:

- Move the `while (shouldContinueAgentStep(...))` body, text-tool recovery, tool dispatch, and history append (`appendAssistantToolCalls` / `appendToolResults` from `conversation.ts`) into `runTurn()`.
- UI-side concerns that currently live in the loop (render throttling, `patchLiveTurn`, section toggles) stay in `ChatPane`, now driven by consuming the event stream.
- **Collapse the duplicate:** `tests/llm/run-test.ts` deletes its private loop and calls the same `BuiltinHarness.runTurn()`, with a Node tool-runner injected in place of the Tauri one. This is the correctness win that pays for the refactor.

Acceptance for Phase 1: no user-visible behavior change; eval harness green on the shared loop; ChatPane is materially smaller.

## 6. Adapter 2+ — External harnesses via process bridge

Decision: **process bridge**, not code-import.

- A small Rust-side supervisor (`src-tauri/src/harness_proc.rs`) can spawn a configured external harness command (or attach to an already-running endpoint), expose its `127.0.0.1` port to the webview, and tear it down on window close (mirrors the LSP transport lifecycle in `main.rs`).
- `DeepSeekHarnessAdapter` / `OpenClawAdapter` (TS) connect over HTTP/WS, submit the turn, and translate the response stream into `HarnessEvent`s.
- Tools: external harnesses run their **own** tools in their **own** process. We do **not** proxy them through our sandbox in v1 (that is a later spec if desired). This is exactly why `trustLevel: "external"` exists (§7).
- Config points (endpoint URL, spawn command, working dir) live in Settings (§8).

## 7. Security & Trust model

Decision: **visible badge + built-in stays default.**

- The built-in adapter is `trustLevel: "sandboxed"` — two-layer path sandbox, policy gates, web-access execution gate (`toolRunner.ts` — confirmed enforced), read-only mode.
- Any external adapter is `trustLevel: "external"`. When active:
  - a **status-bar badge** appears (next to the web-access globe / git branch pills in `StatusBar.svelte`) reading e.g. **"Harness: OpenClaw (external)"**, styled as a caution pill, so the user always knows their sandbox/privacy guarantees no longer apply;
  - the composer shows a one-time inline notice on first use per workspace.
- **Off by default; opt-in only.** Switching to an external harness is a deliberate Settings action.
- **Interaction with Workspace Trust ([45](45-security-hardening-and-capability-expansion.md) §2.1):** an external harness inherits the workspace's trust decision; restricted mode does not auto-launch external harness processes. (Whether restricted mode should *forbid* external harnesses entirely is an open question — §10.)

## 8. Settings

New `settings.harness` block (persisted with the rest of `sidebar.settings.v*`):

```ts
harness: {
  active: "builtin",                       // adapter id
  external: {
    deepseek?: { endpoint: string; spawn?: string; cwd?: string };
    openclaw?: { endpoint: string; spawn?: string; cwd?: string };
  };
}
```

Settings → a new **Harness** section: a radio list of registered adapters (built-in first, labeled *Recommended · sandboxed*), plus endpoint/spawn fields for external ones and a "Test connection" button.

## 9. Phased rollout

| Phase | Scope | User-visible? |
|-------|-------|---------------|
| **1 — Extraction** | `HarnessAdapter` interface + `BuiltinHarness`; `ChatPane` and `tests/llm/run-test.ts` both consume it; kill the duplicate loop | No (parity) |
| **2 — Registry + Settings** | Adapter registry, `settings.harness`, Settings → Harness UI (built-in only selectable) | Minor |
| **3 — Process bridge** | Rust supervisor + one external adapter (spike winner) driving chat end-to-end | Yes (opt-in) |
| **4 — Second adapter + badge** | Remaining external adapter; status-bar trust badge; first-use notice | Yes |
| **5 — Hardening** | Reconnect/timeout, crash-restore parity, docs, eval coverage for adapters | Polish |

## 10. Open questions

1. Should **restricted-mode** workspaces forbid external harnesses outright, or just drop the trust badge to a stronger warning?
2. Do external adapters need to surface **their** tool-approval prompts through our UI, or is process-level isolation the whole contract in v1?
3. Context-budget tracking assumes our tokenizer; external harnesses report their own usage — do we trust their `usage` events or estimate locally?
4. One shared external process per app, or one per workspace/window (matches multi-window model)?
5. Do we expose the built-in adapter *itself* as a local endpoint (so Spacebar could be a harness backend for other tools), or keep it in-process only?

## 11. Files to change

**New**
- `src/lib/harness/types.ts` — interface + event protocol
- `src/lib/harness/registry.ts` — adapter registry + `getActiveHarness()`
- `src/lib/harness/builtin/loop.ts` — extracted built-in loop
- `src/lib/harness/adapters/deepseek.ts`, `.../openclaw.ts`
- `src-tauri/src/harness_proc.rs` — external process supervisor (Phase 3)
- `src/modules/settings/HarnessSettings.svelte`

**Modified**
- `src/modules/agent/ChatPane.svelte` — consume `HarnessEvent` stream; loop body removed
- `tests/llm/run-test.ts` — call shared `BuiltinHarness.runTurn()`
- `src/lib/agent/streamTurn.ts` — becomes an implementation detail of the built-in adapter
- `src/lib/tools/toolRunner.ts` — unchanged execution; invoked by built-in adapter
- `src/modules/workbench/StatusBar.svelte` — external-harness trust badge
- settings store + schema — `settings.harness`
- `src-tauri/src/main.rs` — spawn/teardown wiring for the supervisor
