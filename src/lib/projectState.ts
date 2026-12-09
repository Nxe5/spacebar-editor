import { get } from "svelte/store";
import { chat, type ChatSession } from "./stores/chat";
import { files } from "./stores/files";
import { workbench, type WorkbenchTab } from "./stores/workbench";
import { bottomTerminals } from "./stores/bottomTerminals";
import { normalizeFilePath } from "./fsPath";
import {
  readFile,
  readProjectState,
  writeProjectState,
  writeSessionFiles,
  readSessionFiles,
  pruneSessionFiles,
  backupLegacyProjectState,
  isTauriAvailable,
} from "./ipc";
import {
  PRUNE_MIN_AGE_SECS,
  SessionWriteTracker,
  indexSessionIds,
  joinProjectState,
  parseProjectIndex,
  parseSessionFiles,
  splitProjectState,
} from "./persistence/sessionStorage";
import { clearProjectToolsLayer, reloadProjectTools, projectToolPolicyNotices } from "./stores/toolPolicy";
import { toast } from "svelte-sonner";
import { systemPrompts } from "./stores/systemPrompts";
import { skills } from "./stores/skills";
import { workspaceRestricted } from "./workspaceTrust";
import { buildWorkspaceTree, normalizeFileEntry } from "./workspace";
import { recordActiveWorkspace } from "./crashRestore";
import type { FileEntry } from "./stores/files";
import { listDir } from "./ipc";

export const PROJECT_STATE_VERSION = 1 as const;

export type PersistedProjectState = {
  version: typeof PROJECT_STATE_VERSION;
  chat: {
    sessions: ChatSession[];
    history: ChatSession[];
    activeSessionId: string | null;
  };
  workbench: {
    tabs: Array<Extract<WorkbenchTab, { kind: "editor" }>>;
    activeTabId: string | null;
  };
  /** User bottom-panel terminals; re-opened with fresh PTYs on load. */
  terminals: Array<{ title: string }>;
};

/** In-browser dev: per-folder snapshots when Tauri is unavailable. */
const memoryByWorkspace = new Map<string, PersistedProjectState>();

let activeWorkspace: string | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** When the current burst of changes first scheduled a save (for the max-wait checkpoint). */
let firstScheduledAt = 0;

const SAVE_DEBOUNCE_MS = 1200;
/** Long streams keep resetting the debounce; checkpoint at least this often. */
const SAVE_MAX_WAIT_MS = 10_000;

/** Per-workspace record of which session objects are already on disk. */
const trackers = new Map<string, SessionWriteTracker>();
/** Workspaces loaded from the pre-v2 single-file format; backed up before first v2 save. */
const legacyLoaded = new Set<string>();
/** Last session-id set we pruned for, so pruning only runs when the set changes. */
const lastPrunedIds = new Map<string, string>();
/** Saves run one at a time so an older write can never land after a newer one. */
let saveChain: Promise<void> = Promise.resolve();

function trackerFor(root: string): SessionWriteTracker {
  let t = trackers.get(root);
  if (!t) {
    t = new SessionWriteTracker();
    trackers.set(root, t);
  }
  return t;
}

function isPathInWorkspace(filePath: string, workspacePath: string): boolean {
  const root = normalizeFilePath(workspacePath);
  const p = normalizeFilePath(filePath);
  return p === root || p.startsWith(`${root}/`);
}

export function buildProjectStateSnapshot(workspacePath: string): PersistedProjectState {
  const $chat = get(chat);
  const $wb = get(workbench);
  const editorTabs = $wb.tabs.filter(
    (t): t is Extract<WorkbenchTab, { kind: "editor" }> =>
      t.kind === "editor" && isPathInWorkspace(t.path, workspacePath)
  );
  let activeTabId = $wb.activeTabId;
  if (activeTabId && !editorTabs.some((t) => t.id === activeTabId)) {
    activeTabId = editorTabs[0]?.id ?? null;
  }

  return {
    version: PROJECT_STATE_VERSION,
    chat: {
      sessions: $chat.sessions,
      history: $chat.history,
      activeSessionId: $chat.activeSessionId,
    },
    workbench: {
      tabs: editorTabs,
      activeTabId,
    },
    terminals: bottomTerminals.persistableTabs(),
  };
}

function defaultProjectState(): PersistedProjectState {
  const session = {
    id: crypto.randomUUID(),
    title: "New chat",
    messages: [],
    updatedAt: Date.now(),
  };
  return {
    version: PROJECT_STATE_VERSION,
    chat: {
      sessions: [session],
      history: [],
      activeSessionId: session.id,
    },
    workbench: { tabs: [], activeTabId: null },
    terminals: [],
  };
}

