import { describe, it, expect, beforeEach, vi } from "vitest";
import { get } from "svelte/store";
import { chat } from "../../src/lib/stores/chat";
import { workbench } from "../../src/lib/stores/workbench";
import { files } from "../../src/lib/stores/files";
import {
  buildProjectStateSnapshot,
  parseProjectState,
  resetProjectStateTrackingForTests,
  switchProjectWorkspace,
} from "../../src/lib/projectState";

const mockListDir = vi.fn();
const mockReadProjectState = vi.fn();
const mockWriteProjectState = vi.fn();
const mockReadFile = vi.fn();
const mockWriteSessionFiles = vi.fn();
const mockReadSessionFiles = vi.fn();
const mockPruneSessionFiles = vi.fn();
const mockBackupLegacy = vi.fn();

vi.mock("../../src/lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/ipc")>();
  return {
    ...actual,
    isTauriAvailable: () => true,
    listDir: (...args: unknown[]) => mockListDir(...args),
    readProjectState: (...args: unknown[]) => mockReadProjectState(...args),
    writeProjectState: (...args: unknown[]) => mockWriteProjectState(...args),
    readFile: (...args: unknown[]) => mockReadFile(...args),
    writeSessionFiles: (...args: unknown[]) => mockWriteSessionFiles(...args),
    readSessionFiles: (...args: unknown[]) => mockReadSessionFiles(...args),
    pruneSessionFiles: (...args: unknown[]) => mockPruneSessionFiles(...args),
    backupLegacyProjectState: (...args: unknown[]) => mockBackupLegacy(...args),
    getLanguageFromPath: () => "plaintext",
  };
});

