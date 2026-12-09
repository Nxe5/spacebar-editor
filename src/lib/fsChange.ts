/**
 * Front-end handling of the watcher's `fs:changed` event (spec 58, Phase 4).
 * Pure logic only, so it can be unit-tested without Tauri.
 */
import type { FileEntry } from "./stores/files";
import { normalizeFilePath } from "./fsPath";

export interface FsChangedPayload {
  paths: string[];
  overflow: boolean;
  gitChanged: boolean;
}

/** Tolerate an empty/legacy payload by treating it as "rescan everything". */
export function normalizeFsPayload(raw: unknown): FsChangedPayload {
  if (raw && typeof raw === "object") {
    const r = raw as Partial<FsChangedPayload>;
    if (Array.isArray(r.paths)) {
      return {
        paths: r.paths.filter((p): p is string => typeof p === "string"),
        overflow: r.overflow === true,
        gitChanged: r.gitChanged === true,
      };
    }
  }
  return { paths: [], overflow: true, gitChanged: true };
}

/** Directories whose listing the tree currently shows: the root and every expanded folder. */
export function collectLoadedDirs(tree: FileEntry[], root: string): Set<string> {
  const loaded = new Set<string>([normalizeFilePath(root)]);
  const walk = (entries: FileEntry[]) => {
    for (const e of entries) {
      if (e.is_dir && e.expanded && e.children) {
        loaded.add(normalizeFilePath(e.path));
        walk(e.children);
      }
    }
  };
  walk(tree);
  return loaded;
}

function parentDir(path: string): string {
  const p = normalizeFilePath(path);
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

/**
 * Which loaded directories need re-listing for these changed paths. A change to
 * `/ws/src/a.ts` affects the listing of `/ws/src` only if that folder is shown.
 * Folders that are collapsed are listed fresh when expanded, so they are skipped.
 */
export function dirsToRefresh(paths: string[], loaded: Set<string>): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    const parent = parentDir(path);
    if (loaded.has(parent)) out.add(parent);
  }
  return [...out];
}

/** Trailing debounce with a max wait, so a continuous storm still updates periodically. */
export function createDebouncer(fn: () => void, delayMs: number, maxWaitMs: number) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstAt = 0;
  return {
    trigger() {
      const now = Date.now();
      if (timer) clearTimeout(timer);
      else firstAt = now;
      const untilMax = Math.max(0, firstAt + maxWaitMs - now);
      timer = setTimeout(() => {
        timer = null;
        fn();
      }, Math.min(delayMs, untilMax));
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
