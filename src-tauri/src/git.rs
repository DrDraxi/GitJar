//! Thin wrapper around the git CLI. Arguments are always passed as a list
//! (never through a shell), so user input can't be used for injection.

use crate::progress;
use serde::{Deserialize, Serialize};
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
        // core.longpaths: Git for Windows otherwise fails on paths over 260
        // characters (deep folders in big repos); other platforms ignore it.
        .args(["-c", "core.quotepath=off", "-c", "color.ui=false", "-c", "core.longpaths=true"])
        // A download that stops (server or VPN gone quiet) fails after three
        // minutes without a single byte, instead of hanging forever with
        // the repository locked. Passed on to git's own child processes,
        // e.g. the blob downloads of a partial clone during checkout.
        .args(["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=180"])
        .args(args)
        // English messages whatever the system language: GitJar reads git's
        // output (progress lines, "Authentication failed", "[gone]", "No
        // local changes to save"), and git translates those on e.g. a Czech
        // Windows. LANGUAGE only picks the message catalog; dates, paths and
        // file encodings are untouched.
        .env("LANGUAGE", "en")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        // Never wait on an editor nobody can see (merge/rebase/cherry-pick
        // --continue keep the message git prepared).
        .env("GIT_EDITOR", "true")
        .env("GIT_SEQUENCE_EDITOR", "true");
    c
}

/// Like `run`, feeding `input` to git's stdin (patches, commit messages).
pub fn run_input(cwd: &Path, args: &[&str], input: &str) -> Result<String> {
    use std::io::Write;
    use std::process::Stdio;
    let mut child = git(cwd, args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| ApiError::server(format!("Could not run git: {e}")))?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let data = input.as_bytes().to_vec();
    // Write from another thread so a chatty git can't deadlock on a full pipe.
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&data);
    });
    let out = child.wait_with_output().map_err(|e| ApiError::server(format!("Could not run git: {e}")))?;
    let _ = writer.join();
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let err = if err.is_empty() { stdout.trim().to_string() } else { err };
        return Err(ApiError::bad(if err.is_empty() { "git failed".into() } else { err }));
    }
    if stdout.trim().is_empty() {
        return Ok(String::from_utf8_lossy(&out.stderr).into_owned());
    }
    Ok(stdout)
}

/// Run git; on failure return its error message. On success returns stdout,
/// or stderr when stdout is empty (push/fetch report progress there).
pub fn run(cwd: &Path, args: &[&str]) -> Result<String> {
    run_cmd(git(cwd, args))
}

/// Like `run`, with extra environment variables (they override GitJar's own,
/// e.g. GIT_SEQUENCE_EDITOR for an interactive rebase).
pub fn run_env(cwd: &Path, args: &[&str], env: &[(&str, &str)]) -> Result<String> {
    let mut c = git(cwd, args);
    for (k, v) in env {
        c.env(k, v);
    }
    run_cmd(c)
}

/// Like `run`, but failures just give an empty string (e.g. no HEAD yet).
pub(crate) fn run_ok(cwd: &Path, args: &[&str]) -> String {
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

pub(crate) fn assert_sha(sha: &str) -> Result<&str> {
    if (4..=64).contains(&sha.len()) && sha.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(sha)
    } else {
        Err(ApiError::bad("Invalid commit id"))
    }
}

