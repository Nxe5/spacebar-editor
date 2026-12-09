import fs from "node:fs/promises";
import path from "node:path";
import { get } from "svelte/store";
import { buildProviderMessages } from "../../src/lib/agent/conversation";
import { streamOneTurn } from "../../src/lib/agent/streamTurn";
import { getModeTools } from "../../src/lib/stores/mode";
import type { ResolvedModelSettings } from "../../src/lib/modelSettings";
import { getToolsForNames } from "../../src/lib/tools/toolDefinitions";
import type { Message as ChatMessage } from "../../src/lib/stores/chat";
import { settings as settingsStore } from "../../src/lib/stores/settings";
import { cloneDefaultToolPolicy } from "../../src/lib/toolPolicy";
import { runBuiltinTurn } from "../../src/lib/harness/builtin/loop";
import type { HarnessRunContext, HarnessToolExecutor } from "../../src/lib/harness/types";
import { resolveEvalSystemPrompt } from "./eval-prompt";
import { executeEvalTool, type EvalToolContext } from "./eval-tool-runner";
import type { EvalRunContext, LLMTestCase, LLMTestMetrics, LLMTestResult, ToolCallRecord } from "./types";

function planExists(workspacePath: string): Promise<boolean> {
  return fs
    .readdir(path.join(workspacePath, "plans"))
    .then((files) => files.some((f) => f.endsWith(".md")))
    .catch(() => false);
}

function resolveRepetitions(test: LLMTestCase, repetitions: Record<string, number>): number {
  if (test.repeat != null) return test.repeat;
  if (test.mode === "chat") {
    if (test.tags.includes("stress")) return repetitions.stress;
    if (test.tags.includes("code")) return repetitions.code;
    return repetitions.basic;
  }
  if (test.mode === "plan") return repetitions.agent;
  if (test.tags.includes("project-build")) return 1;
  if (test.tags.includes("stress")) return repetitions.stress;
  return repetitions.agent;
}

function buildMetrics(toolCalls: ToolCallRecord[], textToolRecoveries: number): LLMTestMetrics | undefined {
  if (toolCalls.length === 0) return undefined;
  const successes = toolCalls.filter((t) => t.success).length;
  const failedToolNames = [...new Set(toolCalls.filter((t) => !t.success).map((t) => t.toolName))];
  return {
    textToolRecoveries,
    toolSuccessRate: successes / toolCalls.length,
    avgToolDurationMs: toolCalls.reduce((s, t) => s + t.durationMs, 0) / toolCalls.length,
    failedToolNames,
  };
}

function resolveToolNames(test: LLMTestCase): string[] {
  if (test.tools?.length) return test.tools;
  if (test.mode === "agent") return getModeTools("agent");
  if (test.mode === "plan") {
    return [...getModeTools("plan"), "write_file", "create_file"];
  }
  return [];
}

function toChatHistory(messages: LLMTestCase["messages"]): ChatMessage[] {
  return messages.map((m) => ({
    id: crypto.randomUUID(),
    role: m.role,
    content: m.content,
  }));
}

function classifyOutcome(input: {
  response: string;
  error?: string;
  timedOut: boolean;
  toolCalls: ToolCallRecord[];
  expectedTools?: string[];
  mode: LLMTestCase["mode"];
  workspacePath: string;
  planFileCreated: boolean;
}): { status: LLMTestResult["status"]; errorMessage?: string } {
  if (input.timedOut) return { status: "timeout", errorMessage: "Response timed out" };
  if (input.error) return { status: "error", errorMessage: input.error };
  if (!input.response.trim()) return { status: "fail", errorMessage: "Empty response" };

  if (input.mode === "agent" || input.mode === "plan") {
    if (input.expectedTools?.length) {
      const called = new Set(input.toolCalls.map((t) => t.toolName));
      const missing = input.expectedTools.filter((t) => !called.has(t));
      if (missing.length > 0 && input.toolCalls.length === 0) {
        return {
          status: "fail",
          errorMessage: "Expected tool use but no tools were called",
        };
      }
    }
    if (input.mode === "plan" && !input.planFileCreated && input.toolCalls.some((t) => t.toolName.includes("file"))) {
      /* plan may have been updated not created — check below */
    }
  }

  if (input.mode === "plan" && input.expectedTools?.some((t) => t.includes("file"))) {
    if (!input.planFileCreated) {
      return { status: "fail", errorMessage: "Expected plans/*.md file was not created" };
    }
  }

  return { status: "pass" };
}


