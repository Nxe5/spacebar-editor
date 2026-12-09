import { writable, derived } from "svelte/store";
import { DEFAULT_STANDALONE_AGENT_ID } from "./agents";

export interface StoredToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface Message {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  timestamp: number;
  /** Claude extended thinking summary/text when the provider streamed it. */
  thinking?: string;
  /** Whimsical activity label for this assistant turn (e.g. "Deliberating"). */
  activityLabel?: string;
  toolCalls?: ToolCall[];
  /** OpenAI-style tool call ids for role=tool messages. */
  toolCallId?: string;
  toolName?: string;
  /** Parsed tool arguments (for UI). */
  toolInput?: Record<string, unknown>;
  /** Whether the tool succeeded. */
  toolSuccess?: boolean;
  /** Workspace file paths touched (for open-in-editor links). */
  toolPaths?: string[];
  /** Pre-write content for write_file / create_file diff bubbles. */
  fileDiffBefore?: string;
  /** Set on assistant messages that requested tools. */
  rawToolCalls?: StoredToolCall[];
  /** Git snapshot of the workspace immediately before this user message was sent. */
  checkpointOid?: string;
  /** Marks the synthetic summary message produced by context compaction (spec 21 §7.3). */
  compactionBoundary?: boolean;
}

export interface ToolCall {
  id: string;
  tool: string;
  input: unknown;
  output?: unknown;
  status: "pending" | "running" | "completed" | "error";
}

export interface ChatSession {
  id: string;
  title: string;
  messages: Message[];
  updatedAt: number;
  /** When false, web_fetch is excluded from the agent tool schema (default off). */
  webAccessEnabled?: boolean;
  /** ISO timestamp of the last compaction (spec 21). */
  compactedAt?: string;
  /** Number of times this session has been compacted. */
  compactionCount?: number;
  /** Full message history saved before the last compaction — enables archive display and revert. */
  preCompactionMessages?: Message[];
  /** Set when the session lives in history (last closed time). */
  closedAt?: number;
  /** Agent that owns this thread. Unset = legacy/default standalone agent (backfilled by the agents store). */
  agentId?: string;
}

export interface ChatState {
  /** Open working tabs (right strip). */
  sessions: ChatSession[];
  /** Closed sessions, sorted by `closedAt` descending after each close. */
  history: ChatSession[];
  activeSessionId: string | null;
  /**
   * Legacy single-flag streaming state, scoped to whatever session was active when the flag
   * flipped. Kept for existing single-session call sites (ChatPane.svelte). New multi-session
   * code should read `streamingSessionIds` / `isSessionStreaming()` instead.
   */
  isStreaming: boolean;
  currentToolCall: ToolCall | null;
  /** Per-session streaming flags — the source of truth once multiple agent loops can run concurrently. */
  streamingSessionIds: Record<string, boolean>;
  /** Per-session in-flight tool call — the source of truth once multiple agent loops can run concurrently. */
  toolCallBySession: Record<string, ToolCall | null>;
  /** Full history list replaces the message stream while true. */
  historyPickerOpen: boolean;
}

const MAX_HISTORY = 80;

function makeSession(title = "New chat", agentId?: string): ChatSession {
  const id = crypto.randomUUID();
  return { id, title, messages: [], updatedAt: Date.now(), webAccessEnabled: false, agentId };
}

export function isSessionStreaming(state: ChatState, sessionId: string): boolean {
  return state.streamingSessionIds[sessionId] === true;
}

export function toolCallForSession(state: ChatState, sessionId: string): ToolCall | null {
  return state.toolCallBySession[sessionId] ?? null;
}

export function normalizeChatSession(session: ChatSession): ChatSession {
  return {
    ...session,
    webAccessEnabled: session.webAccessEnabled === true,
  };
}

/**
 * Collapses any multi-session-per-agent state down to one session per agent (keeping the most
 * recently updated, archiving the rest to history) — one chat per agent, no "+ new chat" per
 * agent (see AgentRosterPanel.svelte). A no-op when every agent already has at most one session.
 */
