/**
 * The built-in agent loop (spec 55, Phase 1) — extracted from ChatPane.svelte's old
 * `runAgentLoop()` + `executeToolCallsWithApproval()`, stripped of every Svelte/`$state`
 * reference and rewritten to `yield` {@link HarnessEvent}s instead of mutating component state.
 * The control flow (stop conditions, stall detection, run caps, parse-attempt capping, parallel
 * tool batching, auto-compaction, synthesis) is unchanged — only the "where do side effects
 * happen" seam moved from inline mutation to an event stream the caller (ChatPane, or the eval
 * harness) consumes and reacts to.
 *
 * One known, deliberate simplification vs. the original: live tool-call UI only gets a single
 * "pending" signal (the `tool-call` event) rather than a separate pending→running transition —
 * `tool-result` is the next and only other event for a given call id. This is a minor cosmetic
 * difference worth a specific manual check (see the plan's verification checklist), not a
 * behavior change in what actually runs.
 */
import {
  appendAssistantToolCalls,
  appendToolResults,
  buildProviderMessages,
} from "../../agent/conversation";
import { streamOneTurn, resolveStreamCredentials } from "../../agent/streamTurn";
import {
  isReadOnlyTool,
  isToolRunCapReached,
  perTurnToolCap,
  shouldContinueAgentStep,
  toolCountsTowardRunCap,
} from "../../agentLimits";
import { StallTracker, stallNudgeMessage } from "../../agent/stallDetection";
import {
  findMalformedToolCallFragments,
  formatToolParseError,
  recoverToolCallsFromText,
  textLooksLikeFakeToolUse,
} from "../../agent/textToolCalls";
import { modelDeliveredSubstantiveReply, shouldRunSynthesis, SYNTHESIS_NUDGE } from "../../agent/synthesis";
import { maybeAutoCompactBeforeTurn } from "../../agent/sessionCompaction";
import { COMPACTION_SUCCESS_NOTICE } from "../../agentCompaction";
import {
  contextBudgetStopMessage,
  estimateProviderMessagesTokens,
  isAgentContextBudgetExceeded,
} from "../../contextBudget";
import { inferenceOptionsForSettings } from "../../inferenceOptions";
import { resolveReadFileMaxLines } from "../../readFileCap";
import { toolIsDenied, toolNeedsUserApproval } from "../../toolPolicy";
import { usesNativeToolCalls } from "../../modelSettings";
import { createBuiltinToolExecutor } from "./toolExecutor";
import type { HarnessEvent, HarnessRunContext, HarnessToolExecutor } from "../types";
import type { StoredToolCall } from "../../stores/chat";

type ToolExecResult = {
  id: string;
  name: string;
  content: string;
  input: unknown;
  success: boolean;
  paths: string[];
  fileDiffBefore?: string;
  recoveredFromText?: boolean;
  modeChanged?: string;
};

/** Bridges streamOneTurn's push-style callbacks into pull-style events this generator can yield. */
function createEventChannel() {
  const queue: HarnessEvent[] = [];
  let wake: (() => void) | null = null;
  function push(ev: HarnessEvent) {
    queue.push(ev);
    const w = wake;
    wake = null;
    w?.();
  }
  async function* drainUntil(done: Promise<void>): AsyncGenerator<HarnessEvent> {
    let finished = false;
    void done.finally(() => {
      finished = true;
      const w = wake;
      wake = null;
      w?.();
    });
    while (true) {
      while (queue.length > 0) yield queue.shift()!;
      if (finished) return;
      await new Promise<void>((res) => {
        wake = res;
      });
    }
  }
  return { push, drainUntil };
}

function trimmedApiKeys(settings: HarnessRunContext["settings"]) {
  return {
    anthropic: settings.apiKeys.anthropic.trim(),
    deepseek: settings.apiKeys.deepseek.trim(),
    glm: settings.apiKeys.glm.trim(),
    kimi: settings.apiKeys.kimi.trim(),
  };
}

