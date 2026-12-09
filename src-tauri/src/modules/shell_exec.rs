//! Process execution for `run_shell` (spec 58, Phase 1).
//!
//! Compared with the previous inline implementation this:
//! - drains stdout/stderr **while** the process runs (a chatty command no longer
//!   fills the pipe buffer and stalls until the timeout),
//! - caps captured output per stream,
//! - keeps partial output when a command times out,
//! - kills the whole process group on timeout (not just the `sh` wrapper),
//! - does not wait forever on a backgrounded child that inherited the pipes.

use std::io::Read;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Maximum bytes kept per stream; the rest is read and discarded.
pub const MAX_CAPTURE_BYTES: usize = 2 * 1024 * 1024;
/// How long to wait for pipe readers to finish once the process is gone.
const READER_GRACE: Duration = Duration::from_millis(500);
const POLL_INTERVAL: Duration = Duration::from_millis(10);

#[derive(Debug)]
pub struct ShellOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
}

#[derive(Default)]
struct Capture {
    buf: Vec<u8>,
    truncated: bool,
}

fn spawn_reader<R: Read + Send + 'static>(
    mut src: R,
    cap: usize,
) -> (Arc<Mutex<Capture>>, Receiver<()>) {
    let shared = Arc::new(Mutex::new(Capture::default()));
    let (tx, rx) = channel();
    let sink = shared.clone();
    std::thread::spawn(move || {
        let mut chunk = [0u8; 16 * 1024];
        loop {
            match src.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut c = sink.lock().unwrap_or_else(|p| p.into_inner());
                    let room = cap.saturating_sub(c.buf.len());
                    if room > 0 {
                        c.buf.extend_from_slice(&chunk[..n.min(room)]);
                    }
                    if n > room {
                        c.truncated = true;
                    }
                }
            }
        }
        let _ = tx.send(());
    });
    (shared, rx)
}

fn finish(shared: &Arc<Mutex<Capture>>, done: &Receiver<()>, deadline: Instant) -> String {
    let wait = deadline.saturating_duration_since(Instant::now());
    let _ = done.recv_timeout(wait);
    let c = shared.lock().unwrap_or_else(|p| p.into_inner());
    let mut s = String::from_utf8_lossy(&c.buf).into_owned();
    if c.truncated {
        s.push_str(&format!("\n[output truncated at {} bytes]", c.buf.len()));
    }
    s
}

#[cfg(unix)]
fn kill_tree(child: &mut Child) {
    // `process_group(0)` made the child its own group leader, so -pid is the group.
    let _ = Command::new("kill")
        .args(["-KILL", &format!("-{}", child.id())])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
}

#[cfg(windows)]
fn kill_tree(child: &mut Child) {
    let _ = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &child.id().to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
}

/// Run `shell shell_arg command` in `cwd`, blocking the calling thread.
/// Never call this on the main thread.
pub fn run_command(
    shell: &str,
    shell_arg: &str,
    command: &str,
    cwd: &Path,
    timeout: Duration,
    max_capture: usize,
) -> Result<ShellOutput, String> {
    let mut cmd = Command::new(shell);
    cmd.arg(shell_arg)
        .arg(command)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn command: {e}"))?;

    let (out, out_done) = spawn_reader(child.stdout.take().ok_or("no stdout pipe")?, max_capture);
    let (err, err_done) = spawn_reader(child.stderr.take().ok_or("no stderr pipe")?, max_capture);

    let start = Instant::now();
    let (exit_code, timed_out) = loop {
        match child.try_wait() {
            Ok(Some(status)) => break (status.code(), false),
            Ok(None) => {
                if start.elapsed() >= timeout {
                    kill_tree(&mut child);
                    let _ = child.wait();
                    break (None, true);
                }
                std::thread::sleep(POLL_INTERVAL);
            }
            Err(e) => return Err(format!("Error waiting for command: {e}")),
        }
    };

    let deadline = Instant::now() + READER_GRACE;
    let stdout = finish(&out, &out_done, deadline);
    let mut stderr = finish(&err, &err_done, deadline);
    if timed_out {
        if !stderr.is_empty() && !stderr.ends_with('\n') {
            stderr.push('\n');
        }
        stderr.push_str(&format!("Command timed out after {}ms", timeout.as_millis()));
    }

    Ok(ShellOutput {
        stdout,
        stderr,
        exit_code,
        timed_out,
    })
}


/// Output of [`run_lines_capped`].
#[derive(Debug)]
pub struct LineOutput {
    pub lines: Vec<String>,
    /// The process was stopped early because `max_lines` was reached.
    pub truncated: bool,
    pub stderr: String,
    /// Exit status was success, or we stopped it ourselves after reaching the cap.
    pub success: bool,
}

const MAX_STDERR_BYTES: usize = 64 * 1024;

