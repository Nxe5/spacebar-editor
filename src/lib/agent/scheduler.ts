/**
 * Event-driven dispatcher that wakes an agent's loop when a message lands in its inbox.
 * No polling: an agent with an empty inbox never runs and never costs tokens.
 *
 * Up to MAX_CONCURRENT_AGENTS different agents can run concurrently, tracked via
 * `activeAgentIds` + a FIFO wake queue for anything past the cap. Each individual agent still
 * drains its own inbox serially — no intra-agent parallelism, just cross-agent concurrency.
 * The inbox data model (agentInbox.ts), delivery recording, and guardrails (hop/rate limits,
 * ping toggles) didn't need to change to support this — exactly as originally designed.
 */
import { get } from "svelte/store";
import { agentInbox, type InboxMessage } from "../stores/agentInbox";
import { agents, type Agent } from "../stores/agents";
import { chat, type ChatSession } from "../stores/chat";
import { settings } from "../stores/settings";
import { effectiveAgentToolPolicy } from "../stores/toolPolicy";
import { files } from "../stores/files";
import { resolveActiveModelSettings } from "../modelSettings";
import { defaultAgentLimitsForBackend } from "../agentLimits";
import { runAgentTurn } from "./agentLoop";

/** Safety net against runaway delegation chains — mostly relevant once Worker↔Worker is allowed. */
export const MAX_HOPS = 6;

const RATE_LIMIT_WINDOW_MS = 10_000;
const RATE_LIMIT_MAX_PER_WINDOW = 5;
const rateCounters = new Map<string, { count: number; windowStart: number }>();

function rateLimited(fromAgentId: string, toAgentId: string): boolean {
  const key = `${fromAgentId}:${toAgentId}`;
  const now = Date.now();
  const entry = rateCounters.get(key);
  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateCounters.set(key, { count: 1, windowStart: now });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT_MAX_PER_WINDOW;
}

/**
 * Validates and enqueues a message, applying every v1 guardrail: self-message block, hop limit,
 * rate limit, and proactive-ping muting (per-agent + global). Returns null if the message was
 * suppressed/rejected (recorded in the trace either way) rather than delivered.
 */
export function sendAgentMessage(input: {
  fromAgentId: string;
  toAgentId: string;
  content: string;
  kind: "reply" | "proactive";
  hopCount?: number;
  rootMessageId?: string;
}): InboxMessage | null {
  const { fromAgentId, toAgentId, content, kind } = input;

  if (fromAgentId === toAgentId) {
    agentInbox.recordRejected(fromAgentId, toAgentId, "self-message");
    return null;
  }

  const hopCount = input.hopCount ?? 0;
  if (hopCount >= MAX_HOPS) {
    agentInbox.recordRejected(fromAgentId, toAgentId, "hop limit");
    return null;
  }

  if (rateLimited(fromAgentId, toAgentId)) {
    agentInbox.recordRejected(fromAgentId, toAgentId, "rate limit");
    return null;
  }

  if (kind === "proactive") {
    const globalMuted = get(settings).muteAllProactivePings;
    const sender = get(agents).entries.find((a) => a.id === fromAgentId);
    const senderMuted = !(sender?.allowProactivePings ?? false);
    if (globalMuted || senderMuted) {
      const stub: InboxMessage = {
        id: crypto.randomUUID(),
        fromAgentId,
        toAgentId,
        content,
        kind,
        hopCount,
        rootMessageId: input.rootMessageId ?? crypto.randomUUID(),
        deliveredAt: Date.now(),
      };
      agentInbox.recordSuppressed(stub, globalMuted ? "muted (global)" : "muted (agent)");
      return null;
    }
  }

  const message = agentInbox.enqueue({
    fromAgentId,
    toAgentId,
    content,
    kind,
    hopCount,
    rootMessageId: input.rootMessageId ?? crypto.randomUUID(),
  });
  wake(toAgentId);
  return message;
}

/** Hardcoded for v1 — not settings-exposed yet, but promoting it to one later only touches
 *  this constant, not the dispatch logic below (that's the point of the Set-based design). */