export async function* runBuiltinTurn(ctx: HarnessRunContext): AsyncIterable<HarnessEvent> {
  const st = ctx.settings;
  const toolRunCounter = { executed: 0 };
  const stallTracker = new StallTracker();
  const nestedScaffoldNotified = new Set<string>();

  let systemPrompt = ctx.systemPrompt;
  let tools = ctx.tools;
  let history = ctx.history;
  let providerMessages = ctx.messages ?? buildProviderMessages(systemPrompt, history);
  const nativeTools = usesNativeToolCalls(ctx.modelSettings);
  const readFileMaxLines = resolveReadFileMaxLines(st.readFileCap, ctx.contextWindow);
  const toolExecutor: HarnessToolExecutor =
    ctx.toolExecutor ??
    createBuiltinToolExecutor({
      webFetchAllowedHosts: st.webFetchAllowedHosts,
      readFileMaxLines,
      readOnly: false,
      webAccessEnabled: true,
      lspToolTimeout: st.agentLimits.lspToolTimeout,
      lspWorkspaceSymbolTimeout: st.agentLimits.lspWorkspaceSymbolTimeout,
    });

  let deliveredSummary = false;
  let hitRunCap = false;
  let hitStepLimit = false;
  let hitContextLimit = false;
  let stallAborted = false;
  let parseAttempts = 0;
  let step = 0;

  async function runToolCalls(
    toolCalls: StoredToolCall[]
  ): Promise<{ results: ToolExecResult[]; hitRunCap: boolean; stallAbort?: boolean; toolCallEvents: HarnessEvent[] }> {
    const results: ToolExecResult[] = [];
    const toolCallEvents: HarnessEvent[] = [];
    let localHitRunCap = false;
    const canParallel = ctx.limits.parallelExecution && ctx.limits.maxConcurrentTools > 1;
    let parallelBatch: Array<{ tc: StoredToolCall; args: Record<string, unknown> }> = [];

    async function flushBatch() {
      if (parallelBatch.length === 0) return;
      for (const { tc } of parallelBatch) {
        toolCallEvents.push({ kind: "tool-call", id: tc.id, name: tc.name, arguments: tc.arguments });
      }
      const chunkSize = ctx.limits.maxConcurrentTools;
      for (let i = 0; i < parallelBatch.length; i += chunkSize) {
        const chunk = parallelBatch.slice(i, i + chunkSize);
        const chunkResults = await Promise.all(
          chunk.map(({ tc, args }) => execOne(tc, args))
        );
        for (const r of chunkResults) {
          if (toolCountsTowardRunCap(r.name, ctx.limits)) toolRunCounter.executed++;
          results.push(r);
          stallTracker.resetOnProgress(r.name, r.input as Record<string, unknown>);
        }
      }
      parallelBatch = [];
    }

    async function execOne(tc: StoredToolCall, args: Record<string, unknown>): Promise<ToolExecResult> {
      const out = await toolExecutor(tc.name, args, ctx.workspacePath);
      return {
        id: tc.id,
        name: tc.name,
        content: out.content,
        input: args,
        success: out.success,
        paths: out.paths ?? [],
        fileDiffBefore: out.fileDiffBefore,
      };
    }

    const perTurnCap = perTurnToolCap(ctx.limits, toolCalls.length);
    const toRun = toolCalls.slice(0, perTurnCap);
    const skippedPerTurn = toolCalls.slice(perTurnCap);

    for (const tc of skippedPerTurn) {
      results.push({
        id: tc.id,
        name: tc.name,
        content: `Error: Not executed — per-turn tool limit (${ctx.limits.maxToolsPerTurn}) reached.`,
        input: {},
        success: false,
        paths: [],
      });
    }

    for (const tc of toRun) {
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(tc.arguments);
      } catch {
        args = {};
      }

      if (isToolRunCapReached(toolRunCounter.executed, ctx.limits) && toolCountsTowardRunCap(tc.name, ctx.limits)) {
        await flushBatch();
        localHitRunCap = true;
        results.push({
          id: tc.id,
          name: tc.name,
          content: `Error: Not executed — maximum tool calls per run (${ctx.limits.maxToolCallsPerRun}) reached.`,
          input: args,
          success: false,
          paths: [],
        });
        continue;
      }

      const policy = ctx.resolvePolicy?.() ?? ctx.toolPolicy;
      if (toolIsDenied(policy, tc.name, args)) {
        results.push({
          id: tc.id,
          name: tc.name,
          content: `Error: Tool "${tc.name}" is blocked by policy (deny).`,
          input: args,
          success: false,
          paths: [],
        });
        continue;
      }

      if (toolNeedsUserApproval(policy, tc.name, args)) {
        await flushBatch();
        const approved = ctx.resolveApproval
          ? await ctx.resolveApproval({ id: tc.id, tool: tc.name, input: args })
          : false;
        if (!approved) {
          results.push({
            id: tc.id,
            name: tc.name,
            content: `Error: Tool call "${tc.name}" was denied${ctx.resolveApproval ? " by user" : " — no approval resolver was provided for this run"}.`,
            input: args,
            success: false,
            paths: [],
          });
          continue;
        }
      }

      const stall = stallTracker.record(tc.name, args);
      if (stall === "abort") {
        await flushBatch();
        const responded = new Set(results.map((r) => r.id));
        for (const t of toRun) {
          if (!responded.has(t.id)) {
            results.push({
              id: t.id,
              name: t.name,
              content: "Error: Agent stopped — repeated the same tool call without progress.",
              input: {},
              success: false,
              paths: [],
            });
          }
        }
        return { results, hitRunCap: false, stallAbort: true, toolCallEvents };
      }
      if (stall === "nudge") {
        results.push({
          id: tc.id,
          name: tc.name,
          content: stallNudgeMessage(tc.name),
          input: args,
          success: true,
          paths: [],
        });
        continue;
      }

      if (canParallel && isReadOnlyTool(tc.name)) {
        parallelBatch.push({ tc, args });
      } else {
        await flushBatch();
        toolCallEvents.push({ kind: "tool-call", id: tc.id, name: tc.name, arguments: tc.arguments });
        const toolResult = await execOne(tc, args);
        if (toolCountsTowardRunCap(tc.name, ctx.limits)) toolRunCounter.executed++;
        results.push(toolResult);
        stallTracker.resetOnProgress(tc.name, args);
      }

      if (isToolRunCapReached(toolRunCounter.executed, ctx.limits) && toolCountsTowardRunCap(tc.name, ctx.limits)) {
        localHitRunCap = true;
      }
    }

    await flushBatch();
    return { results, hitRunCap: localHitRunCap, toolCallEvents };
  }

  try {
    while (shouldContinueAgentStep(step, ctx.limits)) {
      if (isAgentContextBudgetExceeded(providerMessages, ctx.contextWindow)) {
        hitContextLimit = true;
        break;
      }

      yield { kind: "step", index: step };

      // Auto-compaction runs as the first thing each pass gets a chance to fire (matches the
      // original single pre-loop check — `history`/`providerMessages` only change once in
      // practice since compaction needs headroom to re-trigger, but checking in-loop keeps a
      // long-running turn safe without requiring a second code path).
      if (step === 0 && !ctx.disableAutoCompaction) {
        const autoCompacted = await maybeAutoCompactBeforeTurn({
          settings: st,
          messages: history,
          providerMessages,
          contextWindow: ctx.contextWindow,
          signal: ctx.signal,
        });
        if (autoCompacted) {
          history = autoCompacted;
          providerMessages = buildProviderMessages(systemPrompt, history);
          yield { kind: "notice", message: COMPACTION_SUCCESS_NOTICE, compactedMessages: autoCompacted };
        }
      }

      const creds = resolveStreamCredentials({
        backend: ctx.backend,
        apiKeys: trimmedApiKeys(st),
        ollamaEndpoint: st.ollamaEndpoint,
        ollamaApiKey: st.ollamaApiKey,
        llamacppEndpoint: st.llamacppEndpoint,
        llamacppApiKey: st.llamacppApiKey,
      });

      const channel = createEventChannel();
      let turn: Awaited<ReturnType<typeof streamOneTurn>> | undefined;
      let streamError: unknown;
      const streamPromise = streamOneTurn({
        backend: ctx.backend,
        apiKey: creds.apiKey,
        baseUrl: creds.baseUrl,
        model: ctx.model,
        systemPrompt,
        messages: providerMessages,
        tools: nativeTools && tools.length > 0 ? tools : undefined,
        extendedThinking: st.anthropicExtendedThinking,
        signal: ctx.signal,
        inferenceOptions: ctx.inferenceOptions ?? inferenceOptionsForSettings(st),
        onDelta: (content) => channel.push({ kind: "text-delta", content }),
        onThinking: (thinking) => channel.push({ kind: "thinking-delta", thinking }),
        onToolCall: (tc) => channel.push({ kind: "tool-call", id: tc.id, name: tc.name, arguments: tc.arguments }),
      }).then(
        (t) => {
          turn = t;
        },
        (e) => {
          streamError = e;
        }
      );
      for await (const ev of channel.drainUntil(streamPromise)) {
        yield ev;
      }
      if (streamError) throw streamError;
      if (!turn) throw new Error("Stream produced no result");

      if (turn.usage) {
        yield { kind: "usage", promptTokens: turn.usage.prompt_tokens, completionTokens: turn.usage.completion_tokens };
      }

      const allowedToolNames = new Set(tools.map((t) => t.function.name));
      let activeToolCalls: StoredToolCall[] = turn.toolCalls;
      let turnContent = turn.content;
      let recoveredThisRound = false;

      if (activeToolCalls.length === 0 && allowedToolNames.size > 0) {
        const recovered = recoverToolCallsFromText(turn.content, allowedToolNames);
        if (recovered.calls.length > 0) {
          activeToolCalls = recovered.calls;
          turnContent = recovered.cleanedText;
          recoveredThisRound = true;
          for (const tc of activeToolCalls) {
            yield { kind: "tool-call", id: tc.id, name: tc.name, arguments: tc.arguments, recoveredFromText: true };
          }
        } else {
          const malformed = findMalformedToolCallFragments(turn.content);
          if (malformed.length > 0) {
            parseAttempts += 1;
            const parseNote = malformed.map((raw) => formatToolParseError(raw)).join("\n\n");
            const noticeText = `Tool call parse error — use the API tool_call mechanism, not JSON in text:\n\n${parseNote}`;
            providerMessages = [...providerMessages, { role: "user", content: noticeText }];
            if (parseAttempts >= 3) {
              yield {
                kind: "notice",
                message: "Agent stalled: the model is not producing valid tool calls. Try a different model or simplify the request.",
              };
              yield { kind: "done", stopReason: "parse-failed" };
              return;
            }
            yield { kind: "notice", message: noticeText, asUserMessage: true };
            step += 1;
            continue;
          }
        }
      }

      if (activeToolCalls.length === 0) {
        const text = turn.content.trim();
        if (text) {
          let body = turn.content;
          if (textLooksLikeFakeToolUse(text) && toolRunCounter.executed === 0 && allowedToolNames.size > 0) {
            body = `${turn.content.trim()}\n\n---\n⚠️ No tools actually ran. The model described tools in text instead of calling them. Ensure **Agent** mode is selected and your model supports tool calling (Ollama: try llama3.1+, qwen2.5, or mistral). Then ask again.`;
          }
          yield { kind: "assistant-message", content: body, thinking: turn.thinking || undefined };
          deliveredSummary = modelDeliveredSubstantiveReply(body);
        }
        break;
      }

      yield {
        kind: "assistant-message",
        content: turnContent,
        thinking: turn.thinking || undefined,
        rawToolCalls: activeToolCalls,
      };

      providerMessages = appendAssistantToolCalls(providerMessages, turnContent, activeToolCalls, turn.thinking);

      const toolRound = await runToolCalls(activeToolCalls);
      hitRunCap = toolRound.hitRunCap;
      for (const ev of toolRound.toolCallEvents) yield ev;

      for (const r of toolRound.results) {
        const modeChanged = r.name === "switch_mode" && r.success ? "yes" : undefined;
        yield {
          kind: "tool-result",
          id: r.id,
          name: r.name,
          success: r.success,
          content: r.content,
          input: r.input,
          paths: r.paths,
          modeChanged,
        };
      }

      providerMessages = appendToolResults(
        providerMessages,
        toolRound.results.map((r) => ({ id: r.id, content: r.content })),
        activeToolCalls
      );

      if (toolRound.stallAbort) {
        stallAborted = true;
        yield { kind: "notice", message: "Agent stopped: repeated the same tool call without progress." };
        yield { kind: "done", stopReason: "stalled" };
        return;
      }

      const modeSwitched = toolRound.results.some((r) => r.name === "switch_mode" && r.success);
      if (modeSwitched && ctx.onToolsChanged) {
        const switched = toolRound.results.find((r) => r.name === "switch_mode" && r.success);
        const rebuilt = ctx.onToolsChanged("switch_mode", switched?.input ?? {});
        if (rebuilt) {
          tools = rebuilt.tools;
          systemPrompt = rebuilt.systemPrompt;
          providerMessages = [{ role: "system", content: systemPrompt }, ...providerMessages.slice(1)];
        }
      }

      if (hitRunCap) break;

      step++;
      if (!shouldContinueAgentStep(step, ctx.limits)) {
        hitStepLimit = true;
      }
    }

    if (
      !ctx.disableSynthesis &&
      shouldRunSynthesis(deliveredSummary, toolRunCounter.executed) &&
      !ctx.signal.aborted &&
      !hitContextLimit &&
      !isAgentContextBudgetExceeded(providerMessages, ctx.contextWindow)
    ) {
      const synthCreds = resolveStreamCredentials({
        backend: ctx.backend,
        apiKeys: trimmedApiKeys(st),
        ollamaEndpoint: st.ollamaEndpoint,
        ollamaApiKey: st.ollamaApiKey,
        llamacppEndpoint: st.llamacppEndpoint,
        llamacppApiKey: st.llamacppApiKey,
      });
      const channel = createEventChannel();
      let synthTurn: Awaited<ReturnType<typeof streamOneTurn>> | undefined;
      let synthError: unknown;
      const synthPromise = streamOneTurn({
        backend: ctx.backend,
        apiKey: synthCreds.apiKey,
        baseUrl: synthCreds.baseUrl,
        model: ctx.model,
        systemPrompt,
        messages: [...providerMessages, { role: "user", content: SYNTHESIS_NUDGE }],
        extendedThinking: st.anthropicExtendedThinking,
        signal: ctx.signal,
        inferenceOptions: ctx.inferenceOptions ?? inferenceOptionsForSettings(st),
        onDelta: (content) => channel.push({ kind: "text-delta", content }),
        onThinking: (thinking) => channel.push({ kind: "thinking-delta", thinking }),
      }).then(
        (t) => {
          synthTurn = t;
        },
        (e) => {
          synthError = e;
        }
      );
      for await (const ev of channel.drainUntil(synthPromise)) {
        yield ev;
      }
      if (!synthError && synthTurn) {
        if (synthTurn.usage) {
          yield { kind: "usage", promptTokens: synthTurn.usage.prompt_tokens, completionTokens: synthTurn.usage.completion_tokens };
        }
        const summary = synthTurn.content.trim();
        yield {
          kind: "assistant-message",
          content: summary || "I ran the tools above but couldn't produce a summary. Check the tool output for details.",
        };
        deliveredSummary = Boolean(summary);
      }
    }

    if (!deliveredSummary && hitContextLimit) {
      const used = estimateProviderMessagesTokens(providerMessages);
      yield { kind: "assistant-message", content: contextBudgetStopMessage(ctx.contextWindow, used) };
      yield { kind: "done", stopReason: "context-limit" };
      return;
    }
    if (!deliveredSummary && hitRunCap) {
      yield { kind: "assistant-message", content: `Stopped: maximum tool calls (${ctx.limits.maxToolCallsPerRun}) reached for this turn.` };
      yield { kind: "done", stopReason: "run-cap" };
      return;
    }
    if (!deliveredSummary && hitStepLimit) {
      yield { kind: "done", stopReason: "step-limit" };
      return;
    }
    yield { kind: "done", stopReason: "stop" };
  } catch (e) {
    const err = e as Error;
    if (err.name === "AbortError" || ctx.signal.aborted) {
      yield { kind: "done", stopReason: "aborted" };
      return;
    }
    yield { kind: "error", message: err.message, retryable: false };
    yield { kind: "done", stopReason: "stop" };
  }
}
