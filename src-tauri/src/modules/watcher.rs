use ignore::gitignore::{Gitignore, GitignoreBuilder};
use notify::{Config, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// Debounce window: collapse bursts of FS events into a single emit.
const DEBOUNCE_MS: u64 = 250;

/// More distinct changed paths than this in one window means "just rescan".
const MAX_PATHS_PER_EVENT: usize = 200;

/// Directory names that never warrant a UI refresh (vendored/build noise).
/// This is a floor that applies even when a project has no `.gitignore`.
/// (`.git` is handled separately: only ref/index changes matter, see `Filter`.)
const IGNORED_SEGMENTS: &[&str] = &[
    "node_modules",
    ".sidebar",
    "target",
    "dist",
    "build",
    ".next",
    ".svelte-kit",
    ".turbo",
    "coverage",
    ".venv",
    "__pycache__",
];

/// Payload of the `fs:changed` event.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsChangedPayload {
    /// Changed, non-ignored paths (absolute). Empty when `overflow` is set.
    pub paths: Vec<String>,
    /// Too many changes to list; the receiver should rescan everything it shows.
    pub overflow: bool,
    /// HEAD, the index, or refs changed (e.g. a commit made in the terminal).
    pub git_changed: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Class {
    Ignored,
    /// A change inside `.git` that affects git status (HEAD, index, refs).
    Git,
    Normal,
}

/// Decides which changed paths matter. Honors the root `.gitignore` and
/// `.git/info/exclude` on top of the built-in floor. Nested `.gitignore` files
/// and the global gitignore are not consulted.
struct Filter {
    roots: Vec<PathBuf>,
    gitignore: Gitignore,
}

impl Filter {
    fn new(root: &Path) -> Self {
        let mut roots = vec![root.to_path_buf()];
        // FSEvents may report canonical paths (e.g. /private/var for /var).
        if let Ok(canon) = root.canonicalize() {
            if canon != root {
                roots.push(canon);
            }
        }
        let mut builder = GitignoreBuilder::new(root);
        let _ = builder.add(root.join(".gitignore"));
        let _ = builder.add(root.join(".git").join("info").join("exclude"));
        let gitignore = builder.build().unwrap_or_else(|_| Gitignore::empty());
        Filter { roots, gitignore }
    }

    fn relative<'a>(&self, path: &'a Path) -> Option<&'a Path> {
        self.roots.iter().find_map(|r| path.strip_prefix(r).ok())
    }

    fn classify(&self, path: &Path) -> Class {
        let rel = self.relative(path);
        let components: Vec<&str> = rel
            .unwrap_or(path)
            .components()
            .filter_map(|c| c.as_os_str().to_str())
            .collect();

        if let Some(git_idx) = components.iter().position(|c| *c == ".git") {
            let inner = &components[git_idx + 1..];
            let relevant = matches!(inner, ["HEAD"] | ["index"] | ["packed-refs"])
                || inner.first() == Some(&"refs");
            return if relevant { Class::Git } else { Class::Ignored };
        }

        if components.iter().any(|c| IGNORED_SEGMENTS.contains(c)) {
            return Class::Ignored;
        }

        if let Some(rel) = rel {
            if !rel.as_os_str().is_empty()
                && self
                    .gitignore
                    .matched_path_or_any_parents(rel, false)
                    .is_ignore()
            {
                return Class::Ignored;
            }
        }
        Class::Normal
    }
}

/// Events collected during one debounce window.
#[derive(Default)]
struct Pending {
    paths: BTreeSet<String>,
    overflow: bool,
    git_changed: bool,
}

impl Pending {
    fn is_empty(&self) -> bool {
        self.paths.is_empty() && !self.overflow && !self.git_changed
    }

    fn add_path(&mut self, path: String) {
        if self.overflow {
            return;
        }
        self.paths.insert(path);
        if self.paths.len() > MAX_PATHS_PER_EVENT {
            self.overflow = true;
            self.paths.clear();
        }
    }

    fn take(&mut self) -> FsChangedPayload {
        let p = std::mem::take(self);
        FsChangedPayload {
            paths: p.paths.into_iter().collect(),
            overflow: p.overflow,
            git_changed: p.git_changed,
        }
    }
}

/// Owns a single active workspace watcher. Replacing the watch path drops the
/// previous watcher (its thread observes the closed channel and exits).
#[derive(Default)]
pub struct WatcherState {
    inner: Mutex<Option<RecommendedWatcher>>,
}

