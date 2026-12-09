//! Per-session chat persistence (spec 58, Phase 3).
//!
//! Layout inside a workspace:
//!   .sidebar/state.json              index: tabs, active ids, terminals, session id lists
//!   .sidebar/sessions/<id>.json      one compact JSON file per chat session
//!
//! Every write goes through [`atomic_write`] (temp file + rename) so a crash or
//! power loss can never leave a truncated file.

use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const SIDEBAR_DIR: &str = ".sidebar";
const SESSIONS_DIR: &str = "sessions";
const STATE_FILE: &str = "state.json";
const LEGACY_BACKUP_FILE: &str = "state.v1.bak";
const TMP_MARKER: &str = ".tmp-";

#[derive(Debug, Deserialize)]
pub struct SessionFile {
    pub id: String,
    pub content: String,
}

/// Session ids become file names, so only allow a safe character set.
pub fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Write `content` to `path` via a temp file in the same directory, then rename.
pub fn atomic_write(path: &Path, content: &str) -> Result<(), String> {
    let dir = path.parent().ok_or("path has no parent directory")?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("path has no file name")?;
    let tmp = dir.join(format!("{name}{TMP_MARKER}{}", std::process::id()));
    std::fs::write(&tmp, content).map_err(|e| format!("Failed to write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Failed to replace {}: {e}", path.display())
    })
}

fn sidebar_dir(workspace: &str) -> Result<PathBuf, String> {
    let ws = Path::new(workspace);
    if !ws.is_dir() {
        return Err(format!("Workspace path is not a directory: {workspace}"));
    }
    Ok(ws.join(SIDEBAR_DIR))
}

fn sessions_dir(workspace: &str) -> Result<PathBuf, String> {
    Ok(sidebar_dir(workspace)?.join(SESSIONS_DIR))
}

pub fn write_session_files(workspace: &str, entries: &[SessionFile]) -> Result<(), String> {
    let dir = sessions_dir(workspace)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("Failed to create sessions dir: {e}"))?;
    for entry in entries {
        if !valid_session_id(&entry.id) {
            return Err(format!("Invalid session id: {}", entry.id));
        }
        atomic_write(&dir.join(format!("{}.json", entry.id)), &entry.content)?;
    }
    Ok(())
}

/// Returns one slot per requested id; `None` when the file is missing or unreadable.
pub fn read_session_files(workspace: &str, ids: &[String]) -> Result<Vec<Option<String>>, String> {
    let dir = sessions_dir(workspace)?;
    Ok(ids
        .iter()
        .map(|id| {
            if !valid_session_id(id) {
                return None;
            }
            std::fs::read_to_string(dir.join(format!("{id}.json"))).ok()
        })
        .collect())
}

