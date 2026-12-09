import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createContentSync } from "../../src/lib/editor/contentSync";
import { files } from "../../src/lib/stores/files";

describe("createContentSync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(text = "t") {
    const commit = vi.fn();
    const markDirty = vi.fn();
    const sync = createContentSync({
      getText: () => text,
      commit,
      markDirty,
      delayMs: 150,
      maxWaitMs: 1000,
    });
    return { sync, commit, markDirty };
  }

  it("does not commit per keystroke, only after a pause", () => {
    const { sync, commit } = setup();
    for (let i = 0; i < 10; i++) {
      sync.onChange("/a");
      vi.advanceTimersByTime(50);
    }
    expect(commit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith("/a", "t");
  });

  it("commits during continuous typing once maxWait elapses", () => {
    const { sync, commit } = setup();
    for (let i = 0; i < 40; i++) {
      sync.onChange("/a");
      vi.advanceTimersByTime(100);
    }
    expect(commit.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("flush commits immediately and clears the timer", () => {
    const { sync, commit } = setup();
    sync.onChange("/a");
    sync.flush();
    expect(commit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("commits each changed path once", () => {
    const { sync, commit } = setup();
    sync.onChange("/a");
    sync.onChange("/b");
    sync.onChange("/a");
    sync.flush();
    expect(commit).toHaveBeenCalledTimes(2);
  });

  it("cancel drops pending work for a closed file", () => {
    const { sync, commit } = setup();
    sync.onChange("/a");
    sync.cancel("/a");
    vi.advanceTimersByTime(1000);
    expect(commit).not.toHaveBeenCalled();
  });

  it("skips paths whose text is no longer available", () => {
    const commit = vi.fn();
    const sync = createContentSync({ getText: () => null, commit, markDirty: vi.fn() });
    sync.onChange("/gone");
    sync.flush();
    expect(commit).not.toHaveBeenCalled();
  });
});

describe("files store (phase 2 support)", () => {
  function reset() {
    files.clearOpenFiles();
  }

  it("markDirty emits only on the clean -> dirty transition", () => {
    reset();
    files.openFile({ path: "/w/a.ts", name: "a.ts", content: "x", isDirty: false, language: "typescript" });
    let emits = 0;
    const unsub = files.subscribe(() => emits++);
    emits = 0;
    files.markDirty("/w/a.ts");
    expect(emits).toBe(1);
    files.markDirty("/w/a.ts");
    files.markDirty("/w/a.ts");
    expect(emits).toBe(1);
    unsub();
  });

  it("markDirty ignores unknown paths without emitting", () => {
    reset();
    let emits = 0;
    const unsub = files.subscribe(() => emits++);
    emits = 0;
    files.markDirty("/w/nope.ts");
    expect(emits).toBe(0);
    unsub();
  });

  it("bumps rev when an already-open file is replaced from outside, not on edits", () => {
    reset();
    const read = () => {
      let f;
      files.subscribe((s) => (f = s.openFiles[0]))();
      return f as { rev?: number; content: string };
    };
    files.openFile({ path: "/w/a.ts", name: "a.ts", content: "one", isDirty: false, language: "typescript" });
    expect(read().rev ?? 0).toBe(0);
    files.updateFileContent("/w/a.ts", "typed");
    expect(read().rev ?? 0).toBe(0);
    files.openFile({ path: "/w/a.ts", name: "a.ts", content: "from disk", isDirty: false, language: "typescript" });
    expect(read().rev).toBe(1);
    expect(read().content).toBe("from disk");
  });
});
