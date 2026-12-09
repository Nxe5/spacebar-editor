/**
 * Performance guards for spec 58. Budgets are deliberately generous (10-50x the
 * measured cost) so they only fail on order-of-magnitude regressions, not on a
 * slow CI machine. Structural guarantees (emit counts, bounded windows) are exact.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createContentSync } from "../../src/lib/editor/contentSync";
import { files } from "../../src/lib/stores/files";
import { createTurnGrouper } from "../../src/lib/chat/turnGrouper";
import { CHAT_WINDOW_SIZE, nextStart } from "../../src/lib/chat/chatWindow";
import { SessionWriteTracker, splitProjectState } from "../../src/lib/persistence/sessionStorage";
import type { ChatSession } from "../../src/lib/stores/chat";
import type { PersistedProjectState } from "../../src/lib/projectState";

function time(fn: () => void, iterations = 1): number {
  const start = performance.now();
  for (let i = 0; i < iterations; i++) fn();
  return (performance.now() - start) / iterations;
}

function chatMessages(turns: number) {
  const m: any[] = [];
  for (let t = 0; t < turns; t++) {
    m.push({ id: `u${t}`, role: "user", content: "please do the thing" });
    for (let k = 0; k < 4; k++) {
      m.push({
        id: `a${t}-${k}`,
        role: "assistant",
        content: "Looking at the file.",
        rawToolCalls: [{ id: `c${t}-${k}`, name: "read_file", arguments: '{"path":"a.ts"}' }],
      });
      m.push({
        id: `t${t}-${k}`,
        role: "tool",
        toolCallId: `c${t}-${k}`,
        toolName: "read_file",
        toolInput: { path: "a.ts" },
        toolSuccess: true,
        content: "x".repeat(500),
      });
    }
    m.push({ id: `f${t}`, role: "assistant", content: "Done." });
  }
  return m;
}

describe("editor typing does not churn the files store (phase 2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    files.clearOpenFiles();
    files.openFile({ path: "/w/a.ts", name: "a.ts", content: "", isDirty: false, language: "typescript" });
  });
  afterEach(() => vi.useRealTimers());

  it("1,000 keystrokes cause one store emit until the pause, then one commit", () => {
    let emits = 0;
    const unsub = files.subscribe(() => emits++);
    emits = 0;

    const sync = createContentSync({
      getText: () => "typed",
      commit: (p, t) => files.updateFileContent(p, t),
      markDirty: (p) => files.markDirty(p),
    });
    for (let i = 0; i < 1000; i++) {
      sync.onChange("/w/a.ts");
      vi.advanceTimersByTime(0.4); // 1000 keystrokes inside the 1 s max wait
    }
    expect(emits).toBe(1); // dirty flag only
    vi.advanceTimersByTime(200);
    expect(emits).toBe(2); // one debounced content commit
    unsub();
  });
});

describe("chat rendering stays bounded and cheap (phase 5)", () => {
  it("appending to a 5,000-message chat re-groups far under a frame budget", () => {
    const msgs = chatMessages(500); // ~5,000 messages
    const g = createTurnGrouper();
    g.group(msgs);
    let list = msgs;
    const perCall = time(() => {
      list = [...list, { id: `n${list.length}`, role: "assistant", content: "more" }];
      g.group(list);
    }, 50);
    expect(perCall).toBeLessThan(25); // measured ~1 ms
  });

  it("the rendered window never exceeds twice its size while pinned to the bottom", () => {
    let start = 0;
    for (let total = 1; total <= 5000; total++) {
      start = nextStart(total, start, true);
      expect(total - start).toBeLessThanOrEqual(CHAT_WINDOW_SIZE * 2);
    }
  });
});

describe("persistence writes only what changed (phase 3)", () => {
  function session(i: number): ChatSession {
    return {
      id: `s${i}`,
      title: `s${i}`,
      updatedAt: i,
      messages: Array.from({ length: 200 }, (_, k) => ({
        id: `m${i}-${k}`,
        role: k % 2 ? ("assistant" as const) : ("user" as const),
        content: "Lorem ipsum dolor sit amet. ".repeat(50),
        timestamp: k,
      })),
    };
  }

  it("detecting the dirty session among 80 is near-free and serializing it is small", () => {
    const sessions = Array.from({ length: 80 }, (_, i) => session(i));
    const state: PersistedProjectState = {
      version: 1,
      chat: { sessions: sessions.slice(0, 3), history: sessions.slice(3), activeSessionId: "s0" },
      workbench: { tabs: [], activeTabId: null },
      terminals: [],
    };
    const tracker = new SessionWriteTracker();
    const { sessions: all } = splitProjectState(state);
    tracker.markSaved(all);

    const changed = { ...all[1], messages: [...all[1].messages, all[1].messages[0]] };
    const next = all.map((s) => (s.id === "s1" ? changed : s));

    expect(time(() => tracker.dirty(next), 20)).toBeLessThan(5);
    const dirty = tracker.dirty(next);
    expect(dirty.map((s) => s.id)).toEqual(["s1"]);

    let json = "";
    expect(time(() => (json = JSON.stringify(dirty[0])), 5)).toBeLessThan(50); // measured ~0.2 ms
    // One session is a small fraction of the whole state.
    expect(json.length).toBeLessThan(JSON.stringify(next).length / 40);
  });
});