impl WatcherState {
    pub fn watch(&self, app_handle: AppHandle, label: String, watch_path: &str) -> Result<(), String> {
        let path = Path::new(watch_path);
        if !path.is_dir() {
            return Err(format!("Watch path is not a directory: {watch_path}"));
        }

        let (tx, rx) = channel();
        let mut watcher =
            RecommendedWatcher::new(tx, Config::default()).map_err(|e| e.to_string())?;
        watcher
            .watch(path, RecursiveMode::Recursive)
            .map_err(|e| e.to_string())?;

        let root = path.to_path_buf();
        std::thread::spawn(move || {
            run_debounced_loop(root, rx, |payload| {
                let _ = app_handle.emit_to(&label, "fs:changed", payload);
            })
        });

        let mut guard = self.inner.lock().map_err(|e| e.to_string())?;
        *guard = Some(watcher);
        Ok(())
    }
}

/// Collapses event bursts: emit `fs:changed` at most once per DEBOUNCE_MS while
/// relevant (non-ignored) events keep arriving, carrying the changed paths.
fn run_debounced_loop(
    root: PathBuf,
    rx: std::sync::mpsc::Receiver<notify::Result<notify::Event>>,
    mut emit: impl FnMut(FsChangedPayload),
) {
    let mut filter = Filter::new(&root);
    let mut pending = Pending::default();
    let mut deadline: Option<Instant> = None;

    loop {
        let timeout = deadline
            .map(|d| d.saturating_duration_since(Instant::now()))
            .unwrap_or(Duration::from_secs(3600));

        match rx.recv_timeout(timeout) {
            Ok(Ok(event)) => {
                // Reads (inotify access events) never change what the UI shows.
                if matches!(event.kind, EventKind::Access(_)) {
                    continue;
                }
                let mut relevant = false;
                for p in &event.paths {
                    // Editing .gitignore changes what we should ignore from now on.
                    if p.file_name().map(|n| n == ".gitignore").unwrap_or(false) {
                        filter = Filter::new(&root);
                    }
                    match filter.classify(p) {
                        Class::Ignored => {}
                        Class::Git => {
                            pending.git_changed = true;
                            relevant = true;
                        }
                        Class::Normal => {
                            pending.add_path(p.to_string_lossy().into_owned());
                            relevant = true;
                        }
                    }
                }
                if relevant {
                    deadline = Some(Instant::now() + Duration::from_millis(DEBOUNCE_MS));
                }
            }
            Ok(Err(_)) => continue,
            Err(RecvTimeoutError::Timeout) => {
                if !pending.is_empty() {
                    emit(pending.take());
                    deadline = None;
                }
            }
            // Sender dropped: watcher replaced or app shutting down. Exit thread.
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempRoot(PathBuf);
    impl TempRoot {
        fn new(gitignore: Option<&str>) -> Self {
            let p = std::env::temp_dir().join(format!("sidebar-watch-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(p.join(".git").join("info")).unwrap();
            if let Some(g) = gitignore {
                std::fs::write(p.join(".gitignore"), g).unwrap();
            }
            TempRoot(p)
        }
    }
    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn builtin_floor_ignores_vendored_dirs_without_a_gitignore() {
        let r = TempRoot::new(None);
        let f = Filter::new(&r.0);
        assert_eq!(f.classify(&r.0.join("node_modules/x/index.js")), Class::Ignored);
        assert_eq!(f.classify(&r.0.join("target/debug/app")), Class::Ignored);
        assert_eq!(f.classify(&r.0.join(".sidebar/state.json")), Class::Ignored);
        assert_eq!(f.classify(&r.0.join("src/main.rs")), Class::Normal);
    }

    #[test]
    fn honors_root_gitignore_patterns() {
        let r = TempRoot::new(Some("*.log\n/out/\ngenerated/\n"));
        let f = Filter::new(&r.0);
        assert_eq!(f.classify(&r.0.join("debug.log")), Class::Ignored);
        assert_eq!(f.classify(&r.0.join("src/deep/trace.log")), Class::Ignored);
        assert_eq!(f.classify(&r.0.join("out/bundle.js")), Class::Ignored);
        assert_eq!(f.classify(&r.0.join("src/generated/api.ts")), Class::Ignored);
        assert_eq!(f.classify(&r.0.join("src/app.ts")), Class::Normal);
        assert_eq!(f.classify(&r.0.join("outside/app.ts")), Class::Normal);
    }

    #[test]
    fn negated_gitignore_patterns_are_respected() {
        let r = TempRoot::new(Some("*.log\n!keep.log\n"));
        let f = Filter::new(&r.0);
        assert_eq!(f.classify(&r.0.join("a.log")), Class::Ignored);
        assert_eq!(f.classify(&r.0.join("keep.log")), Class::Normal);
    }

    #[test]
    fn honors_git_info_exclude() {
        let r = TempRoot::new(None);
        std::fs::write(r.0.join(".git/info/exclude"), "scratch/\n").unwrap();
        let f = Filter::new(&r.0);
        assert_eq!(f.classify(&r.0.join("scratch/notes.txt")), Class::Ignored);
    }

    #[test]
    fn git_dir_only_signals_for_head_index_and_refs() {
        let r = TempRoot::new(None);
        let f = Filter::new(&r.0);
        assert_eq!(f.classify(&r.0.join(".git/HEAD")), Class::Git);
        assert_eq!(f.classify(&r.0.join(".git/index")), Class::Git);
        assert_eq!(f.classify(&r.0.join(".git/refs/heads/main")), Class::Git);
        assert_eq!(f.classify(&r.0.join(".git/packed-refs")), Class::Git);
        assert_eq!(f.classify(&r.0.join(".git/objects/ab/cdef")), Class::Ignored);
        assert_eq!(f.classify(&r.0.join(".git/index.lock")), Class::Ignored);
        assert_eq!(f.classify(&r.0.join(".git/logs/HEAD")), Class::Ignored);
    }

    #[test]
    fn paths_outside_the_root_do_not_panic() {
        let r = TempRoot::new(Some("*.log\n"));
        let f = Filter::new(&r.0);
        assert_eq!(f.classify(Path::new("/somewhere/else/a.rs")), Class::Normal);
    }

    #[test]
    fn pending_dedupes_and_sorts_paths() {
        let mut p = Pending::default();
        p.add_path("/w/b".into());
        p.add_path("/w/a".into());
        p.add_path("/w/b".into());
        let out = p.take();
        assert_eq!(out.paths, vec!["/w/a", "/w/b"]);
        assert!(!out.overflow);
        assert!(p.is_empty());
    }

    #[test]
    fn pending_overflows_past_the_cap_and_drops_the_list() {
        let mut p = Pending::default();
        for i in 0..=MAX_PATHS_PER_EVENT {
            p.add_path(format!("/w/f{i}"));
        }
        let out = p.take();
        assert!(out.overflow);
        assert!(out.paths.is_empty());
        // Further adds in the same window are ignored once overflowed.
        let mut p = Pending::default();
        p.overflow = true;
        p.add_path("/w/x".into());
        assert!(p.paths.is_empty());
    }

    #[test]
    fn git_only_change_is_not_empty_and_has_no_paths() {
        let mut p = Pending::default();
        assert!(p.is_empty());
        p.git_changed = true;
        assert!(!p.is_empty());
        let out = p.take();
        assert!(out.git_changed && out.paths.is_empty() && !out.overflow);
    }

    #[test]
    fn payload_serializes_camel_case() {
        let json = serde_json::to_string(&FsChangedPayload {
            paths: vec!["/w/a".into()],
            overflow: false,
            git_changed: true,
        })
        .unwrap();
        assert_eq!(json, r#"{"paths":["/w/a"],"overflow":false,"gitChanged":true}"#);
    }

    /// Runs the real loop against a real `notify` watcher on a temp directory and
    /// collects what it would emit.
    struct Live {
        root: TempRoot,
        out: std::sync::Arc<Mutex<Vec<FsChangedPayload>>>,
        _watcher: RecommendedWatcher,
    }

    impl Live {
        fn start(gitignore: Option<&str>) -> Self {
            let root = TempRoot::new(gitignore);
            let (tx, rx) = channel();
            let mut watcher = RecommendedWatcher::new(tx, Config::default()).unwrap();
            watcher.watch(&root.0, RecursiveMode::Recursive).unwrap();
            let out = std::sync::Arc::new(Mutex::new(Vec::new()));
            let sink = out.clone();
            let r = root.0.clone();
            std::thread::spawn(move || {
                run_debounced_loop(r, rx, move |p| sink.lock().unwrap().push(p));
            });
            // The fixture's own files (.gitignore, .git/*) were created just before
            // the watcher started and FSEvents can deliver them late under load.
            // Wait until the stream is quiet, then discard that startup noise.
            let mut last = usize::MAX;
            let mut quiet_since = Instant::now();
            let started = Instant::now();
            while quiet_since.elapsed() < Duration::from_millis(DEBOUNCE_MS + 500)
                && started.elapsed() < Duration::from_secs(8)
            {
                std::thread::sleep(Duration::from_millis(50));
                let n = out.lock().unwrap().len();
                if n != last {
                    last = n;
                    quiet_since = Instant::now();
                }
            }
            out.lock().unwrap().clear();
            Live { root, out, _watcher: watcher }
        }

        fn settle(&self) -> Vec<FsChangedPayload> {
            std::thread::sleep(Duration::from_millis(DEBOUNCE_MS + 500));
            self.out.lock().unwrap().clone()
        }
    }

    fn all_paths(events: &[FsChangedPayload]) -> Vec<String> {
        events.iter().flat_map(|e| e.paths.clone()).collect()
    }

    #[test]
    fn live_emits_changed_paths_and_skips_ignored_ones() {
        let live = Live::start(Some("*.log\nbuilt/\n"));
        let r = &live.root.0;
        std::fs::create_dir_all(r.join("src")).unwrap();
        std::fs::create_dir_all(r.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(r.join("built")).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        std::fs::write(r.join("src/app.ts"), "x").unwrap();
        std::fs::write(r.join("node_modules/pkg/index.js"), "x").unwrap();
        std::fs::write(r.join("debug.log"), "x").unwrap();
        std::fs::write(r.join("built/out.js"), "x").unwrap();

        let events = live.settle();
        let paths = all_paths(&events);
        assert!(
            paths.iter().any(|p| p.ends_with("src/app.ts")),
            "expected src/app.ts in {paths:?}"
        );
        for ignored in ["node_modules", "debug.log", "built/out.js"] {
            assert!(
                !paths.iter().any(|p| p.contains(ignored)),
                "{ignored} should be filtered, got {paths:?}"
            );
        }
        assert!(events.iter().all(|e| !e.overflow));
    }

    #[test]
    fn live_burst_is_coalesced_into_few_events() {
        let live = Live::start(None);
        for i in 0..40 {
            std::fs::write(live.root.0.join(format!("f{i}.txt")), "x").unwrap();
        }
        let events = live.settle();
        assert!(!events.is_empty());
        assert!(events.len() <= 3, "burst produced {} events", events.len());
        assert_eq!(
            all_paths(&events).iter().filter(|p| p.ends_with(".txt")).count(),
            40
        );
    }

    #[test]
    fn live_only_ignored_changes_emit_nothing() {
        let live = Live::start(Some("*.log\n"));
        std::fs::create_dir_all(live.root.0.join("node_modules")).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        std::fs::write(live.root.0.join("node_modules/a.js"), "x").unwrap();
        std::fs::write(live.root.0.join("x.log"), "x").unwrap();
        assert!(live.settle().is_empty());
    }

    #[test]
    fn live_git_ref_change_signals_git_without_paths() {
        let live = Live::start(None);
        std::fs::write(live.root.0.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(live.root.0.join(".git/objects-noise"), "x").unwrap();
        let events = live.settle();
        assert!(events.iter().any(|e| e.git_changed), "got {events:?}");
        assert!(all_paths(&events).is_empty());
    }

    #[test]
    fn live_editing_gitignore_takes_effect() {
        let live = Live::start(None);
        std::fs::write(live.root.0.join("a.tmp"), "x").unwrap();
        let first = live.settle();
        assert!(all_paths(&first).iter().any(|p| p.ends_with("a.tmp")));

        std::fs::write(live.root.0.join(".gitignore"), "*.tmp\n").unwrap();
        std::thread::sleep(Duration::from_millis(DEBOUNCE_MS + 400));
        let before = live.out.lock().unwrap().len();
        std::fs::write(live.root.0.join("b.tmp"), "x").unwrap();
        std::thread::sleep(Duration::from_millis(DEBOUNCE_MS + 500));
        let after = live.out.lock().unwrap().clone();
        let new_paths = all_paths(&after[before..]);
        assert!(
            !new_paths.iter().any(|p| p.ends_with("b.tmp")),
            "b.tmp should be ignored after .gitignore edit, got {new_paths:?}"
        );
    }
}
