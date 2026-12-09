/**
 * Pure helpers for per-session project persistence (spec 58, Phase 3).
 *
 * `.sidebar/state.json` becomes a small *index* (version 2); each chat session
 * lives in `.sidebar/sessions/<id>.json`. Only sessions that changed since the
 * last successful save are rewritten.
 */
import type { ChatSession } from "../stores/chat";
import type { PersistedProjectState } from "../projectState";

export const PROJECT_INDEX_VERSION = 2 as const;
/** Unreferenced session files younger than this are never pruned (downgrade safety). */
export const PRUNE_MIN_AGE_SECS = 7 * 24 * 60 * 60;

export interface ProjectIndex {
  version: typeof PROJECT_INDEX_VERSION;
  chat: {
    activeSessionId: string | null;
    /** Open chat tabs, in order. */
    sessionIds: string[];
    /** Closed sessions, in order. */
    historyIds: string[];
  };
  workbench: PersistedProjectState["workbench"];
  terminals: PersistedProjectState["terminals"];
}

export function splitProjectState(state: PersistedProjectState): {
  index: ProjectIndex;
  sessions: ChatSession[];
} {
  const seen = new Set<string>();
  const sessions: ChatSession[] = [];
  const take = (list: ChatSession[]): string[] => {
    const ids: string[] = [];
    for (const s of list) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      sessions.push(s);
      ids.push(s.id);
    }
    return ids;
  };
  const sessionIds = take(state.chat.sessions);
  const historyIds = take(state.chat.history);
  return {
    index: {
      version: PROJECT_INDEX_VERSION,
      chat: { activeSessionId: state.chat.activeSessionId, sessionIds, historyIds },
      workbench: state.workbench,
      terminals: state.terminals,
    },
    sessions,
  };
}

export function parseProjectIndex(raw: string): ProjectIndex | null {
  try {
    const v = JSON.parse(raw) as ProjectIndex;
    if (v?.version !== PROJECT_INDEX_VERSION) return null;
    if (!v.chat || !Array.isArray(v.chat.sessionIds) || !Array.isArray(v.chat.historyIds)) {
      return null;
    }
    if (!v.workbench || !Array.isArray(v.workbench.tabs)) return null;
    return v;
  } catch {
    return null;
  }
}

export function indexSessionIds(index: ProjectIndex): string[] {
  return [...index.chat.sessionIds, ...index.chat.historyIds];
}

/** Parse raw session file contents; unreadable or malformed entries are dropped. */
export function parseSessionFiles(ids: string[], raws: (string | null)[]): Map<string, ChatSession> {
  const out = new Map<string, ChatSession>();
  ids.forEach((id, i) => {
    const raw = raws[i];
    if (!raw) return;
    try {
      const s = JSON.parse(raw) as ChatSession;
      if (s && typeof s.id === "string" && Array.isArray(s.messages)) out.set(id, s);
    } catch {
      /* skip corrupt session */
    }
  });
  return out;
}

export function joinProjectState(
  index: ProjectIndex,
  byId: Map<string, ChatSession>
): PersistedProjectState {
  const pick = (ids: string[]) =>
    ids.map((id) => byId.get(id)).filter((s): s is ChatSession => s != null);
  return {
    version: 1,
    chat: {
      sessions: pick(index.chat.sessionIds),
      history: pick(index.chat.historyIds),
      activeSessionId: index.chat.activeSessionId,
    },
    workbench: index.workbench,
    terminals: index.terminals,
  };
}

/**
 * Remembers which session *objects* were last saved. The chat store updates
 * immutably, so an unchanged session keeps its identity and a changed one gets
 * a new object; comparing references finds dirty sessions without serializing
 * anything.
 */
export class SessionWriteTracker {
  private saved = new Map<string, ChatSession>();

  dirty(sessions: ChatSession[]): ChatSession[] {
    return sessions.filter((s) => this.saved.get(s.id) !== s);
  }

  markSaved(sessions: ChatSession[]): void {
    for (const s of sessions) this.saved.set(s.id, s);
  }

  /** Drop bookkeeping for sessions that no longer exist. */
  retain(ids: Iterable<string>): void {
    const keep = new Set(ids);
    for (const id of [...this.saved.keys()]) if (!keep.has(id)) this.saved.delete(id);
  }

  reset(): void {
    this.saved.clear();
  }
}
