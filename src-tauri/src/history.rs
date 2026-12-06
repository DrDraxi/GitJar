//! Rewriting and recovering history in local repos: interactive rebase
//! (reorder, squash, fixup, reword, drop), undo the last commit, and the
//! reflog to get lost commits back.

use crate::git::{assert_sha, run, run_env, run_input, run_ok, ApiError, Result};
use crate::worktree::op_state;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

const US: char = '\x1f';
const RS: char = '\x1e';
/// An interactive rebase of more commits than this is refused (and the
/// editor would be unusable anyway).
const MAX_REBASE_COMMITS: usize = 300;
const MAX_REFLOG: usize = 1000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanCommit {
    sha: String,
    subject: String,
    body: String,
    author: String,
    date: i64,
    /// On a remote-tracking branch already: rewriting it means a force-push.
    pushed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebasePlan {
    /// The commit the rewritten ones go on top of; none when the first commit
    /// of the repo is included.
    #[serde(skip_serializing_if = "Option::is_none")]
    base: Option<String>,
    /// Oldest first, the order of git's todo list.
    commits: Vec<PlanCommit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
}

#[derive(Deserialize, Debug, Clone)]
pub struct Step {
    /// pick | reword | squash | fixup | drop
    pub action: String,
    pub sha: String,
    /// reword: the new message. On the first commit of a squash group it
    /// becomes the message of the combined commit.
    #[serde(default)]
    pub message: String,
}

fn head_sha(root: &Path) -> Result<String> {
    let h = run_ok(root, &["rev-parse", "-q", "--verify", "HEAD^{commit}"]);
    let h = h.trim();
    if h.is_empty() {
        return Err(ApiError::bad("There are no commits yet"));
    }
    Ok(h.to_string())
}

fn full_sha(root: &Path, sha: &str) -> Result<String> {
    let spec = format!("{}^{{commit}}", assert_sha(sha)?);
    let s = run_ok(root, &["rev-parse", "-q", "--verify", &spec]);
    let s = s.trim();
    if s.is_empty() {
        return Err(ApiError::bad("That commit doesn't exist"));
    }
    Ok(s.to_string())
}

fn not_busy(root: &Path) -> Result<()> {
    if let Some(s) = op_state(root) {
        return Err(ApiError::bad(format!("Finish or abort the {} in progress first", s.kind)));
    }
    Ok(())
}

/// The commits from `from` (included) up to HEAD that an interactive rebase
/// would rewrite. History with merges in it is refused: replaying it would
/// flatten the merges.
pub fn rebase_plan(root: &Path, from: &str) -> Result<RebasePlan> {
    not_busy(root)?;
    let head = head_sha(root)?;
    let from = full_sha(root, from)?;
    if run(root, &["merge-base", "--is-ancestor", &from, &head]).is_err() {
        return Err(ApiError::bad("That commit isn't part of the current branch"));
    }
    let parent = run_ok(root, &["rev-parse", "-q", "--verify", &format!("{from}^")]).trim().to_string();
    let base = if parent.is_empty() { None } else { Some(parent) };
    let range = match &base {
        Some(b) => format!("{b}..{head}"),
        None => head.clone(),
    };
    if !run_ok(root, &["rev-list", "-n", "1", "--merges", &range]).trim().is_empty() {
        return Err(ApiError::bad(
            "There's a merge commit in that range. GitJar can only edit a straight line of commits; start after the merge.",
        ));
    }
    let count: usize = run_ok(root, &["rev-list", "--count", &range]).trim().parse().unwrap_or(0);
    if count > MAX_REBASE_COMMITS {
        return Err(ApiError::bad(format!("That's {count} commits; pick a newer commit (at most {MAX_REBASE_COMMITS})")));
    }
    let unpushed: HashSet<String> = run_ok(root, &["rev-list", &range, "--not", "--remotes"]).lines().map(String::from).collect();
    let fmt = format!("--format=%H{US}%an{US}%at{US}%s{US}%b{RS}");
    let log = run(root, &["log", "--reverse", "--no-color", &fmt, &range, "--"])?;
    let commits = log
        .split(RS)
        .filter_map(|rec| {
            let rec = rec.trim_start_matches('\n');
            let f: Vec<&str> = rec.splitn(5, US).collect();
            if f.len() < 5 {
                return None;
            }
            Some(PlanCommit {
                sha: f[0].to_string(),
                author: f[1].to_string(),
                date: f[2].parse().unwrap_or(0),
                subject: f[3].to_string(),
                body: f[4].trim_end().to_string(),
                pushed: !unpushed.contains(f[0]),
            })
        })
        .collect();
    let branch = non_empty_str(run_ok(root, &["symbolic-ref", "-q", "--short", "HEAD"]));
    Ok(RebasePlan { base, commits, branch })
}

fn non_empty_str(s: String) -> Option<String> {
    let t = s.trim();
    (!t.is_empty()).then(|| t.to_string())
}

/// Quote for the POSIX shell git runs editors and `exec` lines with (Git for
/// Windows brings its own sh, and takes C:/… paths).
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

fn scratch_dir(root: &Path) -> Result<(PathBuf, String)> {
    let gd = run(root, &["rev-parse", "--absolute-git-dir"])?;
    let gd = gd.trim().replace('\\', "/");
    let dir = format!("{gd}/gitjar-rebase");
    let path = PathBuf::from(&dir);
    let _ = std::fs::remove_dir_all(&path);
    std::fs::create_dir_all(&path).map_err(|e| ApiError::server(format!("Could not prepare the rebase: {e}")))?;
    Ok((path, dir))
}

/// Git's todo list for `steps`, plus the message files it reads. A new
/// message is applied with `exec git commit --amend` after the commit (or
/// after the last commit squashed into it), so no editor is ever opened.
pub fn build_todo(steps: &[Step], msg_path: &dyn Fn(usize) -> String) -> Result<(String, Vec<(usize, String)>)> {
    let mut todo = String::new();
    let mut messages = Vec::new();
    let mut pending: Option<String> = None;
    let mut started = false;
    let flush = |todo: &mut String, pending: &mut Option<String>| {
        if let Some(p) = pending.take() {
            todo.push_str(&format!("exec git commit --amend --allow-empty --no-verify --quiet --cleanup=strip -F {}\n", sh_quote(&p)));
        }
    };
    for (i, s) in steps.iter().enumerate() {
        let sha = assert_sha(&s.sha)?;
        match s.action.as_str() {
            "drop" => todo.push_str(&format!("drop {sha}\n")),
            "pick" | "reword" => {
                flush(&mut todo, &mut pending);
                todo.push_str(&format!("pick {sha}\n"));
                started = true;
                let m = s.message.trim();
                if s.action == "reword" {
                    if m.is_empty() {
                        return Err(ApiError::bad("A reworded commit needs a message"));
                    }
                    let p = msg_path(i);
                    messages.push((i, format!("{m}\n")));
                    pending = Some(p);
                }
            }
            "squash" | "fixup" => {
                if !started {
                    return Err(ApiError::bad(format!(
                        "The oldest commit you keep can't be a {}: there's nothing before it to fold it into",
                        s.action
                    )));
                }
                todo.push_str(&format!("{} {sha}\n", s.action));
            }
            _ => return Err(ApiError::bad(format!("Unknown action \"{}\"", s.action))),
        }
    }
    flush(&mut todo, &mut pending);
    if !started {
        return Err(ApiError::bad("Keep at least one commit (to remove them all, reset the branch instead)"));
    }
    Ok((todo, messages))
}

/// Rewrite the commits from `from` to HEAD as `steps` says (oldest first,
/// every commit of the plan exactly once). Stops like any rebase when a
/// commit conflicts; the usual continue / skip / abort take it from there.
pub fn interactive_rebase(root: &Path, from: &str, steps: &[Step]) -> Result<String> {
    let plan = rebase_plan(root, from)?;
    let want: Vec<&str> = plan.commits.iter().map(|c| c.sha.as_str()).collect();
    let mut got: Vec<String> = Vec::with_capacity(steps.len());
    for s in steps {
        got.push(full_sha(root, &s.sha)?);
    }
    let got_set: HashSet<&str> = got.iter().map(String::as_str).collect();
    if got.len() != want.len() || got_set.len() != want.len() || want.iter().any(|w| !got_set.contains(w)) {
        return Err(ApiError::bad("The branch changed since the editor opened. Close it and try again."));
    }
    let steps: Vec<Step> = steps.iter().zip(&got).map(|(s, sha)| Step { sha: sha.clone(), ..s.clone() }).collect();
    let unchanged = steps.iter().zip(&want).all(|(s, w)| s.action == "pick" && s.sha == *w);
    if unchanged {
        return Err(ApiError::bad("Nothing to change"));
    }
    let (dir, dir_sh) = scratch_dir(root)?;
    let (todo, messages) = build_todo(&steps, &|i| format!("{dir_sh}/msg-{i}.txt"))?;
    for (i, m) in &messages {
        std::fs::write(dir.join(format!("msg-{i}.txt")), m).map_err(|e| ApiError::server(e.to_string()))?;
    }
    std::fs::write(dir.join("todo.txt"), &todo).map_err(|e| ApiError::server(e.to_string()))?;
    // Git hands the editor its todo file; ours replaces it.
    let editor = format!("cp {}", sh_quote(&format!("{dir_sh}/todo.txt")));
    let mut args = vec![
        "-c",
        "rebase.missingCommitsCheck=ignore",
        "-c",
        "rebase.abbreviateCommands=false",
        "-c",
        "rebase.updateRefs=false",
        "rebase",
        "-i",
        "--autostash",
        "--no-autosquash",
    ];
    match &plan.base {
        Some(b) => args.push(b),
        None => args.push("--root"),
    }
    run_env(root, &args, &[("GIT_SEQUENCE_EDITOR", &editor)])
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadInfo {
    sha: String,
    message: String,
    /// Already on a remote-tracking branch.
    pushed: bool,
    /// The first commit of the repo: undoing it leaves the branch empty.
    root: bool,
    merge: bool,
}

pub fn head_info(root: &Path) -> Result<HeadInfo> {
    let sha = head_sha(root)?;
    let message = run_ok(root, &["log", "-1", "--format=%B", &sha, "--"]).trim().to_string();
    let parents = run_ok(root, &["log", "-1", "--format=%P", &sha, "--"]);
    let n = parents.split_whitespace().count();
    let pushed = !run_ok(root, &["branch", "-r", "--contains", &sha]).trim().is_empty();
    Ok(HeadInfo { sha, message, pushed, root: n == 0, merge: n > 1 })
}

/// Take the last commit back: its changes stay staged, the branch moves to
/// its parent. `expect` guards against a stale screen. Returns the message.
pub fn undo_commit(root: &Path, expect: &str) -> Result<String> {
    not_busy(root)?;
    let info = head_info(root)?;
    if !expect.is_empty() && full_sha(root, expect)? != info.sha {
        return Err(ApiError::bad("The last commit changed; reload and try again"));
    }
    if info.root {
        // No parent to go back to: the branch becomes unborn, the files stay staged.
        run(root, &["update-ref", "-d", "HEAD", &info.sha])?;
    } else {
        run(root, &["reset", "-q", "--soft", "HEAD~1"])?;
    }
    Ok(info.message)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflogEntry {
    sha: String,
    /// HEAD@{n}
    selector: String,
    /// "commit: Fix x", "checkout: moving from a to b", "reset: moving to …"
    action: String,
    /// When HEAD moved (not when the commit was made).
    date: i64,
    subject: String,
    /// No branch or tag reaches it any more: only the reflog remembers it.
    lost: bool,
}

/// Where HEAD has been, newest first.
pub fn reflog(root: &Path, limit: usize) -> Result<Vec<ReflogEntry>> {
    head_sha(root)?;
    let limit = limit.clamp(1, MAX_REFLOG).to_string();
    let fmt = format!("--format=%H{US}%gd{US}%gs{US}%s{RS}");
    // %gd with --date=unix gives HEAD@{<time>}; the order gives HEAD@{n}.
    let out = run(root, &["reflog", "show", "--no-color", "--date=unix", &fmt, "-n", &limit, "HEAD", "--"]).unwrap_or_default();
    let mut list: Vec<ReflogEntry> = Vec::new();
    for rec in out.split(RS) {
        let rec = rec.trim_start_matches('\n');
        let f: Vec<&str> = rec.splitn(4, US).collect();
        if f.len() < 4 || f[0].len() < 40 {
            continue;
        }
        let date = f[1].rsplit('{').next().and_then(|t| t.trim_end_matches('}').parse().ok()).unwrap_or(0);
        list.push(ReflogEntry {
            sha: f[0].to_string(),
            selector: format!("HEAD@{{{}}}", list.len()),
            action: f[2].to_string(),
            date,
            subject: f[3].trim_end().to_string(),
            lost: false,
        });
    }
    // Which of them no ref reaches any more (fed on stdin, never argv).
    let uniq: Vec<&str> = {
        let mut seen = HashSet::new();
        list.iter().map(|e| e.sha.as_str()).filter(|s| seen.insert(*s)).collect()
    };
    if !uniq.is_empty() {
        let input = format!("{}\n", uniq.join("\n"));
        if let Ok(lost) = run_input(root, &["rev-list", "--no-walk", "--stdin", "--not", "--branches", "--tags", "--remotes"], &input) {
            let lost: HashSet<&str> = lost.lines().map(str::trim).collect();
            for e in &mut list {
                e.lost = lost.contains(e.sha.as_str());
            }
        }
    }
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn repo() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gj-hist-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        for a in [
            vec!["init", "-q", "-b", "main"],
            vec!["config", "user.name", "T"],
            vec!["config", "user.email", "t@example.com"],
            vec!["config", "commit.gpgsign", "false"],
        ] {
            run(&dir, &a).unwrap();
        }
        dir
    }

    fn commit(dir: &Path, file: &str, text: &str, msg: &str) -> String {
        fs::write(dir.join(file), text).unwrap();
        run(dir, &["add", "."]).unwrap();
        run(dir, &["commit", "-q", "-m", msg]).unwrap();
        run_ok(dir, &["rev-parse", "HEAD"]).trim().to_string()
    }

    fn subjects(dir: &Path) -> Vec<String> {
        run_ok(dir, &["log", "--format=%s"]).lines().map(String::from).collect()
    }

    fn step(action: &str, sha: &str, message: &str) -> Step {
        Step { action: action.into(), sha: sha.into(), message: message.into() }
    }

    #[test]
    fn todo_list_groups_messages() {
        let steps = vec![
            step("reword", "aaaa", "New\n\nbody"),
            step("squash", "bbbb", ""),
            step("drop", "cccc", ""),
            step("fixup", "dddd", ""),
            step("pick", "eeee", ""),
        ];
        let (todo, msgs) = build_todo(&steps, &|i| format!("/g/msg-{i}.txt")).unwrap();
        assert_eq!(
            todo,
            "pick aaaa\nsquash bbbb\ndrop cccc\nfixup dddd\nexec git commit --amend --allow-empty --no-verify --quiet --cleanup=strip -F '/g/msg-0.txt'\npick eeee\n"
        );
        assert_eq!(msgs, vec![(0, "New\n\nbody\n".to_string())]);
        assert!(build_todo(&[step("fixup", "aaaa", "")], &|_| String::new()).is_err());
        assert!(build_todo(&[step("drop", "aaaa", ""), step("squash", "bbbb", "")], &|_| String::new()).is_err());
        assert!(build_todo(&[step("drop", "aaaa", "")], &|_| String::new()).is_err());
        assert!(build_todo(&[step("reword", "aaaa", " ")], &|_| String::new()).is_err());
        assert!(build_todo(&[step("pick", "aaaa; rm -rf /", "")], &|_| String::new()).is_err());
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
    }

    #[test]
    fn reorder_squash_reword_drop() {
        let dir = repo();
        let a = commit(&dir, "a.txt", "a\n", "A");
        let b = commit(&dir, "b.txt", "b\n", "B");
        let c = commit(&dir, "c.txt", "c\n", "C");
        let d = commit(&dir, "d.txt", "d\n", "D");
        let e = commit(&dir, "e.txt", "e\n", "E");
        // Uncommitted work survives (autostash).
        fs::write(dir.join("a.txt"), "a changed\n").unwrap();

        let plan = rebase_plan(&dir, &b).unwrap();
        assert_eq!(plan.base.as_deref(), Some(a.as_str()));
        assert_eq!(plan.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), ["B", "C", "D", "E"]);
        assert!(plan.commits.iter().all(|c| !c.pushed));

        // E moves first and is reworded; C squashes into B; D is dropped.
        let steps = vec![
            step("reword", &e[..10], "E it's new"),
            step("pick", &b, ""),
            step("fixup", &c, ""),
            step("drop", &d, ""),
        ];
        interactive_rebase(&dir, &b, &steps).unwrap();
        assert_eq!(subjects(&dir), ["B", "E it's new", "A"]);
        assert!(dir.join("c.txt").exists() && !dir.join("d.txt").exists());
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "a changed\n");
        assert!(op_state(&dir).is_none());

        // Squash keeps both messages; a message on the group's first commit replaces them.
        let plan = rebase_plan(&dir, &a).unwrap();
        let s: Vec<String> = plan.commits.iter().map(|c| c.sha.clone()).collect();
        interactive_rebase(&dir, &a, &[step("pick", &s[0], ""), step("squash", &s[1], ""), step("pick", &s[2], "")]).unwrap();
        let msg = run_ok(&dir, &["log", "-1", "--skip=1", "--format=%B"]);
        assert!(msg.contains("A") && msg.contains("E it's new"), "{msg}");
        let plan = rebase_plan(&dir, &run_ok(&dir, &["rev-list", "--max-parents=0", "HEAD"]).trim().to_string()).unwrap();
        assert!(plan.base.is_none());
        let s: Vec<String> = plan.commits.iter().map(|c| c.sha.clone()).collect();
        interactive_rebase(&dir, &s[0], &[step("reword", &s[0], "All in one"), step("squash", &s[1], "")]).unwrap();
        assert_eq!(subjects(&dir), ["All in one"]);

        // Stale or wrong lists are refused.
        let head = run_ok(&dir, &["rev-parse", "HEAD"]).trim().to_string();
        assert!(interactive_rebase(&dir, &head, &[step("pick", &head, "")]).is_err()); // nothing to change
        assert!(interactive_rebase(&dir, &head, &[step("pick", &a, "")]).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn conflict_stops_and_continues() {
        let dir = repo();
        commit(&dir, "f.txt", "1\n", "base");
        let x = commit(&dir, "f.txt", "2\n", "X");
        let y = commit(&dir, "f.txt", "3\n", "Y");
        // Swapping X and Y conflicts.
        interactive_rebase(&dir, &x, &[step("reword", &y, "Y first"), step("pick", &x, "")]).unwrap_err();
        assert_eq!(op_state(&dir).map(|s| s.kind), Some("rebase"));
        // Y onto base: keep Y's content. Then X conflicts too (its parent
        // changed): keep X's. The reword runs in between.
        fs::write(dir.join("f.txt"), "3\n").unwrap();
        run(&dir, &["add", "f.txt"]).unwrap();
        crate::worktree::op(&dir, "continue").unwrap_err();
        assert_eq!(op_state(&dir).map(|s| s.kind), Some("rebase"));
        fs::write(dir.join("f.txt"), "2\n").unwrap();
        run(&dir, &["add", "f.txt"]).unwrap();
        crate::worktree::op(&dir, "continue").unwrap();
        assert!(op_state(&dir).is_none());
        assert_eq!(subjects(&dir), ["X", "Y first", "base"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn merges_are_refused() {
        let dir = repo();
        let a = commit(&dir, "a.txt", "a\n", "A");
        run(&dir, &["switch", "-q", "-c", "side"]).unwrap();
        commit(&dir, "s.txt", "s\n", "S");
        run(&dir, &["switch", "-q", "main"]).unwrap();
        commit(&dir, "m.txt", "m\n", "M");
        run(&dir, &["merge", "-q", "--no-edit", "side"]).unwrap();
        assert!(rebase_plan(&dir, &a).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_commit_and_reflog() {
        let dir = repo();
        let first = commit(&dir, "a.txt", "a\n", "First");
        let second = commit(&dir, "b.txt", "b\n", "Second\n\nbody");
        let info = head_info(&dir).unwrap();
        assert!(!info.pushed && !info.root && !info.merge);
        assert!(undo_commit(&dir, &first).is_err()); // stale
        assert_eq!(undo_commit(&dir, &second).unwrap(), "Second\n\nbody");
        assert_eq!(run_ok(&dir, &["rev-parse", "HEAD"]).trim(), first);
        assert!(run_ok(&dir, &["status", "--porcelain"]).contains("A  b.txt"));

        let log = reflog(&dir, 50).unwrap();
        assert_eq!(log[0].sha, first);
        assert!(log[0].action.starts_with("reset"));
        assert_eq!(log[1].sha, second);
        assert!(log[1].lost && !log[0].lost);
        assert_eq!(log[1].selector, "HEAD@{1}");
        assert!(log[1].date > 1_600_000_000);

        // Undoing the very first commit leaves an empty branch with the files staged.
        assert_eq!(undo_commit(&dir, "").unwrap(), "First");
        assert!(run_ok(&dir, &["rev-parse", "-q", "--verify", "HEAD"]).trim().is_empty());
        assert!(run_ok(&dir, &["status", "--porcelain"]).contains("A  a.txt"));
        let _ = fs::remove_dir_all(&dir);
    }
}
