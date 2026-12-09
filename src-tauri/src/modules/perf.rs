//! Lightweight command timing for the performance program (spec 58).
//!
//! Enabled in debug builds, or in any build with `SPACEBAR_PERF=1`. Commands
//! that run longer than `SPACEBAR_PERF_THRESHOLD_MS` (default 50) are logged to
//! stderr as `[perf] <name> <ms>ms`. Disabled builds pay one cached bool check.

use std::sync::OnceLock;
use std::time::{Duration, Instant};

const DEFAULT_THRESHOLD_MS: u64 = 50;

struct Config {
    enabled: bool,
    threshold: Duration,
}

fn config() -> &'static Config {
    static CONFIG: OnceLock<Config> = OnceLock::new();
    CONFIG.get_or_init(|| {
        let enabled = cfg!(debug_assertions)
            || std::env::var("SPACEBAR_PERF").map(|v| v == "1").unwrap_or(false);
        let threshold_ms = std::env::var("SPACEBAR_PERF_THRESHOLD_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(DEFAULT_THRESHOLD_MS);
        Config {
            enabled,
            threshold: Duration::from_millis(threshold_ms),
        }
    })
}

/// Guard that reports the elapsed time of a command when dropped.
pub struct Timer {
    name: &'static str,
    start: Instant,
}

/// Start timing `name`. Bind the result (`let _perf = timer("x");`) so it lives
/// until the end of the command.
pub fn timer(name: &'static str) -> Timer {
    Timer {
        name,
        start: Instant::now(),
    }
}

impl Drop for Timer {
    fn drop(&mut self) {
        let cfg = config();
        if !cfg.enabled {
            return;
        }
        let elapsed = self.start.elapsed();
        if elapsed >= cfg.threshold {
            eprintln!("[perf] {} {}ms", self.name, elapsed.as_millis());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timer_measures_elapsed_time() {
        let t = timer("test");
        std::thread::sleep(Duration::from_millis(5));
        assert!(t.start.elapsed() >= Duration::from_millis(5));
        assert_eq!(t.name, "test");
    }

    #[test]
    fn timer_drop_does_not_panic() {
        let _t = timer("drop");
    }
}
