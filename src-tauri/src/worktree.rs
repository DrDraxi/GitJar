//! Working-copy and branch operations for local repos: staging, discarding,
//! committing, stashes, and merge / rebase / cherry-pick / revert / reset.
//! Paths always come after `--`, so they can't be read as options, and git
//! itself refuses paths outside the repository.

use crate::git::{assert_ref_name, assert_sha, non_empty, run, run_input, run_ok, ApiError, Result};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

const US: char = '\x1f';

/// Untracked files bigger than this are shown as binary (no line diff).
const MAX_UNTRACKED_BYTES: u64 = 512 * 1024;
/// Only this many untracked files get their content read for the diff.
const MAX_UNTRACKED_FILES: usize = 300;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusEntry {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    old_path: Option<String>,
    /// Porcelain v1 X (index) and Y (worktree) letters.
    index: String,
    worktree: String,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OpState {
    /// "merge" | "rebase" | "cherry-pick" | "revert"
    pub kind: &'static str,
    /// What is being merged / picked / reverted, or the branch being rebased.
    #[serde(skip_serializing_if = "Option::is_none")]
    subject: Option<String>,
    /// Rebase: what it's rebasing onto.
    #[serde(skip_serializing_if = "Option::is_none")]
    onto: Option<String>,
    /// Rebase progress, e.g. (3, 7).
    #[serde(skip_serializing_if = "Option::is_none")]
    step: Option<(u32, u32)>,
    /// The commit message git prepared (MERGE_MSG), if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingCopy {
    files: Vec<StatusEntry>,
    /// HEAD -> index
    staged: String,
    /// index -> working folder
    unstaged: String,
    /// Untracked files, as "new file" diffs.
    untracked: String,
    /// Conflicted files: HEAD -> working folder (shows the conflict markers).
    conflicts: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<OpState>,
}

fn git_dir(root: &Path) -> PathBuf {
    let d = run_ok(root, &["rev-parse", "--absolute-git-dir"]);
    PathBuf::from(crate::git::native_path(d.trim()))
}

fn read_trim(p: PathBuf) -> Option<String> {
    std::fs::read_to_string(p).ok().and_then(|s| non_empty(&s))
}

fn short_ref(s: &str) -> String {
    s.trim().trim_start_matches("refs/heads/").to_string()
}

/// Which multi-step operation (if any) is waiting for you.
pub fn op_state(root: &Path) -> Option<OpState> {
    let gd = git_dir(root);
    let subject_of = |sha: &str| {
        let sha = sha.trim();
        let s = run_ok(root, &["log", "-1", "--format=%h %s", sha, "--"]);
        non_empty(&s).or_else(|| Some(sha.chars().take(10).collect()))
    };
    for dir in ["rebase-merge", "rebase-apply"] {
        let d = gd.join(dir);
        if d.is_dir() && (dir == "rebase-merge" || !d.join("applying").exists()) {
            let (n, end) = if dir == "rebase-merge" { ("msgnum", "end") } else { ("next", "last") };
            let step = match (read_trim(d.join(n)), read_trim(d.join(end))) {
                (Some(a), Some(b)) => a.parse().ok().zip(b.parse().ok()),
                _ => None,
            };
            let onto = read_trim(d.join("onto")).map(|o| {
                // Name the branch if one points there, else the short id.
                let names = run_ok(root, &["branch", "-a", "--format=%(refname:short)", "--points-at", &o]);
                names.lines().next().map(String::from).unwrap_or_else(|| o.chars().take(10).collect())
            });
            return Some(OpState {
                kind: "rebase",
                subject: read_trim(d.join("head-name")).map(|h| short_ref(&h)),
                onto,
                step,
                message: None,
            });
        }
    }
    if let Some(h) = read_trim(gd.join("MERGE_HEAD")) {
        let first = h.lines().next().unwrap_or("").to_string();
        let msg = read_trim(gd.join("MERGE_MSG"));
        // "Merge branch 'feature' into main" names it better than a commit id.
        let subject = msg
            .as_deref()
            .and_then(|m| m.lines().next())
            .and_then(|l| l.strip_prefix("Merge "))
            .map(String::from)
            .or_else(|| subject_of(&first));
        return Some(OpState { kind: "merge", subject, onto: None, step: None, message: msg });
    }
    if let Some(h) = read_trim(gd.join("CHERRY_PICK_HEAD")) {
        return Some(OpState { kind: "cherry-pick", subject: subject_of(&h), ..Default::default() });
    }
    if let Some(h) = read_trim(gd.join("REVERT_HEAD")) {
        return Some(OpState { kind: "revert", subject: subject_of(&h), ..Default::default() });
    }
    None
}

fn is_conflict(x: &str, y: &str) -> bool {
    matches!((x, y), ("D", "D") | ("A", "A") | ("U", _) | (_, "U"))
}

/// Everything the working-copy panel shows, in one round trip.
pub fn working_copy(root: &Path) -> Result<WorkingCopy> {
    let status = run(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all"]).unwrap_or_default();
    let mut files = Vec::new();
    let mut parts = status.split('\0');
    while let Some(rec) = parts.next() {
        if rec.len() < 4 {
            continue;
        }
        let x = &rec[0..1];
        let y = &rec[1..2];
        let old_path = if x == "R" || x == "C" { parts.next().map(String::from) } else { None };
        files.push(StatusEntry { path: rec[3..].to_string(), old_path, index: x.into(), worktree: y.into() });
    }
    let has_head = !run_ok(root, &["rev-parse", "-q", "--verify", "HEAD"]).trim().is_empty();
    let conflicted: Vec<String> = files.iter().filter(|f| is_conflict(&f.index, &f.worktree)).map(|f| f.path.clone()).collect();
    let untracked: Vec<&str> = files.iter().filter(|f| f.index == "?").map(|f| f.path.as_str()).collect();

    let diff = ["diff", "-M", "--no-ext-diff", "--no-color", "--submodule=short"];
    let (staged, unstaged, conflicts) = std::thread::scope(|s| {
        let a = s.spawn(|| {
            let mut args = diff.to_vec();
            args.push("--cached");
            run_ok(root, &args)
        });
        let b = s.spawn(|| run_ok(root, &diff));
        let c = s.spawn(|| {
            if conflicted.is_empty() || !has_head {
                return String::new();
            }
            let mut args = diff.to_vec();
            args.push("HEAD");
            run_ok_batched(root, args, &conflicted)
        });
        (a.join().unwrap_or_default(), b.join().unwrap_or_default(), c.join().unwrap_or_default())
    });
    // `git diff` shows unmerged paths as "diff --cc"; those are covered by `conflicts`.
    let untracked = untracked.iter().take(MAX_UNTRACKED_FILES).map(|p| new_file_diff(root, p)).collect();
    Ok(WorkingCopy { files, staged, unstaged, untracked, conflicts, state: op_state(root) })
}

/// A "new file" diff for an untracked file, read straight from disk.
fn new_file_diff(root: &Path, path: &str) -> String {
    let full = root.join(crate::git::native_path(path));
    let head = format!("diff --git a/{path} b/{path}\nnew file mode 100644\n--- /dev/null\n+++ b/{path}\n");
    let binary = || format!("diff --git a/{path} b/{path}\nnew file mode 100644\nBinary files /dev/null and b/{path} differ\n");
    let Ok(meta) = std::fs::metadata(&full) else { return String::new() };
    if !meta.is_file() {
        return String::new(); // a nested repo or something odd
    }
    if meta.len() > MAX_UNTRACKED_BYTES {
        return binary();
    }
    let Ok(bytes) = std::fs::read(&full) else { return String::new() };
    if bytes.is_empty() {
        return format!("diff --git a/{path} b/{path}\nnew file mode 100644\n");
    }
    if bytes.contains(&0) {
        return binary();
    }
    let text = String::from_utf8_lossy(&bytes);
    let ends_nl = text.ends_with('\n');
    let lines: Vec<&str> = text.split_terminator('\n').collect();
    let mut out = head;
    out.push_str(&format!("@@ -0,0 +1,{} @@\n", lines.len()));
    for l in &lines {
        out.push('+');
        out.push_str(l);
        out.push('\n');
    }
    if !ends_nl {
        out.push_str("\\ No newline at end of file\n");
    }
    out
}

fn with_paths<'a>(mut args: Vec<&'a str>, paths: &'a [String]) -> Vec<&'a str> {
    args.push("--");
    args.extend(paths.iter().map(String::as_str));
    args
}

/// Windows caps a whole command line at 32,767 characters, and a big
/// "Discard all" easily lists more than that in file names ("The filename or
/// extension is too long", os error 206). Paths therefore never go on the
/// command line in bulk: git reads them from stdin where it can, and
/// otherwise runs once per batch of paths that stays well under the limit.
const MAX_PATH_CHARS: usize = 16_000;

/// Split `paths` into batches whose command-line length stays under the cap.
fn batches(paths: &[String]) -> Vec<&[String]> {
    let mut out = Vec::new();
    let (mut start, mut len) = (0, 0);
    for (i, p) in paths.iter().enumerate() {
        // Room for a space, quotes and escaped characters.
        let n = p.len() + 3 + p.matches(['"', '\\']).count();
        if i > start && len + n > MAX_PATH_CHARS {
            out.push(&paths[start..i]);
            start = i;
            len = 0;
        }
        len += n;
    }
    if start < paths.len() {
        out.push(&paths[start..]);
    }
    out
}

/// For commands that take `--pathspec-from-file` (add, checkout, reset, rm,
/// stash push): one git call, the paths fed on stdin.
fn run_pathspec(root: &Path, mut args: Vec<&str>, paths: &[String]) -> Result<String> {
    args.extend(["--pathspec-from-file=-", "--pathspec-file-nul"]);
    let mut input = String::with_capacity(paths.iter().map(|p| p.len() + 1).sum());
    for p in paths {
        input.push_str(p);
        input.push('\0');
    }
    run_input(root, &args, &input)
}

/// For commands without `--pathspec-from-file` (clean, ls-files, ls-tree,
/// diff): run once per batch of paths, joining the output.
fn run_batched(root: &Path, args: Vec<&str>, paths: &[String]) -> Result<String> {
    let mut out = String::new();
    for b in batches(paths) {
        out.push_str(&run(root, &with_paths(args.clone(), b))?);
    }
    Ok(out)
}

/// `run_batched` for lookups: a failing batch adds nothing.
fn run_ok_batched(root: &Path, args: Vec<&str>, paths: &[String]) -> String {
    batches(paths).into_iter().map(|b| run_ok(root, &with_paths(args.clone(), b))).collect()
}

fn need_paths(paths: &[String]) -> Result<()> {
    if paths.is_empty() || paths.iter().any(|p| p.is_empty()) {
        return Err(ApiError::bad("No files given"));
    }
    Ok(())
}

/// Stage whole files (new, changed and deleted alike). No paths = everything.
pub fn stage(root: &Path, paths: &[String]) -> Result<String> {
    if paths.is_empty() {
        return run(root, &["add", "-A"]);
    }
    run_pathspec(root, vec!["add", "-A"], paths)
}

/// Take files out of the index again, keeping your edits. No paths = everything.
pub fn unstage(root: &Path, paths: &[String]) -> Result<String> {
    let has_head = !run_ok(root, &["rev-parse", "-q", "--verify", "HEAD"]).trim().is_empty();
    let all = [".".to_string()];
    let paths = if paths.is_empty() { &all[..] } else { paths };
    if has_head {
        run_pathspec(root, vec!["reset", "-q", "HEAD"], paths)
    } else {
        // Before the first commit there's nothing to reset to.
        run_pathspec(root, vec!["rm", "-r", "-q", "--cached", "--ignore-unmatch"], paths)
    }
}

fn split_list(out: &str) -> Vec<String> {
    out.split('\0').filter(|s| !s.is_empty()).map(String::from).collect()
}

/// Throw changes away.
/// - `worktree_only`: undo unstaged edits (back to what's staged), and
///   delete untracked files. Staged changes stay.
/// - otherwise: everything, staged too, back to HEAD. Files HEAD doesn't
///   have are removed.
pub fn discard(root: &Path, paths: &[String], worktree_only: bool) -> Result<String> {
    need_paths(paths)?;
    let untracked = split_list(&run_ok_batched(root, vec!["ls-files", "-z", "--others", "--exclude-standard"], paths));
    let untracked_set: HashSet<&str> = untracked.iter().map(String::as_str).collect();
    let tracked: Vec<String> = paths.iter().filter(|p| !untracked_set.contains(p.as_str())).cloned().collect();

    if !tracked.is_empty() {
        if worktree_only {
            // Only files the index knows; a file staged as deleted has nothing to restore.
            let known = split_list(&run_ok_batched(root, vec!["ls-files", "-z"], &tracked));
            if !known.is_empty() {
                run_pathspec(root, vec!["checkout", "-q"], &known)?;
            }
        } else {
            let has_head = !run_ok(root, &["rev-parse", "-q", "--verify", "HEAD"]).trim().is_empty();
            let in_head = if has_head { split_list(&run_ok_batched(root, vec!["ls-tree", "-r", "-z", "--name-only", "HEAD"], &tracked)) } else { vec![] };
            let in_head_set: HashSet<&str> = in_head.iter().map(String::as_str).collect();
            let added: Vec<String> = tracked.iter().filter(|p| !in_head_set.contains(p.as_str())).cloned().collect();
            if !in_head.is_empty() {
                run_pathspec(root, vec!["checkout", "-q", "HEAD"], &in_head)?;
            }
            if !added.is_empty() {
                // New in the index only: unstage, then delete like an untracked file.
                run_pathspec(root, vec!["rm", "-q", "-r", "-f", "--cached", "--ignore-unmatch"], &added)?;
                run_batched(root, vec!["clean", "-f", "-q"], &added)?;
            }
        }
    }
    if !untracked.is_empty() {
        run_batched(root, vec!["clean", "-f", "-q"], &untracked)?;
    }
    Ok(format!("Discarded changes in {} file{}", paths.len(), if paths.len() == 1 { "" } else { "s" }))
}

/// Apply a patch the UI built from selected lines or hunks.
/// `cached`: to the index (stage / unstage), else to the working folder.
pub fn apply_patch(root: &Path, patch: &str, cached: bool, reverse: bool) -> Result<String> {
    if !patch.starts_with("diff --git ") {
        return Err(ApiError::bad("Not a patch"));
    }
    let mut args = vec!["apply", "--recount", "--whitespace=nowarn"];
    if cached {
        args.push("--cached");
    }
    if reverse {
        args.push("--reverse");
    }
    args.push("-");
    run_input(root, &args, patch)
}

/// Commit what's staged. During a merge with no message typed, git's own
/// prepared message is used.
pub fn commit(root: &Path, message: &str, amend: bool) -> Result<String> {
    let message = message.trim();
    let mut args = vec!["commit", "--cleanup=strip"];
    if amend {
        args.push("--amend");
    }
    if message.is_empty() {
        if amend || op_state(root).is_some_and(|s| s.kind == "merge") {
            args.push("--no-edit");
            return run(root, &args);
        }
        return Err(ApiError::bad("Write a commit message first"));
    }
    args.extend(["-F", "-"]);
    run_input(root, &args, &format!("{message}\n"))
}

pub fn last_message(root: &Path) -> String {
    run_ok(root, &["log", "-1", "--format=%B"]).trim().to_string()
}

/// Settle a conflict: take our side, their side, or mark the file as resolved
/// as it is now (after fixing it by hand).
pub fn resolve(root: &Path, paths: &[String], how: &str) -> Result<String> {
    need_paths(paths)?;
    match how {
        "ours" | "theirs" => {
            let flag = if how == "ours" { "--ours" } else { "--theirs" };
            // All at once; when that fails (a side that deleted a file has
            // nothing to check out), file by file, deleting those.
            if run_pathspec(root, vec!["checkout", flag], paths).is_ok() {
                return run_pathspec(root, vec!["add", "-A"], paths);
            }
            for p in paths {
                let one = std::slice::from_ref(p);
                if run(root, &with_paths(vec!["checkout", flag], one)).is_err() {
                    run(root, &with_paths(vec!["rm", "-q", "--ignore-unmatch"], one))?;
                }
            }
            run_pathspec(root, vec!["add", "-A"], paths)
        }
        "mark" => run_pathspec(root, vec!["add", "-A"], paths),
        _ => Err(ApiError::bad("Unknown way to resolve")),
    }
}

/// Add a repo-relative path to the top-level .gitignore.
pub fn ignore(root: &Path, path: &str) -> Result<String> {
    if path.chars().any(|c| c.is_control()) {
        return Err(ApiError::bad("Bad path"));
    }
    file_in_repo(root, path)?;
    let file = root.join(".gitignore");
    let mut text = std::fs::read_to_string(&file).unwrap_or_default();
    // Escape what .gitignore would read as a pattern.
    let mut entry = String::from("/");
    for c in path.chars() {
        if "*?[]!#\\".contains(c) {
            entry.push('\\');
        }
        entry.push(c);
    }
    if text.lines().any(|l| l.trim() == entry) {
        return Ok(format!("{path} is already ignored"));
    }
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(&entry);
    text.push('\n');
    std::fs::write(&file, text).map_err(|e| ApiError::server(format!("Could not write .gitignore: {e}")))?;
    // Ignoring doesn't untrack a tracked file; take it out of the index (keeps it on disk).
    let _ = run(root, &["rm", "-q", "-r", "--cached", "--ignore-unmatch", "--", path]);
    Ok(format!("Added {path} to .gitignore"))
}

// ---------- undo, blame, history ----------

/// The index as a tree object, so a stage / unstage can be undone exactly
/// (partial staging included). Fails while conflicts are unresolved.
pub fn index_snapshot(root: &Path) -> Result<String> {
    Ok(run(root, &["write-tree"])?.trim().to_string())
}

/// Put the index back to a snapshot from `index_snapshot`.
pub fn index_restore(root: &Path, tree: &str) -> Result<String> {
    run(root, &["read-tree", assert_sha(tree)?])?;
    Ok(String::new())
}

fn repo_rel(path: &str) -> Result<&str> {
    let rel = Path::new(path);
    if path.is_empty() || !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(ApiError::bad("Bad path"));
    }
    Ok(path)
}

/// `git blame --porcelain` of a file, at a commit or (no rev) as it is on disk.
pub fn blame(root: &Path, path: &str, rev: Option<&str>) -> Result<String> {
    let path = repo_rel(path)?;
    let mut args = vec!["blame", "--porcelain", "-w"];
    if let Some(r) = rev.filter(|r| !r.is_empty()) {
        args.push(assert_sha(r)?);
    }
    args.push("--");
    args.push(path);
    run(root, &args)
}

/// Commits that touched a file, following renames. One per line:
/// sha, author, email, unix time, subject, separated by 0x1f.
pub fn file_history(root: &Path, path: &str) -> Result<String> {
    let path = repo_rel(path)?;
    run(root, &["log", "--follow", "-n", "300", "--format=%H%x1f%an%x1f%ae%x1f%at%x1f%s", "--", path])
}

/// Every tracked file (for the command palette), NUL separated.
pub fn list_files(root: &Path) -> String {
    run_ok(root, &["ls-files", "-z"])
}

/// A file inside the repo, from its repo-relative path (never outside it).
pub(crate) fn file_in_repo(root: &Path, path: &str) -> Result<PathBuf> {
    let rel = Path::new(path);
    if path.is_empty() || !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(ApiError::bad("Bad path"));
    }
    Ok(root.join(crate::git::native_path(path)))
}

