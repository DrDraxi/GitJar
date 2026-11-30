//! Thin wrapper around the git CLI. Arguments are always passed as a list
//! (never through a shell), so user input can't be used for injection.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;

const US: char = '\x1f'; // unit separator between fields

#[derive(Debug)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}

impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self { status: 400, message: m.into() }
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self { status: 404, message: m.into() }
    }
    pub fn server(m: impl Into<String>) -> Self {
        Self { status: 500, message: m.into() }
    }
}

pub type Result<T> = std::result::Result<T, ApiError>;

/// A command that never flashes a console window on Windows.
pub fn quiet(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut c = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c
}

fn git(cwd: &Path, args: &[&str]) -> Command {
    let mut c = quiet("git");
    c.current_dir(cwd)
        .args(["-c", "core.quotepath=off", "-c", "color.ui=false"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0");
    c
}

/// Run git; on failure return its error message. On success returns stdout,
/// or stderr when stdout is empty (push/fetch report progress there).
pub fn run(cwd: &Path, args: &[&str]) -> Result<String> {
    let out = git(cwd, args)
        .output()
        .map_err(|e| ApiError::server(format!("Could not run git: {e}")))?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(ApiError::bad(if err.is_empty() { "git failed".into() } else { err }));
    }
    if stdout.trim().is_empty() {
        return Ok(String::from_utf8_lossy(&out.stderr).into_owned());
    }
    Ok(stdout)
}

/// Like `run`, but failures just give an empty string (e.g. no HEAD yet).
fn run_ok(cwd: &Path, args: &[&str]) -> String {
    git(cwd, args)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default()
}

pub fn native_path(p: &str) -> String {
    if cfg!(windows) {
        p.replace('/', "\\")
    } else {
        p.to_string()
    }
}

fn assert_sha(sha: &str) -> Result<&str> {
    if (4..=64).contains(&sha.len()) && sha.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(sha)
    } else {
        Err(ApiError::bad("Invalid commit id"))
    }
}

fn assert_ref_name(name: &str) -> Result<&str> {
    let bad = name.is_empty()
        || name.starts_with('-')
        || name.contains("..")
        || name.contains("@{")
        || name.chars().any(|c| c.is_whitespace() || "~^:?*[\\".contains(c));
    if bad {
        Err(ApiError::bad("Invalid branch name"))
    } else {
        Ok(name)
    }
}