export async function runChatTest(input: {
  test: LLMTestCase;
  runIndex: number;
  model: string;
  ollamaBaseUrl: string;
  workspacePath: string;
  modelSettings: ResolvedModelSettings;
  timeouts: { firstToken: number; fullResponse: number };
}): Promise<LLMTestResult> {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let firstTokenMs: number | undefined;
  let response = "";
  let tokenCount: number | undefined;
  let error: string | undefined;
  let timedOut = false;

  const history = toChatHistory(input.test.messages);
  const systemPrompt = resolveEvalSystemPrompt({
    test: input.test,
    workspacePath: input.workspacePath,
    modelSettings: input.modelSettings,
  });
  const providerMessages = buildProviderMessages(systemPrompt, history);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeouts.fullResponse);

  try {
    const turn = await streamOneTurn({
      backend: "ollama",
      apiKey: "",
      baseUrl: input.ollamaBaseUrl,
      model: input.model,
      systemPrompt,
      messages: providerMessages,
      signal: controller.signal,
      inferenceOptions: { num_ctx: input.modelSettings.contextWindow },
      onDelta: () => {
        if (firstTokenMs == null) firstTokenMs = Date.now() - t0;
      },
    });
    response = turn.content;
    if (turn.thinking) response = turn.thinking + "\n\n" + response;
    tokenCount = turn.usage?.completion_tokens;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (controller.signal.aborted) timedOut = true;
    else error = msg;
  } finally {
    clearTimeout(timer);
  }

  const outcome = classifyOutcome({
    response,
    error,
    timedOut,
    toolCalls: [],
    mode: input.test.mode,
    workspacePath: input.workspacePath,
    planFileCreated: false,
  });

  return {
    testId: input.test.id,
    suite: input.test.suite,
    mode: input.test.mode,
    description: input.test.description,
    runIndex: input.runIndex,
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - t0,
    response,
    tokenCount,
    firstTokenMs,
    status: outcome.status,
    errorMessage: outcome.errorMessage,
  };
}