/// Open a file of the repo in its default app, or show it in the file manager.
pub fn open_file(root: &Path, path: &str, reveal: bool) -> Result<String> {
    let full = file_in_repo(root, path)?;
    let r = if reveal {
        tauri_plugin_opener::reveal_item_in_dir(&full)
    } else {
        tauri_plugin_opener::open_path(&full, None::<&str>)
    };
    r.map_err(|e| ApiError::server(format!("Could not open {}: {e}", full.display())))?;
    Ok(String::new())
}

// ---------- stashes ----------

#[derive(Serialize)]
pub struct Stash {
    /// stash@{n}
    name: String,
    sha: String,
    date: i64,
    message: String,
}

pub fn stash_list(root: &Path) -> Vec<Stash> {
    run_ok(root, &["stash", "list", "--format=%gd%x1f%H%x1f%ct%x1f%gs"])
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.splitn(4, US).collect();
            (f.len() == 4).then(|| Stash {
                name: f[0].to_string(),
                sha: f[1].to_string(),
                date: f[2].parse::<i64>().unwrap_or(0) * 1000,
                message: f[3].to_string(),
            })
        })
        .collect()
}

fn assert_stash(name: &str) -> Result<&str> {
    let ok = name.strip_prefix("stash@{").and_then(|r| r.strip_suffix('}')).is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()));
    if ok {
        Ok(name)
    } else {
        Err(ApiError::bad("Invalid stash"))
    }
}

