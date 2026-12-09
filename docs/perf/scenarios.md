# Performance Scenarios (spec 58)

Repeatable scenarios for measuring responsiveness. Run them before and after each phase and record results in a dated `baseline-*.md` / `after-phaseN-*.md` file in this directory.

## Tooling

| Tool | How | Gives you |
|------|-----|-----------|
| **In-app recorder** | Dev builds: on by default. Release builds: `localStorage.setItem("sidebar.perf","1")` then reload. Console: `__spacebarPerf.report()` (markdown), `__spacebarPerf.reset()` | IPC round-trip p50/p95/max per command; main-thread stalls > 100 ms with the IPC commands in flight at the time |
| **Rust timing** | Debug builds always; release with `SPACEBAR_PERF=1`. Optional `SPACEBAR_PERF_THRESHOLD_MS` (default 50). Look for `[perf] <command> <ms>ms` on stderr | Time spent inside each heavy command |
| **Headless micro-bench** | `pnpm perf:micro` | Store/serialization costs (no GUI needed) |
| **Safari Web Inspector** | Safari → Develop → *your Mac* → Spacebar Editor → Timelines (JavaScript & Events, Layout & Rendering, Memory) | Flame charts and memory for the webview |
| **Rust profiler** | `cargo install samply` then `samply record` on a debug/release build | Where Rust threads spend time |

> Always reset the recorder (`__spacebarPerf.reset()`) right before starting a scenario and capture `report()` right after it ends.

## Scenarios

Use a release build for final numbers (`pnpm tauri build`, or `SPACEBAR_PERF=1` with a debug build for relative comparisons).

### (a) Open a large repo
- **Setup:** a repository with ≥ 50,000 files (e.g. a monorepo or `node_modules` checked in a sibling folder).
- **Do:** open the folder from the Welcome screen; expand 3 top-level folders; open the Git panel.
- **Watch:** time to interactive tree, `list_dir`, `list_dir_tree`, `git_status` p95, stalls.

### (b) Typing in a large file
- **Setup:** a 5,000-line source file plus 9 other tabs open.
- **Do:** type continuously for 30 s (hold a key or scripted input); then scroll the file top to bottom.
- **Watch:** stalls during typing, perceived key-to-paint delay. Record via Web Inspector (Timelines) for 10 s of typing.

### (c) Agent run with ~100 tool calls
- **Setup:** Agent mode, a task like "read every file under `src/lib` and summarize" against a mid-size repo.
- **Do:** run to completion while trying to type in the editor and scroll the chat.
- **Watch:** stalls attributed to `grep_workspace`, `run_shell`, `read_file`, `git_*`; whether the UI stays interactive.

### (d) Watcher storm
- **Setup:** a Node project with a `package.json`.
- **Do:** run `pnpm install` (or `npm install`) in the integrated terminal with the Explorer and Git panels visible.
- **Watch:** count of `list_dir` and `git_status` calls during the run; stalls.

### (e) Long chat session
- **Setup:** a chat session with ≥ 1,000 messages (replay a scripted session, or import a saved `.sidebar/state.json`).
- **Do:** open the project; scroll the chat; send one message.
- **Watch:** load time, scroll smoothness, webview memory (Web Inspector → Memory) at open and after 10 min.

### (f) Workspace search
- **Setup:** same large repo as (a).
- **Do:** search for a common term (e.g. `import`) and a rare one.
- **Watch:** time to first result and to complete, `grep_workspace` p95, stalls while it runs.

## What to record

For every scenario: build (commit/version), machine, p50/p95 for the top-5 IPC commands, number of stalls > 100 ms (and their suspects), and for (b)/(e) key-to-paint and memory notes. Use [`baseline-template.md`](baseline-template.md).