function dedupeToOneSessionPerAgent(state: ChatState): ChatState {
  const byAgent = new Map<string, ChatSession[]>();
  for (const sess of state.sessions) {
    const key = sess.agentId ?? DEFAULT_STANDALONE_AGENT_ID;
    const list = byAgent.get(key) ?? [];
    list.push(sess);
    byAgent.set(key, list);
  }

  const kept: ChatSession[] = [];
  const archived: ChatSession[] = [];
  for (const [agentId, list] of byAgent) {
    const sorted = [...list].sort((a, b) => b.updatedAt - a.updatedAt);
    const [keeper, ...rest] = sorted;
    kept.push(keeper.agentId ? keeper : { ...keeper, agentId });
    for (const extra of rest) {
      archived.push({ ...extra, closedAt: Date.now(), updatedAt: Date.now() });
    }
  }

  if (archived.length === 0) return state;

  const history = [...archived, ...state.history]
    .filter((h, i, arr) => arr.findIndex((x) => x.id === h.id) === i)
    .slice(0, MAX_HISTORY);

  let activeSessionId = state.activeSessionId;
  if (!kept.some((k) => k.id === activeSessionId)) {
    activeSessionId = kept[0]?.id ?? null;
  }

  return { ...state, sessions: kept, history, activeSessionId };
}

function stripClosedAt(s: ChatSession): ChatSession {
  const { closedAt: _c, ...rest } = s;
  return { ...rest, updatedAt: Date.now() };
}

function titleFromFirstAssistantReply(content: string): string {
  const t = content.trim().replace(/\s+/g, " ");
  if (!t) return "New chat";
  return t.length <= 48 ? t : `${t.slice(0, 48)}…`;
}