pub fn stash_push(root: &Path, message: &str, paths: &[String], keep_index: bool) -> Result<String> {
    let mut args = vec!["stash", "push", "--include-untracked"];
    if keep_index {
        args.push("--keep-index");
    }
    let message = message.trim();
    if !message.is_empty() {
        args.extend(["-m", message]);
    }
    let out = if paths.is_empty() {
        run(root, &args)?
    } else {
        // `git stash push <paths>` hands the paths on to `git add`, `git clean`
        // and `git checkout` as arguments, so the command-line limit still
        // applies inside git. Folders whose every change is picked are
        // stashed as the folder instead of file by file.
        let changed = changed_paths(root);
        let specs = covering_pathspecs(paths, &changed);
        if batches(&specs).len() > 1 {
            return Err(ApiError::bad(format!(
                "Too many separate files picked to stash ({}). Stash everything, or pick whole folders or fewer files.",
                paths.len()
            )));
        }
        run_pathspec(root, args, &specs)?
    };
    if out.contains("No local changes to save") {
        return Err(ApiError::bad("No local changes to stash"));
    }
    Ok(out)
}

/// Every path `git status` reports as changed (both sides of a rename).
fn changed_paths(root: &Path) -> Vec<String> {
    let status = run_ok(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    let mut out = Vec::new();
    let mut parts = status.split('\0');
    while let Some(rec) = parts.next() {
        if rec.len() < 4 {
            continue;
        }
        out.push(rec[3..].to_string());
        if matches!(&rec[0..1], "R" | "C") {
            if let Some(old) = parts.next() {
                out.push(old.to_string());
            }
        }
    }
    out
}

/// The shortest pathspec list that matches the same changes as `picked`:
/// a folder (or "." for everything) replaces its files when every changed
/// path under it was picked.
fn covering_pathspecs(picked: &[String], changed: &[String]) -> Vec<String> {
    use std::collections::HashMap;
    let picked_set: HashSet<&str> = picked.iter().map(String::as_str).collect();
    // Folder -> (changed paths under it, how many of those are picked). "" is the root.
    let mut dirs: HashMap<&str, (usize, usize)> = HashMap::new();
    for c in changed {
        let hit = picked_set.contains(c.as_str()) as usize;
        let mut d = c.as_str();
        loop {
            d = d.rfind('/').map_or("", |i| &d[..i]);
            let e = dirs.entry(d).or_default();
            e.0 += 1;
            e.1 += hit;
            if d.is_empty() {
                break;
            }
        }
    }
    let covered = |d: &str| dirs.get(d).is_some_and(|&(all, hit)| all == hit);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for p in picked {
        // Walk from the root down; the first fully picked folder wins.
        let mut spec = None;
        if covered("") {
            spec = Some(".".to_string());
        } else {
            for (i, _) in p.match_indices('/') {
                if covered(&p[..i]) {
                    spec = Some(format!("{}/", &p[..i]));
                    break;
                }
            }
        }
        let spec = spec.unwrap_or_else(|| p.clone());
        if seen.insert(spec.clone()) {
            out.push(spec);
        }
    }
    out
}

pub fn stash_do(root: &Path, what: &str, name: &str) -> Result<String> {
    let name = assert_stash(name)?;
    match what {
        // --index brings back what was staged as staged; when git can't do
        // that it says so up front, and the plain version still works.
        "apply" | "pop" => run(root, &["stash", what, "--index", name]).or_else(|e| {
            if e.message.contains("--index") {
                run(root, &["stash", what, name])
            } else {
                Err(e)
            }
        }),
        "drop" => run(root, &["stash", "drop", name]),
        _ => Err(ApiError::bad("Unknown stash action")),
    }
}

// ---------- branches and history ----------

/// A branch / tag / remote-branch name or a commit id.
fn assert_rev(rev: &str) -> Result<&str> {
    assert_sha(rev).or_else(|_| assert_ref_name(rev)).map_err(|_| ApiError::bad("Invalid branch or commit"))
}

pub fn merge(root: &Path, rev: &str, no_ff: bool) -> Result<String> {
    let rev = assert_rev(rev)?;
    let mut args = vec!["merge", "--no-edit"];
    if no_ff {
        args.push("--no-ff");
    }
    args.push(rev);
    run(root, &args)
}

pub fn rebase(root: &Path, onto: &str) -> Result<String> {
    run(root, &["rebase", assert_rev(onto)?])
}

pub fn cherry_pick(root: &Path, sha: &str) -> Result<String> {
    run(root, &["cherry-pick", assert_sha(sha)?])
}

pub fn revert(root: &Path, sha: &str) -> Result<String> {
    run(root, &["revert", "--no-edit", assert_sha(sha)?])
}

/// continue / abort / skip whatever is in progress.
pub fn op(root: &Path, action: &str) -> Result<String> {
    let state = op_state(root).ok_or_else(|| ApiError::bad("Nothing is in progress"))?;
    let flag = match action {
        "continue" => "--continue",
        "abort" => "--abort",
        "skip" => "--skip",
        _ => return Err(ApiError::bad("Unknown action")),
    };
    if state.kind == "merge" {
        return match action {
            "continue" => run(root, &["commit", "--no-edit"]),
            "abort" => run(root, &["merge", "--abort"]),
            _ => Err(ApiError::bad("A merge can't be skipped")),
        };
    }
    run(root, &[state.kind, flag])
}

pub fn reset(root: &Path, sha: &str, mode: &str) -> Result<String> {
    let mode = match mode {
        "soft" => "--soft",
        "mixed" => "--mixed",
        "hard" => "--hard",
        // Move the branch, keep uncommitted changes; refuses if they'd be lost.
        "keep" => "--keep",
        _ => return Err(ApiError::bad("Unknown reset mode")),
    };
    run(root, &["reset", "-q", mode, assert_sha(sha)?])
}

pub fn checkout_detached(root: &Path, sha: &str) -> Result<String> {
    run(root, &["switch", "--detach", assert_sha(sha)?])
}

pub fn branch_create(root: &Path, name: &str, at: &str, checkout: bool) -> Result<String> {
    let name = assert_ref_name(name)?;
    let at = if at.is_empty() { "HEAD" } else { assert_rev(at)? };
    if checkout {
        run(root, &["switch", "--no-track", "-c", name, at])
    } else {
        run(root, &["branch", "--no-track", name, at])
    }
}

pub fn branch_delete(root: &Path, name: &str, force: bool) -> Result<String> {
    run(root, &["branch", if force { "-D" } else { "-d" }, assert_ref_name(name)?])
}

pub fn branch_rename(root: &Path, from: &str, to: &str) -> Result<String> {
    run(root, &["branch", "-m", assert_ref_name(from)?, assert_ref_name(to)?])
}

pub fn tag_create(root: &Path, name: &str, at: &str) -> Result<String> {
    run(root, &["tag", assert_ref_name(name)?, assert_rev(at)?])
}

/// Delete a local tag (`git tag -d`); a copy on a remote stays.
pub fn tag_delete(root: &Path, name: &str) -> Result<String> {
    let name = assert_ref_name(name).map_err(|_| ApiError::bad("Invalid tag name"))?;
    run(root, &["tag", "-d", name])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn repo() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("gj-wt-{}-{}", std::process::id(), rand_suffix()));
        fs::create_dir_all(&dir).unwrap();
        for a in [
            vec!["init", "-q", "-b", "main"],
            vec!["config", "user.name", "T"],
            vec!["config", "user.email", "t@example.com"],
            vec!["config", "commit.gpgsign", "false"],
        ] {
            run(&dir, &a).unwrap();
        }
        fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        run(&dir, &["add", "."]).unwrap();
        run(&dir, &["commit", "-q", "-m", "first"]).unwrap();
        dir
    }

    fn rand_suffix() -> u128 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    }

    fn status(dir: &Path) -> String {
        run_ok(dir, &["status", "--porcelain"])
    }

    #[test]
    fn stage_unstage_discard() {
        let dir = repo();
        fs::write(dir.join("a.txt"), "one\nTWO\nthree\n").unwrap();
        fs::write(dir.join("new.txt"), "hi\n").unwrap();
        stage(&dir, &["a.txt".into()]).unwrap();
        assert!(status(&dir).contains("M  a.txt"));
        unstage(&dir, &["a.txt".into()]).unwrap();
        assert!(status(&dir).contains(" M a.txt"));
        discard(&dir, &["a.txt".into(), "new.txt".into()], true).unwrap();
        assert_eq!(status(&dir).trim(), "");
        // Staged new file, discard everything: gone from disk too.
        fs::write(dir.join("n2.txt"), "x\n").unwrap();
        stage(&dir, &[]).unwrap();
        discard(&dir, &["n2.txt".into()], false).unwrap();
        assert!(!dir.join("n2.txt").exists());
        assert_eq!(status(&dir).trim(), "");
    }

    #[test]
    fn untracked_diff_and_partial_apply() {
        let dir = repo();
        fs::write(dir.join("u.txt"), "a\nb").unwrap();
        let wc = working_copy(&dir).unwrap();
        assert!(wc.untracked.contains("@@ -0,0 +1,2 @@\n+a\n+b\n\\ No newline"));
        // Stage only line "a" of the untracked file.
        let patch = "diff --git a/u.txt b/u.txt\nnew file mode 100644\n--- /dev/null\n+++ b/u.txt\n@@ -0,0 +1,1 @@\n+a\n";
        apply_patch(&dir, patch, true, false).unwrap();
        assert_eq!(run_ok(&dir, &["show", ":u.txt"]), "a\n");
        // Stage the second line of a tracked file only.
        fs::write(dir.join("a.txt"), "ONE\nTWO\nthree\n").unwrap();
        let patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n";
        apply_patch(&dir, patch, true, false).unwrap();
        assert_eq!(run_ok(&dir, &["show", ":a.txt"]), "one\nTWO\nthree\n");
        // Discard the first-line edit in the working folder.
        let patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n-one\n+ONE\n TWO\n";
        apply_patch(&dir, patch, false, true).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "one\nTWO\nthree\n");
    }

    #[test]
    fn commit_stash_merge_conflict() {
        let dir = repo();
        fs::write(dir.join("a.txt"), "main\n").unwrap();
        stage(&dir, &[]).unwrap();
        assert!(commit(&dir, "", false).is_err());
        commit(&dir, "on main", false).unwrap();
        assert_eq!(last_message(&dir), "on main");
        let first = run_ok(&dir, &["rev-parse", "HEAD~1"]).trim().to_string();
        branch_create(&dir, "feat", &first, true).unwrap();
        fs::write(dir.join("a.txt"), "feat\n").unwrap();
        stage(&dir, &[]).unwrap();
        commit(&dir, "on feat", false).unwrap();

        // Stash round trip.
        fs::write(dir.join("a.txt"), "wip\n").unwrap();
        stash_push(&dir, "my wip", &[], false).unwrap();
        assert_eq!(status(&dir).trim(), "");
        let list = stash_list(&dir);
        assert_eq!(list.len(), 1);
        assert!(list[0].message.contains("my wip"));
        stash_do(&dir, "pop", "stash@{0}").unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "wip\n");
        discard(&dir, &["a.txt".into()], false).unwrap();

        // Conflicting merge, then take theirs and continue.
        assert!(merge(&dir, "main", false).is_err());
        let st = op_state(&dir).unwrap();
        assert_eq!(st.kind, "merge");
        let wc = working_copy(&dir).unwrap();
        assert!(wc.conflicts.contains("<<<<<<<"));
        resolve(&dir, &["a.txt".into()], "theirs").unwrap();
        op(&dir, "continue").unwrap();
        assert!(op_state(&dir).is_none());
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "main\n");

        // Rebase that conflicts, then abort.
        branch_create(&dir, "other", &first, true).unwrap();
        fs::write(dir.join("a.txt"), "other\n").unwrap();
        stage(&dir, &[]).unwrap();
        commit(&dir, "on other", false).unwrap();
        assert!(rebase(&dir, "main").is_err());
        assert_eq!(op_state(&dir).unwrap().kind, "rebase");
        op(&dir, "abort").unwrap();
        assert!(op_state(&dir).is_none());

        // Cherry-pick a clean commit.
        fs::write(dir.join("b.txt"), "b\n").unwrap();
        stage(&dir, &[]).unwrap();
        commit(&dir, "add b", false).unwrap();
        let b = run_ok(&dir, &["rev-parse", "HEAD"]).trim().to_string();
        run(&dir, &["switch", "-q", "main"]).unwrap();
        cherry_pick(&dir, &b).unwrap();
        assert!(dir.join("b.txt").exists());
    }

    #[test]
    fn ignore_and_stash_names() {
        let dir = repo();
        ignore(&dir, "build/out.log").unwrap();
        assert_eq!(fs::read_to_string(dir.join(".gitignore")).unwrap(), "/build/out.log\n");
        assert!(ignore(&dir, "../x").is_err());
        assert!(assert_stash("stash@{2}").is_ok());
        assert!(assert_stash("stash@{x}").is_err());
        assert!(assert_stash("--all").is_err());
    }

    #[test]
    fn path_batches_fit_the_command_line() {
        let paths: Vec<String> = (0..5000).map(|i| format!("dir \"{i}\"\\{}", "x".repeat(i % 200))).collect();
        let b = batches(&paths);
        assert!(b.len() > 1);
        assert_eq!(b.iter().map(|b| b.len()).sum::<usize>(), paths.len());
        for chunk in b {
            // Worst-case quoting on Windows: quotes plus a backslash per escaped char.
            let len: usize = chunk.iter().map(|p| p.len() + 3 + p.matches(['"', '\\']).count()).sum();
            assert!(len <= MAX_PATH_CHARS);
        }
        let one = vec!["y".repeat(MAX_PATH_CHARS * 2)];
        assert_eq!(batches(&one).len(), 1);
        assert!(batches(&[]).is_empty());
    }

    #[test]
    fn stash_pathspecs_collapse_to_folders() {
        let v = |x: &[&str]| x.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let changed = v(&["a/1", "a/2", "a/b/3", "c/4", "c/5", "top"]);
        assert_eq!(covering_pathspecs(&changed, &changed), v(&["."]));
        assert_eq!(covering_pathspecs(&v(&["a/1", "a/2", "a/b/3", "c/4"]), &changed), v(&["a/", "c/4"]));
        assert_eq!(covering_pathspecs(&v(&["a/b/3", "top"]), &changed), v(&["a/b/", "top"]));
        assert_eq!(covering_pathspecs(&v(&["a/1"]), &changed), v(&["a/1"]));
    }

    /// Thousands of long paths: far past Windows' 32K command-line limit and
    /// Linux's ARG_MAX, so every bulk operation must keep paths off the
    /// command line.
    #[test]
    fn bulk_operations_on_thousands_of_long_paths() {
        let dir = repo();
        let n = 8000;
        let long = "a-rather-long-folder-name-for-testing".repeat(2);
        let name = |kind: &str, i: usize| format!("{long}/{kind}/{i:05}-{}-file name with spaces.txt", "z".repeat(60));
        for kind in ["tracked", "new", "untracked"] {
            fs::create_dir_all(dir.join(&long).join(kind)).unwrap();
        }
        let tracked: Vec<String> = (0..n).map(|i| name("tracked", i)).collect();
        for p in &tracked {
            fs::write(dir.join(p), "v1\n").unwrap();
        }
        stage(&dir, &[]).unwrap();
        run(&dir, &["commit", "-q", "-m", "many"]).unwrap();
        let staged_new: Vec<String> = (0..n / 2).map(|i| name("new", i)).collect();
        let untracked: Vec<String> = (0..n / 2).map(|i| name("untracked", i)).collect();
        let edit = |paths: &[String]| {
            for p in paths {
                fs::write(dir.join(p), "v2\n").unwrap();
            }
        };
        edit(&tracked);
        edit(&staged_new);
        edit(&untracked);
        let all: Vec<String> = tracked.iter().chain(&staged_new).chain(&untracked).cloned().collect();
        let total: usize = all.iter().map(String::len).sum();
        assert!(total > 2 * 1024 * 1024, "paths should not fit on any command line");
        let status = |dir: &Path| run_ok(dir, &["status", "--porcelain", "--untracked-files=all"]);
        let count = |pat: &str| status(&dir).lines().filter(|l| l.starts_with(pat)).count();

        // Stage and unstage everything by name.
        stage(&dir, &all).unwrap();
        assert_eq!(count("M  "), n);
        assert_eq!(count("A  "), n);
        unstage(&dir, &all).unwrap();
        assert_eq!(count(" M "), n);
        assert_eq!(count("??"), n);

        // Stash them by name, then bring them back.
        stash_push(&dir, "bulk", &all, false).unwrap();
        assert_eq!(status(&dir).trim(), "");
        stash_do(&dir, "pop", "stash@{0}").unwrap();
        assert_eq!(count(" M "), n);
        // Only the edited tracked files: their folder is stashed as one.
        stash_push(&dir, "tracked only", &tracked, false).unwrap();
        assert_eq!(count(" M "), 0);
        assert_eq!(count("??"), n);
        stash_do(&dir, "pop", "stash@{0}").unwrap();
        assert_eq!(count(" M "), n);

        // Discard all, worktree only: edits and untracked files go, staged stays.
        stage(&dir, &staged_new).unwrap();
        discard(&dir, &all, true).unwrap();
        assert_eq!(count("A  "), n / 2);
        assert_eq!(status(&dir).lines().count(), n / 2);
        assert!(!dir.join(&untracked[0]).exists());

        // Discard all, everything: back to HEAD, new files deleted.
        edit(&tracked);
        edit(&untracked);
        discard(&dir, &all, false).unwrap();
        assert_eq!(status(&dir).trim(), "");
        assert!(!dir.join(&staged_new[0]).exists());
        assert_eq!(fs::read_to_string(dir.join(&tracked[n - 1])).unwrap(), "v1\n");
        let _ = fs::remove_dir_all(&dir);
    }
}