export async function runAgentTest(input: {
  test: LLMTestCase;
  runIndex: number;
  model: string;
  ollamaBaseUrl: string;
  workspacePath: string;
  modelSettings: ResolvedModelSettings;
  timeouts: { firstToken: number; fullResponse: number; toolCall: number; agentRun: number };
  maxAgentSteps: number;
  ctx: EvalRunContext;
}): Promise<LLMTestResult> {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let firstTokenMs: number | undefined;
  let response = "";
  let tokenCount: number | undefined;
  let error: string | undefined;
  let timedOut = false;
  const allToolCalls: ToolCallRecord[] = [];
  let textToolRecoveries = 0;
  let agentSteps = 0;

  if (input.test.setup) {
    await input.test.setup(input.ctx);
  }

  const toolNames = resolveToolNames(input.test);
  const tools = getToolsForNames(toolNames);
  const modelSettings = input.modelSettings;
  const systemPrompt = resolveEvalSystemPrompt({
    test: input.test,
    workspacePath: input.workspacePath,
    modelSettings,
  });
  const toolCtx: EvalToolContext = {
    readFileMaxLines: 500,
    writePrefix: input.test.mode === "plan" ? "plans" : undefined,
    toolTimeoutMs: input.timeouts.toolCall,
  };

  // Started-at timestamps per pending tool-call id, used only to populate ToolCallRecord.durationMs
  // (the harness event stream doesn't carry timing — that's eval-report-only bookkeeping).
  const toolCallStarted = new Map<string, number>();
  // recoveredFromText only appears on the `tool-call` event, not `tool-result` — tracked per id
  // so it can be attached to the ToolCallRecord once the matching result arrives.
  const toolCallRecovered = new Set<string>();

  const toolExecutor: HarnessToolExecutor = async (name, args, workspacePath) => {
    try {
      const out = await Promise.race([
        executeEvalTool(name, args, workspacePath, { ...toolCtx, toolTimeoutMs: input.timeouts.toolCall }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Tool call timed out after ${input.timeouts.toolCall}ms`)), input.timeouts.toolCall)
        ),
      ]);
      return { success: out.success, content: out.output };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { success: false, content: msg };
    }
  };

  const runDeadline = t0 + input.timeouts.agentRun;
  const controller = new AbortController();
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(0, runDeadline - t0));

  // A real app settings object, Node-safe (settings.ts falls back to its default state when
  // `localStorage` is undefined). Endpoint/backend overridden per this test run.
  const baseSettings = get(settingsStore);
  const ctx: HarnessRunContext = {
    backend: "ollama",
    model: input.model,
    workspacePath: input.workspacePath,
    systemPrompt,
    history: toChatHistory(input.test.messages),
    tools,
    modelSettings,
    limits: {
      maxAgentSteps: input.test.maxAgentSteps ?? input.maxAgentSteps,
      maxToolCallsPerRun: 0,
      maxToolsPerTurn: 0,
      parallelExecution: false,
      maxConcurrentTools: 1,
      lspToolTimeout: 5000,
      lspWorkspaceSymbolTimeout: 8000,
      lspToolsCountTowardLimit: false,
    },
    settings: { ...baseSettings, ollamaEndpoint: input.ollamaBaseUrl },
    toolPolicy: cloneDefaultToolPolicy(),
    contextWindow: modelSettings.contextWindow,
    inferenceOptions: { num_ctx: modelSettings.contextWindow },
    signal: controller.signal,
    toolExecutor,
    // Eval suites predate auto-compaction/synthesis — opt out so existing pass/fail expectations
    // on borderline test cases don't shift as a side effect of this migration.
    disableAutoCompaction: true,
    disableSynthesis: true,
  };

  try {
    for await (const ev of runBuiltinTurn(ctx)) {
      switch (ev.kind) {
        case "text-delta":
          if (firstTokenMs == null) firstTokenMs = Date.now() - t0;
          break;
        case "usage":
          if (ev.completionTokens != null) {
            tokenCount = (tokenCount ?? 0) + ev.completionTokens;
          }
          break;
        case "tool-call":
          toolCallStarted.set(ev.id, Date.now());
          if (ev.recoveredFromText) toolCallRecovered.add(ev.id);
          break;
        case "tool-result": {
          const started = toolCallStarted.get(ev.id) ?? Date.now();
          allToolCalls.push({
            toolName: ev.name,
            args: (ev.input as Record<string, unknown>) ?? {},
            result: ev.content,
            durationMs: Date.now() - started,
            success: ev.success,
            errorMessage: ev.success ? undefined : ev.content,
            recoveredFromText: toolCallRecovered.has(ev.id),
          });
          break;
        }
        case "assistant-message":
          response = ev.thinking ? `${ev.thinking}\n\n${ev.content}` : ev.content;
          break;
        case "step":
          agentSteps = ev.index + 1;
          break;
        case "error":
          error = ev.message;
          break;
        case "done":
          break;
      }
    }
    textToolRecoveries = allToolCalls.filter((r) => r.recoveredFromText).length;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    error = msg;
  } finally {
    clearTimeout(deadlineTimer);
  }

  const planFileCreated = await planExists(input.workspacePath);
  let outcome = classifyOutcome({
    response,
    error,
    timedOut,
    toolCalls: allToolCalls,
    expectedTools: input.test.expectedTools,
    mode: input.test.mode,
    workspacePath: input.workspacePath,
    planFileCreated,
  });

  let artifactChecks: LLMTestResult["artifactChecks"];
  let artifactScore: number | undefined;
  if (input.test.verify && !error) {
    try {
      const verified = await input.test.verify(input.ctx);
      artifactChecks = verified.checks;
      artifactScore = verified.score;
      if (outcome.status === "pass" && !verified.pass) {
        outcome = {
          status: "fail",
          errorMessage: verified.message ?? `Artifact verification failed (${verified.score}%)`,
        };
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      outcome = { status: "error", errorMessage: `Verify hook failed: ${msg}` };
    }
  }

  return {
    testId: input.test.id,
    suite: input.test.suite,
    mode: input.test.mode,
    description: input.test.description,
    runIndex: input.runIndex,
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - t0,
    response,
    tokenCount,
    firstTokenMs,
    toolCalls: allToolCalls.length ? allToolCalls : undefined,
    agentSteps: agentSteps || undefined,
    metrics: buildMetrics(allToolCalls, textToolRecoveries),
    artifactChecks,
    artifactScore,
    status: outcome.status,
    errorMessage: outcome.errorMessage,
  };
}

export { resolveRepetitions, resolveToolNames };