/// Run `cmd` and collect at most `max_lines` lines of stdout, then stop the
/// process. Used for ripgrep so a broad search ends as soon as enough matches
/// exist instead of scanning and buffering the whole repository.
/// Never call this on the main thread.
pub fn run_lines_capped(mut cmd: Command, max_lines: usize) -> std::io::Result<LineOutput> {
    use std::io::{BufRead, BufReader};

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn()?;

    let stderr_pipe = child.stderr.take();
    let stderr_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut s) = stderr_pipe {
            let mut chunk = [0u8; 4096];
            while let Ok(n) = s.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                let room = MAX_STDERR_BYTES.saturating_sub(buf.len());
                buf.extend_from_slice(&chunk[..n.min(room)]);
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    });

    let mut lines = Vec::new();
    let mut truncated = false;
    if let Some(out) = child.stdout.take() {
        let mut reader = BufReader::new(out);
        let mut raw = Vec::new();
        loop {
            raw.clear();
            match reader.read_until(b'\n', &mut raw) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    while matches!(raw.last(), Some(b'\n') | Some(b'\r')) {
                        raw.pop();
                    }
                    lines.push(String::from_utf8_lossy(&raw).into_owned());
                    if lines.len() >= max_lines {
                        truncated = true;
                        let _ = child.kill();
                        break;
                    }
                }
            }
        }
    }

    let status = child.wait()?;
    let stderr = stderr_thread.join().unwrap_or_default();
    Ok(LineOutput {
        lines,
        truncated,
        stderr,
        success: truncated || status.success(),
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn run(cmd: &str, timeout_ms: u64, cap: usize) -> ShellOutput {
        run_command(
            "sh",
            "-c",
            cmd,
            Path::new("/tmp"),
            Duration::from_millis(timeout_ms),
            cap,
        )
        .unwrap()
    }

    #[test]
    fn captures_stdout_stderr_and_exit_code() {
        let r = run("echo out; echo err 1>&2; exit 3", 5000, MAX_CAPTURE_BYTES);
        assert_eq!(r.stdout.trim(), "out");
        assert_eq!(r.stderr.trim(), "err");
        assert_eq!(r.exit_code, Some(3));
        assert!(!r.timed_out);
    }

    #[test]
    fn large_output_does_not_deadlock() {
        // ~6 MB, far beyond the OS pipe buffer. The old implementation only
        // read after exit and would stall here until the timeout.
        let start = Instant::now();
        let r = run("head -c 6000000 /dev/zero | tr '\\0' 'a'", 10_000, 1024 * 1024);
        assert!(!r.timed_out, "stalled on a full pipe");
        assert!(start.elapsed() < Duration::from_secs(8));
        assert!(r.stdout.contains("[output truncated at 1048576 bytes]"));
        assert_eq!(r.exit_code, Some(0));
    }

    #[test]
    fn timeout_kills_and_keeps_partial_output() {
        let start = Instant::now();
        let r = run("echo started; sleep 30", 300, MAX_CAPTURE_BYTES);
        assert!(r.timed_out);
        assert_eq!(r.exit_code, None);
        assert!(r.stdout.contains("started"), "partial stdout lost");
        assert!(r.stderr.contains("timed out after 300ms"));
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn timeout_kills_child_processes_not_just_the_shell() {
        // `sleep` runs as a child of sh (compound command); it must die too and
        // release the pipes, so we return promptly rather than after 30 s.
        let start = Instant::now();
        let r = run("sleep 30; echo never", 300, MAX_CAPTURE_BYTES);
        assert!(r.timed_out);
        assert!(!r.stdout.contains("never"));
        assert!(start.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn backgrounded_child_holding_pipes_does_not_hang() {
        let start = Instant::now();
        let r = run("echo hi; (sleep 20 &) ; exit 0", 10_000, MAX_CAPTURE_BYTES);
        assert_eq!(r.exit_code, Some(0));
        assert!(r.stdout.contains("hi"));
        assert!(
            start.elapsed() < Duration::from_secs(3),
            "waited for a background process holding the pipe"
        );
    }

    #[test]
    fn bad_cwd_is_an_error() {
        let r = run_command(
            "sh",
            "-c",
            "true",
            Path::new("/definitely/not/here"),
            Duration::from_secs(1),
            1024,
        );
        assert!(r.is_err());
    }

    #[test]
    fn lines_capped_stops_an_endless_producer() {
        let start = Instant::now();
        let mut cmd = Command::new("yes");
        cmd.arg("match line");
        let out = run_lines_capped(cmd, 10).unwrap();
        assert_eq!(out.lines.len(), 10);
        assert!(out.truncated);
        assert!(out.success);
        assert_eq!(out.lines[0], "match line");
        assert!(start.elapsed() < Duration::from_secs(5), "did not stop the producer");
    }

    #[test]
    fn lines_capped_returns_everything_under_the_cap() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "printf 'a\\nb\\r\\nc'"]);
        let out = run_lines_capped(cmd, 100).unwrap();
        assert_eq!(out.lines, vec!["a", "b", "c"]);
        assert!(!out.truncated);
        assert!(out.success);
    }

    #[test]
    fn lines_capped_reports_failure_and_stderr() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo oops 1>&2; exit 2"]);
        let out = run_lines_capped(cmd, 100).unwrap();
        assert!(out.lines.is_empty());
        assert!(!out.success);
        assert_eq!(out.stderr.trim(), "oops");
    }

    #[test]
    fn lines_capped_tolerates_invalid_utf8() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "printf 'ok\\n\\377\\376 bad\\n'"]);
        let out = run_lines_capped(cmd, 100).unwrap();
        assert_eq!(out.lines.len(), 2);
        assert_eq!(out.lines[0], "ok");
        assert!(out.lines[1].contains("bad"));
    }

    #[test]
    fn lines_capped_missing_binary_is_not_found() {
        let err = run_lines_capped(Command::new("definitely-not-a-real-binary-xyz"), 5).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
    }
}
