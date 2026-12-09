/**
 * Bounded render window for the chat list (spec 58, Phase 5).
 *
 * The DOM for every historical turn stays mounted forever, so long sessions grow
 * without bound (a webview memory-pressure vector, spec 52 §2.2). Only the most
 * recent blocks are rendered; older ones sit behind a "Show earlier" control.
 *
 * `start` is the index of the first rendered block. It stays put as new blocks
 * append, so someone reading older messages is never disturbed.
 */

/** Blocks (user messages and agent turns) rendered initially and per "Show earlier" click. */
export const CHAT_WINDOW_SIZE = 80;

export function initialStart(total: number, size = CHAT_WINDOW_SIZE): number {
  return Math.max(0, total - size);
}

/**
 * Next `start` after the block count or pin state changed.
 * - fewer blocks than `start` (compaction, rewind, session switch): reset.
 * - growth past twice the window while the user is pinned to the bottom: trim the
 *   oldest, which is off-screen, so the DOM stays bounded during long runs.
 */
export function nextStart(
  total: number,
  start: number,
  pinnedToBottom: boolean,
  size = CHAT_WINDOW_SIZE
): number {
  if (start > total) return initialStart(total, size);
  if (pinnedToBottom && total - start > size * 2) return initialStart(total, size);
  return start;
}

export function expandStart(start: number, size = CHAT_WINDOW_SIZE): number {
  return Math.max(0, start - size);
}

/** Scroll offset that keeps the same content in view after content is added above it. */
export function anchoredScrollTop(
  prevScrollTop: number,
  prevScrollHeight: number,
  newScrollHeight: number
): number {
  return prevScrollTop + (newScrollHeight - prevScrollHeight);
}
