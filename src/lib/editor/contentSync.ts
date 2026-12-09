/**
 * Batches editor -> `files` store content sync (spec 58, Phase 2).
 *
 * The `files` store emits a new state object on every update, which re-runs
 * every `$files` consumer. Writing the full document into it per keystroke made
 * typing re-render the workbench each time. Instead:
 *  - the dirty flag is raised once, on the first change (cheap, immediate), and
 *  - the document text is committed after a short pause, or after `maxWaitMs`
 *    of continuous typing, or when `flush()` is called (save, tab switch, close).
 *
 * The live text always remains available from the editor state; the store copy
 * is at most `maxWaitMs` behind.
 */

export interface ContentSyncDeps {
  /** Current text for `path`, or null if it is no longer available. */
  getText: (path: string) => string | null;
  /** Commit text into the store. */
  commit: (path: string, text: string) => void;
  /** Raise the dirty flag; must be a no-op (no store emit) if already dirty. */
  markDirty: (path: string) => void;
  delayMs?: number;
  maxWaitMs?: number;
}

export interface ContentSync {
  onChange(path: string): void;
  /** Commit any pending text immediately. */
  flush(): void;
  /** Drop pending work for `path` without committing (e.g. file closed). */
  cancel(path: string): void;
}

export const CONTENT_SYNC_DELAY_MS = 150;
export const CONTENT_SYNC_MAX_WAIT_MS = 1000;

export function createContentSync(deps: ContentSyncDeps): ContentSync {
  const delayMs = deps.delayMs ?? CONTENT_SYNC_DELAY_MS;
  const maxWaitMs = deps.maxWaitMs ?? CONTENT_SYNC_MAX_WAIT_MS;
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstPendingAt = 0;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function flush() {
    clearTimer();
    firstPendingAt = 0;
    const paths = [...pending];
    pending.clear();
    for (const path of paths) {
      const text = deps.getText(path);
      if (text !== null) deps.commit(path, text);
    }
  }

  return {
    onChange(path) {
      deps.markDirty(path);
      const now = Date.now();
      if (pending.size === 0) firstPendingAt = now;
      pending.add(path);
      clearTimer();
      const untilMax = Math.max(0, firstPendingAt + maxWaitMs - now);
      timer = setTimeout(flush, Math.min(delayMs, untilMax));
    },
    flush,
    cancel(path) {
      pending.delete(path);
      if (pending.size === 0) clearTimer();
    },
  };
}