pub(crate) fn assert_ref_name(name: &str) -> Result<&str> {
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
    #[serde(skip_serializing_if = "Vec::is_empty")]
    submodules: Vec<Submodule>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Submodule {
    /// Path relative to the repo root, with forward slashes.
    path: String,
    /// Name from .gitmodules (usually the same as the path).
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    /// Commit the parent repo records for it (in the index).
    sha: String,
    /// Commit actually checked out in the submodule folder.
    #[serde(skip_serializing_if = "Option::is_none")]
    head_sha: Option<String>,
    /// "clean" | "uninitialized" | "moved" (a different commit is checked
    /// out than the parent records) | "dirty" (uncommitted changes inside)
    /// | "conflict" (merge conflict on the submodule pointer)
    state: &'static str,
}

fn track_number(track: &str, word: &str) -> u32 {
    track
        .split(',')
        .map(str::trim)
        .find_map(|part| part.strip_prefix(word).map(|n| n.trim().parse().unwrap_or(0)))
        .unwrap_or(0)
}

pub(crate) fn non_empty(s: &str) -> Option<String> {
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
    let changed: std::collections::HashSet<&str> =
        status_out.split('\0').filter(|r| r.len() > 3).map(|r| &r[3..]).collect();
    let submodules = list_submodules(root, &changed);
    let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(RepoInfo { root: root.display().to_string(), name, head, refs, remotes, changes, submodules })
}

/// Gitlinks (mode 160000) in the index: path -> (recorded sha, in conflict).
fn gitlinks(root: &Path) -> Vec<(String, String, bool)> {
    let out = run_ok(root, &["ls-files", "--stage", "-z"]);
    let mut list: Vec<(String, String, bool)> = Vec::new();
    for rec in out.split('\0') {
        // "<mode> <sha> <stage>\t<path>"
        let Some((meta, path)) = rec.split_once('\t') else { continue };
        let mut f = meta.split(' ');
        let (Some(mode), Some(sha), Some(stage)) = (f.next(), f.next(), f.next()) else { continue };
        if mode != "160000" {
            continue;
        }
        let conflict = stage != "0";
        match list.iter_mut().find(|(p, _, _)| p == path) {
            // During a conflict there are several stages; keep "ours" (2).
            Some(e) => {
                e.2 = true;
                if stage == "2" {
                    e.1 = sha.to_string();
                }
            }
            None => list.push((path.to_string(), sha.to_string(), conflict)),
        }
    }
    list
}

/// Submodules of this repo (not nested ones; open a submodule to see its own).
fn list_submodules(root: &Path, changed: &std::collections::HashSet<&str>) -> Vec<Submodule> {
    let links = gitlinks(root);
    if links.is_empty() {
        return Vec::new();
    }
    // name / url / branch from .gitmodules, keyed by path
    let cfg = run_ok(root, &["config", "-z", "-f", ".gitmodules", "--get-regexp", r"^submodule\..*\.(path|url|branch)$"]);
    let mut by_name: Vec<(String, [Option<String>; 3])> = Vec::new();
    for rec in cfg.split('\0') {
        let Some((key, value)) = rec.split_once('\n') else { continue };
        let Some(rest) = key.strip_prefix("submodule.") else { continue };
        let Some((name, field)) = rest.rsplit_once('.') else { continue };
        let i = match field {
            "path" => 0,
            "url" => 1,
            "branch" => 2,
            _ => continue,
        };
        match by_name.iter_mut().find(|(n, _)| n == name) {
            Some(e) => e.1[i] = Some(value.to_string()),
            None => {
                let mut v = [None, None, None];
                v[i] = Some(value.to_string());
                by_name.push((name.to_string(), v));
            }
        }
    }

    // What each submodule has checked out: one git call per initialized
    // submodule, run side by side.
    let heads: Vec<Option<String>> = std::thread::scope(|s| {
        let jobs: Vec<_> = links
            .iter()
            .map(|(path, _, _)| {
                let dir = root.join(native_path(path));
                s.spawn(move || {
                    // An uninitialized submodule is an empty folder; running git
                    // there would answer for the parent repo, so check first.
                    if !dir.join(".git").exists() {
                        return None;
                    }
                    non_empty(&run_ok(&dir, &["rev-parse", "-q", "--verify", "HEAD"]))
                })
            })
            .collect();
        jobs.into_iter().map(|j| j.join().unwrap_or(None)).collect()
    });

    links
        .into_iter()
        .zip(heads)
        .map(|((path, sha, conflict), head_sha)| {
            let entry = by_name.iter().find(|(_, v)| v[0].as_deref() == Some(path.as_str()));
            let state = if conflict {
                "conflict"
            } else if head_sha.is_none() {
                "uninitialized"
            } else if head_sha.as_deref() != Some(sha.as_str()) {
                "moved"
            } else if changed.contains(path.as_str()) {
                "dirty"
            } else {
                "clean"
            };
            Submodule {
                name: entry.map(|(n, _)| n.clone()).unwrap_or_else(|| path.clone()),
                url: entry.and_then(|(_, v)| v[1].clone()),
                branch: entry.and_then(|(_, v)| v[2].clone()),
                path,
                sha,
                head_sha,
                state,
            }
        })
        .collect()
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
    Ok(parse_log(&out))
}

/// Parse `log -z --format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s`.
fn parse_log(out: &str) -> Vec<Commit> {
    out.split('\0')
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
        .collect()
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

/// Two branches or commits side by side: the commits `head` has that `base`
/// doesn't, how far apart they are, and the file changes.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    base: String,
    head: String,
    merge_base: Option<String>,
    ahead: u64,
    behind: u64,
    commits: Vec<Commit>,
    diff: String,
    truncated: bool,
}

/// Commits listed at most; `ahead` still has the real count.
const COMPARE_COMMITS: u32 = 1000;
/// A diff bigger than this is cut at a file boundary.
const COMPARE_DIFF_BYTES: usize = 24 * 1024 * 1024;

fn resolve_commit(root: &Path, rev: &str) -> Result<String> {
    let rev = assert_sha(rev).or_else(|_| assert_ref_name(rev)).map_err(|_| ApiError::bad(format!("Invalid branch or commit: {rev}")))?;
    let sha = run_ok(root, &["rev-parse", "-q", "--verify", &format!("{rev}^{{commit}}")]);
    let sha = sha.trim();
    if sha.is_empty() {
        return Err(ApiError::bad(format!("No branch, tag or commit called {rev}")));
    }
    Ok(sha.to_string())
}

/// `direct`: diff the two tips against each other (`base..head`). Otherwise
/// diff from where they split (`base...head`), i.e. what `head` changed,
/// the way a pull request shows it.
pub fn compare(root: &Path, base: &str, head: &str, direct: bool) -> Result<Comparison> {
    let b = resolve_commit(root, base)?;
    let h = resolve_commit(root, head)?;
    let merge_base = non_empty(&run_ok(root, &["merge-base", &b, &h]));
    let counts = run_ok(root, &["rev-list", "--left-right", "--count", &format!("{b}...{h}")]);
    let mut it = counts.split_whitespace().map(|n| n.parse::<u64>().unwrap_or(0));
    let (behind, ahead) = (it.next().unwrap_or(0), it.next().unwrap_or(0));
    let commits = parse_log(&run_ok(root, &[
        "log",
        &format!("-n{COMPARE_COMMITS}"),
        "-z",
        "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s",
        &format!("{b}..{h}"),
    ]));
    let from = if direct { b.clone() } else { merge_base.clone().unwrap_or_else(|| b.clone()) };
    let mut diff = if from == h { String::new() } else { run(root, &["diff", "-M", "--no-ext-diff", &from, &h])? };
    if !(diff.starts_with("diff --git") || diff.contains("\ndiff --git")) {
        diff.clear();
    }
    let mut truncated = false;
    if diff.len() > COMPARE_DIFF_BYTES {
        let mut cut = COMPARE_DIFF_BYTES;
        while !diff.is_char_boundary(cut) {
            cut -= 1;
        }
        let cut = diff[..cut].rfind("\ndiff --git").map(|i| i + 1).unwrap_or(cut);
        diff.truncate(cut);
        truncated = true;
    }
    Ok(Comparison { base: b, head: h, merge_base, ahead, behind, commits, diff, truncated })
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

/// Sign-ins GitJar can offer for one https remote: ready `Authorization`
/// header values from the matching connections, best first.
#[derive(Deserialize, Default)]
pub struct RemoteAuth {
    pub url: String,
    #[serde(default)]
    pub auths: Vec<String>,
}

/// What a network command printed, and which offered sign-in it used
/// (`None`: the computer's own git login or SSH keys).
#[derive(Serialize)]
pub struct RemoteOutput {
    pub output: String,
    pub used: Option<usize>,
}

/// The server turned the credentials down (or hid the repo from them).
fn is_auth_error(msg: &str) -> bool {
    let m = msg.to_lowercase();
    [
        "authentication failed",
        "could not read username",
        "could not read password",
        "terminal prompts disabled",
        "repository not found",
        "permission to ",
        "write access to repository not granted",
        "access denied",
        "not authorized",
        "unauthorized",
        "forbidden",
        "the requested url returned error: 401",
        "the requested url returned error: 403",
        "the requested url returned error: 404",
    ]
    .iter()
    .any(|p| m.contains(p))
}

/// Settings that send `auth` to `url` (and only there) for one git command.
/// Git matches `http.<url>.*` against the start of the request URL, so the
/// header never goes to another repo or server.
fn auth_env(cmd: &mut Command, pairs: &[(&str, &str)]) {
    cmd.env("GIT_CONFIG_COUNT", pairs.len().to_string());
    for (i, (url, auth)) in pairs.iter().enumerate() {
        cmd.env(format!("GIT_CONFIG_KEY_{i}"), format!("http.{url}.extraHeader"))
            .env(format!("GIT_CONFIG_VALUE_{i}"), format!("Authorization: {auth}"));
    }
}

fn run_cmd(mut cmd: Command) -> Result<String> {
    let out = cmd.output().map_err(|e| ApiError::server(format!("Could not run git: {e}")))?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let err = if err.is_empty() { stdout.trim().to_string() } else { err };
        return Err(ApiError::bad(if err.is_empty() { "git failed".into() } else { err }));
    }
    if stdout.trim().is_empty() {
        return Ok(String::from_utf8_lossy(&out.stderr).into_owned());
    }
    Ok(stdout)
}

/// Like `run_cmd`, but reports progress to `op` while git runs: git's
/// `--progress` lines, Git LFS transfers and hooks (see `progress.rs`).
/// Progress lines are kept out of the returned text and error message.
fn run_live(mut cmd: Command, op: &progress::Op) -> Result<String> {
    use std::io::{BufRead, BufReader, Read};
    use std::process::Stdio;
    use std::sync::atomic::{AtomicBool, Ordering};

    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let tag = format!("{}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::SeqCst));
    let tmp = std::env::temp_dir();
    let lfs_file = tmp.join(format!("gitjar-lfs-{tag}.txt"));
    let trace_file = tmp.join(format!("gitjar-trace-{tag}.json"));
    cmd.env("GIT_LFS_PROGRESS", &lfs_file);
    // git-lfs only prints "Uploading LFS objects: 40% (2/5), 12 MB | 3 MB/s"
    // to a terminal unless asked; this file is buffered, those lines aren't.
    cmd.env("GIT_LFS_FORCE_PROGRESS", "1");
    // Leave someone's own trace2 setup alone.
    let tracing = std::env::var_os("GIT_TRACE2_EVENT").is_none();
    if tracing {
        cmd.env("GIT_TRACE2_EVENT", &trace_file);
    }
    #[cfg(unix)]
    {
        // Its own process group, so Cancel stops git's helpers and hooks too.
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| ApiError::server(format!("Could not run git: {e}")))?;
    op.set_pid(Some(child.id()));

    let stdout = child.stdout.take().expect("piped stdout");

    // Follow the LFS and trace2 files while git appends to them.
    let stop = AtomicBool::new(false);
    let files = [(lfs_file.clone(), false), (trace_file.clone(), true)];
    let (err_lines, status, stdout) = std::thread::scope(|scope| {
        // stdout too: pull says "Updating a..b" / "Fast-forward" there, and
        // git-lfs's pre-push hook its "Uploading LFS objects: 40%" lines.
        let out_thread = scope.spawn(move || {
            let mut text = String::new();
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            let take = |line: &mut Vec<u8>, text: &mut String| {
                let s = String::from_utf8_lossy(line).into_owned();
                if !op.feed_line(&s) {
                    text.push_str(s.trim_end());
                    text.push('\n');
                }
                line.clear();
            };
            loop {
                let buf = match reader.fill_buf() {
                    Ok(b) if b.is_empty() => break,
                    Ok(b) => b,
                    Err(_) => break,
                };
                let n = buf.len();
                for &b in buf {
                    if b == b'\r' || b == b'\n' {
                        if !line.is_empty() {
                            take(&mut line, &mut text);
                        }
                    } else {
                        line.push(b);
                    }
                }
                reader.consume(n);
            }
            if !line.is_empty() {
                take(&mut line, &mut text);
            }
            text
        });
        let tail = scope.spawn(|| {
            let mut pos = [0u64, 0u64];
            let mut rest = [String::new(), String::new()];
            loop {
                let last = stop.load(Ordering::SeqCst);
                for (i, (path, trace)) in files.iter().enumerate() {
                    if *trace && !tracing {
                        continue;
                    }
                    let Ok(mut f) = std::fs::File::open(path) else { continue };
                    use std::io::Seek;
                    if f.seek(std::io::SeekFrom::Start(pos[i])).is_err() {
                        continue;
                    }
                    let mut buf = Vec::new();
                    let Ok(n) = f.read_to_end(&mut buf) else { continue };
                    pos[i] += n as u64;
                    rest[i].push_str(&String::from_utf8_lossy(&buf));
                    while let Some(nl) = rest[i].find('\n') {
                        let line: String = rest[i].drain(..=nl).collect();
                        if *trace { op.feed_trace(&line) } else { op.feed_lfs(&line) }
                    }
                }
                if last {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(120));
            }
        });

        // stderr: progress updates end in \r, everything else in \n.
        let mut err_lines: Vec<String> = Vec::new();
        let mut reader = BufReader::new(child.stderr.take().expect("piped stderr"));
        let mut line = Vec::new();
        loop {
            let buf = match reader.fill_buf() {
                Ok(b) if b.is_empty() => break,
                Ok(b) => b,
                Err(_) => break,
            };
            let n = buf.len();
            for &b in buf {
                if b == b'\r' || b == b'\n' {
                    if !line.is_empty() {
                        let text = String::from_utf8_lossy(&line).into_owned();
                        if !op.feed_line(&text) {
                            err_lines.push(text);
                        }
                        line.clear();
                    }
                } else {
                    line.push(b);
                }
            }
            reader.consume(n);
        }
        if !line.is_empty() {
            let text = String::from_utf8_lossy(&line).into_owned();
            if !op.feed_line(&text) {
                err_lines.push(text);
            }
        }
        let status = child.wait();
        op.set_pid(None);
        stop.store(true, Ordering::SeqCst);
        let _ = tail.join();
        (err_lines, status, out_thread.join().unwrap_or_default())
    });
    let _ = std::fs::remove_file(&lfs_file);
    let _ = std::fs::remove_file(&trace_file);

    if op.cancelled() {
        return Err(ApiError::bad(CANCELLED));
    }
    let status = status.map_err(|e| ApiError::server(format!("Could not run git: {e}")))?;
    let stderr = err_lines.join("\n");
    if !status.success() {
        let err = stderr.trim().to_string();
        let err = if err.is_empty() { stdout.trim().to_string() } else { err };
        return Err(ApiError::bad(if err.is_empty() { "git failed".into() } else { err }));
    }
    if stdout.trim().is_empty() {
        return Ok(stderr);
    }
    Ok(stdout)
}

/// The error text for a command stopped with Cancel.
pub const CANCELLED: &str = "Cancelled";

/// `args` with `--progress` after the subcommand, when someone is watching.
fn progress_args<'a>(args: &[&'a str], live: bool) -> Vec<&'a str> {
    let mut v = args.to_vec();
    if live && !v.is_empty() && !v.contains(&"--quiet") {
        v.insert(1, "--progress");
    }
    v
}

