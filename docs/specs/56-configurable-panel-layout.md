# Spec 56 — Configurable Panel Layout (Chat Side Swap)

> **Status:** ✅ **Implemented — 2026-09-07.** Settings → General → Chat position (Left/Right) flips the chat and explorer columns (and the tab strip) via CSS `order`, with resize handles remapped by `paneForEdge()`. Setting is global (`settings.layout.chatSide`). Onboarding step (adding it to the wizard) tracked in [57](57-assistant-spotlight-mode.md) §10.
> **Version:** 0.1 — 2026-09-07
> **Area:** Workbench layout · Settings · Chat UX
> **Depends on:** [03-architecture.md](03-architecture.md)
> **Companion docs:** [55-pluggable-harness-adapters.md](55-pluggable-harness-adapters.md)

---

## Table of Contents

1. [Motivation](#1-motivation)
2. [Current layout](#2-current-layout)
3. [Behavior](#3-behavior)
4. [Implementation](#4-implementation)
5. [Settings](#5-settings)
6. [Open questions](#6-open-questions)
7. [Files to change](#7-files-to-change)

---

## 1. Motivation

Chat placement is a strong personal preference (many users expect the assistant on the right, mirroring editor-with-inline-chat products). Today it is fixed on the left. This spec makes it a one-click Settings toggle. It is intentionally independent of [55](55-pluggable-harness-adapters.md) and can ship first as a quick win.

## 2. Current layout

`src/modules/workbench/WorkbenchShell.svelte` renders `.workbench-body` as a 3-column flex row:

```
[ chat-column (ChatPane) ] [ center-column (CenterWorkbench + BottomDock) ] [ explorer-column (RightSidebar: files/git/search/chats) ]
       left, ~320px                    flex-1                                        right, ~280px
```

Widths persist via `persistPaneLayout()` (`left` / `right` / `bottom`). Above the body, the tab strip (`.workbench-tab-strip`) puts **chat tabs on the left** and **editor tabs on the right**, divided by `.workbench-tab-strip__divider`.

The two resizers (`pane-resize-inner--left` / `--right`) drive `leftPaneWidth` / `rightPaneWidth`; the drag math in `onResizePointerMove` keys off `edge === "left" | "right"`.

## 3. Behavior

A new setting `layout.chatSide: "left" | "right"` (default `"left"`, current behavior).

When `chatSide === "right"`:
- The chat column moves to the **right** edge; the explorer/files column moves to the **left** edge. The center editor stays in the middle.
- The **tab strip mirrors**: editor tabs left, chat tabs right, so each tab group stays over its column.
- Persisted widths keep their semantic meaning: the chat pane keeps *its* width and the explorer keeps *its* width regardless of side (i.e. the stored value follows the pane, not the physical edge).
- Resizer edges swap so dragging still widens the pane the user grabbed.

No change to keyboard shortcuts, focus order semantics, or pane visibility toggles.

## 4. Implementation

Prefer CSS `order` over reordering DOM, so component state and bindings are untouched:

- Add a `data-chat-side` attribute (or class) on `.workbench-body` and `.workbench-tab-strip`.
- Assign `order` to `chat-column`, `center-column`, `explorer-column` — swap the chat/explorer `order` values when side is right. Center is always `order: 0`.
- The `rightAsideLayoutStyle` / width plumbing stays keyed to the *pane identity* (chat vs explorer), not the edge; only the visual order flips.
- Resizer mapping: the drag handler must resolve which pane an edge grows based on `chatSide`. Extract a helper `paneForEdge(edge, chatSide)` so `onResizePointerMove` stays readable.
- Mirror the tab strip with the same `order` technique on `.workbench-tab-strip__chat` / `__editor` / `__divider`.

Reactively re-reads on setting change (Svelte `$derived` off the settings store); no reload needed.

## 5. Settings

Settings → General (or Appearance): a segmented control **Chat position: Left | Right**. Persisted with global settings (`sidebar.settings.v*`), so it applies across windows and workspaces.

## 6. Open questions

1. Should chat side be **global** or **per-workspace** (per-project state already exists under `.sidebar/`)? Proposed: global, matching the personal-preference nature.
2. When chat is right, should the resizer keyboard affordances / ARIA labels update their "left/right" wording? (Accessibility nicety.)
3. Any interaction with the micro-editor / CLI single-file layout, which has no explorer column? (Likely: setting is a no-op there.)

## 7. Files to change

**Modified**
- `src/modules/workbench/WorkbenchShell.svelte` — `order` swap on body + tab strip; `paneForEdge()` helper; `data-chat-side`
- settings store + schema — `layout.chatSide`
- `src/modules/settings/*` — the segmented control (General or Appearance section)
