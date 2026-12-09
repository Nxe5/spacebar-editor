# Spec 58 — Performance & Responsiveness Program

> **Status:** 🔶 **Implemented, pending GUI validation** — Phases 0–4 done, Phase 5 and 6 partial (see each phase's status block and §10). Headless and Rust tests pass; the end-to-end scenarios in [docs/perf/scenarios.md](../perf/scenarios.md) still need to be run on a real build.
> **Area:** Rust IPC layer · Editor · Persistence · Chat pane · File watcher · Tooling
> **Related:** [52-agent-run-stability.md](52-agent-run-stability.md) §6 · [24-filesystem-watcher.md](24-filesystem-watcher.md) · [12-ipc.md](12-ipc.md) · [06-state-management.md](06-state-management.md) · [26-search-panel.md](26-search-panel.md) · [17-roadmap.md](17-roadmap.md)

---

## 1. Problem

The app is reported as **laggy and prone to hangs**. Spec 52 fixed one cause (quadratic markdown re-render while streaming). A static code review found further causes. **None are profiled yet**, so Phase 0 exists to confirm the ranking before large changes are made.

## 2. Findings (hypotheses to confirm in Phase 0)

| # | Finding | Evidence | Expected symptom |
|---|---------|----------|------------------|
| F1 | **All Tauri commands are sync `fn`** and run on the main thread. 52 commands in `commands.rs`, plus `lsp.rs` / `pty.rs`. No `async`, no `spawn_blocking`. | `run_shell` polls with `sleep(50ms)` up to 30 s; `grep_workspace` waits on `rg`; `web_fetch` does blocking network I/O; `git_status` uses `include_untracked(true)` with no limit; `find_files`, `list_dir_tree`, `write_project_state` are all synchronous | Whole window freezes while any of these run; worst during agent runs and on big repos |
| F2 | **Per-keystroke store churn.** `EditorSurface.svelte` update listener calls `doc.toString()` twice per edit, then `files.updateFileContent` emits a new `files` state, re-evaluating every `$files` consumer (17 modules, 63 reads). *Phase 0 measured the copy and store cost as negligible (0.06 ms at 5k lines); the downstream reactivity is the suspect.* | `EditorSurface.svelte` ~L184–189; `stores/files.ts` L136 | Possible typing lag on large files / many tabs (to confirm in scenario b) |
| F3 | **Heavy, frequent persistence.** `initProjectStateAutosave` subscribes to the whole `chat` store; any change (including every streaming flush) restarts a 1.2 s timer, then `JSON.stringify(state, null, 2)` of **all sessions and history** is written via a sync command | `projectState.ts` L170–210 | Periodic stalls that grow with chat history; I/O churn during streams |
| F4 | **Over-eager watcher.** Hardcoded ignore list (no `.gitignore`), payload-less `fs:changed`; each event triggers a full `reloadWorkspaceTree()` **and** `bumpGitRefresh()` (a full `git_status`) | `watcher.rs`; `FileTree.svelte` L246–249 | Refresh storms during builds, installs, agent edits |
| F5 | **Monolithic, non-virtualized chat.** `ChatPane.svelte` is 4,682 lines with ~45 reactive constructs; `{#each}` over all messages; unbounded DOM growth | `ChatPane.svelte`; spec 52 §6 | Slow interaction in long sessions; webview memory pressure and process kill |
| F6 | **Minor.** Index-keyed `{#each pendingAttachments ... (i)}`; minimap and LSP both consume full-text copies; other very large components (`SettingsPane` 2,467 lines, `SystemPromptsManager` 1,026, `GitPanel` 912) | grep | Incidental re-renders |

## 3. Goals and Non-Goals

**Goals**
- No user-visible main-thread stall over **100 ms** from IPC, persistence, or watcher work in normal use.
- Typing latency in a 5,000-line file indistinguishable from a 100-line file.
- Chat stays responsive at 1,000+ messages.
- A measurable, repeatable benchmark so regressions are caught.

**Non-goals**
- No rewrite to a native UI (GPUI/Zed-style) or a different editor core. CodeMirror 6 is already viewport-rendered.
- No new product features (MCP, inline completion, etc.). Those stay on the roadmap.
- No change to the security model, tool policy, or path sandbox.

---

## 4. Phases

Order is by (impact ÷ effort) and by dependency. Each phase ships independently behind passing tests.

### Phase 0 — Measure first (≈1–2 days)

Goal: replace guesses with numbers, and create the regression harness.

| Task | Detail |
|------|--------|
| 0.1 Rust timing | Add `tracing` + a small `#[instrument]`/timer wrapper around every `#[tauri::command]`; log commands taking > 50 ms (dev + opt-in env flag). |
| 0.2 Main-thread stall detector | Dev-only front-end `PerformanceObserver` (`longtask`) + rAF heartbeat that logs gaps > 100 ms, tagged with the last IPC call name. |
| 0.3 Scenario scripts | Document and script 6 scenarios: (a) open a large repo (≥50k files), (b) type in a 5k-line file with 10 tabs, (c) agent run with 100 tool calls, (d) `npm install` in workspace (watcher storm), (e) 1,000-message chat session, (f) workspace-wide search. |
| 0.4 Baseline | Record p50/p95 for: IPC latency per command, longtask count/sec, keystroke-to-paint, `state.json` write size/time, idle and peak webview memory. Check results into `docs/perf/baseline-<date>.md`. |
| 0.5 Profile | Safari Web Inspector (Timelines) on the WKWebView; `cargo flamegraph` or `samply` for Rust. Confirm or re-rank F1–F6. |

**Exit:** a baseline doc exists and the F-ranking is confirmed or revised.

#### Phase 0 status: ✅ tooling delivered; GUI baseline still to be captured

Delivered:
- `src-tauri/src/modules/perf.rs`: `timer("name")` guard logging commands slower than 50 ms (`[perf] name Nms`); on for debug builds or `SPACEBAR_PERF=1`. Applied to 19 heavy commands. Unit-tested.
- `src/lib/perf/perf.ts`: IPC round-trip recorder (p50/p95/max), rAF stall detector (> 100 ms) that names the IPC commands in flight, `__spacebarPerf.report()` console helper. Wired in at the single `invoke` assignment in `ipc.ts` and started from `main.ts`. Always on in dev; opt-in in release via `localStorage["sidebar.perf"]="1"`. Unit-tested (`tests/unit/perf.test.ts`).
- `pnpm perf:micro` (`tests/perf/micro.ts`): headless benchmarks for F2/F3.
- `docs/perf/`: `scenarios.md` (a)–(f), `baseline-template.md`, `baseline-2026-11-15-headless.md`.

Findings so far (headless, details in `docs/perf/baseline-2026-11-15-headless.md`):
- **F3 confirmed:** 17 MB of chat state serializes in ~16 ms pretty / ~5 ms compact on the UI thread, and 69 MB in ~63 ms / ~28 ms, before IPC and the sync write. Writing one session is ~100x cheaper than the whole state.
- **F2 reframed** (see Phase 2): store/`toString()` cost is negligible; the cost is downstream reactivity.
- **F1, F4, F5** need the GUI scenarios; F1 and F4 are structurally evident from the code and proceed regardless.

Environment note: on this machine `cargo` fails inside `~/Documents` (the Tauri build script gets `Operation not permitted`, a macOS privacy restriction), but builds fine from a copy elsewhere. Rust tests were run from a mirror: `rsync -a --exclude target src-tauri <tmp>/ && cp -R dist scripts <tmp>/ && cd <tmp>/src-tauri && cargo test`.

### Phase 1 — Get work off the main thread (F1) (≈3–5 days) — highest impact

1. Convert heavy commands to `async fn` using `tauri::async_runtime::spawn_blocking` (no new dependency; `tauri` re-exports its runtime). Priority order:
   1. `run_shell` (also replace the 50 ms poll with a waiting thread and a timeout kill)
   2. `grep_workspace`
   3. `git_status`, `git_diff`, `git_log`, `git_create_checkpoint`, `git_restore_checkpoint`
   4. `find_files`, `list_dir_tree`
   5. `web_fetch`
   6. `write_project_state`, `read_project_state`, `read_file`, `write_file`, `list_dir`
2. Drain `run_shell` stdout/stderr concurrently (currently read only after exit; a large output can fill the pipe and deadlock until timeout) and cap captured output size.
3. Add per-category concurrency limits (e.g. a semaphore for git and for grep) so agent parallel tools (`maxConcurrentTools`) can't starve each other.
4. Make `git_status` bounded: optionally skip untracked recursion for very large trees, and add a short TTL cache keyed by repo path so duplicate callers collapse.
5. Keep the TS `ipc.ts` signatures unchanged (invoke is already promise-based), so there are no call-site changes.

**Tests:** Rust unit tests for the timeout-kill and large-output paths; a Vitest test that `ipc.ts` wrappers are unchanged; manual check with the Phase 0 stall detector (expect zero longtasks attributable to IPC).
**Acceptance:** running `sleep 10` via `run_shell` leaves the UI fully interactive; Phase 0 scenario (c) shows no main-thread gaps > 100 ms.

#### Phase 1 status: ✅ implemented (GUI acceptance still to be confirmed with scenario c)

- `modules/blocking.rs`: `run_blocking` (spawn_blocking + error flattening); `Limiter` (grep ≤ 2, shell ≤ 4 concurrent); git `RwLock` (readers share, writers exclusive) and an fs-write mutex, replacing the implicit serialization the main thread used to provide; `SingleFlight`; git generation counter.
- 23 commands converted to `async` with the same signatures (no TS call-site changes): `list_dir`, `read_file`, `write_file`, `create_dir`, `rename_entry`, `delete_entry`, `path_exists`, `find_files`, `list_dir_tree`, `web_fetch`, all `git_*` (incl. `git_is_repo`), `grep_workspace`, `run_shell`, `read/write_project_state`. Each body lives in a private `*_sync` fn that takes the right lock.
- `modules/shell_exec.rs` replaces the inline `run_shell` loop: concurrent stdout/stderr draining (fixes a full-pipe stall), 2 MB per-stream cap with a truncation marker, partial output preserved on timeout, process-group kill (unix `kill -KILL -pgid`, windows `taskkill /T`), no hang on backgrounded children that inherit the pipes, `stdin` closed. The agent `run_shell` tool now shows partial stdout on timeout.
- `git_status`: concurrent identical calls (FileTree, GitPanel, StatusBar each request it on every refresh) are coalesced by `SingleFlight`; the key includes the git generation so a caller arriving after a stage/commit never joins a pre-write scan. Nothing is cached after completion.
- Tests: 15 new Rust tests (`blocking`, `shell_exec`) covering concurrency limits, runtime not blocked by a slow job, panic surfacing, pipe-deadlock, process-tree kill, background-child, single-flight coalescing and generation bump.

Deviations from the plan above:
- **No TTL cache** for `git_status`; single-flight coalescing gives the dedupe without any staleness risk.
- **No untracked-recursion bound**: libgit2's default already lists untracked directories as a single entry, so this wasn't the cost driver. Revisit only if scenario (a) shows `git_status` slow.
- `spawn_lsp`, `pty_*`, `grep` result streaming are unchanged (PTY/LSP only spawn processes; streaming search is Phase 6).

### Phase 2 — Editor hot path (F2) (≈2 days)

> **Revised after Phase 0:** the headless benchmark shows `doc.toString()` (0.06 ms at 5k lines) and the store update (~1 µs) are cheap in isolation. The real cost is that `files` emits a new object on **every keystroke**, so every `$files` consumer (17 modules, 63 reads) re-evaluates. The fix is to take buffer text **out of the reactive store**, not merely to avoid `toString()`.

1. Keep live buffer text out of the `files` store: hold it in the editor's `EditorState` (and a plain non-reactive map for closed-view buffers). On `docChanged`, flip `isDirty` once (a no-op if already dirty); the store does not emit again until the dirty state changes.
2. Read content lazily from the live `EditorState` at the moments it is needed: save, LSP debounce firing (400 ms), tab switch/close, and autosave snapshot. Provide a `getFileContent(path)` accessor so existing callers (agent tools, search, git diff) keep working.
3. Make `files.updateFileContent`-style updates O(1) when they do happen: index `openFiles` by canonical path (`Map`) and store the canonical path once at open time, not recomputed on every update.
4. Use CodeMirror's incremental change sets for LSP `didChange` (`textDocument/didChange` with ranges) where the server supports incremental sync, falling back to full-text only on the debounce edge.
5. Verify the minimap does not force full-document work on each transaction; if it does, throttle it.

**Tests:** unit test that N rapid edits cause ≤1 store notification until content is requested; existing editor tests still pass.
**Acceptance:** keystroke-to-paint p95 in a 5k-line file with 10 tabs is within 20% of an empty file.

#### Phase 2 status: ✅ implemented (GUI acceptance still to be confirmed with scenario b)

**Root cause found during implementation (stronger than the original F2):** `EditorSurface`'s main `$effect` read `props.editorFile`. That prop comes from `activeEditorFile`, derived from `files`, which yields a **new object every keystroke**, so on every keystroke the effect re-ran `editorView.setState(...)` (rebuilding the view), `openLspForFile(...)` (sending a full-document LSP `didOpen`, when LSP is enabled), and rebuilt the hover extension. Its `openLspForFile` call also read `$files` synchronously, creating a second dependency on the whole store.

Changes:
- `EditorSurface.svelte`: the effect now depends only on a stable `fileKey` (`path`, `rev`, `language`, diff-base presence), the tab, the kit, and `wordWrap`; its body runs inside `untrack`. `setState` and LSP `didOpen` run only when the shown file or its external revision actually changes. A guard prevents re-installing a stale state (which would reset cursor/selection to the last document-changing snapshot).
- `lib/editor/contentSync.ts`: debounced editor → store sync (150 ms, 1 s max wait) with `flush()` before save, tab switch, teardown, wrap rebuild, and unmount; flushing before save prevents the debounce re-marking a just-saved file dirty.
- `stores/files.ts`: new `OpenFile.rev` (bumped only when an already-open file is replaced from outside, i.e. disk reload / agent write / rewind) and `markDirty` (no emit when already dirty). Edits raise the dirty flag once instead of emitting per keystroke.
- LSP `didChange` reads the text when its 400 ms timer fires instead of calling `doc.toString()` per keystroke, and drops the notification if the active file changed meanwhile.
- Tests: `tests/unit/contentSync.test.ts` (9): debounce, max-wait, flush, cancel, per-path commit, `markDirty` emit-once, `rev` semantics.

Deviation: the store still holds a copy of the text (committed at most 1 s behind) rather than removing it entirely, because other consumers (agent tools, search, git diff) read `files` content. Moving to a pure `getFileContent(path)` accessor is possible later but was not needed to remove the per-keystroke churn.

### Phase 3 — Persistence (F3) (≈2–3 days)

1. Switch from one monolithic `state.json` to **per-session files** under `.sidebar/sessions/<id>.json` plus a small index (`state.json` keeps tabs, active ids, terminal titles). Write only sessions marked dirty.
2. Compact JSON (no pretty-print) for session files; keep the index human-readable.
3. Don't restart the timer for every streaming flush: persist the active session on **turn completion**, **tool-call completion**, and a max-interval trailing timer (e.g. every 10 s while streaming). Always flush on `beforeunload` / window close / workspace switch.
4. Writes go through the Phase 1 async command; use write-to-temp + atomic rename so a crash can't truncate state.
5. **Migration:** on load, if only the legacy `state.json` with embedded chat exists, read it, write the new layout, keep a one-time `state.json.bak`. Version bump `PROJECT_STATE_VERSION` to 2; v1 remains readable.
6. Bound growth: cap closed-session `history` size (configurable) and archive old sessions to disk without loading them into memory until opened.

**Tests:** migration round-trip test (v1 → v2), crash-mid-write test (temp file left behind is ignored/cleaned), dirty-tracking test.
**Acceptance:** a 50 MB chat history causes no write larger than the changed session; no stall > 100 ms attributable to persistence.

#### Phase 3 status: ✅ implemented

On-disk layout (inside the workspace):
```
.sidebar/state.json            v2 index: tabs, active ids, terminals, session id lists (no chat bodies)
.sidebar/sessions/<id>.json    one compact JSON file per chat session
.sidebar/state.v1.bak          one-time copy of a pre-migration state.json
```

- **Rust** `modules/project_state.rs`: `atomic_write` (temp file + rename), batch `write_session_files` / `read_session_files`, `prune_session_files`, `backup_legacy_state`; session ids validated (`[A-Za-z0-9_-]`, ≤100) because they become file names. `write_project_state` is now atomic too. New async commands registered in `main.rs`. 8 Rust tests.
- **TS** `lib/persistence/sessionStorage.ts` (pure): `splitProjectState` / `joinProjectState` / `parseProjectIndex` / `parseSessionFiles` and `SessionWriteTracker`, which finds changed sessions by **object identity**. The chat store updates immutably, so an unchanged session keeps its reference and detection costs nothing (no serialization). 9 tests.
- `projectState.ts`: saves write only dirty sessions (compact JSON) and then the index **last**; saves are serialized through a promise chain and the snapshot is built when the save runs, so queued saves collapse onto the latest state and an older write can never land after a newer one; a failed write leaves sessions dirty so the next save retries; opening a v2 project marks loaded sessions clean so the first save doesn't rewrite everything; the old project's tracker is dropped on workspace switch. Debounce stays 1.2 s but now has a **10 s max-wait** so long streams checkpoint periodically (previously the timer kept resetting and nothing was written until the stream paused). 7 new tests in `projectState.test.ts`; the existing "saves old project" test was updated because chat text now lives in session files, not the index.
- **Migration:** a v1 `state.json` still loads. On its first save the app backs it up (`state.v1.bak`, never overwritten), writes every session, then writes the v2 index.
- **Pruning:** orphaned session files are removed only if unreferenced **and** older than 7 days, and only when the set of session ids changes. The age guard protects chats if an older app version (which ignores session files and rewrites `state.json` as v1) is run against the same project.

Measured effect (headless, see `docs/perf/baseline-2026-11-15-headless.md`): writing one 0.4 MB session costs ~0.15 ms of serialization versus ~16 ms for the whole 17 MB state, and the state no longer crosses IPC in one piece.

Deviations: history sessions are still loaded eagerly at project open (one batched read) rather than lazily on opening the history picker; `MAX_HISTORY = 80` already bounds them. Lazy loading would change how the chat store models closed sessions and is deferred.
Known limit: downgrading to a pre-58 build shows empty chats for that project until you upgrade again (the data is kept; see pruning above).

### Phase 4 — Watcher and refresh (F4) (≈3 days)

1. Replace the hardcoded ignore list with the `ignore` crate (already a dependency), honoring `.gitignore`, global gitignore, and `.git/info/exclude`, with the current list as a fallback floor.
2. Emit `fs:changed` with a payload: `{ paths: string[], kinds }` (coalesced and capped; overflow flag means "rescan all").
3. Front end applies **targeted** updates: refresh only affected parent directories that are loaded/expanded in the tree; refresh open-file state only for changed open paths.
4. Decouple git: debounce `bumpGitRefresh` separately (longer, e.g. 750 ms), skip when the Git panel is not visible, and skip when only ignored paths changed.
5. Pause or coalesce while an agent tool is writing (the app already knows when it caused the change via `filesystemSync.ts`); avoid double refresh.

**Tests:** Rust test for ignore behavior against a temp repo with a `.gitignore`; Vitest for targeted-refresh logic.
**Acceptance:** `npm install` in the workspace causes no tree-wide reload and ≤1 git refresh per second.

#### Phase 4 status: ✅ implemented

- **Rust `watcher.rs`:**
  - `fs:changed` now carries `{ paths, overflow, gitChanged }` (camelCase). Paths are de-duplicated and sorted; more than 200 distinct paths in one window collapses to `overflow: true`.
  - A `Filter` honors the root `.gitignore` and `.git/info/exclude` (including negations) on top of the built-in floor (`node_modules`, `target`, `dist`, `build`, …). Editing `.gitignore` rebuilds the filter live. It copes with FSEvents reporting canonical paths (`/private/var` vs `/var`) and never panics on out-of-root paths.
  - `.git` is no longer blanket-ignored: only `HEAD`, `index`, `packed-refs` and `refs/**` set `gitChanged`, so a commit made in the terminal refreshes the git UI even though no working-tree file changed (the old code missed this). Object/lock/log churn stays ignored. This matches spec 24 §2.3.
  - Access-only events (inotify reads) are ignored.
  - The loop takes an `emit` callback so it is testable. 15 Rust tests, including 5 that run the real loop against a real `notify` watcher on a temp directory (changed paths emitted, ignored paths filtered, a 40-file burst coalesced into ≤3 events, git-ref change signals without paths, `.gitignore` edit takes effect).
- **Front end:**
  - `lib/fsChange.ts` (pure, 11 tests): payload normalization (a legacy/empty payload means "rescan everything"), `collectLoadedDirs`, `dirsToRefresh`, `createDebouncer`.
  - `FileTree.svelte` re-lists only the shown folders that contain changed paths (everything shown on overflow) via the new `refreshDirectories` in `workspace.ts`, instead of reloading the root. Git status refresh is debounced (400 ms, 2 s max wait) so a build or install storm yields a few status calls instead of one per event.
- **Bug fixed along the way:** the old `refreshWorkspaceTree` re-listed only the root and kept stale children for expanded subfolders, so files created in an expanded subfolder by a terminal or agent never appeared. Targeted refresh covers every shown folder.

Known limits: nested `.gitignore` files and the global gitignore are not consulted (the built-in floor still applies); the git panel itself is not paused when hidden because the status bar and file-tree decorations also depend on git status.

### Phase 5 — Chat pane (F5) (≈1–2 weeks, incremental)

Do in small, reviewable steps; behavior must not change at each step.

1. **Extract the agent loop** (`runAgentLoop`, tool approval, retries) from `ChatPane.svelte` into `src/lib/agent/runner.ts` as plain TypeScript with an event/callback interface. This also makes it unit-testable and runnable from the eval harness. **This overlaps with [55](55-pluggable-harness-adapters.md)** (`HarnessAdapter` and extracting the built-in loop). Do the extraction once, shaped by 55's interface, rather than twice.
2. **Extract the message list** into `ChatMessageList.svelte`. Pass messages as props; stop reading `$chat` directly throughout.
3. **Virtualize** the list (windowed rendering with measured/estimated row heights). Preserve sticky-bottom behavior from [51](51-chat-scroll-freedom.md) and the existing scroll-anchoring.
4. **Extract the composer** (`ChatComposer.svelte`, attachments, mode picker), and fix the index-keyed attachment `{#each}`.
5. Memoize per-message markdown rendering (cache by message id + content hash); finished messages never re-parse.
6. Thinking-stream ring buffer (spec 52 §6): keep last N KB live, collapse the rest.

**Tests:** existing chat/agent unit tests; add a 2,000-message render test (DOM node count bounded); eval harness (`pnpm eval:gemma-smoke`) passes unchanged after step 1.
**Acceptance:** 1,000-message session scrolls at 60 fps and DOM node count stays roughly constant; webview memory flat over a 2-hour session.

#### Phase 5 status: 🔶 partially implemented (bounded DOM + stable identity done; extraction deferred)

Measured first: re-grouping all messages costs ~0.2 ms at 500 messages and ~1 ms at 5,000, so grouping CPU was **not** the bottleneck. What grows without bound is the mounted DOM, and every regroup handed every historical turn a new `turn` object (plus a re-rolled random `statusLabel` for turns without an activity label). So this phase targets those two things.

Done:
- `lib/chat/turnGrouper.ts`: `createTurnGrouper()` reuses the block objects of unchanged turns and rebuilds only the tail (reference-equality on message objects, safe because the chat store is immutable). A user block is reusable when it is inside the unchanged prefix; an agent turn also needs its lookahead message unchanged (its "final assistant" check reads the next message); the last previous block is always rebuilt because it may be growing. Rebased `endIndex` for blocks built from a slice. Side effect: historical turns' status labels no longer change on every update.
- `lib/chat/chatWindow.ts`: bounded render window (80 blocks). `start` stays fixed as blocks append so someone reading older messages is never disturbed; it is trimmed only when pinned to the bottom and the window has doubled; reset on session switch, compaction, or rewind; never trimmed after the user expands. "Show earlier messages (N hidden)" reveals 80 more and re-anchors `scrollTop` manually, because WKWebView has no CSS scroll anchoring.
- `activity.ts`: the live-turn overlay step is now an exported `applyLiveTurnOverlay` (behavior of `groupAgentTurnsForDisplay` unchanged).
- `ChatPane.svelte`: uses the grouper and the window instead of calling `groupAgentTurnsForDisplay` inline over all messages.
- Tests: `tests/unit/chatRenderWindow.test.ts` (14), including a check that incremental grouping equals a full regroup after every single append, identity reuse, rewind/compaction fallback, lookahead invalidation, and stable labels.

**Not done, deliberately:**
- *Extracting the agent loop, the message list and the composer out of `ChatPane.svelte`.* These are large behavior-preserving moves of a 4,700-line component whose correctness I cannot check here without running the GUI; the agent-loop extraction also overlaps [55](55-pluggable-harness-adapters.md) and should be done once against that interface. The measured costs did not require it.
- *True row virtualization.* The bounded window gives a bounded DOM with far less scroll-anchoring risk; revisit only if scenario (e) shows scrolling is still slow inside the window.
- *Thinking-stream ring buffer* and *per-message markdown cache:* `ChatMarkdown` already derives its HTML from a primitive prop, so unchanged content is not re-parsed; no measured need.
- *Index-keyed attachment `{#each}`:* harmless (chips have no internal state); left as is.

Needs GUI confirmation (scenario e): DOM node count stays bounded in a 1,000+ message session, and "Show earlier" keeps the viewport steady.

### Phase 6 — Hygiene and guardrails (ongoing)

#### Phase 6 status: 🔶 partially implemented

Done:
- **Bounded, early-terminating search:** `grep_workspace` now stops `rg` once 2,000 matching lines are read (`shell_exec::run_lines_capped`, which kills the process, drains stderr with a cap, and tolerates invalid UTF-8), and passes `--max-columns=1000 --max-columns-preview` so a minified single-line bundle can't produce megabyte results. The `--max-count=500` limit is per file, so before this the total was unbounded. Callers already display at most 500 (panel) / 100 (agent). 5 Rust tests, plus a manual check that real `rg` accepts the flags and the output still parses.
- **CI performance guards:** `tests/unit/perfBudgets.test.ts` (4 tests; part of `pnpm test`). Exact structural guarantees (1,000 keystrokes cause exactly one store emit before the pause and one commit after; the chat window never exceeds 2x its size while pinned) plus generous timing budgets (regrouping a 5,000-message chat < 25 ms, dirty-session detection < 5 ms, one session serialization < 50 ms; measured ~1 ms, ~0, ~0.2 ms). Run 5x without flakes.
- **Hidden panels:** already unmounted. `RightSidebar` renders Explorer/Search/Git with `{#if activeTab}`, so nothing to change.
- **Diagnostics:** the Phase 0 recorder (`__spacebarPerf`) is the diagnostics surface; no separate panel built.

Not done:
- *Streaming search results to the UI* (events as `rg` produces them, with cancel). The bounded early-stop removes the worst case; true streaming needs a Tauri channel plus incremental `SearchPanel` rendering.
- *Splitting `SettingsPane` (2,467 lines), `SystemPromptsManager`, `GitPanel`.* Behavior-preserving UI moves that I cannot verify without running the GUI, and none showed up as a measured cost.
- *Version drift in docs:* `package.json` and `tauri.conf.json` say 0.2.1 while README/ARCHITECTURE/roadmap say 0.1.14 / 0.1.18. I did not guess the correct release history; update when you cut the next release.

- Split `SettingsPane.svelte` (2,467 lines) per tab, and lazy-load tabs; same for `SystemPromptsManager`, `GitPanel`.
- Ensure `GitPanel` and `SearchPanel` unmount or pause work when hidden.
- Stream search results (`rg --json` plus Tauri channel/events) so the first hits appear immediately and large searches can be cancelled.
- Add a **CI performance check**: Vitest micro-benchmarks for store updates and persistence payload size; fail on regressions beyond a threshold.
- Keep Phase 0 instrumentation behind a dev flag permanently; add a hidden "Performance" diagnostics panel.
- Fix doc drift: `package.json` is `0.2.1`, while README/ARCHITECTURE/roadmap still say `0.1.14`/`0.1.18`.

---

## 5. Inspiration (what to borrow, what not to)

| Project | Borrow | Don't borrow |
|---------|--------|--------------|
| **Zed** | "Never block the UI thread" discipline: background executors, incremental updates, cheap buffer snapshots (informs Phases 1–2) | The GPUI native stack |
| **VS Code** | Process isolation for watcher/search/extension host; virtualized lists and trees; streaming search results (Phases 4–6) | Electron-sized runtime or the extension host |
| **Lapce / Helix** | Small core; filesystem, LSP and terminal behind a separate worker/proxy (Phase 1 groundwork for moving PTY/LSP/shell out of the UI path) | Rewriting the editor core |
| **Cline / Roo / Continue** | Reference for later features (MCP, inline completion, diff review), out of scope here | n/a |

## 6. Risks and Mitigations

| Risk | Mitigation |
|------|-----------|
| Async conversion changes ordering assumptions (e.g. write then immediately read) | Phase 1 keeps the call-site API as promises; add tests for write→read sequencing; per-path serialization if needed |
| State migration corrupts user chats | One-time `.bak`, read-both-versions, migration tests, ship behind a version bump with rollback path |
| Virtualization breaks scroll-stickiness (regression of spec 51) | Keep spec 51 acceptance tests; do virtualization after extraction, behind a setting for one release |
| Targeted watcher refresh misses changes | "Overflow → full rescan" fallback and a manual refresh action; periodic cheap reconcile on window focus |
| Over-engineering without data | Phase 0 gates everything; drop any phase whose finding doesn't reproduce |

## 7. Timeline and Sequencing

| Order | Phase | Est. | Depends on |
|-------|-------|------|-----------|
| 1 | 0 — Measure | 1–2 d | none |
| 2 | 1 — Async IPC | 3–5 d | 0 |
| 3 | 2 — Editor hot path | 2 d | 0 (parallel with 1) |
| 4 | 3 — Persistence | 2–3 d | 1 |
| 5 | 4 — Watcher | 3 d | 1 |
| 6 | 5 — Chat pane | 1–2 wk | 3 (persistence format) |
| 7 | 6 — Hygiene | ongoing | any |

Roughly **3–4 weeks** for one developer. Phases 0–3 (about 1.5 weeks) should remove the large majority of perceived hangs.

## 8. Scope Note vs. Roadmap

[17-roadmap.md](17-roadmap.md) locks v1.0.0 scope, and all of those items are marked done. This program is **not** in that list, so its placement (pre-1.0 hardening versus post-1.0) is a product decision. Recommendation: Phases 0–3 before v1.0.0, because hangs are a release-quality issue, and Phases 4–6 after.

## 9. Definition of Done

- Phase 0 baseline and post-change measurements are both checked in, showing the targets in §3 are met.
- `pnpm test` and `cargo test` green; eval harness smoke run unchanged.
- No new main-thread longtask > 100 ms in scenarios (a)–(f).
- Specs [06](06-state-management.md), [12](12-ipc.md), [24](24-filesystem-watcher.md), and [52](52-agent-run-stability.md) updated to reflect the new behavior.

## 10. Outcome and Remaining Work

**Delivered (all with tests; 606 frontend tests, 65 Rust tests, type-check clean, production bundle builds):**

| Phase | Result |
|-------|--------|
| 0 Measure | Rust command timer, front-end IPC/stall recorder, scenarios, headless baseline |
| 1 Async IPC | 23 commands off the main thread; rewritten `run_shell` (no pipe stall, process-tree kill, partial output on timeout); git read/write locking; `git_status` single-flight |
| 2 Editor | Root cause fixed: the editor effect re-ran `setState` and LSP `didOpen` on every keystroke; debounced content sync; once-only dirty flag |
| 3 Persistence | Per-session files, dirty tracking by identity, atomic writes, serialized saves, migration with backup, safe pruning |
| 4 Watcher | Path-carrying events, `.gitignore`-aware, live `.git` ref signal, targeted tree refresh, debounced git refresh |
| 5 Chat | Identity-stable turn grouping, bounded render window with scroll anchoring |
| 6 Hygiene | Bounded early-terminating search, CI performance guards |

**Still to do:**
1. **Run the GUI scenarios** ([docs/perf/scenarios.md](../perf/scenarios.md)) before and after, and record `docs/perf/after-*.md`. This is the real acceptance test for the targets in §3; nothing here has been timed end to end.
2. Phase 5 extraction (agent loop, message list, composer), to be done once against [55](55-pluggable-harness-adapters.md).
3. Streaming search results; splitting the large settings/prompt components.
4. Update spec docs [06](06-state-management.md), [12](12-ipc.md), [24](24-filesystem-watcher.md), [52](52-agent-run-stability.md) to describe the new persistence layout, async commands, `fs:changed` payload, and render window.

**Behavior changes worth knowing about:** `run_shell` now closes stdin; timed-out commands return their partial output; `.sidebar/state.json` becomes a small index with chats under `.sidebar/sessions/` (a pre-58 build will show empty chats for a migrated project, data is kept); `fs:changed` has a new payload shape; very old chat history is behind a "Show earlier messages" control; `grep_workspace` returns at most 2,000 matches with lines cut at 1,000 columns.