/// Run a command that talks to remotes (fetch, pull, push). It goes out with
/// the connections' sign-ins first; when the server refuses one (a read-only
/// token on push, an account that can't see the repo) the next is tried, and
/// last of all the computer's own git login (credential manager, SSH keys).
/// Nothing is written to the repo's config.
///
/// Only one of these runs per repo at a time: a Pull clicked while the
/// background fetch runs waits for it instead of failing on git's lock files.
/// The background fetch (`quiet`) never waits: when something else is
/// running it is skipped.
pub fn run_remote(root: &Path, args: &[&str], remotes: &[RemoteAuth], quiet: bool) -> Result<RemoteOutput> {
    use std::sync::TryLockError;
    let lock = repo_lock(root);
    let _guard = match lock.try_lock() {
        Ok(g) => g,
        Err(TryLockError::Poisoned(e)) => e.into_inner(),
        Err(TryLockError::WouldBlock) if quiet => return Ok(RemoteOutput { output: String::new(), used: None }),
        Err(TryLockError::WouldBlock) => {
            if let Some(op) = progress::current() {
                op.log("Waiting for the background fetch to finish…".into());
            }
            lock.lock().unwrap_or_else(|e| e.into_inner())
        }
    };
    // Another program (an editor's auto-fetch, a second git window) can hold
    // the same locks for a moment: wait and try again a couple of times.
    let mut tries = 0;
    loop {
        match run_remote_once(root, args, remotes, quiet) {
            Err(e) if is_lock_error(&e.message) && !quiet && tries < 2 => {
                tries += 1;
                if let Some(op) = progress::current() {
                    op.log("Another git program is busy in this repository; trying again…".into());
                }
                std::thread::sleep(std::time::Duration::from_secs(3));
            }
            Err(e) if is_lock_error(&e.message) => return Err(ApiError::bad(lock_advice(&e.message))),
            r => return r,
        }
    }
}

/// One mutex per repository folder, for `run_remote`.
fn repo_lock(root: &Path) -> std::sync::Arc<std::sync::Mutex<()>> {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, OnceLock};
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let key = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let mut map = LOCKS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    map.entry(key).or_default().clone()
}

/// git couldn't take one of its lock files: another git process has it, or
/// one that was killed left it behind.
fn is_lock_error(msg: &str) -> bool {
    msg.contains(".lock': File exists") || msg.contains("Another git process seems to be running") || msg.contains("cannot lock ref")
}

fn lock_advice(msg: &str) -> String {
    format!(
        "{}\n\nAnother git process is working in this repository: another git tool, or an earlier pull or fetch that is \
         still running (also one GitJar started before it was closed). Let it finish or stop it. If no git is running \
         at all, the .lock file named above was left behind and can be deleted.",
        msg.trim()
    )
}

