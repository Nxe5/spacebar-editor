import { describe, expect, it } from "vitest";
import {
  SessionWriteTracker,
  indexSessionIds,
  joinProjectState,
  parseProjectIndex,
  parseSessionFiles,
  splitProjectState,
} from "../../src/lib/persistence/sessionStorage";
import type { ChatSession } from "../../src/lib/stores/chat";
import type { PersistedProjectState } from "../../src/lib/projectState";

function session(id: string, text = "secret-chat-body"): ChatSession {
  return {
    id,
    title: id,
    messages: [{ id: `${id}-m`, role: "user", content: text, timestamp: 1 }],
    updatedAt: 1,
  };
}

function state(): PersistedProjectState {
  return {
    version: 1,
    chat: {
      sessions: [session("a"), session("b")],
      history: [session("h1")],
      activeSessionId: "b",
    },
    workbench: { tabs: [], activeTabId: null },
    terminals: [{ title: "zsh" }],
  };
}

describe("splitProjectState / joinProjectState", () => {
  it("round-trips and keeps the index free of chat bodies", () => {
    const { index, sessions } = splitProjectState(state());
    expect(index.version).toBe(2);
    expect(index.chat).toEqual({ activeSessionId: "b", sessionIds: ["a", "b"], historyIds: ["h1"] });
    expect(JSON.stringify(index)).not.toContain("secret-chat-body");
    expect(sessions.map((s) => s.id)).toEqual(["a", "b", "h1"]);

    const joined = joinProjectState(index, new Map(sessions.map((s) => [s.id, s])));
    expect(joined.chat.sessions.map((s) => s.id)).toEqual(["a", "b"]);
    expect(joined.chat.history.map((s) => s.id)).toEqual(["h1"]);
    expect(joined.chat.activeSessionId).toBe("b");
    expect(joined.terminals).toEqual([{ title: "zsh" }]);
  });

  it("de-duplicates a session present in both lists", () => {
    const s = state();
    s.chat.history = [s.chat.sessions[0]];
    const { index, sessions } = splitProjectState(s);
    expect(sessions).toHaveLength(2);
    expect(index.chat.historyIds).toEqual([]);
  });

  it("join skips sessions whose file is missing", () => {
    const { index, sessions } = splitProjectState(state());
    const byId = new Map(sessions.filter((s) => s.id !== "a").map((s) => [s.id, s]));
    expect(joinProjectState(index, byId).chat.sessions.map((s) => s.id)).toEqual(["b"]);
  });
});

describe("parseProjectIndex", () => {
  it("accepts a valid v2 index", () => {
    const { index } = splitProjectState(state());
    expect(parseProjectIndex(JSON.stringify(index))).not.toBeNull();
    expect(indexSessionIds(index)).toEqual(["a", "b", "h1"]);
  });

  it("rejects v1, malformed, and garbage input", () => {
    expect(parseProjectIndex("not json")).toBeNull();
    expect(parseProjectIndex(JSON.stringify({ version: 1, chat: { sessions: [] }, workbench: { tabs: [] } }))).toBeNull();
    expect(parseProjectIndex(JSON.stringify({ version: 2 }))).toBeNull();
  });
});

describe("parseSessionFiles", () => {
  it("drops missing, corrupt, and malformed entries", () => {
    const got = parseSessionFiles(
      ["ok", "gone", "bad", "shape"],
      [JSON.stringify(session("ok")), null, "{not json", JSON.stringify({ id: "shape" })]
    );
    expect([...got.keys()]).toEqual(["ok"]);
  });
});

describe("SessionWriteTracker", () => {
  it("reports everything dirty initially, nothing after markSaved", () => {
    const t = new SessionWriteTracker();
    const a = session("a");
    const b = session("b");
    expect(t.dirty([a, b])).toHaveLength(2);
    t.markSaved([a, b]);
    expect(t.dirty([a, b])).toHaveLength(0);
  });

  it("detects only the session whose object was replaced", () => {
    const t = new SessionWriteTracker();
    const a = session("a");
    const b = session("b");
    t.markSaved([a, b]);
    const b2 = { ...b, messages: [...b.messages, { id: "x", role: "assistant" as const, content: "more", timestamp: 2 }] };
    expect(t.dirty([a, b2]).map((s) => s.id)).toEqual(["b"]);
  });

  it("retain forgets removed sessions; reset forgets all", () => {
    const t = new SessionWriteTracker();
    const a = session("a");
    const b = session("b");
    t.markSaved([a, b]);
    t.retain(["a"]);
    expect(t.dirty([a, b]).map((s) => s.id)).toEqual(["b"]);
    t.reset();
    expect(t.dirty([a])).toHaveLength(1);
  });
});