export function parseProjectState(raw: string): PersistedProjectState | null {
  try {
    const v = JSON.parse(raw) as PersistedProjectState;
    if (v?.version !== PROJECT_STATE_VERSION) return null;
    if (!v.chat || !Array.isArray(v.chat.sessions)) return null;
    if (!v.workbench || !Array.isArray(v.workbench.tabs)) return null;
    return v;
  } catch {
    return null;
  }
}

function sanitizeLoadedState(
  state: PersistedProjectState,
  workspacePath: string
): PersistedProjectState {
  const root = normalizeFilePath(workspacePath);
  const tabs = state.workbench.tabs.filter(
    (t) => t.kind === "editor" && isPathInWorkspace(t.path, root)
  );
  let activeTabId = state.workbench.activeTabId;
  if (activeTabId && !tabs.some((t) => t.id === activeTabId)) {
    activeTabId = tabs[0]?.id ?? null;
  }

  let sessions = state.chat.sessions;
  if (!sessions.length) {
    const s = defaultProjectState().chat.sessions[0];
    sessions = [s];
  }
  let activeSessionId = state.chat.activeSessionId;
  if (!activeSessionId || !sessions.some((s) => s.id === activeSessionId)) {
    activeSessionId = sessions[0]?.id ?? null;
  }

  return {
    version: PROJECT_STATE_VERSION,
    chat: {
      sessions,
      history: Array.isArray(state.chat.history) ? state.chat.history : [],
      activeSessionId,
    },
    workbench: { tabs, activeTabId },
    terminals: Array.isArray(state.terminals)
      ? state.terminals.filter(
          (t): t is { title: string } => !!t && typeof t.title === "string"
        )
      : [],
  };
}

async function loadStateFromDisk(workspacePath: string): Promise<PersistedProjectState> {
  const root = normalizeFilePath(workspacePath);
  if (isTauriAvailable()) {
    try {
      const raw = await readProjectState(root);
      if (raw) {
        const index = parseProjectIndex(raw);
        if (index) {
          const ids = indexSessionIds(index);
          const raws = ids.length ? await readSessionFiles(root, ids) : [];
          const byId = parseSessionFiles(ids, raws);
          legacyLoaded.delete(root);
          return sanitizeLoadedState(joinProjectState(index, byId), root);
        }
        const legacy = parseProjectState(raw);
        if (legacy) {
          legacyLoaded.add(root);
          trackerFor(root).reset();
          return sanitizeLoadedState(legacy, root);
        }
      }
    } catch {
      /* use default */
    }
    return defaultProjectState();
  }
  return memoryByWorkspace.get(root) ?? defaultProjectState();
}

/** Record the sessions now in the chat store as already on disk, so the first
 *  save after opening a v2 project doesn't rewrite every session. */
function markLoadedSessionsClean(root: string): void {
  if (legacyLoaded.has(root)) return;
  const $chat = get(chat);
  const t = trackerFor(root);
  t.reset();
  t.markSaved([...$chat.sessions, ...$chat.history]);
}

async function saveStateToDisk(
  workspacePath: string,
  state: PersistedProjectState
): Promise<void> {
  const root = normalizeFilePath(workspacePath);
  if (!isTauriAvailable()) {
    memoryByWorkspace.set(root, state);
    return;
  }

  const tracker = trackerFor(root);
  const { index, sessions } = splitProjectState(state);
  const dirty = tracker.dirty(sessions);
  try {
    if (legacyLoaded.has(root)) {
      await backupLegacyProjectState(root);
    }
    if (dirty.length) {
      await writeSessionFiles(
        root,
        dirty.map((s) => ({ id: s.id, content: JSON.stringify(s) }))
      );
    }
    // Index last: if we crash before it lands, the old index still points at
    // session files that exist.
    await writeProjectState(root, JSON.stringify(index, null, 2));
    tracker.markSaved(dirty);
    legacyLoaded.delete(root);
  } catch (e) {
    console.warn("Failed to save project state:", e);
    return;
  }

  const ids = sessions.map((s) => s.id);
  tracker.retain(ids);
  const idKey = [...ids].sort().join(",");
  if (lastPrunedIds.get(root) !== idKey) {
    lastPrunedIds.set(root, idKey);
    void pruneSessionFiles(root, ids, PRUNE_MIN_AGE_SECS).catch(() => {});
  }
}

