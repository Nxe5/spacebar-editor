# Baseline — 2026-11-15 (v0.2.1, before spec 58 changes) — headless only

Only the headless measurements (`pnpm perf:micro`) are recorded here. The GUI scenarios in [scenarios.md](scenarios.md) (a)–(f) still need to be run on a real build and added in `baseline-<date>.md` using [baseline-template.md](baseline-template.md).

**Machine:** Apple Silicon Mac, Node via `tsx`. These are CPU-only costs and exclude IPC transfer, disk I/O and DOM work.

## Editor hot path (F2)

| operation | ms/op |
|---|---|
| doc.toString() (100 lines) | 0.0024 |
| doc.toString() (5000 lines) | 0.0632 |
| doc.toString() (20000 lines) | 0.2511 |
| files.updateFileContent (1 tabs, 8 subscribers, 5k-line string) | 0.0006 |
| files.updateFileContent (10 tabs, 8 subscribers, 5k-line string) | 0.0008 |
| files.updateFileContent (30 tabs, 8 subscribers, 5k-line string) | 0.0018 |

**Reading:** the store update and `toString()` are cheap in isolation. The per-keystroke cost, if any, is the **downstream re-evaluation**: `files` emits a new object every edit and 17 modules (63 `$files` reads) depend on it. Needs in-app confirmation via scenario (b).

## Project-state serialization (F3), on the UI thread

| shape | pretty size | pretty ms | compact size | compact ms | 1 session size | 1 session ms |
|---|---|---|---|---|---|---|
| 1+5 sessions x 50 msgs | 0.6 MB | 0.7356 | 0.6 MB | 0.5672 | 0.10 MB | 0.0783 |
| 3+40 sessions x 200 msgs | 17.8 MB | 16.38 | 17.0 MB | 4.61 | 0.40 MB | 0.1549 |
| 3+80 sessions x 200 msgs + archive | 68.9 MB | 63.21 | 65.6 MB | 27.57 | 0.79 MB | 0.1852 |

**Reading:** serialization alone is 16–63 ms for large histories, before the string crosses IPC and is written synchronously on the main thread. Compact JSON is ~2–3.5x faster than pretty-printing; writing one session is ~100x cheaper than the whole state.