fn run_remote_once(root: &Path, args: &[&str], remotes: &[RemoteAuth], quiet: bool) -> Result<RemoteOutput> {
    let remotes: Vec<(String, &[String])> = remotes
        .iter()
        .filter(|r| https_origin(r.url.trim()).is_some() && !r.url.chars().any(|c| c.is_control() || c.is_whitespace()))
        .map(|r| (r.url.trim().trim_end_matches('/').to_string(), r.auths.as_slice()))
        .collect();
    if remotes.iter().any(|(_, a)| a.iter().any(|h| h.chars().any(|c| c.is_control()))) {
        return Err(ApiError::bad("Bad credentials"));
    }
    let op = progress::current();
    let args = &progress_args(args, op.is_some())[..];
    let exec = |cmd: Command| match &op {
        Some(op) => run_live(cmd, op),
        None => run_cmd(cmd),
    };
    let tries = remotes.iter().map(|(_, a)| a.len()).max().unwrap_or(0).min(4);
    let mut first_err: Option<ApiError> = None;
    for i in 0..tries {
        let pairs: Vec<(&str, &str)> =
            remotes.iter().filter_map(|(u, a)| a.get(i).map(|h| (u.as_str(), h.as_str()))).collect();
        let mut cmd = git(root, args);
        auth_env(&mut cmd, &pairs);
        if quiet {
            no_prompts(root, &mut cmd);
        }
        match exec(cmd) {
            Ok(output) => return Ok(RemoteOutput { output, used: Some(i) }),
            Err(e) if is_auth_error(&e.message) => {
                if let Some(op) = &op {
                    op.log(format!("The server turned down sign-in {}; trying the next one…", i + 1));
                }
                first_err.get_or_insert(e);
            }
            Err(e) => return Err(e),
        }
    }
    if tries > 0 {
        if let Some(op) = &op {
            op.log("Trying this computer's own git login…".into());
        }
    }
    let mut cmd = git(root, args);
    if quiet {
        no_prompts(root, &mut cmd);
    }
    match exec(cmd) {
        Ok(output) => Ok(RemoteOutput { output, used: None }),
        // Both failed on credentials: the connection's answer says more
        // ("Permission to a/b denied to you") than a missing git login.
        Err(e) if is_auth_error(&e.message) => Err(first_err.unwrap_or(e)),
        Err(e) => Err(e),
    }
}

/// Whether one kind of access (read or write) works, and with what.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessResult {
    ok: bool,
    /// Index of the offered sign-in that worked; None: the computer's own login.
    used: Option<usize>,
    /// What the server said to the offered sign-ins (first failure).
    offered_error: Option<String>,
    /// What it said to the computer's own login.
    own_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAccess {
    name: String,
    url: String,
    read: AccessResult,
    write: AccessResult,
}

/// Tries `args` with each offered sign-in for `url`, then with none. Unlike
/// `run_remote` it always tries everything, so the answer says what each
/// login can do.
/// A background check must never pop up a login window (Git Credential
/// Manager) or wait on an SSH passphrase prompt: it just reports what fails.
fn no_prompts(root: &Path, cmd: &mut Command) {
    cmd.env("GCM_INTERACTIVE", "never").env("SSH_ASKPASS_REQUIRE", "never");
    // Leave a custom ssh setup (core.sshCommand, GIT_SSH_COMMAND) alone.
    if std::env::var_os("GIT_SSH_COMMAND").is_none() && run_ok(root, &["config", "core.sshCommand"]).trim().is_empty() {
        cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes -o ConnectTimeout=10");
    }
}

fn probe(root: &Path, args: &[&str], url: &str, auths: &[String], quiet: bool) -> AccessResult {
    let mut offered_error = None;
    for (i, auth) in auths.iter().take(4).enumerate() {
        if https_origin(url).is_none() || auth.chars().any(|c| c.is_control()) {
            break;
        }
        let mut cmd = git(root, args);
        auth_env(&mut cmd, &[(url, auth)]);
        if quiet {
            no_prompts(root, &mut cmd);
        }
        match run_cmd(cmd) {
            Ok(_) => return AccessResult { ok: true, used: Some(i), offered_error, own_error: None },
            Err(e) => {
                offered_error.get_or_insert(e.message);
            }
        }
    }
    let mut cmd = git(root, args);
    if quiet {
        no_prompts(root, &mut cmd);
    }
    match run_cmd(cmd) {
        Ok(_) => AccessResult { ok: true, used: None, offered_error, own_error: None },
        Err(e) => AccessResult { ok: false, used: None, offered_error, own_error: Some(e.message) },
    }
}

/// Can GitJar read from and push to each remote? Read is `git ls-remote`;
/// write is a dry-run push of HEAD to a branch name nobody uses, which makes
/// the server check push rights without anything being sent.
/// `quiet`: a background check, so no login windows or prompts.
pub fn remote_access(root: &Path, offered: &[RemoteAuth], quiet: bool) -> Result<Vec<RemoteAccess>> {
    let names = run(root, &["remote"])?;
    let mut out = vec![];
    for name in names.lines().map(str::trim).filter(|n| !n.is_empty()) {
        let url = run_ok(root, &["remote", "get-url", name]).trim().trim_end_matches('/').to_string();
        let auths: &[String] = offered
            .iter()
            .find(|r| r.url.trim().trim_end_matches('/') == url)
            .map(|r| r.auths.as_slice())
            .unwrap_or(&[]);
        let read = probe(root, &["ls-remote", "--heads", name], &url, auths, quiet);
        let push_url = run_ok(root, &["remote", "get-url", "--push", name]).trim().trim_end_matches('/').to_string();
        let write = probe(
            root,
            &["push", "--dry-run", "--porcelain", name, "HEAD:refs/heads/gitjar-access-check"],
            if push_url.is_empty() { &url } else { &push_url },
            if push_url.is_empty() || push_url == url { auths } else { &[] },
            quiet,
        );
        out.push(RemoteAccess { name: name.to_string(), url, read, write });
    }
    Ok(out)
}

/// An address a remote may point at: https/http, SSH, git://, file:// or a
/// folder path. Rejects options and `<transport>::` helpers (ext::…).
fn remote_url_ok(url: &str) -> bool {
    if url.is_empty() || url.starts_with('-') || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    if let Some((transport, _)) = url.split_once("::") {
        if !transport.contains('/') && !transport.contains('[') {
            return false;
        }
    }
    let lower = url.to_ascii_lowercase();
    is_ssh_url(url)
        || https_origin(url).is_some()
        || ["http://", "git://", "file://"].iter().any(|p| lower.starts_with(p) && lower.len() > p.len())
        // folder paths: /srv/repo.git, ../repo, C:\repo, C:/repo, \\server\share
        || url.starts_with('/')
        || url.starts_with('.')
        || url.starts_with("\\\\")
        || (url.len() > 2 && url.as_bytes()[0].is_ascii_alphabetic() && url.as_bytes()[1] == b':' && matches!(url.as_bytes()[2], b'\\' | b'/'))
}

/// A remote's name: what git accepts, minus slashes (they'd be confused with
/// the branch part of "origin/main").
fn assert_remote_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.contains('/') || name.ends_with('.') || name.ends_with(".lock") || assert_ref_name(name).is_err() {
        return Err(ApiError::bad("That isn't a valid remote name"));
    }
    Ok(name)
}

