import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectLoadedDirs,
  createDebouncer,
  dirsToRefresh,
  normalizeFsPayload,
} from "../../src/lib/fsChange";
import type { FileEntry } from "../../src/lib/stores/files";

const dir = (path: string, children?: FileEntry[], expanded = false): FileEntry => ({
  name: path.split("/").pop()!,
  path,
  is_dir: true,
  children,
  expanded,
});
const file = (path: string): FileEntry => ({ name: path.split("/").pop()!, path, is_dir: false });

describe("normalizeFsPayload", () => {
  it("passes a well-formed payload through", () => {
    expect(normalizeFsPayload({ paths: ["/a"], overflow: false, gitChanged: true })).toEqual({
      paths: ["/a"],
      overflow: false,
      gitChanged: true,
    });
  });

  it("treats a legacy or empty payload as rescan-everything", () => {
    for (const raw of [null, undefined, {}, "x", 5]) {
      expect(normalizeFsPayload(raw)).toEqual({ paths: [], overflow: true, gitChanged: true });
    }
  });

  it("drops non-string paths", () => {
    expect(normalizeFsPayload({ paths: ["/a", 3, null] }).paths).toEqual(["/a"]);
  });
});

describe("collectLoadedDirs / dirsToRefresh", () => {
  const tree: FileEntry[] = [
    dir(
      "/ws",
      [
        dir("/ws/src", [file("/ws/src/a.ts"), dir("/ws/src/deep", [file("/ws/src/deep/x.ts")], true)], true),
        dir("/ws/docs", undefined, false),
        dir("/ws/collapsed", [file("/ws/collapsed/y.md")], false),
        file("/ws/readme.md"),
      ],
      true
    ),
  ];

  it("includes the root and only expanded folders", () => {
    expect([...collectLoadedDirs(tree, "/ws")].sort()).toEqual(["/ws", "/ws/src", "/ws/src/deep"]);
  });

  it("maps changed files to their loaded parent folders", () => {
    const loaded = collectLoadedDirs(tree, "/ws");
    expect(
      dirsToRefresh(["/ws/src/new.ts", "/ws/src/deep/z.ts", "/ws/readme.md"], loaded).sort()
    ).toEqual(["/ws", "/ws/src", "/ws/src/deep"]);
  });

  it("skips changes inside folders that are not shown", () => {
    const loaded = collectLoadedDirs(tree, "/ws");
    expect(dirsToRefresh(["/ws/docs/a.md", "/ws/collapsed/b.md", "/ws/nope/c.md"], loaded)).toEqual([]);
  });

  it("refreshes a folder once however many files changed in it", () => {
    const loaded = collectLoadedDirs(tree, "/ws");
    expect(dirsToRefresh(["/ws/src/a", "/ws/src/b", "/ws/src/c"], loaded)).toEqual(["/ws/src"]);
  });

  it("normalizes Windows-style separators", () => {
    const loaded = collectLoadedDirs(tree, "/ws");
    expect(dirsToRefresh(["\\ws\\src\\a.ts"], loaded)).toEqual(["/ws/src"]);
  });
});

describe("createDebouncer", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("collapses a burst into one trailing call", () => {
    const fn = vi.fn();
    const d = createDebouncer(fn, 500, 2000);
    for (let i = 0; i < 5; i++) {
      d.trigger();
      vi.advanceTimersByTime(100);
    }
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("still fires during a continuous storm once max wait elapses", () => {
    const fn = vi.fn();
    const d = createDebouncer(fn, 500, 2000);
    for (let i = 0; i < 60; i++) {
      d.trigger();
      vi.advanceTimersByTime(100);
    }
    expect(fn.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("cancel prevents the pending call", () => {
    const fn = vi.fn();
    const d = createDebouncer(fn, 500, 2000);
    d.trigger();
    d.cancel();
    vi.advanceTimersByTime(5000);
    expect(fn).not.toHaveBeenCalled();
  });
});
