# Baseline — <YYYY-MM-DD> (<commit or version>)

**Machine:** <model / chip / RAM>  **Build:** <release | debug + SPACEBAR_PERF=1>

## Headless (`pnpm perf:micro`)

<paste output>

## Scenarios

### (a) Open a large repo
- Repo / file count:
- Time to usable tree:
- Recorder report:

```
<__spacebarPerf.report() output>
```

### (b) Typing in a large file
- File size / tabs open:
- Key-to-paint (Web Inspector):
- Stalls > 100 ms:

### (c) Agent run, ~100 tool calls
- Task:
- Stalls and suspects:
- Recorder report:

### (d) Watcher storm (`pnpm install`)
- `list_dir` calls:
- `git_status` calls:
- Stalls:

### (e) Long chat (1,000+ messages)
- Load time:
- Memory at open / after 10 min:
- Scroll smoothness:

### (f) Workspace search
- Time to first / last result:
- Stalls:

## Notes