fn remote_names(root: &Path) -> Result<Vec<String>> {
    Ok(run(root, &["remote"])?.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
}

fn assert_remote_exists(root: &Path, name: &str) -> Result<()> {
    if remote_names(root)?.iter().any(|n| n == name) {
        Ok(())
    } else {
        Err(ApiError::bad(format!("No remote called {name}")))
    }
}

/// Point a remote at another address (switching between HTTPS and SSH, or a
/// moved repository).
pub fn remote_set_url(root: &Path, name: &str, url: &str) -> Result<String> {
    let url = url.trim();
    if !remote_url_ok(url) {
        return Err(ApiError::bad("That doesn't look like a repository address (https://…, git@host:path or a folder)"));
    }
    let name = assert_ref_name(name)?;
    assert_remote_exists(root, name)?;
    run(root, &["remote", "set-url", "--", name, url])
}

/// `git remote add`.
pub fn remote_add(root: &Path, name: &str, url: &str) -> Result<String> {
    let url = url.trim();
    let name = assert_remote_name(name)?;
    if !remote_url_ok(url) {
        return Err(ApiError::bad("That doesn't look like a repository address (https://…, git@host:path or a folder)"));
    }
    if remote_names(root)?.iter().any(|n| n == name) {
        return Err(ApiError::bad(format!("There's already a remote called {name}")));
    }
    run(root, &["remote", "add", "--", name, url])
}

/// `git remote remove`: drops the remote, its remote-tracking branches and
/// the upstream setting of local branches that tracked it. Nothing on the
/// server changes.
pub fn remote_remove(root: &Path, name: &str) -> Result<String> {
    let name = assert_ref_name(name)?;
    assert_remote_exists(root, name)?;
    run(root, &["remote", "remove", "--", name])
}

/// `git remote rename`: moves its remote-tracking branches and the upstream
/// setting of local branches along with it.
pub fn remote_rename(root: &Path, from: &str, to: &str) -> Result<String> {
    let from = assert_ref_name(from)?;
    let to = assert_remote_name(to)?;
    assert_remote_exists(root, from)?;
    if from == to {
        return Ok(String::new());
    }
    if remote_names(root)?.iter().any(|n| n == to) {
        return Err(ApiError::bad(format!("There's already a remote called {to}")));
    }
    run(root, &["remote", "rename", "--", from, to])
}

pub fn fetch_all(root: &Path, remotes: &[RemoteAuth]) -> Result<RemoteOutput> {
    run_remote(root, &["fetch", "--all", "--prune"], remotes, false)
}
/// A background fetch: never shows a login window or prompt.
pub fn fetch_quiet(root: &Path, remotes: &[RemoteAuth]) -> Result<RemoteOutput> {
    run_remote(root, &["fetch", "--all", "--prune", "--quiet"], remotes, true)
}
/// `mode`: "" fast-forwards only (fails when the branch and its upstream
/// have diverged); "merge" merges the upstream in; "rebase" replays the local
/// commits on top of it. Both of those stash uncommitted changes first and
/// put them back after. A conflict stops git half-way, like a merge or rebase
/// from the menu: the repo is left in that state to resolve or abort.
pub fn pull(root: &Path, mode: &str, remotes: &[RemoteAuth]) -> Result<RemoteOutput> {
    let args: &[&str] = match mode {
        "" | "ff" => &["pull", "--ff-only"],
        "merge" => &["pull", "--no-rebase", "--no-edit", "--autostash"],
        "rebase" => &["pull", "--rebase", "--autostash"],
        _ => return Err(ApiError::bad("Unknown pull mode")),
    };
    run_remote(root, args, remotes, false)
}
pub fn push(root: &Path, remotes: &[RemoteAuth]) -> Result<RemoteOutput> {
    run_remote(root, &["push"], remotes, false)
}
/// The checked-out branch's upstream: (branch, remote, ref on the remote).
fn head_upstream(root: &Path) -> Result<(String, String, String)> {
    let branch = run_ok(root, &["symbolic-ref", "--quiet", "--short", "HEAD"]).trim().to_string();
    if branch.is_empty() {
        return Err(ApiError::bad("No branch is checked out."));
    }
    let remote = run_ok(root, &["config", "--get", &format!("branch.{branch}.remote")]).trim().to_string();
    let merge = run_ok(root, &["config", "--get", &format!("branch.{branch}.merge")]).trim().to_string();
    if remote.is_empty() || remote == "." || merge.is_empty() {
        return Err(ApiError::bad(format!("{branch} isn't tracking a branch on a remote yet. Push it normally first.")));
    }
    let remote = assert_remote_name(&remote)?.to_string();
    if !merge.starts_with("refs/heads/") || assert_ref_name(&merge).is_err() {
        return Err(ApiError::bad(format!("{branch} tracks {merge}, which GitJar can't force push to")));
    }
    Ok((branch, remote, merge))
}

/// Force push the checked-out branch to its upstream, replacing what's there,
/// but only if the server's branch is still at `expect` (the commit the person
/// saw when they chose to force push). Without `expect`, git's own
/// remote-tracking ref is the lease. Someone else's newer commits are never
/// overwritten: git refuses with "stale info" instead.
pub fn push_force(root: &Path, expect: &str, remotes: &[RemoteAuth]) -> Result<RemoteOutput> {
    let (branch, remote, merge) = head_upstream(root)?;
    let lease = if expect.is_empty() {
        format!("--force-with-lease={merge}")
    } else {
        if expect.len() < 7 || expect.len() > 64 || !expect.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(ApiError::bad("Invalid commit id"));
        }
        format!("--force-with-lease={merge}:{expect}")
    };
    // No "+" on the refspec: that would force without the lease.
    let spec = format!("refs/heads/{branch}:{merge}");
    match run_remote(root, &["push", &lease, &remote, &spec], remotes, false) {
        Err(e) if e.message.contains("stale info") => Err(ApiError::bad(format!(
            "{}\n\nThe branch on {remote} changed since GitJar last looked, so nothing was replaced. Fetch, check the new commits, then decide again.",
            e.message.trim()
        ))),
        r => r,
    }
}

fn tag_remote_args(root: &Path, remote: &str, name: &str) -> Result<(String, String)> {
    let remote = assert_remote_name(remote)?;
    assert_remote_exists(root, remote)?;
    let name = assert_ref_name(name).map_err(|_| ApiError::bad("Invalid tag name"))?;
    Ok((remote.to_string(), format!("refs/tags/{name}")))
}

/// Push one tag (`name`), or every local tag when `name` is empty.
pub fn push_tag(root: &Path, remote: &str, name: &str, remotes: &[RemoteAuth]) -> Result<RemoteOutput> {
    if name.is_empty() {
        let remote = assert_remote_name(remote)?;
        assert_remote_exists(root, remote)?;
        return run_remote(root, &["push", remote, "--tags"], remotes, false);
    }
    let (remote, tag) = tag_remote_args(root, remote, name)?;
    if run_ok(root, &["rev-parse", "--verify", "--quiet", &tag]).trim().is_empty() {
        return Err(ApiError::bad(format!("There's no tag {name} here")));
    }
    let spec = format!("{tag}:{tag}");
    run_remote(root, &["push", &remote, &spec], remotes, false)
}

/// Delete a tag on a remote. Already gone there counts as done.
pub fn delete_remote_tag(root: &Path, remote: &str, name: &str, remotes: &[RemoteAuth]) -> Result<RemoteOutput> {
    let (remote, tag) = tag_remote_args(root, remote, name)?;
    match run_remote(root, &["push", &remote, "--delete", &tag], remotes, false) {
        Err(e) if e.message.contains("remote ref does not exist") => {
            Ok(RemoteOutput { output: format!("{name} was already gone from {remote}"), used: None })
        }
        r => r,
    }
}

/// Publish one local branch to a remote and track it (`git push -u`), e.g.
/// before opening a pull request for it.
pub fn push_branch(root: &Path, remote: &str, branch: &str, remotes: &[RemoteAuth]) -> Result<RemoteOutput> {
    let remote = assert_ref_name(remote)?;
    let branch = assert_ref_name(branch)?;
    let spec = format!("refs/heads/{branch}:refs/heads/{branch}");
    run_remote(root, &["push", "-u", remote, &spec], remotes, false)
}

/// Delete a branch on a remote (`git push <remote> --delete`), signed like
/// push. If the server no longer has it, the stale remote-tracking ref is
/// pruned instead, so the branch list stops showing it.
pub fn delete_remote_branch(root: &Path, remote: &str, branch: &str, remotes: &[RemoteAuth]) -> Result<RemoteOutput> {
    let remote = assert_ref_name(remote)?;
    let branch = assert_ref_name(branch)?;
    if remote.contains('/') {
        return Err(ApiError::bad("Invalid remote name"));
    }
    let names = run(root, &["remote"])?;
    if !names.lines().any(|n| n.trim() == remote) {
        return Err(ApiError::bad(format!("No remote called {remote}")));
    }
    let target = format!("refs/heads/{branch}");
    match run_remote(root, &["push", remote, "--delete", &target], remotes, false) {
        Ok(r) => Ok(r),
        Err(e) if e.message.contains("remote ref does not exist") => {
            let tracking = format!("{remote}/{branch}");
            run(root, &["branch", "-d", "-r", &tracking])?;
            Ok(RemoteOutput { output: format!("{branch} was already gone from {remote}; removed the stale {tracking}"), used: None })
        }
        Err(e) => Err(e),
    }
}

