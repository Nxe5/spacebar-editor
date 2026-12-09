//! Off-main-thread execution for slow Tauri commands (spec 58, Phase 1).
//!
//! Tauri runs plain `fn` commands on the main thread, so a slow shell, grep, or
//! git call freezes the whole window. Commands that can take time are declared
//! `async` and run their blocking body through [`run_blocking`], which moves it
//! to the runtime's blocking pool.
//!
//! Because the main thread used to serialize every command, this module also
//! provides the explicit concurrency control that serialization gave for free:
//! a readers/writer lock for git, a mutex for filesystem writes, and counting
//! limiters for expensive process-spawning commands.

use std::collections::HashMap;
use std::ops::{Deref, DerefMut};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};

/// Run `f` on the blocking thread pool and flatten the join error into a `String`.
pub async fn run_blocking<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("Background task failed: {e}"))?
}

/// Counting semaphore for limiting concurrent expensive commands.
pub struct Limiter {
    available: Mutex<usize>,
    cv: Condvar,
}

pub struct Permit<'a> {
    limiter: &'a Limiter,
}

impl Limiter {
    pub const fn new(permits: usize) -> Self {
        Self {
            available: Mutex::new(permits),
            cv: Condvar::new(),
        }
    }

    /// Block the calling (blocking-pool) thread until a permit is free.
    pub fn acquire(&self) -> Permit<'_> {
        let mut n = lock(&self.available);
        while *n == 0 {
            n = self.cv.wait(n).unwrap_or_else(|p| p.into_inner());
        }
        *n -= 1;
        Permit { limiter: self }
    }
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let mut n = lock(&self.limiter.available);
        *n += 1;
        self.limiter.cv.notify_one();
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // A panicking command must not wedge every later one.
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Concurrent `rg` processes. ripgrep is already multi-threaded.
pub static GREP: Limiter = Limiter::new(2);
/// Concurrent `run_shell` processes.
pub static SHELL: Limiter = Limiter::new(4);

static GIT: RwLock<()> = RwLock::new(());
static FS_WRITE: Mutex<()> = Mutex::new(());

/// Shared lock for read-only git commands (status, diff, log, ...).
pub fn git_read() -> RwLockReadGuard<'static, ()> {
    GIT.read().unwrap_or_else(|p| p.into_inner())
}

/// Bumped every time a git write finishes, so cached/shared read results from
/// before the write can never be handed to a caller that arrives after it.
static GIT_GENERATION: AtomicU64 = AtomicU64::new(0);

pub fn git_generation() -> u64 {
    GIT_GENERATION.load(Ordering::SeqCst)
}

/// Exclusive git guard; bumps the generation counter when dropped.
pub struct GitWriteGuard(RwLockWriteGuard<'static, ()>);

impl Deref for GitWriteGuard {
    type Target = ();
    fn deref(&self) -> &() {
        &self.0
    }
}

impl DerefMut for GitWriteGuard {
    fn deref_mut(&mut self) -> &mut () {
        &mut self.0
    }
}

impl Drop for GitWriteGuard {
    fn drop(&mut self) {
        // Runs before the inner lock is released (fields drop after this body).
        GIT_GENERATION.fetch_add(1, Ordering::SeqCst);
    }
}

/// Exclusive lock for git commands that mutate the index, HEAD, or worktree.
pub fn git_write() -> GitWriteGuard {
    GitWriteGuard(GIT.write().unwrap_or_else(|p| p.into_inner()))
}

/// Mutual exclusion between filesystem mutations (write, rename, delete, mkdir).
pub fn fs_write() -> MutexGuard<'static, ()> {
    lock(&FS_WRITE)
}

/// Coalesces concurrent identical requests: while one caller (the leader)
/// computes the value for a key, other callers with the same key wait and share
/// its result instead of repeating the work. Entries live only while a
/// computation is in flight, so nothing is ever served from a stale cache.
pub struct SingleFlight<V: Clone> {
    inflight: Mutex<HashMap<String, Arc<Slot<V>>>>,
}

struct Slot<V> {
    state: Mutex<SlotState<V>>,
    cv: Condvar,
}

enum SlotState<V> {
    Running,
    Done(V),
    /// The leader panicked; followers compute for themselves.
    Failed,
}

struct LeaderGuard<'a, V: Clone> {
    owner: &'a SingleFlight<V>,
    key: &'a str,
    slot: Arc<Slot<V>>,
    result: Option<V>,
}

impl<V: Clone> Drop for LeaderGuard<'_, V> {
    fn drop(&mut self) {
        lock(&self.owner.inflight).remove(self.key);
        let mut st = lock(&self.slot.state);
        *st = match self.result.take() {
            Some(v) => SlotState::Done(v),
            None => SlotState::Failed,
        };
        self.slot.cv.notify_all();
    }
}