export async function persistCurrentProjectState(
  workspacePath?: string | null
): Promise<void> {
  const ws = workspacePath ?? get(files).workspacePath;
  if (!ws?.trim()) return;
  // Build the snapshot when the save actually runs (not when it was requested)
  // so queued saves collapse onto the latest state.
  const run = saveChain.then(() => saveStateToDisk(ws, buildProjectStateSnapshot(ws)));
  saveChain = run.catch(() => {});
  await run;
}

function schedulePersist(workspacePath: string) {
  const now = Date.now();
  if (saveTimer) clearTimeout(saveTimer);
  else firstScheduledAt = now;
  const untilMax = Math.max(0, firstScheduledAt + SAVE_MAX_WAIT_MS - now);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (activeWorkspace === workspacePath) {
      void persistCurrentProjectState(workspacePath);
    }
  }, Math.min(SAVE_DEBOUNCE_MS, untilMax));
}

/** Debounced save when chat or workbench changes for the open project. */
export function initProjectStateAutosave(): void {
  chat.subscribe(() => {
    const ws = get(files).workspacePath;
    if (ws && ws === activeWorkspace) schedulePersist(ws);
  });
  workbench.subscribe(() => {
    const ws = get(files).workspacePath;
    if (ws && ws === activeWorkspace) schedulePersist(ws);
  });
}

async function teardownWorkspaceUi(): Promise<void> {
  workbench.closeAllTabs();
  files.clearOpenFiles();
  // Close the previous project's terminals so they don't leak into the next one.
  bottomTerminals.closeAll();
  if (activeWorkspace) {
    const { stopLspForWorkspace } = await import("./lsp/lspStore");
    stopLspForWorkspace(activeWorkspace);
  }
}

async function applyLoadedState(
  state: PersistedProjectState,
  workspacePath: string
): Promise<void> {
  chat.replaceProjectState(state.chat);
  workbench.replaceProjectState(state.workbench);

  if (isTauriAvailable()) {
    await workbench.hydrateEditorTabs((path) => readFile(null, path));
    // teardownWorkspaceUi() already cleared terminals; re-open this project's.
    await bottomTerminals.restore(state.terminals, normalizeFilePath(workspacePath));
  }
}

async function loadWorkspaceTree(workspacePath: string): Promise<void> {
  const normalized = normalizeFilePath(workspacePath.trim());
  const raw = await listDir(null, normalized);
  const children = raw.map((x) => normalizeFileEntry(x as FileEntry & { isDir?: boolean }));
  files.setTree(buildWorkspaceTree(normalized, children, true));
}

/**
 * Switch the open project folder: save previous project UI state, clear tabs/chats
 * from other projects, load `.sidebar/state.json` for the new folder.
 */
export async function switchProjectWorkspace(path: string): Promise<void> {
  const normalized = normalizeFilePath(path.trim());
  if (!normalized) return;

  if (activeWorkspace === normalized) {
    const { refreshWorkspaceTree } = await import("./workspace");
    await refreshWorkspaceTree(normalized);
    return;
  }

  if (activeWorkspace) {
    await persistCurrentProjectState(activeWorkspace);
    // Don't keep the old project's chat objects alive via the write tracker.
    trackers.delete(activeWorkspace);
  }
  // Always clear the previous UI (tabs + open buffers) before loading the new
  // project — including the first real open coming from the welcome preview,
  // where `activeWorkspace` is still null. Otherwise stale editor buffers leak
  // across projects and stay visible with no matching tab to close.
  await teardownWorkspaceUi();

  files.setWorkspacePath(normalized);
  await loadWorkspaceTree(normalized);

  const state = await loadStateFromDisk(normalized);
  await applyLoadedState(state, normalized);
  markLoadedSessionsClean(normalized);

  activeWorkspace = normalized;

  if (isTauriAvailable()) {
    recordActiveWorkspace(normalized);
    if (get(workspaceRestricted)) {
      clearProjectToolsLayer();
      skills.clear();
      systemPrompts.clear();
    } else {
      void systemPrompts.load(normalized);
      void skills.load(normalized);
      await reloadProjectTools(normalized);
      for (const msg of get(projectToolPolicyNotices)) {
        toast.message(msg, { duration: 8000 });
      }
    }
  }
}

/** @internal tests */
export function resetProjectStateTrackingForTests(): void {
  activeWorkspace = null;
  memoryByWorkspace.clear();
  trackers.clear();
  legacyLoaded.clear();
  lastPrunedIds.clear();
  saveChain = Promise.resolve();
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
}