/// What publishing a local repo did: git's output, which offered sign-in it
/// used, and the remote it pushed to.
#[derive(Serialize)]
pub struct Published {
    pub output: String,
    pub used: Option<usize>,
    pub remote: String,
}

/// Publish a local repo to a repository just created on a server: add it as
/// `remote` (unless a remote with that URL is already there) and push the
/// current branch to it, setting it as the branch's upstream.
pub fn publish(root: &Path, url: &str, remote: &str, remotes: &[RemoteAuth]) -> Result<Published> {
    let url = url.trim();
    if !(is_ssh_url(url) || https_origin(url).is_some()) || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(ApiError::bad("Only https:// and SSH addresses can be published to"));
    }
    if run_ok(root, &["rev-parse", "--verify", "--quiet", "HEAD"]).trim().is_empty() {
        return Err(ApiError::bad("This repository has no commits yet. Commit something first, then publish it."));
    }
    if run_ok(root, &["symbolic-ref", "--quiet", "HEAD"]).trim().is_empty() {
        return Err(ApiError::bad("No branch is checked out. Check out a branch first, then publish it."));
    }
    let existing: Vec<(String, String)> = run_ok(root, &["remote", "-v"])
        .lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace();
            Some((it.next()?.to_string(), it.next()?.to_string()))
        })
        .collect();
    let name = match existing.iter().find(|(_, u)| same_remote(u, url)) {
        Some((n, _)) => n.clone(),
        None => {
            let name = assert_ref_name(remote.trim())?.to_string();
            if existing.iter().any(|(n, _)| *n == name) {
                return Err(ApiError::bad(format!(
                    "This repository already has a remote called \"{name}\". Pick another name for the new one."
                )));
            }
            run(root, &["remote", "add", "--", &name, url])?;
            name
        }
    };
    let out = run_remote(root, &["push", "-u", &name, "HEAD"], remotes, false)?;
    Ok(Published { output: out.output, used: out.used, remote: name })
}

