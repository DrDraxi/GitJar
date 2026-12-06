//! Merge conflicts, one file at a time: the three versions git keeps in the
//! index (base, ours, theirs) next to the file on disk, saving a resolution
//! from the 3-way view, and handing the file to an external merge tool.

use crate::git::{run, run_ok, ApiError, Result};
use crate::worktree::file_in_repo;
use serde::Serialize;
use std::path::Path;

/// Bigger versions aren't sent to the 3-way view (opened in a merge tool instead).
const MAX_BYTES: usize = 2 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Side {
    /// None: this side has no such file (added on one side, or deleted).
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    binary: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    path: String,
    base: Side,
    ours: Side,
    theirs: Side,
    /// The file as it is on disk now (conflict markers included).
    merged: Side,
    /// The merge tool git would use (merge.tool), if one is set.
    #[serde(skip_serializing_if = "Option::is_none")]
    configured_tool: Option<String>,
}

fn side(bytes: Option<Vec<u8>>) -> Side {
    match bytes {
        None => Side { text: None, binary: false },
        Some(b) if b.len() > MAX_BYTES || b.iter().take(8000).any(|&c| c == 0) => Side { text: Some(String::new()), binary: true },
        Some(b) => Side { text: Some(String::from_utf8_lossy(&b).into_owned()), binary: false },
    }
}

/// The blob at index stage 1 (base), 2 (ours) or 3 (theirs).
fn stage(root: &Path, n: u8, path: &str) -> Option<Vec<u8>> {
    let out = crate::git::quiet("git")
        .current_dir(root)
        .args(["-c", "core.longpaths=true", "show", &format!(":{n}:{path}")])
        .env("LANGUAGE", "en")
        .output()
        .ok()?;
    out.status.success().then_some(out.stdout)
}

pub fn versions(root: &Path, path: &str) -> Result<ConflictFile> {
    let full = file_in_repo(root, path)?;
    let (base, ours, theirs) = std::thread::scope(|s| {
        let b = s.spawn(|| stage(root, 1, path));
        let o = s.spawn(|| stage(root, 2, path));
        let t = s.spawn(|| stage(root, 3, path));
        (b.join().ok().flatten(), o.join().ok().flatten(), t.join().ok().flatten())
    });
    if base.is_none() && ours.is_none() && theirs.is_none() {
        return Err(ApiError::bad(format!("{path} has no conflict (anymore)")));
    }
    let tool = run_ok(root, &["config", "merge.tool"]).trim().to_string();
    Ok(ConflictFile {
        path: path.to_string(),
        base: side(base),
        ours: side(ours),
        theirs: side(theirs),
        merged: side(std::fs::read(&full).ok()),
        configured_tool: (!tool.is_empty()).then_some(tool),
    })
}

/// Write the resolved text to the file and stage it (marks it resolved).
pub fn save(root: &Path, path: &str, content: &str, mark: bool) -> Result<String> {
    let full = file_in_repo(root, path)?;
    std::fs::write(&full, content).map_err(|e| ApiError::server(format!("Could not write {}: {e}", full.display())))?;
    if mark {
        run(root, &["add", "--", path])
    } else {
        Ok(String::new())
    }
}

/// Put the conflict markers back as git first wrote them, with the base
/// section shown (diff3), throwing away edits made to the file since.
pub fn restart(root: &Path, path: &str) -> Result<String> {
    file_in_repo(root, path)?;
    run(root, &["checkout", "--conflict=diff3", "--", path])
}

/// Tools offered in the UI that git doesn't know by name: (name, cmd).
fn custom_tool(name: &str) -> Option<&'static str> {
    match name {
        "vscode" => Some(r#"code --wait --merge "$REMOTE" "$LOCAL" "$BASE" "$MERGED""#),
        _ => None,
    }
}

fn assert_tool(name: &str) -> Result<&str> {
    if !name.is_empty() && name.len() <= 40 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        Ok(name)
    } else {
        Err(ApiError::bad("Invalid merge tool name"))
    }
}

