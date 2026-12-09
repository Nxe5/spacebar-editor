import { describe, expect, it } from "vitest";
import { createTurnGrouper } from "../../src/lib/chat/turnGrouper";
import {
  anchoredScrollTop,
  expandStart,
  initialStart,
  nextStart,
} from "../../src/lib/chat/chatWindow";
import { groupAgentTurns } from "../../src/lib/agent/activity";

type M = Parameters<typeof groupAgentTurns>[0][number];

const user = (id: string, content = "do it"): M => ({ id, role: "user", content });
const assistant = (id: string, content: string, extra: Partial<M> = {}): M => ({
  id,
  role: "assistant",
  content,
  ...extra,
});
const toolCall = (id: string): M["rawToolCalls"] => [{ id, name: "read_file", arguments: '{"path":"a.ts"}' }];
const toolResult = (id: string, callId: string): M => ({
  id,
  role: "tool",
  content: "file body",
  toolCallId: callId,
  toolName: "read_file",
  toolInput: { path: "a.ts" },
  toolSuccess: true,
});

/** user -> assistant(tool call) -> tool result -> final assistant */
function turn(n: number): M[] {
  return [
    user(`u${n}`),
    assistant(`a${n}`, "checking", { rawToolCalls: toolCall(`c${n}`) }),
    toolResult(`t${n}`, `c${n}`),
    assistant(`f${n}`, "all done"),
  ];
}

function plain(messages: M[]) {
  // Compare structurally, ignoring the random status label.
  return JSON.parse(
    JSON.stringify(groupAgentTurns(messages), (k, v) => (k === "statusLabel" ? undefined : v))
  );
}

describe("createTurnGrouper", () => {
  it("matches groupAgentTurns on first call", () => {
    const msgs = [...turn(1), ...turn(2)];
    const g = createTurnGrouper();
    const got = JSON.parse(
      JSON.stringify(g.group(msgs), (k, v) => (k === "statusLabel" ? undefined : v))
    );
    expect(got).toEqual(plain(msgs));
  });

  it("returns the identical array for the identical messages array", () => {
    const msgs = [...turn(1)];
    const g = createTurnGrouper();
    expect(g.group(msgs)).toBe(g.group(msgs));
  });

  it("keeps identity of earlier turns when messages are appended", () => {
    const base = [...turn(1), ...turn(2), user("u3")];
    const g = createTurnGrouper();
    const first = g.group(base);
    const next = [...base, assistant("a3", "reply")];
    const second = g.group(next);

    // blocks: u1, turn1, u2, turn2, u3 | u3 was last and is rebuilt only if it could grow
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(second[2]).toBe(first[2]);
    expect(second[3]).toBe(first[3]);
    expect(second).toHaveLength(first.length + 1);
  });

  it("rebuilds only the last turn while it grows tool by tool", () => {
    const history = [...turn(1), user("u2")];
    const g = createTurnGrouper();
    const a = g.group([...history, assistant("a2", "step one", { rawToolCalls: toolCall("c2") })]);
    const b = g.group([
      ...history,
      assistant("a2", "step one", { rawToolCalls: toolCall("c2") }),
      toolResult("t2", "c2"),
    ]);
    // Earlier turn keeps identity (a2's message object is identical in both lists
    // only if reused, so build lists from shared objects).
    expect(b[0]).toBe(a[0]);
    expect(b[1]).toBe(a[1]);
    expect(b[2]).toBe(a[2]);
    expect(b.at(-1)).not.toBe(a.at(-1));
  });

  it("produces the same result as full regrouping after incremental updates", () => {
    const g = createTurnGrouper();
    let msgs: M[] = [];
    for (let n = 1; n <= 6; n++) {
      for (const m of turn(n)) {
        msgs = [...msgs, m];
        const got = JSON.parse(
          JSON.stringify(g.group(msgs), (k, v) => (k === "statusLabel" ? undefined : v))
        );
        expect(got).toEqual(plain(msgs));
      }
    }
  });

  it("falls back to a rebuild when messages are removed (rewind / compaction)", () => {
    const all = [...turn(1), ...turn(2), ...turn(3)];
    const g = createTurnGrouper();
    g.group(all);
    const rewound = all.slice(0, 5);
    const got = JSON.parse(
      JSON.stringify(g.group(rewound), (k, v) => (k === "statusLabel" ? undefined : v))
    );
    expect(got).toEqual(plain(rewound));
    const swapped = [user("x1"), assistant("x2", "different")];
    expect(
      JSON.parse(JSON.stringify(g.group(swapped), (k, v) => (k === "statusLabel" ? undefined : v)))
    ).toEqual(plain(swapped));
  });

  it("does not reuse a block whose lookahead message changed", () => {
    // An assistant reply is "final" only if no tool message follows it.
    const base = [user("u1"), assistant("a1", "thinking out loud")];
    const g = createTurnGrouper();
    const first = g.group(base);
    const next = [...base, toolResult("t1", "c1")];
    const second = g.group(next);
    expect(JSON.stringify(second, (k, v) => (k === "statusLabel" ? undefined : v))).toBe(
      JSON.stringify(groupAgentTurns(next), (k, v) => (k === "statusLabel" ? undefined : v))
    );
    expect(second.at(-1)).not.toBe(first.at(-1));
  });

  it("keeps a historical turn's status label stable across updates", () => {
    // No activityLabel and no thinking => label is random per fresh grouping.
    const base = [user("u1"), assistant("a1", "ok", { rawToolCalls: toolCall("c1") }), toolResult("t1", "c1"), assistant("f1", "done"), user("u2")];
    const g = createTurnGrouper();
    const labelOf = (blocks: ReturnType<typeof g.group>) =>
      (blocks[1] as { statusLabel: string }).statusLabel;
    const first = labelOf(g.group(base));
    let msgs = base;
    for (let i = 0; i < 20; i++) {
      msgs = [...msgs, assistant(`n${i}`, "more")];
      expect(labelOf(g.group(msgs))).toBe(first);
    }
  });
});

describe("chat window", () => {
  it("initialStart renders at most `size` blocks", () => {
    expect(initialStart(10, 80)).toBe(0);
    expect(initialStart(80, 80)).toBe(0);
    expect(initialStart(500, 80)).toBe(420);
  });

  it("nextStart leaves start alone while the user reads older messages", () => {
    expect(nextStart(400, 100, false, 80)).toBe(100); // not pinned: never trim
  });

  it("nextStart trims the oldest only when pinned and beyond twice the window", () => {
    expect(nextStart(200, 100, true, 80)).toBe(100); // 100 shown <= 160
    expect(nextStart(300, 100, true, 80)).toBe(220); // 200 shown > 160 -> last 80
  });

  it("nextStart resets when blocks shrink below start (compaction/rewind/switch)", () => {
    expect(nextStart(30, 200, true, 80)).toBe(0);
    expect(nextStart(300, 500, false, 80)).toBe(220);
  });

  it("expandStart reveals one more window and clamps at zero", () => {
    expect(expandStart(300, 80)).toBe(220);
    expect(expandStart(30, 80)).toBe(0);
  });

  it("anchoredScrollTop keeps the same content in view after prepending", () => {
    expect(anchoredScrollTop(0, 1000, 1800)).toBe(800);
    expect(anchoredScrollTop(250, 1000, 1000)).toBe(250);
  });
});