/// Resolve a user-supplied folder to the root of the git repo it is in.
pub fn resolve_repo(input: &str) -> Result<PathBuf> {
    let input = input.trim();
    if input.is_empty() {
        return Err(ApiError::bad("Missing repository path"));
    }
    let p = std::path::absolute(input).map_err(|_| ApiError::bad(format!("Bad path: {input}")))?;
    let meta = std::fs::metadata(&p).map_err(|_| ApiError::not_found(format!("Folder not found: {}", p.display())))?;
    if !meta.is_dir() {
        return Err(ApiError::bad(format!("Not a folder: {}", p.display())));
    }
    let top = run(&p, &["rev-parse", "--show-toplevel"])
        .map_err(|_| ApiError::bad(format!("Not a git repository: {}", p.display())))?;
    Ok(PathBuf::from(native_path(top.trim())))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ref {
    kind: &'static str,
    name: String,
    sha: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    upstream: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ahead: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    behind: Option<u32>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    gone: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    is_head: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    date: Option<i64>,
}

#[derive(Serialize)]
pub struct Head {
    branch: Option<String>,
    sha: Option<String>,
}

#[derive(Serialize)]
pub struct Remote {
    name: String,
    url: String,
}

#[derive(Serialize)]
pub struct RepoInfo {
    root: String,
    name: String,
    head: Head,
    refs: Vec<Ref>,
    remotes: Vec<Remote>,
    changes: usize,
}

fn track_number(track: &str, word: &str) -> u32 {
    track
        .split(',')
        .map(str::trim)
        .find_map(|part| part.strip_prefix(word).map(|n| n.trim().parse().unwrap_or(0)))
        .unwrap_or(0)
}

fn non_empty(s: &str) -> Option<String> {
    let s = s.trim();
    (!s.is_empty()).then(|| s.to_string())
}

pub fn get_repo(root: &Path) -> Result<RepoInfo> {
    let fmt = "--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(committerdate:unix)";
    // Five independent git calls; run them side by side.
    let (refs_out, head_ref, head_sha, remotes_out, status_out) = std::thread::scope(|s| {
        let a = s.spawn(|| run(root, &["for-each-ref", fmt, "refs/heads", "refs/remotes", "refs/tags"]));
        let b = s.spawn(|| run_ok(root, &["symbolic-ref", "-q", "--short", "HEAD"]));
        let c = s.spawn(|| run_ok(root, &["rev-parse", "-q", "--verify", "HEAD"]));
        let d = s.spawn(|| run_ok(root, &["remote", "-v"]));
        let e = s.spawn(|| run_ok(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
        (a.join().unwrap(), b.join().unwrap(), c.join().unwrap(), d.join().unwrap(), e.join().unwrap())
    });
    let refs_out = refs_out?;

    let head = Head { branch: non_empty(&head_ref), sha: non_empty(&head_sha) };
    let mut refs = Vec::new();
    for line in refs_out.lines().filter(|l| !l.is_empty()) {
        let f: Vec<&str> = line.split(US).collect();
        if f.len() < 6 {
            continue;
        }
        let (refname, obj, peeled, upstream, track, date) = (f[0], f[1], f[2], f[3], f[4], f[5]);
        let sha = if peeled.is_empty() { obj } else { peeled }.to_string();
        let date = date.parse::<i64>().ok().map(|d| d * 1000);
        if let Some(name) = refname.strip_prefix("refs/heads/") {
            refs.push(Ref {
                kind: "local",
                name: name.to_string(),
                sha,
                upstream: non_empty(upstream),
                ahead: Some(track_number(track, "ahead")),
                behind: Some(track_number(track, "behind")),
                gone: track.contains("gone"),
                is_head: head.branch.as_deref() == Some(name),
                date,
            });
        } else if let Some(name) = refname.strip_prefix("refs/remotes/") {
            if name.ends_with("/HEAD") {
                continue;
            }
            refs.push(Ref { kind: "remote", name: name.to_string(), sha, upstream: None, ahead: None, behind: None, gone: false, is_head: false, date });
        } else if let Some(name) = refname.strip_prefix("refs/tags/") {
            refs.push(Ref { kind: "tag", name: name.to_string(), sha, upstream: None, ahead: None, behind: None, gone: false, is_head: false, date: None });
        }
    }

    let remotes = remotes_out
        .lines()
        .filter(|l| l.ends_with("(fetch)"))
        .filter_map(|l| {
            let mut it = l.split_whitespace();
            Some(Remote { name: it.next()?.to_string(), url: it.next()?.to_string() })
        })
        .collect();

    let changes = status_out.split('\0').filter(|s| !s.is_empty()).count();
    let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(RepoInfo { root: root.display().to_string(), name, head, refs, remotes, changes })
}

#[derive(Serialize)]
pub struct Commit {
    sha: String,
    parents: Vec<String>,
    author: String,
    email: String,
    date: i64,
    subject: String,
}

pub fn get_log(root: &Path, limit: Option<u64>) -> Result<Vec<Commit>> {
    let n = limit.unwrap_or(1500).clamp(1, 20000);
    let count = format!("-n{n}");
    // Empty repos have no HEAD; treat that as "no commits".
    let out = run_ok(root, &[
        "log",
        "--exclude=refs/stash",
        "--all",
        "--date-order",
        &count,
        "-z",
        "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s",
    ]);
    Ok(out
        .split('\0')
        .filter(|r| !r.trim().is_empty())
        .filter_map(|rec| {
            let f: Vec<&str> = rec.trim_start_matches('\n').splitn(6, US).collect();
            if f.len() < 6 {
                return None;
            }
            Some(Commit {
                sha: f[0].to_string(),
                parents: f[1].split_whitespace().map(String::from).collect(),
                author: f[2].to_string(),
                email: f[3].to_string(),
                date: f[4].parse::<i64>().unwrap_or(0) * 1000,
                subject: f[5].to_string(),
            })
        })
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    sha: String,
    parents: Vec<String>,
    author: String,
    email: String,
    date: i64,
    committer: String,
    committer_date: i64,
    message: String,
    diff: String,
}

pub fn get_commit(root: &Path, sha: &str) -> Result<CommitDetail> {
    let sha = assert_sha(sha)?;
    let meta = run(root, &["show", "-s", "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ct%x1f%B", sha])?;
    let f: Vec<&str> = meta.splitn(8, US).collect();
    if f.len() < 8 {
        return Err(ApiError::server("Unexpected git output"));
    }
    let full = f[0].trim();
    let parents: Vec<String> = f[1].split_whitespace().map(String::from).collect();
    let diff = match parents.first() {
        Some(p) => run(root, &["diff", "-M", "--no-ext-diff", p, full])?,
        None => run(root, &["diff-tree", "-p", "-M", "--root", "--no-ext-diff", full])?,
    };
    // `run` falls back to stderr for empty output; an empty diff is just empty.
    let diff = if diff.starts_with("diff --git") || diff.contains("\ndiff --git") { diff } else { String::new() };
    Ok(CommitDetail {
        sha: full.to_string(),
        parents,
        author: f[2].to_string(),
        email: f[3].to_string(),
        date: f[4].parse::<i64>().unwrap_or(0) * 1000,
        committer: f[5].to_string(),
        committer_date: f[6].parse::<i64>().unwrap_or(0) * 1000,
        message: f[7].trim().to_string(),
        diff,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WipFile {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    old_path: Option<String>,
    index: String,
    worktree: String,
}

#[derive(Serialize)]
pub struct Wip {
    files: Vec<WipFile>,
    diff: String,
}

/// Uncommitted changes: tracked changes vs HEAD plus untracked files.
pub fn get_working_changes(root: &Path) -> Result<Wip> {
    let status = run(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all"]).unwrap_or_default();
    let has_head = !run_ok(root, &["rev-parse", "-q", "--verify", "HEAD"]).trim().is_empty();
    let mut files = Vec::new();
    let mut parts = status.split('\0');
    while let Some(rec) = parts.next() {
        if rec.len() < 4 {
            continue;
        }
        let x = &rec[0..1];
        let y = &rec[1..2];
        let old_path = if x == "R" || x == "C" { parts.next().map(String::from) } else { None };
        files.push(WipFile { path: rec[3..].to_string(), old_path, index: x.into(), worktree: y.into() });
    }
    let diff = if has_head {
        run_ok(root, &["diff", "-M", "--no-ext-diff", "HEAD"])
    } else {
        run_ok(root, &["diff", "-M", "--no-ext-diff", "--cached"])
    };
    Ok(Wip { files, diff })
}

pub fn checkout(root: &Path, name: &str, kind: &str) -> Result<String> {
    let name = assert_ref_name(name)?;
    if kind == "remote" {
        // origin/feature -> local "feature" tracking it (or switch if it exists)
        let local = name.split_once('/').map(|(_, rest)| rest).unwrap_or(name);
        let exists = !run_ok(root, &["rev-parse", "-q", "--verify", &format!("refs/heads/{local}")]).trim().is_empty();
        return if exists { run(root, &["switch", local]) } else { run(root, &["switch", "--track", name]) };
    }
    run(root, &["switch", name])
}

pub fn fetch_all(root: &Path) -> Result<String> {
    run(root, &["fetch", "--all", "--prune"])
}
pub fn pull(root: &Path) -> Result<String> {
    run(root, &["pull", "--ff-only"])
}
pub fn push(root: &Path) -> Result<String> {
    run(root, &["push"])
}