vi.mock("../../src/lib/stores/toolPolicy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/stores/toolPolicy")>();
  return {
    ...actual,
    reloadProjectTools: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("../../src/lib/stores/systemPrompts", () => ({
  systemPrompts: { load: vi.fn().mockResolvedValue(undefined), clear: vi.fn() },
}));

vi.mock("../../src/lib/stores/skills", () => ({
  skills: { load: vi.fn().mockResolvedValue(undefined), clear: vi.fn() },
}));

vi.mock("../../src/lib/workspaceTrust", async () => {
  const { writable } = await import("svelte/store");
  return { workspaceRestricted: writable(false) };
});

vi.mock("svelte-sonner", () => ({
  toast: { message: vi.fn() },
}));

describe("projectState", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetProjectStateTrackingForTests();
    workbench.reset();
    files.resetForTests();
    chat.replaceProjectState({
      sessions: [
        {
          id: "s1",
          title: "Proj A chat",
          messages: [{ id: "m1", role: "user", content: "hi", timestamp: 1 }],
          updatedAt: 1,
        },
      ],
      history: [],
      activeSessionId: "s1",
    });
    mockWriteSessionFiles.mockResolvedValue(undefined);
    mockWriteProjectState.mockResolvedValue(undefined);
    mockPruneSessionFiles.mockResolvedValue(0);
    mockBackupLegacy.mockResolvedValue(true);
    mockReadSessionFiles.mockResolvedValue([]);
    mockListDir.mockResolvedValue([{ name: "readme.md", path: "/proj-a/readme.md", is_dir: false }]);
    mockReadFile.mockResolvedValue("# readme");
  });

  it("parseProjectState rejects invalid JSON", () => {
    expect(parseProjectState("not json")).toBeNull();
    expect(parseProjectState('{"version":99}')).toBeNull();
  });

  it("snapshot only includes editor tabs under workspace", () => {
    files.setWorkspacePath("/proj-a");
    workbench.openEditorFile({
      path: "/proj-a/src/a.ts",
      name: "a.ts",
      content: "x",
      isDirty: false,
      language: "typescript",
    });
    workbench.addTerminalTab("pty-1");
    workbench.openEditorFile({
      path: "/other/b.ts",
      name: "b.ts",
      content: "y",
      isDirty: false,
      language: "typescript",
    });

    const snap = buildProjectStateSnapshot("/proj-a");
    expect(snap.workbench.tabs).toHaveLength(1);
    expect(snap.workbench.tabs[0].path).toBe("/proj-a/src/a.ts");
    expect(snap.chat.sessions[0].title).toBe("Proj A chat");
  });

  it("switchProjectWorkspace saves old project and loads new chat state", async () => {
    mockReadProjectState.mockImplementation(async (ws: string) => {
      if (ws === "/proj-a") {
        return JSON.stringify({
          version: 1,
          chat: {
            sessions: [
              {
                id: "s1",
                title: "Proj A chat",
                messages: [{ id: "m1", role: "user", content: "hi", timestamp: 1 }],
                updatedAt: 1,
              },
            ],
            history: [],
            activeSessionId: "s1",
          },
          workbench: { tabs: [], activeTabId: null },
        });
      }
      if (ws === "/proj-b") {
        return JSON.stringify({
          version: 1,
          chat: {
            sessions: [
              {
                id: "b1",
                title: "Proj B chat",
                messages: [],
                updatedAt: 2,
              },
            ],
            history: [],
            activeSessionId: "b1",
          },
          workbench: { tabs: [], activeTabId: null },
        });
      }
      return null;
    });

    await switchProjectWorkspace("/proj-a");
    expect(get(files).workspacePath).toBe("/proj-a");
    expect(get(chat).sessions[0].title).toBe("Proj A chat");

    chat.addMessage({ role: "user", content: "only in A" });
    await switchProjectWorkspace("/proj-b");

    expect(mockWriteProjectState).toHaveBeenCalled();
    const index = JSON.parse(mockWriteProjectState.mock.calls[0][1] as string);
    expect(index.version).toBe(2);
    expect(index.chat.sessionIds).toContain("s1");
    // Chat bodies live in per-session files, not in the index.
    expect(mockWriteProjectState.mock.calls[0][1]).not.toContain("only in A");
    const sessionWrites = mockWriteSessionFiles.mock.calls.flatMap(
      (c) => c[1] as { id: string; content: string }[]
    );
    expect(sessionWrites.find((w) => w.id === "s1")?.content).toContain("only in A");

    expect(get(chat).sessions[0].title).toBe("Proj B chat");
    expect(get(files).workspacePath).toBe("/proj-b");
  });

  it("clears stale open files/tabs on the first real open (from preview)", async () => {
    // Simulate the welcome preview leaving a buffer + tab open with no active
    // workspace tracked yet (activeWorkspace stays null until switch).
    workbench.openEditorFile({
      path: "/dev/preview/scratch.ts",
      name: "scratch.ts",
      content: "stale",
      isDirty: false,
      language: "typescript",
    });
    expect(get(files).openFiles).toHaveLength(1);
    expect(get(workbench).tabs).toHaveLength(1);

    mockReadProjectState.mockResolvedValue(null); // new project, no saved state

    await switchProjectWorkspace("/proj-a");

    expect(get(files).workspacePath).toBe("/proj-a");
    expect(get(files).openFiles).toHaveLength(0);
    expect(get(workbench).tabs).toHaveLength(0);
    expect(get(workbench).activeTabId).toBeNull();
  });

  describe("per-session persistence (spec 58 phase 3)", () => {
    const sess = (id: string, title: string, agentId?: string) => ({
      id,
      title,
      messages: [{ id: `${id}-m`, role: "user" as const, content: `body-${id}`, timestamp: 1 }],
      updatedAt: 1,
      agentId,
    });
    const v2Index = (ids: string[], historyIds: string[] = []) =>
      JSON.stringify({
        version: 2,
        chat: { activeSessionId: ids[0], sessionIds: ids, historyIds },
        workbench: { tabs: [], activeTabId: null },
        terminals: [],
      });

    async function openV2(ids: string[], history: string[] = []) {
      const all = [...ids, ...history];
      mockReadProjectState.mockResolvedValue(v2Index(ids, history));
      // Distinct agentId per fixture session: these tests exercise index/session-file
      // persistence mechanics, not multi-agent semantics, so each gets its own "agent" to opt
      // out of the one-chat-per-agent dedupe (chat.ts::dedupeToOneSessionPerAgent) entirely.
      mockReadSessionFiles.mockImplementation(async (_ws: string, req: string[]) =>
        req.map((id) => JSON.stringify(sess(id, `title-${id}`, id)))
      );
      await switchProjectWorkspace("/proj-v2");
      return all;
    }

    it("loads a v2 index plus session files without a backup", async () => {
      await openV2(["a", "b"], ["h"]);
      const st = get(chat);
      expect(st.sessions.map((s) => s.id)).toEqual(["a", "b"]);
      expect(st.history.map((s) => s.id)).toEqual(["h"]);
      expect(st.sessions[0].title).toBe("title-a");
      expect(mockBackupLegacy).not.toHaveBeenCalled();
    });

    it("rewrites only the session that changed", async () => {
      const { persistCurrentProjectState } = await import("../../src/lib/projectState");
      await openV2(["a", "b"], ["h"]);
      mockWriteSessionFiles.mockClear();

      await persistCurrentProjectState();
      expect(mockWriteSessionFiles).not.toHaveBeenCalled(); // nothing changed since load

      chat.addMessage({ role: "user", content: "new message" });
      await persistCurrentProjectState();
      expect(mockWriteSessionFiles).toHaveBeenCalledTimes(1);
      const written = mockWriteSessionFiles.mock.calls[0][1] as { id: string; content: string }[];
      expect(written.map((w) => w.id)).toEqual(["a"]); // active session only
      expect(written[0].content).toContain("new message");
    });

    it("writes the index after the session files", async () => {
      const { persistCurrentProjectState } = await import("../../src/lib/projectState");
      await openV2(["a"]);
      mockWriteSessionFiles.mockClear();
      mockWriteProjectState.mockClear();
      chat.addMessage({ role: "user", content: "x" });
      await persistCurrentProjectState();
      expect(mockWriteSessionFiles.mock.invocationCallOrder[0]).toBeLessThan(
        mockWriteProjectState.mock.invocationCallOrder[0]
      );
    });

    it("migrates a legacy single-file state: backup once, then writes every session", async () => {
      const { persistCurrentProjectState } = await import("../../src/lib/projectState");
      mockReadProjectState.mockResolvedValue(
        JSON.stringify({
          version: 1,
          chat: { sessions: [sess("l1", "Legacy 1"), sess("l2", "Legacy 2")], history: [], activeSessionId: "l1" },
          workbench: { tabs: [], activeTabId: null },
        })
      );
      await switchProjectWorkspace("/proj-legacy");
      // One chat per agent: both legacy sessions belong to the default Standalone agent, so the
      // dedupe keeps the most-recently-updated as the open tab and archives the other to history
      // (still persisted as a session file below — no data loss, just no longer an open tab).
      expect(get(chat).sessions.map((s) => s.title)).toEqual(["Legacy 1"]);
      expect(get(chat).history.map((s) => s.title)).toEqual(["Legacy 2"]);

      await persistCurrentProjectState();
      expect(mockBackupLegacy).toHaveBeenCalledTimes(1);
      const written = (mockWriteSessionFiles.mock.calls[0][1] as { id: string }[]).map((w) => w.id);
      expect(written.sort()).toEqual(["l1", "l2"]);
      expect(JSON.parse(mockWriteProjectState.mock.calls[0][1] as string).version).toBe(2);

      await persistCurrentProjectState(); // already migrated: no second backup
      expect(mockBackupLegacy).toHaveBeenCalledTimes(1);
    });

    it("skips a missing or corrupt session file instead of failing the load", async () => {
      mockReadProjectState.mockResolvedValue(v2Index(["good", "bad", "gone"]));
      mockReadSessionFiles.mockResolvedValue([JSON.stringify(sess("good", "Good")), "{broken", null]);
      await switchProjectWorkspace("/proj-corrupt");
      expect(get(chat).sessions.map((s) => s.id)).toEqual(["good"]);
    });

    it("a failed write is retried: the session stays dirty", async () => {
      const { persistCurrentProjectState } = await import("../../src/lib/projectState");
      await openV2(["a"]);
      mockWriteSessionFiles.mockClear();
      chat.addMessage({ role: "user", content: "retry me" });
      mockWriteSessionFiles.mockRejectedValueOnce(new Error("disk full"));
      await persistCurrentProjectState();
      mockWriteSessionFiles.mockResolvedValue(undefined);
      await persistCurrentProjectState();
      expect(mockWriteSessionFiles).toHaveBeenCalledTimes(2);
      const second = mockWriteSessionFiles.mock.calls[1][1] as { content: string }[];
      expect(second[0].content).toContain("retry me");
    });

    it("overlapping saves run one at a time, in order", async () => {
      const { persistCurrentProjectState } = await import("../../src/lib/projectState");
      await openV2(["a"]);
      mockWriteSessionFiles.mockClear();
      const events: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      mockWriteSessionFiles.mockImplementationOnce(async () => {
        events.push("first-start");
        await gate;
        events.push("first-end");
      });
      mockWriteSessionFiles.mockImplementationOnce(async (_ws: string, entries: { content: string }[]) => {
        events.push(`second-start:${entries[0].content.includes("two")}`);
      });

      chat.addMessage({ role: "user", content: "one" });
      const p1 = persistCurrentProjectState();
      await new Promise((r) => setTimeout(r, 0)); // first save is now in flight
      chat.addMessage({ role: "user", content: "two" });
      const p2 = persistCurrentProjectState();
      await new Promise((r) => setTimeout(r, 0));
      expect(events).toEqual(["first-start"]); // second must wait for the first

      release();
      await Promise.all([p1, p2]);
      expect(events).toEqual(["first-start", "first-end", "second-start:true"]);
    });
  });
});