/// Open the file in an external merge tool and wait until it's closed. git
/// stages the file when the tool reports success (or saved the file).
/// `tool` empty: whatever merge.tool says.
pub fn launch(root: &Path, path: &str, tool: &str) -> Result<String> {
    file_in_repo(root, path)?;
    let configured = run_ok(root, &["config", "merge.tool"]).trim().to_string();
    if tool.is_empty() && configured.is_empty() {
        return Err(ApiError::bad("No merge tool is set up. Pick one in the merge view (or set merge.tool in git config)."));
    }
    // Temp copies (BASE / LOCAL / REMOTE) go to the temp folder, not next to
    // the file, so a tool that fails to start leaves nothing behind.
    let mut args: Vec<String> = vec!["-c".into(), "mergetool.keepBackup=false".into(), "-c".into(), "mergetool.writeToTemp=true".into()];
    if !tool.is_empty() {
        let tool = assert_tool(tool)?;
        if let Some(cmd) = custom_tool(tool) {
            args.extend(["-c".into(), format!("mergetool.{tool}.cmd={cmd}"), "-c".into(), format!("mergetool.{tool}.trustExitCode=false")]);
        }
    }
    args.extend(["mergetool".into(), "--no-prompt".into()]);
    if !tool.is_empty() {
        args.push(format!("--tool={tool}"));
    }
    args.extend(["--".into(), path.to_string()]);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = run(root, &refs).map_err(|e| {
        let m = e.message.clone();
        if m.contains("not available") || m.contains("Unknown merge tool") || m.contains("not found") || m.contains("not recognized") {
            ApiError::bad(format!("Could not start the merge tool. Is it installed and on PATH?\n{m}"))
        } else {
            e
        }
    })?;
    Ok(out)
}

/// Is the file still unmerged in the index?
pub fn still_conflicted(root: &Path, path: &str) -> bool {
    !run_ok(root, &["ls-files", "-u", "--", path]).trim().is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let ok = Command::new("git").current_dir(dir).args(args).env("LANGUAGE", "en").output().unwrap();
        assert!(ok.status.success() || args[0] == "merge", "git {args:?}: {}", String::from_utf8_lossy(&ok.stderr));
    }

    fn conflicted_repo() -> PathBuf {
        let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("gj-conflict-{n}"));
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q", "-b", "main"]);
        git(&dir, &["config", "user.email", "t@t"]);
        git(&dir, &["config", "user.name", "T"]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-qm", "base"]);
        git(&dir, &["checkout", "-qb", "other"]);
        std::fs::write(dir.join("a.txt"), "one\nTHEIRS\nthree\n").unwrap();
        git(&dir, &["commit", "-qam", "theirs"]);
        git(&dir, &["checkout", "-q", "main"]);
        std::fs::write(dir.join("a.txt"), "one\nOURS\nthree\n").unwrap();
        git(&dir, &["commit", "-qam", "ours"]);
        git(&dir, &["merge", "other"]);
        dir
    }

    #[test]
    fn three_versions_restart_and_save() {
        let dir = conflicted_repo();
        let v = versions(&dir, "a.txt").unwrap();
        assert_eq!(v.base.text.as_deref(), Some("one\ntwo\nthree\n"));
        assert_eq!(v.ours.text.as_deref(), Some("one\nOURS\nthree\n"));
        assert_eq!(v.theirs.text.as_deref(), Some("one\nTHEIRS\nthree\n"));
        assert!(v.merged.text.as_deref().unwrap().contains("<<<<<<<"));

        restart(&dir, "a.txt").unwrap();
        let again = std::fs::read_to_string(dir.join("a.txt")).unwrap();
        assert!(again.contains("|||||||"), "diff3 base section: {again}");

        save(&dir, "a.txt", "one\nOURS\nTHEIRS\nthree\n", true).unwrap();
        assert!(!still_conflicted(&dir, "a.txt"));
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "one\nOURS\nTHEIRS\nthree\n");
        assert!(versions(&dir, "a.txt").is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_paths_outside_and_bad_tools() {
        let dir = conflicted_repo();
        assert!(versions(&dir, "../x").is_err());
        assert!(launch(&dir, "a.txt", "x; rm -rf /").is_err());
        assert!(launch(&dir, "a.txt", "").is_err(), "no merge.tool configured");
        let _ = std::fs::remove_dir_all(dir);
    }
}