function createChatStore() {
  const first = makeSession();
  const { subscribe, set, update } = writable<ChatState>({
    sessions: [first],
    history: [],
    activeSessionId: first.id,
    isStreaming: false,
    currentToolCall: null,
    streamingSessionIds: {},
    toolCallBySession: {},
    historyPickerOpen: false,
  });

  return {
    subscribe,
    /** Returns the new session id. */
    newSession: (agentId?: string): string => {
      let newId = "";
      update((s) => {
        const session = makeSession(undefined, agentId);
        newId = session.id;
        return {
          ...s,
          sessions: [session, ...s.sessions],
          activeSessionId: session.id,
          isStreaming: false,
          currentToolCall: null,
          historyPickerOpen: false,
        };
      });
      return newId;
    },
    setWebAccessEnabled: (sessionId: string, enabled: boolean) => {
      update((s) => ({
        ...s,
        sessions: s.sessions.map((sess) =>
          sess.id === sessionId ? { ...sess, webAccessEnabled: enabled, updatedAt: Date.now() } : sess
        ),
      }));
    },
    toggleWebAccessForActiveSession: () => {
      update((s) => {
        const aid = s.activeSessionId;
        if (!aid) return s;
        return {
          ...s,
          sessions: s.sessions.map((sess) =>
            sess.id === aid
              ? {
                  ...sess,
                  webAccessEnabled: !(sess.webAccessEnabled === true),
                  updatedAt: Date.now(),
                }
              : sess
          ),
        };
      });
    },
    setActiveSession: (sessionId: string) => {
      update((s) => {
        if (!s.sessions.some((x) => x.id === sessionId)) return s;
        return {
          ...s,
          activeSessionId: sessionId,
          isStreaming: false,
          currentToolCall: null,
          historyPickerOpen: false,
        };
      });
    },
    closeSession: (sessionId: string) => {
      update((s) => {
        const oldSessions = s.sessions;
        const idx = oldSessions.findIndex((x) => x.id === sessionId);
        if (idx < 0) return s;

        const removed = oldSessions[idx];
        const closed: ChatSession = {
          ...removed,
          closedAt: Date.now(),
          updatedAt: Date.now(),
        };
        const nextActiveCandidate =
          oldSessions[idx + 1]?.id ?? oldSessions[idx - 1]?.id ?? null;
        const sessions = oldSessions.filter((x) => x.id !== sessionId);
        const history = [closed, ...s.history.filter((h) => h.id !== closed.id)].slice(
          0,
          MAX_HISTORY
        );

        let activeSessionId = s.activeSessionId;
        if (activeSessionId === sessionId) {
          activeSessionId = sessions.length === 0 ? null : nextActiveCandidate;
        }

        const switched = activeSessionId !== s.activeSessionId;
        return {
          ...s,
          sessions,
          history,
          activeSessionId,
          isStreaming: switched ? false : s.isStreaming,
          currentToolCall: switched ? null : s.currentToolCall,
          historyPickerOpen: false,
        };
      });
    },
    reopenFromHistory: (sessionId: string) => {
      update((s) => {
        const hIdx = s.history.findIndex((h) => h.id === sessionId);
        if (hIdx < 0) return s;
        const entry = s.history[hIdx];
        const history = s.history.filter((_, i) => i !== hIdx);
        const session = stripClosedAt(entry);
        return {
          ...s,
          history,
          sessions: [session, ...s.sessions.filter((x) => x.id !== session.id)],
          activeSessionId: session.id,
          isStreaming: false,
          currentToolCall: null,
          historyPickerOpen: false,
        };
      });
    },
    addMessage: (message: Omit<Message, "id" | "timestamp">, sessionId?: string) => {
      update((s) => {
        const sid = sessionId ?? s.activeSessionId;
        if (!sid) return s;

        const sessions = s.sessions.map((sess) => {
          if (sess.id !== sid) return sess;
          const msg: Message = {
            ...message,
            id: crypto.randomUUID(),
            timestamp: Date.now(),
          };
          const messages = [...sess.messages, msg];
          let title = sess.title;

          if (message.role === "assistant") {
            const assistantCount = messages.filter((m) => m.role === "assistant").length;
            const userCount = messages.filter((m) => m.role === "user").length;
            if (userCount >= 1 && assistantCount === 1) {
              title = titleFromFirstAssistantReply(message.content);
            }
          }

          return { ...sess, messages, title, updatedAt: Date.now() };
        });
        return { ...s, sessions };
      });
    },
    /** `sessionId` defaults to the active session (legacy single-agent call sites). */
    setStreaming: (isStreaming: boolean, sessionId?: string) => {
      update((s) => {
        const sid = sessionId ?? s.activeSessionId;
        const streamingSessionIds = sid
          ? { ...s.streamingSessionIds, [sid]: isStreaming }
          : s.streamingSessionIds;
        // Legacy `isStreaming` flag only reflects the active session, matching old behavior.
        const legacy = sid && sid === s.activeSessionId ? isStreaming : s.isStreaming;
        return { ...s, isStreaming: legacy, streamingSessionIds };
      });
    },
    /** `sessionId` defaults to the active session (legacy single-agent call sites). */
    setToolCall: (currentToolCall: ToolCall | null, sessionId?: string) => {
      update((s) => {
        const sid = sessionId ?? s.activeSessionId;
        const toolCallBySession = sid
          ? { ...s.toolCallBySession, [sid]: currentToolCall }
          : s.toolCallBySession;
        const legacy = sid && sid === s.activeSessionId ? currentToolCall : s.currentToolCall;
        return { ...s, currentToolCall: legacy, toolCallBySession };
      });
    },
    clearActiveSession: () => {
      update((s) => ({
        ...s,
        sessions: s.sessions.map((sess) =>
          sess.id === s.activeSessionId
            ? { ...sess, messages: [], title: "New chat", updatedAt: Date.now() }
            : sess
        ),
        isStreaming: false,
        currentToolCall: null,
        historyPickerOpen: false,
      }));
    },
    openHistoryPicker: () => {
      update((s) => ({ ...s, historyPickerOpen: true }));
    },
    closeHistoryPicker: () => {
      update((s) => ({ ...s, historyPickerOpen: false }));
    },
    /** Ensures there is an active tab (e.g. before first message when all tabs were closed). */
    /** Replace in-memory chat with a per-project snapshot (folder switch / load). */
    replaceProjectState(snapshot: {
      sessions: ChatSession[];
      history: ChatSession[];
      activeSessionId: string | null;
    }) {
      let sessions = snapshot.sessions.map(normalizeChatSession);
      let activeSessionId = snapshot.activeSessionId;
      if (!sessions.length) {
        const s = makeSession();
        sessions = [s];
        activeSessionId = s.id;
      } else if (!activeSessionId || !sessions.some((x) => x.id === activeSessionId)) {
        activeSessionId = sessions[0].id;
      }
      set(
        dedupeToOneSessionPerAgent({
          sessions,
          history: (snapshot.history ?? []).map(normalizeChatSession),
          activeSessionId,
          isStreaming: false,
          currentToolCall: null,
          streamingSessionIds: {},
          toolCallBySession: {},
          historyPickerOpen: false,
        })
      );
    },
    /** Drop the user message and everything after it (for rewind / resend). */
    applyCompaction: (messages: Message[]) => {
      update((s) => {
        const aid = s.activeSessionId;
        if (!aid) return s;
        const now = new Date().toISOString();
        const sessions = s.sessions.map((sess) => {
          if (sess.id !== aid) return sess;
          return {
            ...sess,
            preCompactionMessages: sess.messages,
            messages,
            compactedAt: now,
            compactionCount: (sess.compactionCount ?? 0) + 1,
            updatedAt: Date.now(),
          };
        });
        return { ...s, sessions, isStreaming: false, currentToolCall: null };
      });
    },
    revertCompaction: () => {
      update((s) => {
        const aid = s.activeSessionId;
        if (!aid) return s;
        const sessions = s.sessions.map((sess) => {
          if (sess.id !== aid || !sess.preCompactionMessages) return sess;
          const count = Math.max(0, (sess.compactionCount ?? 1) - 1);
          return {
            ...sess,
            messages: sess.preCompactionMessages,
            preCompactionMessages: undefined,
            compactedAt: count > 0 ? sess.compactedAt : undefined,
            compactionCount: count || undefined,
            updatedAt: Date.now(),
          };
        });
        return { ...s, sessions };
      });
    },
    truncateBeforeUserMessage: (userMessageId: string) => {
      update((s) => {
        const aid = s.activeSessionId;
        if (!aid) return s;
        const sessions = s.sessions.map((sess) => {
          if (sess.id !== aid) return sess;
          const idx = sess.messages.findIndex((m) => m.id === userMessageId);
          if (idx < 0 || sess.messages[idx]?.role !== "user") return sess;
          const messages = sess.messages.slice(0, idx);
          return { ...sess, messages, updatedAt: Date.now() };
        });
        return { ...s, sessions, isStreaming: false, currentToolCall: null };
      });
    },
    ensureActiveSession: (): string => {
      let id = "";
      update((s) => {
        if (s.activeSessionId && s.sessions.some((x) => x.id === s.activeSessionId)) {
          id = s.activeSessionId;
          return s;
        }
        if (s.sessions.length > 0) {
          id = s.sessions[0].id;
          return { ...s, activeSessionId: id, isStreaming: false, currentToolCall: null };
        }
        const session = makeSession();
        id = session.id;
        return {
          ...s,
          sessions: [session],
          activeSessionId: session.id,
          isStreaming: false,
          currentToolCall: null,
        };
      });
      return id;
    },
    /**
     * One chat per agent (no more "+ new chat" per agent — see AgentRosterPanel.svelte). Returns
     * the existing session for this agent if one is open, or creates it. Sessions with no
     * `agentId` (pre-multi-agent data) are treated as belonging to the default Standalone agent.
     */
    getOrCreateSessionForAgent: (agentId: string): string => {
      let id = "";
      update((s) => {
        const existing = s.sessions.find((x) =>
          agentId === DEFAULT_STANDALONE_AGENT_ID ? (x.agentId ?? DEFAULT_STANDALONE_AGENT_ID) === agentId : x.agentId === agentId
        );
        if (existing) {
          id = existing.id;
          return s;
        }
        const session = { ...makeSession(), agentId };
        id = session.id;
        return { ...s, sessions: [session, ...s.sessions] };
      });
      return id;
    },
    /**
     * Collapses any pre-existing multi-session-per-agent state down to one session per agent
     * (keeping the most recently updated, archiving the rest to history) — a one-time cleanup
     * for data that predates the one-chat-per-agent model. Safe to call repeatedly / on every load.
     */
    enforceOneSessionPerAgent: () => {
      update((s) => dedupeToOneSessionPerAgent(s));
    },
  };
}

export const chat = createChatStore();
chat.enforceOneSessionPerAgent();

export const activeSession = derived(chat, ($c) => {
  if (!$c.activeSessionId) return null;
  return $c.sessions.find((s) => s.id === $c.activeSessionId) ?? null;
});