/// Delete session files that are not in `keep` **and** were last modified more
/// than `min_age` ago, plus stale temp files. The age guard protects chats if an
/// older app version (which ignores session files) rewrites the index.
pub fn prune_session_files(
    workspace: &str,
    keep: &[String],
    min_age: Duration,
) -> Result<usize, String> {
    let dir = sessions_dir(workspace)?;
    let Ok(read) = std::fs::read_dir(&dir) else {
        return Ok(0);
    };
    let now = SystemTime::now();
    let mut removed = 0;
    for entry in read.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let old_enough = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .map(|age| age >= min_age)
            .unwrap_or(false);

        let is_tmp = name.contains(TMP_MARKER);
        let orphan = name
            .strip_suffix(".json")
            .map(|id| !keep.iter().any(|k| k == id))
            .unwrap_or(false);

        if (is_tmp || orphan) && old_enough && std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// Keep a one-time copy of a pre-migration `state.json`. Returns whether a copy was made.
pub fn backup_legacy_state(workspace: &str) -> Result<bool, String> {
    let dir = sidebar_dir(workspace)?;
    let state = dir.join(STATE_FILE);
    let bak = dir.join(LEGACY_BACKUP_FILE);
    if !state.is_file() || bak.exists() {
        return Ok(false);
    }
    std::fs::copy(&state, &bak).map_err(|e| format!("Failed to back up state: {e}"))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempWs(PathBuf);
    impl TempWs {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("sidebar-ps-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&p).unwrap();
            TempWs(p)
        }
        fn path(&self) -> &str {
            self.0.to_str().unwrap()
        }
    }
    impl Drop for TempWs {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn sf(id: &str, content: &str) -> SessionFile {
        SessionFile {
            id: id.into(),
            content: content.into(),
        }
    }

    #[test]
    fn session_id_validation() {
        assert!(valid_session_id("3f2a-9c_1"));
        assert!(!valid_session_id(""));
        assert!(!valid_session_id("../evil"));
        assert!(!valid_session_id("a/b"));
        assert!(!valid_session_id("a.json"));
        assert!(!valid_session_id(&"x".repeat(101)));
    }

    #[test]
    fn atomic_write_replaces_and_leaves_no_temp_file() {
        let ws = TempWs::new();
        let target = ws.0.join("f.json");
        atomic_write(&target, "one").unwrap();
        atomic_write(&target, "two").unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "two");
        let leftovers = std::fs::read_dir(&ws.0)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(TMP_MARKER))
            .count();
        assert_eq!(leftovers, 0);
    }

    #[test]
    fn write_then_read_sessions_round_trips_with_missing_slots() {
        let ws = TempWs::new();
        write_session_files(ws.path(), &[sf("a", "{\"x\":1}"), sf("b", "{\"x\":2}")]).unwrap();
        let got = read_session_files(
            ws.path(),
            &["a".into(), "missing".into(), "b".into(), "../bad".into()],
        )
        .unwrap();
        assert_eq!(
            got,
            vec![Some("{\"x\":1}".into()), None, Some("{\"x\":2}".into()), None]
        );
    }

    #[test]
    fn write_rejects_unsafe_ids() {
        let ws = TempWs::new();
        assert!(write_session_files(ws.path(), &[sf("../escape", "x")]).is_err());
        assert!(!ws.0.join("escape.json").exists());
    }

    #[test]
    fn prune_keeps_referenced_and_recent_files() {
        let ws = TempWs::new();
        write_session_files(ws.path(), &[sf("keep", "1"), sf("orphan", "2")]).unwrap();
        // Orphan is brand new, so the age guard protects it.
        let removed =
            prune_session_files(ws.path(), &["keep".into()], Duration::from_secs(3600)).unwrap();
        assert_eq!(removed, 0);
        assert!(ws.0.join(".sidebar/sessions/orphan.json").exists());
    }

    #[test]
    fn prune_removes_old_orphans_and_stale_temp_but_not_referenced() {
        let ws = TempWs::new();
        write_session_files(ws.path(), &[sf("keep", "1"), sf("orphan", "2")]).unwrap();
        let dir = ws.0.join(".sidebar/sessions");
        std::fs::write(dir.join("keep.json.tmp-99"), "partial").unwrap();
        // min_age 0 => everything unreferenced counts as old.
        let removed = prune_session_files(ws.path(), &["keep".into()], Duration::ZERO).unwrap();
        assert_eq!(removed, 2);
        assert!(dir.join("keep.json").exists());
        assert!(!dir.join("orphan.json").exists());
        assert!(!dir.join("keep.json.tmp-99").exists());
    }

    #[test]
    fn prune_without_sessions_dir_is_a_noop() {
        let ws = TempWs::new();
        assert_eq!(prune_session_files(ws.path(), &[], Duration::ZERO).unwrap(), 0);
    }

    #[test]
    fn legacy_backup_is_made_once() {
        let ws = TempWs::new();
        let dir = ws.0.join(SIDEBAR_DIR);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!backup_legacy_state(ws.path()).unwrap()); // nothing to back up
        std::fs::write(dir.join(STATE_FILE), "legacy").unwrap();
        assert!(backup_legacy_state(ws.path()).unwrap());
        std::fs::write(dir.join(STATE_FILE), "newer").unwrap();
        assert!(!backup_legacy_state(ws.path()).unwrap()); // never overwrite
        assert_eq!(std::fs::read_to_string(dir.join(LEGACY_BACKUP_FILE)).unwrap(), "legacy");
    }
}