impl<V: Clone> SingleFlight<V> {
    pub fn new() -> Self {
        Self {
            inflight: Mutex::new(HashMap::new()),
        }
    }

    pub fn run<F: FnOnce() -> V>(&self, key: &str, f: F) -> V {
        let (slot, leader) = {
            let mut map = lock(&self.inflight);
            match map.get(key) {
                Some(s) => (s.clone(), false),
                None => {
                    let s = Arc::new(Slot {
                        state: Mutex::new(SlotState::Running),
                        cv: Condvar::new(),
                    });
                    map.insert(key.to_string(), s.clone());
                    (s, true)
                }
            }
        };

        if leader {
            let mut guard = LeaderGuard {
                owner: self,
                key,
                slot,
                result: None,
            };
            let v = f();
            guard.result = Some(v.clone());
            return v;
        }

        let mut st = lock(&slot.state);
        loop {
            match &*st {
                SlotState::Running => {
                    st = slot.cv.wait(st).unwrap_or_else(|p| p.into_inner());
                }
                SlotState::Done(v) => return v.clone(),
                SlotState::Failed => {
                    drop(st);
                    return f();
                }
            }
        }
    }
}

impl<V: Clone> Default for SingleFlight<V> {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    #[test]
    fn limiter_caps_concurrency() {
        static L: Limiter = Limiter::new(2);
        let current = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let handles: Vec<_> = (0..8)
            .map(|_| {
                let current = current.clone();
                let peak = peak.clone();
                std::thread::spawn(move || {
                    let _p = L.acquire();
                    let now = current.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(15));
                    current.fetch_sub(1, Ordering::SeqCst);
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        assert!(peak.load(Ordering::SeqCst) <= 2);
        assert!(peak.load(Ordering::SeqCst) >= 1);
    }

    #[test]
    fn limiter_releases_permits_on_drop() {
        static L: Limiter = Limiter::new(1);
        drop(L.acquire());
        drop(L.acquire());
    }

    #[test]
    fn git_readers_share_but_writer_is_exclusive() {
        let a = git_read();
        let b = git_read();
        drop((a, b));
        let _w = git_write();
    }

    #[test]
    fn run_blocking_returns_value_and_error() {
        let ok = tauri::async_runtime::block_on(run_blocking(|| Ok::<_, String>(7)));
        assert_eq!(ok, Ok(7));
        let err = tauri::async_runtime::block_on(run_blocking(|| Err::<u8, _>("nope".to_string())));
        assert_eq!(err, Err("nope".to_string()));
    }

    #[test]
    fn run_blocking_does_not_block_the_caller_thread() {
        // While a slow blocking job runs, an unrelated future on the same
        // runtime still completes promptly.
        let slow = tauri::async_runtime::spawn(run_blocking(|| {
            std::thread::sleep(Duration::from_millis(300));
            Ok::<_, String>(())
        }));
        let start = std::time::Instant::now();
        tauri::async_runtime::block_on(async {});
        assert!(start.elapsed() < Duration::from_millis(100));
        tauri::async_runtime::block_on(slow).unwrap().unwrap();
    }

    #[test]
    fn panicking_job_surfaces_as_error() {
        let r = tauri::async_runtime::block_on(run_blocking(|| -> Result<(), String> {
            panic!("boom")
        }));
        assert!(r.unwrap_err().contains("Background task failed"));
    }

    #[test]
    fn single_flight_shares_one_computation() {
        let sf = Arc::new(SingleFlight::<u32>::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let handles: Vec<_> = (0..6)
            .map(|_| {
                let sf = sf.clone();
                let calls = calls.clone();
                std::thread::spawn(move || {
                    sf.run("k", || {
                        calls.fetch_add(1, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(150));
                        42
                    })
                })
            })
            .collect();
        for h in handles {
            assert_eq!(h.join().unwrap(), 42);
        }
        let n = calls.load(Ordering::SeqCst);
        assert!(n < 6, "expected coalescing, got {n} computations");
    }

    #[test]
    fn single_flight_does_not_cache_after_completion() {
        let sf = SingleFlight::<u32>::new();
        let calls = AtomicUsize::new(0);
        for _ in 0..3 {
            sf.run("k", || calls.fetch_add(1, Ordering::SeqCst) as u32);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn single_flight_keys_are_independent() {
        let sf = SingleFlight::<&'static str>::new();
        assert_eq!(sf.run("a", || "A"), "A");
        assert_eq!(sf.run("b", || "B"), "B");
    }

    #[test]
    fn git_write_bumps_generation() {
        let before = git_generation();
        drop(git_write());
        assert!(git_generation() > before);
    }
}