const MAX_CONCURRENT_AGENTS = 3;
const activeAgentIds = new Set<string>();
const wakeQueue: string[] = [];

/** Event-driven entry point — call whenever a message lands in an agent's inbox. Multiple
 *  different agents can now run concurrently, up to MAX_CONCURRENT_AGENTS; each agent still
 *  drains its own inbox serially (no intra-agent parallelism). */
export function wake(agentId: string) {
  if (activeAgentIds.has(agentId) || wakeQueue.includes(agentId)) return;
  if (activeAgentIds.size < MAX_CONCURRENT_AGENTS) {
    activeAgentIds.add(agentId);
    void runLoopFor(agentId);
  } else {
    wakeQueue.push(agentId);
  }
}

/** One chat per agent (chat.ts::getOrCreateSessionForAgent is the single source of truth). */
function findOrCreateSessionForAgent(agentId: string): ChatSession {
  const sessionId = chat.getOrCreateSessionForAgent(agentId);
  return get(chat).sessions.find((s) => s.id === sessionId)!;
}

async function processMessage(agentId: string, message: InboxMessage, agent: Agent): Promise<void> {
  const session = findOrCreateSessionForAgent(agentId);
  const st = get(settings);
  // Per-agent provider/model override (src/lib/stores/agents.ts) — unset falls back to the
  // global chat backend/model, matching today's Standalone behavior.
  const backend = agent.provider ?? st.chatBackend;
  const model = agent.model || st.selectedModel;
  const modelSettings = resolveActiveModelSettings({ ...st, chatBackend: backend, selectedModel: model });
  const limits = defaultAgentLimitsForBackend(backend);
  const workspacePath = agent.repoBinding ?? get(files).workspacePath ?? null;

  const senderText = `[Message from agent "${message.fromAgentId}"]\n\n${message.content}`;

  const result = await runAgentTurn({
    agent: { ...agent, model },
    sessionId: session.id,
    userText: senderText,
    history: session.messages,
    workspacePath,
    toolPolicy: get(effectiveAgentToolPolicy(agentId)),
    credentials: {
      backend,
      apiKeys: { anthropic: st.apiKeys.anthropic, deepseek: st.apiKeys.deepseek, glm: st.apiKeys.glm, kimi: st.apiKeys.kimi },
      ollamaEndpoint: st.ollamaEndpoint,
      ollamaApiKey: st.ollamaApiKey,
      llamacppEndpoint: st.llamacppEndpoint,
      llamacppApiKey: st.llamacppApiKey,
    },
    modelSettings,
    limits,
  });

  // If the agent's final reply wasn't delivered via a send_message tool call, and this agent is
  // a Worker replying to a delegation, treat the reply text itself as the response back to the
  // sender — mirrors a human Slack thread where the last message in the thread *is* the answer.
  if (result.response && message.kind !== "proactive" && agent.role === "worker") {
    sendAgentMessage({
      fromAgentId: agentId,
      toAgentId: message.fromAgentId,
      content: result.response,
      kind: "reply",
      hopCount: message.hopCount + 1,
      rootMessageId: message.rootMessageId,
    });
  }
}

async function runLoopFor(agentId: string): Promise<void> {
  try {
    // Drain every currently-queued message for this agent before yielding the slot — avoids
    // thrashing between agents when several messages arrive in a burst.
    while (true) {
      const state = get(agentInbox);
      if (!agentInbox.hasPending(state, agentId)) break;
      const message = agentInbox.dequeue(agentId);
      if (!message) break;
      const agent = get(agents).entries.find((a) => a.id === agentId);
      if (!agent) continue;
      try {
        await processMessage(agentId, message, agent);
      } catch {
        /* a single failed turn shouldn't wedge the scheduler — the next message still gets a turn */
      }
    }
  } finally {
    activeAgentIds.delete(agentId);
    while (activeAgentIds.size < MAX_CONCURRENT_AGENTS && wakeQueue.length > 0) {
      const next = wakeQueue.shift();
      if (!next) break;
      activeAgentIds.add(next);
      void runLoopFor(next);
    }
  }
}