/// `git submodule update --init --recursive`: check out the commits the
/// repo records, cloning submodules that aren't there yet.
pub fn update_submodules(root: &Path) -> Result<String> {
    let out = run(root, &["submodule", "update", "--init", "--recursive"])?;
    Ok(if out.trim().is_empty() { "Submodules are up to date".into() } else { out })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleLog {
    /// Commits in `to` but not `from` (what the change brings in).
    added: Vec<Commit>,
    /// Commits in `from` but not `to` (when the pointer moved backwards).
    removed: Vec<Commit>,
    /// The submodule isn't checked out, or doesn't have these commits.
    #[serde(skip_serializing_if = "Option::is_none")]
    missing: Option<String>,
}

/// Commits between two submodule pointers, read from the submodule's checkout.
pub fn submodule_log(root: &Path, sub: &str, from: &str, to: &str) -> Result<SubmoduleLog> {
    // Only paths that really are submodules (also keeps `sub` inside the repo).
    // Gitlinks from HEAD count too, so a submodule that was removed is still
    // known while it is on disk.
    let known = gitlinks(root).iter().any(|(p, _, _)| p == sub)
        || run_ok(root, &["ls-tree", "-z", "HEAD", "--", sub]).starts_with("160000 ");
    if !known {
        return Err(ApiError::bad("Not a submodule of this repository"));
    }
    let from = if from.is_empty() { None } else { Some(assert_sha(from)?) };
    let to = if to.is_empty() { None } else { Some(assert_sha(to)?) };
    let dir = root.join(native_path(sub));
    let empty = |why: &str| SubmoduleLog { added: vec![], removed: vec![], missing: Some(why.into()) };
    if !dir.join(".git").exists() {
        return Ok(empty("The submodule isn't checked out, so its commits can't be shown."));
    }
    for sha in [from, to].into_iter().flatten() {
        let has = git(&dir, &["cat-file", "-e", &format!("{sha}^{{commit}}")]).output().map(|o| o.status.success()).unwrap_or(false);
        if !has {
            return Ok(empty("The submodule doesn't have these commits yet. Fetch inside it, or update submodules."));
        }
    }
    let log = |range: &[&str]| -> Vec<Commit> {
        let mut args = vec!["log", "-n200", "-z", "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s"];
        args.extend_from_slice(range);
        parse_log(&run_ok(&dir, &args))
    };
    Ok(match (from, to) {
        (Some(f), Some(t)) => SubmoduleLog {
            added: log(&[&format!("{f}..{t}")]),
            removed: log(&[&format!("{t}..{f}")]),
            missing: None,
        },
        // Submodule added: show its history up to the new pointer.
        (None, Some(t)) => SubmoduleLog { added: log(&[t]), removed: vec![], missing: None },
        // Submodule removed.
        (Some(f), None) => SubmoduleLog { added: vec![], removed: log(&[f]), missing: None },
        (None, None) => SubmoduleLog { added: vec![], removed: vec![], missing: None },
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cloned {
    path: String,
    /// The folder was already a clone of this repo; nothing was downloaded.
    existed: bool,
}

/// `https://host[:port]/` of an https URL, or None for anything else.
fn https_origin(url: &str) -> Option<&str> {
    let rest = url.strip_prefix("https://")?;
    let end = rest.find('/')?;
    let host = &rest[..end];
    let ok = !host.is_empty() && host.chars().all(|c| c.is_ascii_alphanumeric() || ".-:[]".contains(c));
    ok.then(|| &url[..8 + end + 1])
}

/// Same repository, ignoring `.git`, a trailing slash, case and credentials.
fn same_remote(a: &str, b: &str) -> bool {
    let norm = |s: &str| {
        let s = s.trim().trim_end_matches('/').trim_end_matches(".git").to_lowercase();
        match s.split_once("://") {
            Some((scheme, rest)) => format!("{scheme}://{}", rest.split_once('@').map(|(_, r)| r).unwrap_or(rest)),
            None => s,
        }
    };
    norm(a) == norm(b)
}

/// `git@host:path` or `ssh://…`: cloned with the computer's SSH keys.
fn is_ssh_url(url: &str) -> bool {
    if let Some(rest) = url.strip_prefix("ssh://") {
        return !rest.is_empty();
    }
    // scp-style user@host:path (not a Windows path like C:\repo, not an option)
    match url.split_once(':') {
        Some((who, path)) => {
            !who.starts_with('-')
                && who.contains('@')
                && !path.is_empty()
                && !path.starts_with("//")
                && who.chars().all(|c| c.is_ascii_alphanumeric() || "@.-_".contains(c))
        }
        None => false,
    }
}

/// `git clone <url>` into `<parent>/<name>`. For https, `auth` is a ready
/// Authorization header value for the repo's server; it's handed to git
/// through the environment for this one command (not the command line, not
/// .git/config). Later fetches, pulls and pushes get it the same way from
/// the matching connection (see `run_remote`). SSH URLs use your SSH keys.
pub fn clone(url: &str, parent: &str, name: &str, auth: &str) -> Result<Cloned> {
    let url = url.trim();
    let origin = if is_ssh_url(url) {
        None
    } else {
        Some(https_origin(url).ok_or_else(|| ApiError::bad("Only https:// and SSH repositories can be cloned here"))?)
    };
    let bad_name = name.is_empty()
        || name == "."
        || name == ".."
        || name.chars().any(|c| c.is_control() || "/\\:*?\"<>|".contains(c));
    if bad_name {
        return Err(ApiError::bad(format!("Bad folder name: {name}")));
    }
    if auth.chars().any(|c| c.is_control()) {
        return Err(ApiError::bad("Bad credentials"));
    }
    let parent = std::path::absolute(parent.trim()).map_err(|_| ApiError::bad(format!("Bad path: {parent}")))?;
    if !parent.is_dir() {
        return Err(ApiError::not_found(format!("Folder not found: {}", parent.display())));
    }
    let target = parent.join(name);
    let shown = target.display().to_string();

    if target.exists() {
        let empty = std::fs::read_dir(&target).map(|mut d| d.next().is_none()).unwrap_or(false);
        if !empty {
            // Cloned before: just open it.
            if target.join(".git").exists() {
                let remote = run_ok(&target, &["remote", "get-url", "origin"]);
                if same_remote(&remote, url) {
                    return Ok(Cloned { path: shown, existed: true });
                }
            }
            return Err(ApiError::bad(format!("{shown} already exists. Pick another folder.")));
        }
    }

    let op = progress::current();
    let mut cmd = git(&parent, &progress_args(&["clone", "--", url, name], op.is_some()));
    if let (Some(origin), false) = (origin, auth.is_empty()) {
        auth_env(&mut cmd, &[(origin, auth)]);
    }
    if let Some(op) = &op {
        op.allow_late_cancel();
        let existed = target.exists();
        return match run_live(cmd, op) {
            Ok(_) => Ok(Cloned { path: shown, existed: false }),
            Err(e) => {
                // Stopped half way: don't leave a broken clone behind.
                if op.cancelled() && !existed {
                    let _ = std::fs::remove_dir_all(&target);
                }
                let msg: Vec<&str> = e.message.lines().filter(|l| !l.starts_with("Cloning into")).collect();
                let msg = msg.join("\n").trim().to_string();
                Err(ApiError::bad(if msg.is_empty() { "git clone failed".into() } else { msg }))
            }
        };
    }
    let out = cmd.output().map_err(|e| ApiError::server(format!("Could not run git: {e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        // Keep git's own words, minus progress lines.
        let msg: Vec<&str> = err.lines().filter(|l| !l.starts_with("Cloning into")).collect();
        let msg = msg.join("\n").trim().to_string();
        return Err(ApiError::bad(if msg.is_empty() { "git clone failed".into() } else { msg }));
    }
    Ok(Cloned { path: shown, existed: false })
}

#[cfg(test)]
mod clone_tests {
    #[test]
    fn lock_errors_are_recognised() {
        use super::is_lock_error;
        assert!(is_lock_error("fatal: Unable to create 'C:/r/.git/index.lock': File exists.\n\nAnother git process seems to be running in this repository"));
        assert!(is_lock_error("error: cannot lock ref 'refs/remotes/origin/main': is at abc but expected def"));
        assert!(!is_lock_error("fatal: Authentication failed"));
    }

    #[test]
    fn background_fetch_skips_while_a_remote_op_runs() {
        let dir = std::env::temp_dir();
        let lock = super::repo_lock(&dir);
        let _held = lock.lock().unwrap();
        let r = super::run_remote(&dir, &["fetch", "--all"], &[], true).unwrap();
        assert!(r.output.is_empty());
        assert!(std::sync::Arc::ptr_eq(&lock, &super::repo_lock(&dir)));
    }

    use super::*;

    #[test]
    fn origin_of_https_urls() {
        assert_eq!(https_origin("https://github.com/a/b.git"), Some("https://github.com/"));
        assert_eq!(https_origin("https://git.example.com:3000/a/b.git"), Some("https://git.example.com:3000/"));
        assert_eq!(https_origin("http://github.com/a/b.git"), None);
        assert_eq!(https_origin("git@github.com:a/b.git"), None);
        assert_eq!(https_origin("https://evil.com@x/a"), None);
    }

    #[test]
    fn ssh_urls() {
        assert!(is_ssh_url("git@github.com:a/b.git"));
        assert!(is_ssh_url("ssh://git@git.example.com:2222/a/b.git"));
        assert!(!is_ssh_url("C:\\repo"));
        assert!(!is_ssh_url("https://github.com/a/b.git"));
        assert!(!is_ssh_url("-oProxyCommand=x@y:z"));
        assert!(!is_ssh_url("file:///tmp/x"));
    }

    #[test]
    fn auth_errors() {
        assert!(is_auth_error("remote: Permission to a/b.git denied to someone.\nfatal: unable to access"));
        assert!(is_auth_error("remote: Write access to repository not granted."));
        assert!(is_auth_error("fatal: could not read Username for 'https://github.com': terminal prompts disabled"));
        assert!(!is_auth_error("! [rejected] main -> main (non-fast-forward)"));
    }

    #[test]
    fn delete_remote_branch_pushes_delete_and_prunes_stale() {
        let base = std::env::temp_dir().join(format!("gitjar-rdel-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let server = base.join("server.git");
        let work = base.join("work");
        std::fs::create_dir_all(&base).unwrap();
        run(&base, &["init", "--bare", "-q", "-b", "main", server.to_str().unwrap()]).unwrap();
        run(&base, &["clone", "-q", server.to_str().unwrap(), work.to_str().unwrap()]).unwrap();
        for a in [&["config", "user.email", "t@t"][..], &["config", "user.name", "t"], &["commit", "-q", "--allow-empty", "-m", "one"], &["push", "-q", "origin", "HEAD:main", "HEAD:feat", "HEAD:gone"]] {
            run(&work, a).unwrap();
        }
        run(&work, &["fetch", "-q"]).unwrap();
        delete_remote_branch(&work, "origin", "feat", &[]).unwrap();
        assert!(run(&server, &["branch", "--list", "feat"]).unwrap().trim().is_empty());
        assert!(run(&work, &["branch", "-r", "--list", "origin/feat"]).unwrap().trim().is_empty());
        // Deleted on the server by someone else: just prune the local copy.
        run(&server, &["branch", "-D", "gone"]).unwrap();
        // (A local bare repo accepts the delete with a warning; GitHub
        // refuses with "remote ref does not exist". Either way it's pruned.)
        delete_remote_branch(&work, "origin", "gone", &[]).unwrap();
        assert!(run(&work, &["branch", "-r", "--list", "origin/gone"]).unwrap().trim().is_empty());
        assert!(delete_remote_branch(&work, "nope", "main", &[]).is_err());
        assert!(delete_remote_branch(&work, "origin", "-x", &[]).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    fn diverged_setup(name: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("gitjar-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let server = base.join("server.git");
        let work = base.join("work");
        let other = base.join("other");
        std::fs::create_dir_all(&base).unwrap();
        run(&base, &["init", "--bare", "-q", "-b", "main", server.to_str().unwrap()]).unwrap();
        run(&base, &["clone", "-q", server.to_str().unwrap(), work.to_str().unwrap()]).unwrap();
        for a in [&["config", "user.email", "t@t"][..], &["config", "user.name", "t"], &["config", "commit.gpgsign", "false"]] {
            run(&work, a).unwrap();
        }
        std::fs::write(work.join("a.txt"), "one\n").unwrap();
        run(&work, &["add", "a.txt"]).unwrap();
        run(&work, &["commit", "-q", "-m", "one"]).unwrap();
        run(&work, &["push", "-q", "-u", "origin", "HEAD:main"]).unwrap();
        run(&base, &["clone", "-q", server.to_str().unwrap(), other.to_str().unwrap()]).unwrap();
        for a in [&["config", "user.email", "o@o"][..], &["config", "user.name", "o"], &["config", "commit.gpgsign", "false"]] {
            run(&other, a).unwrap();
        }
        // Someone else pushes b.txt; we commit c.txt locally.
        std::fs::write(other.join("b.txt"), "theirs\n").unwrap();
        run(&other, &["add", "b.txt"]).unwrap();
        run(&other, &["commit", "-q", "-m", "theirs"]).unwrap();
        run(&other, &["push", "-q", "origin", "main"]).unwrap();
        std::fs::write(work.join("c.txt"), "ours\n").unwrap();
        run(&work, &["add", "c.txt"]).unwrap();
        run(&work, &["commit", "-q", "-m", "ours"]).unwrap();
        (base, server, work, other)
    }

    #[test]
    fn pull_when_diverged() {
        for mode in ["merge", "rebase"] {
            let (base, _server, work, _) = diverged_setup(&format!("pull-{mode}"));
            assert!(pull(&work, "", &[]).is_err(), "ff-only must refuse");
            // Uncommitted work is stashed and put back.
            std::fs::write(work.join("a.txt"), "dirty\n").unwrap();
            pull(&work, mode, &[]).unwrap();
            assert!(work.join("b.txt").exists() && work.join("c.txt").exists());
            assert_eq!(std::fs::read_to_string(work.join("a.txt")).unwrap(), "dirty\n");
            let parents = run(&work, &["log", "-1", "--format=%P"]).unwrap();
            let n = parents.split_whitespace().count();
            assert_eq!(n, if mode == "merge" { 2 } else { 1 }, "{mode}");
            let _ = std::fs::remove_dir_all(&base);
        }
        assert!(pull(&std::env::temp_dir(), "squash", &[]).is_err());
    }

    #[test]
    fn force_push_with_lease() {
        let (base, server, work, other) = diverged_setup("force");
        // Our tracking ref still shows the old commit: the lease is stale.
        let seen = run(&work, &["rev-parse", "origin/main"]).unwrap().trim().to_string();
        let e = push_force(&work, &seen, &[]).err().expect("stale lease must fail");
        assert!(e.message.contains("changed since GitJar last looked"), "{}", e.message);
        assert!(push_force(&work, "", &[]).is_err());
        assert!(push_force(&work, "zz", &[]).is_err());
        // After fetching, the lease matches the server and the push replaces it.
        run(&work, &["fetch", "-q"]).unwrap();
        let seen = run(&work, &["rev-parse", "origin/main"]).unwrap().trim().to_string();
        push_force(&work, &seen, &[]).unwrap();
        assert_eq!(run(&server, &["rev-parse", "main"]).unwrap(), run(&work, &["rev-parse", "HEAD"]).unwrap());
        // Someone pushes again; a force with the old lease is refused.
        run(&other, &["pull", "-q", "--rebase"]).ok();
        run(&other, &["fetch", "-q"]).unwrap();
        run(&other, &["reset", "-q", "--hard", "origin/main"]).unwrap();
        run(&other, &["commit", "-q", "--allow-empty", "-m", "again"]).unwrap();
        run(&other, &["push", "-q", "origin", "main"]).unwrap();
        run(&work, &["commit", "-q", "--allow-empty", "--amend", "-m", "ours2"]).unwrap();
        assert!(push_force(&work, &seen, &[]).is_err());
        // Detached HEAD / no upstream.
        run(&work, &["checkout", "-q", "--detach"]).unwrap();
        assert!(push_force(&work, "", &[]).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn push_and_delete_tags() {
        let (base, server, work, _) = diverged_setup("tags");
        run(&work, &["tag", "v1"]).unwrap();
        run(&work, &["tag", "v2"]).unwrap();
        push_tag(&work, "origin", "v1", &[]).unwrap();
        assert_eq!(run(&server, &["tag"]).unwrap().trim(), "v1");
        assert!(push_tag(&work, "origin", "nope", &[]).is_err());
        assert!(push_tag(&work, "origin", "-x", &[]).is_err());
        assert!(push_tag(&work, "nope", "v1", &[]).is_err());
        push_tag(&work, "origin", "", &[]).unwrap();
        assert_eq!(run(&server, &["tag"]).unwrap().split_whitespace().count(), 2);
        delete_remote_tag(&work, "origin", "v1", &[]).unwrap();
        assert_eq!(run(&server, &["tag"]).unwrap().trim(), "v2");
        delete_remote_tag(&work, "origin", "v1", &[]).unwrap();
        crate::worktree::tag_delete(&work, "v2").unwrap();
        assert!(!run(&work, &["tag"]).unwrap().contains("v2"));
        assert!(crate::worktree::tag_delete(&work, "-d").is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn remote_urls() {
        for ok in ["https://github.com/a/b.git", "git@github.com:a/b.git", "ssh://git@h:22/a", "http://h/a", "git://h/a", "file:///srv/a", "/srv/a.git", "../a", "C:\\repos\\a", "D:/a", "https://[::1]/a"] {
            assert!(remote_url_ok(ok), "{ok}");
        }
        for bad in ["", "-upload-pack=x", "ext::sh -c x", "ext::x", "fd::3", "https://h/a b", "a\nb", "name", "http://"] {
            assert!(!remote_url_ok(bad), "{bad}");
        }
    }

    #[test]
    fn add_rename_remove_remotes() {
        let base = std::env::temp_dir().join(format!("gitjar-remotes-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let server = base.join("server.git");
        let work = base.join("work");
        std::fs::create_dir_all(&base).unwrap();
        run(&base, &["init", "--bare", "-q", "-b", "main", server.to_str().unwrap()]).unwrap();
        run(&base, &["clone", "-q", server.to_str().unwrap(), work.to_str().unwrap()]).unwrap();
        for a in [&["config", "user.email", "t@t"][..], &["config", "user.name", "t"], &["commit", "-q", "--allow-empty", "-m", "one"], &["push", "-q", "-u", "origin", "HEAD:main"]] {
            run(&work, a).unwrap();
        }
        let url = server.to_str().unwrap();
        remote_add(&work, "cloud", url).unwrap();
        assert!(remote_add(&work, "cloud", url).is_err());
        assert!(remote_add(&work, "a/b", url).is_err());
        assert!(remote_add(&work, "x", "ext::sh -c touch% /tmp/pwned").is_err());
        run(&work, &["fetch", "-q", "cloud"]).unwrap();
        assert!(!run(&work, &["branch", "-r", "--list", "cloud/main"]).unwrap().trim().is_empty());

        // Rename carries the tracking branches and upstream along.
        remote_rename(&work, "origin", "upstream").unwrap();
        assert_eq!(run(&work, &["config", "branch.main.remote"]).unwrap().trim(), "upstream");
        assert!(remote_rename(&work, "upstream", "cloud").is_err());
        assert!(remote_rename(&work, "nope", "x").is_err());

        remote_set_url(&work, "cloud", "https://example.com/a/b.git").unwrap();
        assert_eq!(run(&work, &["remote", "get-url", "cloud"]).unwrap().trim(), "https://example.com/a/b.git");
        assert!(remote_set_url(&work, "nope", "https://example.com/a").is_err());

        remote_remove(&work, "cloud").unwrap();
        assert!(run(&work, &["branch", "-r", "--list", "cloud/main"]).unwrap().trim().is_empty());
        assert_eq!(remote_names(&work).unwrap(), vec!["upstream".to_string()]);
        assert!(remote_remove(&work, "cloud").is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn remotes_compare_loosely() {
        assert!(same_remote("https://github.com/A/b.git\n", "https://github.com/a/b"));
        assert!(same_remote("https://token@github.com/a/b.git", "https://github.com/a/b.git"));
        assert!(!same_remote("https://github.com/a/c.git", "https://github.com/a/b.git"));
    }
}
