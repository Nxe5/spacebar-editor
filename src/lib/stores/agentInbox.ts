import { writable, get } from "svelte/store";
import { readAgentInbox, writeAgentInbox } from "../ipc";

export type InboxMessageKind = "reply" | "proactive";

export interface InboxMessage {
  id: string;
  fromAgentId: string;
  toAgentId: string;
  content: string;
  kind: InboxMessageKind;
  /** Incremented each re-delegation in a chain; rejected past MAX_HOPS (see scheduler.ts). */
  hopCount: number;
  /** First message id in this delegation chain — carried through replies/forwards. */
  rootMessageId: string;
  deliveredAt: number;
  consumedAt?: number;
}

export type TraceEventKind = "enqueued" | "delivered" | "suppressed" | "rejected";

export interface TraceEvent {
  id: string;
  kind: TraceEventKind;
  fromAgentId: string;
  toAgentId: string;
  messageId: string;
  /** Human-readable reason for suppressed/rejected events (e.g. "muted", "hop limit", "rate limit", "self-message"). */
  reason?: string;
  at: number;
}

export interface AgentInboxState {
  /** Per-agent message queues, oldest first. */
  inboxes: Record<string, InboxMessage[]>;
  /** Append-only cross-agent delivery log, newest last, capped at MAX_TRACE. */
  trace: TraceEvent[];
}

const MAX_TRACE = 500;
const STORAGE_KEY = "sidebar.agentInbox.v1";

function serialize(state: AgentInboxState): string {
  return JSON.stringify({ inboxes: state.inboxes, trace: state.trace });
}

function parse(raw: string): AgentInboxState {
  try {
    const parsed = JSON.parse(raw) as Partial<AgentInboxState>;
    return {
      inboxes: parsed.inboxes && typeof parsed.inboxes === "object" ? parsed.inboxes : {},
      trace: Array.isArray(parsed.trace) ? parsed.trace : [],
    };
  } catch {
    return { inboxes: {}, trace: [] };
  }
}

function loadFromLocalStorage(): AgentInboxState {
  if (typeof localStorage === "undefined") return { inboxes: {}, trace: [] };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return parse(raw);
  } catch {
    /* quota / unavailable */
  }
  return { inboxes: {}, trace: [] };
}

function createAgentInboxStore() {
  const { subscribe, set, update } = writable<AgentInboxState>(loadFromLocalStorage());

  // Mirrors agents.ts: localStorage is written immediately on every change, disk mirroring is
  // gated until hydrateFromDisk() has run once so an empty initial store can't clobber a good
  // on-disk file.
  let diskHydrated = false;
  subscribe((state) => {
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem(STORAGE_KEY, serialize(state));
      } catch {
        /* quota */
      }
    }
    if (diskHydrated) {
      void writeAgentInbox(serialize(state));
    }
  });

  async function hydrateFromDisk(): Promise<void> {
    try {
      const raw = await readAgentInbox();
      if (raw) {
        const restored = parse(raw);
        set(restored);
        // Resume any agent that still has pending work instead of leaving it inert until the
        // next unrelated message happens to wake it. Dynamic import avoids a circular
        // dependency — scheduler.ts already imports this module.
        const pendingAgentIds = Object.keys(restored.inboxes).filter((id) => restored.inboxes[id]?.length);
        if (pendingAgentIds.length > 0) {
          const { wake } = await import("../agent/scheduler");
          for (const id of pendingAgentIds) wake(id);
        }
      } else {
        await writeAgentInbox(serialize(get({ subscribe })));
      }
    } catch {
      /* disk unavailable (web build / no permission) — localStorage stays authoritative */
    } finally {
      diskHydrated = true;
    }
  }

  function record(event: Omit<TraceEvent, "id" | "at">) {
    update((s) => ({
      ...s,
      trace: [...s.trace, { ...event, id: crypto.randomUUID(), at: Date.now() }].slice(-MAX_TRACE),
    }));
  }

  /** Pushes a message into the target agent's inbox. Does not enforce any guardrails — those live in scheduler.ts. */
  function enqueue(message: Omit<InboxMessage, "id" | "deliveredAt">): InboxMessage {
    const full: InboxMessage = { ...message, id: crypto.randomUUID(), deliveredAt: Date.now() };
    update((s) => ({
      ...s,
      inboxes: {
        ...s.inboxes,
        [full.toAgentId]: [...(s.inboxes[full.toAgentId] ?? []), full],
      },
    }));
    record({ kind: "enqueued", fromAgentId: full.fromAgentId, toAgentId: full.toAgentId, messageId: full.id });
    return full;
  }

  /** Pops and returns the oldest unconsumed message for an agent, marking it consumed. */
  function dequeue(agentId: string): InboxMessage | null {
    const queue: InboxMessage[] = get({ subscribe }).inboxes[agentId] ?? [];
    if (queue.length === 0) return null;
    const popped: InboxMessage = { ...queue[0], consumedAt: Date.now() };
    update((s) => ({ ...s, inboxes: { ...s.inboxes, [agentId]: (s.inboxes[agentId] ?? []).slice(1) } }));
    record({ kind: "delivered", fromAgentId: popped.fromAgentId, toAgentId: popped.toAgentId, messageId: popped.id });
    return popped;
  }

  function hasPending(state: AgentInboxState, agentId: string): boolean {
    return (state.inboxes[agentId]?.length ?? 0) > 0;
  }

  function recordSuppressed(message: Pick<InboxMessage, "fromAgentId" | "toAgentId" | "id">, reason: string) {
    record({ kind: "suppressed", fromAgentId: message.fromAgentId, toAgentId: message.toAgentId, messageId: message.id, reason });
  }

  function recordRejected(fromAgentId: string, toAgentId: string, reason: string) {
    record({ kind: "rejected", fromAgentId, toAgentId, messageId: crypto.randomUUID(), reason });
  }

  return {
    subscribe,
    hydrateFromDisk,
    enqueue,
    dequeue,
    hasPending,
    recordSuppressed,
    recordRejected,
    clear: () => set({ inboxes: {}, trace: [] }),
  };
}

export const agentInbox = createAgentInboxStore();
void agentInbox.hydrateFromDisk();
