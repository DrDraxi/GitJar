//! Live progress for long git commands (fetch, pull, push, clone).
//!
//! The UI gives such a request an `opId` and polls `op/progress` while it
//! runs. Progress comes from three places:
//! - git's own `--progress` lines on stderr ("Receiving objects: 37% (237/650), 6.70 MiB | 3.00 MiB/s"),
//! - Git LFS, which writes one line per transfer update to the file named in
//!   `GIT_LFS_PROGRESS` ("download 3/12 1048576/2097152 assets/a.png"),
//! - git's trace2 event stream (`GIT_TRACE2_EVENT`), which says when a hook
//!   (pre-push, post-merge, …) starts and ends.
//!
//! `op/cancel` stops the git process (and its children) while that's still
//! safe: not once a pull has started updating files or a push has sent its
//! objects.

use serde::Serialize;
use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Phase {
    pub label: String,
    /// "net" (git's transfer phases), "lfs", "hook" or "local".
    pub kind: &'static str,
    /// Reported by the server ("remote: Counting objects…").
    pub remote: bool,
    pub percent: Option<f64>,
    pub current: Option<u64>,
    pub total: Option<u64>,
    /// What git put after the counts: "6.70 MiB | 3.00 MiB/s".
    pub detail: Option<String>,
    /// LFS: the file being transferred now, and how far along it is.
    pub file: Option<String>,
    pub file_percent: Option<f64>,
    pub done: bool,
    pub failed: bool,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub phases: Vec<Phase>,
    pub log: Vec<String>,
    pub done: bool,
    pub ok: bool,
    pub cancellable: bool,
    pub cancelled: bool,
    pub elapsed_ms: u64,
}

#[derive(Default)]
struct State {
    snap: Snapshot,
    /// Key of the progress line the last log entry came from, so repeated
    /// updates of one phase replace that entry instead of piling up.
    last_log_key: Option<String>,
    /// LFS bytes per file: (done, size).
    lfs_files: HashMap<String, (u64, u64)>,
    /// trace2 "sid/child_id" of running hooks -> their phase.
    hooks: HashMap<String, usize>,
    /// git's own "Filtering content: 2/6" count for the LFS phase (checkout
    /// of LFS files during pull/clone), which knows the total up front.
    filter_count: Option<(u64, u64)>,
}

pub struct Op {
    state: Mutex<State>,
    cancel: AtomicBool,
    /// Clone: stopping is fine at any point (the half-made folder is deleted).
    late_cancel: AtomicBool,
    pid: Mutex<Option<u32>>,
    started: Instant,
    finished: Mutex<Option<Instant>>,
}

const MAX_LOG: usize = 600;

fn ops() -> &'static Mutex<HashMap<String, Arc<Op>>> {
    static OPS: OnceLock<Mutex<HashMap<String, Arc<Op>>>> = OnceLock::new();
    OPS.get_or_init(Default::default)
}

thread_local! {
    static CURRENT: RefCell<Option<Arc<Op>>> = const { RefCell::new(None) };
}

/// The op the request on this thread reports to, if the UI asked for one.
pub fn current() -> Option<Arc<Op>> {
    CURRENT.with(|c| c.borrow().clone())
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Start reporting for `id` on this thread until the returned guard drops.
pub fn begin(id: &str) -> OpGuard {
    let op = Arc::new(Op {
        state: Mutex::new(State { snap: Snapshot { cancellable: true, ..Default::default() }, ..Default::default() }),
        cancel: AtomicBool::new(false),
        late_cancel: AtomicBool::new(false),
        pid: Mutex::new(None),
        started: Instant::now(),
        finished: Mutex::new(None),
    });
    {
        let mut map = ops().lock().unwrap();
        // Forget ops that finished a while ago (the UI read their end state).
        map.retain(|_, o| o.finished.lock().unwrap().map(|t| t.elapsed() < Duration::from_secs(300)).unwrap_or(true));
        map.insert(id.to_string(), op.clone());
    }
    CURRENT.with(|c| *c.borrow_mut() = Some(op.clone()));
    OpGuard { op }
}

pub struct OpGuard {
    op: Arc<Op>,
}

impl OpGuard {
    pub fn finish(&self, ok: bool) {
        let mut st = self.op.state.lock().unwrap();
        st.snap.ok = ok;
        st.snap.done = true;
        st.snap.cancellable = false;
        st.snap.cancelled = self.op.cancel.load(Ordering::SeqCst);
        for p in st.snap.phases.iter_mut() {
            if !p.done {
                p.done = true;
                if !ok {
                    p.failed = true;
                }
            }
        }
        *self.op.finished.lock().unwrap() = Some(Instant::now());
    }
}

impl Drop for OpGuard {
    fn drop(&mut self) {
        if self.op.finished.lock().unwrap().is_none() {
            self.finish(false);
        }
        CURRENT.with(|c| *c.borrow_mut() = None);
    }
}

pub fn snapshot(id: &str) -> Option<Snapshot> {
    let op = ops().lock().unwrap().get(id).cloned()?;
    let st = op.state.lock().unwrap();
    let mut s = st.snap.clone();
    let end = op.finished.lock().unwrap().unwrap_or_else(Instant::now);
    s.elapsed_ms = end.duration_since(op.started).as_millis() as u64;
    Some(s)
}

/// Stop the op's git process. False when it's gone or past the safe point.
pub fn cancel(id: &str) -> bool {
    let Some(op) = ops().lock().unwrap().get(id).cloned() else { return false };
    if !op.state.lock().unwrap().snap.cancellable {
        return false;
    }
    op.cancel.store(true, Ordering::SeqCst);
    {
        let mut st = op.state.lock().unwrap();
        st.snap.cancelled = true;
        st.snap.cancellable = false;
    }
    op.log("Cancelling…".into());
    if let Some(pid) = *op.pid.lock().unwrap() {
        kill_tree(pid);
    }
    true
}

/// git processes still running for ops (pull, push, fetch, clone).
pub fn running_pids() -> Vec<u32> {
    ops()
        .lock()
        .unwrap()
        .values()
        .filter(|o| o.finished.lock().unwrap().is_none())
        .filter_map(|o| *o.pid.lock().unwrap())
        .collect()
}

/// Stop every running op's git (the app is closing).
pub fn kill_all() {
    for pid in running_pids() {
        kill_tree(pid);
    }
}

fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let _ = crate::git::quiet("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).status();
    }
    #[cfg(unix)]
    {
        // git runs in its own process group (see `git::run_live`), so this
        // reaches git-remote-https, git-lfs and hooks too. git-lfs finishes
        // the file it's on after SIGTERM, so follow up with SIGKILL.
        let Ok(pgid) = i32::try_from(pid) else { return };
        unsafe {
            libc::kill(-pgid, libc::SIGTERM);
        }
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1500));
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        });
    }
}

/// A progress line git prints: "[remote: ]Label: 37% (237/650)[, detail][, done.]"
/// or "[remote: ]Label: 412[, done.]".
#[derive(Debug, PartialEq)]
pub struct ProgressLine {
    pub remote: bool,
    pub label: String,
    pub percent: Option<f64>,
    pub current: Option<u64>,
    pub total: Option<u64>,
    pub detail: Option<String>,
    pub done: bool,
}

pub fn parse_progress(line: &str) -> Option<ProgressLine> {
    let line = line.trim_end();
    let (remote, body) = match line.strip_prefix("remote: ") {
        Some(r) => (true, r.trim_start()),
        None => (false, line),
    };
    let (label, rest) = body.split_once(": ")?;
    let ok_label = label.len() <= 40
        && label.chars().next().is_some_and(|c| c.is_ascii_uppercase())
        && label.chars().all(|c| c.is_ascii_alphabetic() || c == ' ');
    if !ok_label {
        return None;
    }
    let rest = rest.trim();
    if !rest.starts_with(|c: char| c.is_ascii_digit()) {
        return None;
    }
    let (rest, done) = match rest.strip_suffix(", done.").or_else(|| rest.strip_suffix(", done")) {
        Some(r) => (r, true),
        None => (rest, false),
    };
    let mut out = ProgressLine { remote, label: label.to_string(), percent: None, current: None, total: None, detail: None, done };
    if let Some((pct, after)) = rest.split_once('%') {
        out.percent = Some(pct.trim().parse().ok()?);
        let after = after.trim_start();
        if let Some(inner) = after.strip_prefix('(') {
            let (counts, tail) = inner.split_once(')')?;
            let (a, b) = counts.split_once('/')?;
            out.current = a.trim().parse().ok();
            out.total = b.trim().parse().ok();
            let tail = tail.trim_start_matches(',').trim();
            if !tail.is_empty() {
                out.detail = Some(tail.to_string());
            }
        }
    } else {
        let num = rest.split(|c: char| !c.is_ascii_digit()).next()?;
        out.current = Some(num.parse().ok()?);
    }
    Some(out)
}

pub fn human_bytes(n: u64) -> String {
    let n = n as f64;
    if n >= 1024.0 * 1024.0 * 1024.0 {
        format!("{:.2} GiB", n / (1024.0 * 1024.0 * 1024.0))
    } else if n >= 1024.0 * 1024.0 {
        format!("{:.1} MiB", n / (1024.0 * 1024.0))
    } else if n >= 1024.0 {
        format!("{:.0} KiB", n / 1024.0)
    } else {
        format!("{n} B")
    }
}

fn lfs_label(direction: &str) -> &'static str {
    match direction {
        "upload" => "Uploading LFS objects",
        "checkout" => "Checking out LFS objects",
        _ => "Downloading LFS objects",
    }
}

impl Op {
    pub fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    pub fn set_pid(&self, pid: Option<u32>) {
        *self.pid.lock().unwrap() = pid;
        // Cancel pressed between two attempts: stop the new one right away.
        if let (Some(pid), true) = (pid, self.cancelled()) {
            kill_tree(pid);
        }
    }

    pub fn allow_late_cancel(&self) {
        self.late_cancel.store(true, Ordering::SeqCst);
    }

    fn no_cancel(&self, st: &mut State) {
        if !self.late_cancel.load(Ordering::SeqCst) {
            st.snap.cancellable = false;
        }
    }

    pub fn log(&self, line: String) {
        let mut st = self.state.lock().unwrap();
        push_log(&mut st, line, None);
    }

    /// One line of git's stderr. Returns true when it was a progress line
    /// (which then stays out of the command's text output).
    pub fn feed_line(&self, line: &str) -> bool {
        let mut st = self.state.lock().unwrap();
        let trimmed = line.trim_end();
        // From here on a pull is changing your files, and a push has handed
        // its objects to the server: stopping now would leave a mess.
        if (trimmed.starts_with("Updating ") && trimmed.contains("..")) || trimmed == "Fast-forward" {
            self.no_cancel(&mut st);
            // git only prints "Updating files: n%" when that takes a while;
            // show the step anyway (LFS downloads happen inside it).
            if trimmed.starts_with("Updating ") && !st.snap.phases.iter().any(|x| x.label == "Updating files" && !x.done) {
                for x in st.snap.phases.iter_mut().filter(|x| x.kind == "net") {
                    x.done = true;
                }
                st.snap.phases.push(Phase { label: "Updating files".into(), kind: "net", ..Default::default() });
            }
        }
        let Some(p) = parse_progress(trimmed) else {
            if !trimmed.is_empty() {
                push_log(&mut st, trimmed.to_string(), None);
            }
            return false;
        };
        if matches!(p.label.as_str(), "Updating files" | "Checking out files") && !p.remote {
            self.no_cancel(&mut st);
        }
        if p.label == "Writing objects" && p.done {
            self.no_cancel(&mut st);
        }
        let key = format!("{}{}", if p.remote { "remote: " } else { "" }, p.label);
        push_log(&mut st, trimmed.to_string(), Some(key));
        let mut p = p;
        // git fetching LFS files through the filter while it checks them out.
        if p.label == "Filtering content" && !p.remote {
            p.label = "Downloading LFS objects".into();
            if let (Some(c), Some(t)) = (p.current, p.total) {
                st.filter_count = Some((c, t));
            }
            if let (Some(c), Some(t), Some(file)) = (p.current, p.total, st.snap.phases.iter().rev().find(|x| x.kind == "lfs").and_then(|x| x.file_percent)) {
                if c < t {
                    // Not 100% until git has counted the last file.
                    p.percent = Some(((c as f64 + file / 100.0) * 100.0 / t.max(1) as f64).min(99.0));
                }
            }
        }
        let kind = if p.label.contains("LFS") { "lfs" } else { "net" };
        let idx = match st.snap.phases.iter().rposition(|x| x.label == p.label && x.remote == p.remote && !x.done) {
            Some(i) => i,
            None => {
                // A new transfer phase: the ones before it have ended.
                if kind == "net" {
                    for x in st.snap.phases.iter_mut().filter(|x| x.kind == "net") {
                        x.done = true;
                    }
                }
                st.snap.phases.push(Phase { label: p.label.clone(), kind, remote: p.remote, ..Default::default() });
                st.snap.phases.len() - 1
            }
        };
        let ph = &mut st.snap.phases[idx];
        ph.percent = p.percent.or(ph.percent);
        ph.current = p.current.or(ph.current);
        ph.total = p.total.or(ph.total);
        if p.detail.is_some() {
            ph.detail = p.detail;
        }
        ph.done = p.done;
        true
    }

    /// One line of the GIT_LFS_PROGRESS file:
    /// "<direction> <n>/<files> <bytes done>/<size> <name>".
    pub fn feed_lfs(&self, line: &str) {
        let mut it = line.trim_end().splitn(4, ' ');
        let (Some(dir), Some(files), Some(bytes), Some(name)) = (it.next(), it.next(), it.next(), it.next()) else { return };
        let (Some((n, total)), Some((got, size))) = (files.split_once('/'), bytes.split_once('/')) else { return };
        let (Ok(n), Ok(total), Ok(got), Ok(size)) = (n.parse::<u64>(), total.parse::<u64>(), got.parse::<u64>(), size.parse::<u64>()) else { return };
        if !matches!(dir, "download" | "upload" | "checkout") {
            return; // "clean": git hashing a file it already has, no transfer
        }
        let mut st = self.state.lock().unwrap();
        if dir == "download" {
            // LFS files land in the working tree after the download.
            self.no_cancel(&mut st);
        }
        st.lfs_files.insert(name.to_string(), (got, size));
        let sum: u64 = st.lfs_files.values().map(|(g, _)| g).sum();
        let finished = st.lfs_files.values().filter(|(g, z)| g >= z).count() as u64;
        let label = lfs_label(dir);
        // This file is read a moment behind stderr, so the phase may already
        // be marked done there: keep filling in that one.
        let idx = match st.snap.phases.iter().rposition(|x| x.label == label) {
            Some(i) => i,
            None => {
                st.snap.phases.push(Phase { label: label.into(), kind: "lfs", ..Default::default() });
                st.snap.phases.len() - 1
            }
        };
        let file_pct = if size > 0 { got as f64 * 100.0 / size as f64 } else { 100.0 };
        // During a checkout git-lfs is handed one file at a time ("1/1"), so
        // git's own "Filtering content" count is the real total then.
        let (done_files, total) = match st.filter_count {
            Some((c, t)) if dir == "download" => (c, t),
            _ if total > 1 => (n.saturating_sub(1), total),
            _ => (finished.saturating_sub(u64::from(got >= size)), st.lfs_files.len() as u64),
        };
        let st_filter = st.filter_count;
        let ph = &mut st.snap.phases[idx];
        ph.total = Some(total);
        ph.current = Some(done_files.max(finished.min(total)));
        let pct = (done_files as f64 + file_pct / 100.0) * 100.0 / total.max(1) as f64;
        ph.percent = Some(if done_files < total { pct.min(99.0) } else { 100.0 });
        if st_filter.is_none() {
            ph.detail = Some(human_bytes(sum));
        }
        ph.file = Some(name.to_string());
        ph.file_percent = Some(file_pct);
        if got >= size {
            let verb = if dir == "upload" { "Uploaded" } else { "Downloaded" };
            push_log(&mut st, format!("{verb} {name} ({})", human_bytes(size)), None);
        }
    }

    /// One JSON line of the trace2 event stream: hooks starting and ending.
    pub fn feed_trace(&self, line: &str) {
        if !line.contains("\"child_") {
            return;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { return };
        let event = v.get("event").and_then(Value::as_str).unwrap_or("");
        let key = format!("{}/{}", v.get("sid").and_then(Value::as_str).unwrap_or(""), v.get("child_id").and_then(Value::as_u64).unwrap_or(0));
        let mut st = self.state.lock().unwrap();
        match event {
            "child_start" if v.get("child_class").and_then(Value::as_str) == Some("hook") => {
                let name = v.get("hook_name").and_then(Value::as_str).unwrap_or("git").to_string();
                if matches!(name.as_str(), "post-merge" | "post-checkout" | "post-rewrite") {
                    self.no_cancel(&mut st);
                }
                for x in st.snap.phases.iter_mut().filter(|x| x.kind == "net") {
                    x.done = true;
                }
                st.snap.phases.push(Phase { label: format!("Running {name} hook"), kind: "hook", ..Default::default() });
                let i = st.snap.phases.len() - 1;
                st.hooks.insert(key, i);
            }
            "child_exit" => {
                let Some(i) = st.hooks.remove(&key) else { return };
                let code = v.get("code").and_then(Value::as_i64).unwrap_or(0);
                let secs = v.get("t_rel").and_then(Value::as_f64).unwrap_or(0.0);
                let ph = &mut st.snap.phases[i];
                ph.done = true;
                ph.failed = code != 0;
                ph.detail = Some(if code == 0 { format!("{secs:.1} s") } else { format!("failed (exit {code})") });
            }
            _ => {}
        }
    }
}

fn push_log(st: &mut State, line: String, key: Option<String>) {
    let log = &mut st.snap.log;
    if key.is_some() && key == st.last_log_key && !log.is_empty() {
        *log.last_mut().unwrap() = line;
    } else {
        log.push(line);
        if log.len() > MAX_LOG {
            log.drain(..log.len() - MAX_LOG);
        }
    }
    st.last_log_key = key;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_git_progress() {
        let p = parse_progress("Receiving objects:  37% (237/650), 6.70 MiB | 3.00 MiB/s").unwrap();
        assert_eq!((p.percent, p.current, p.total, p.done, p.remote), (Some(37.0), Some(237), Some(650), false, false));
        assert_eq!(p.detail.as_deref(), Some("6.70 MiB | 3.00 MiB/s"));
        let p = parse_progress("remote: Counting objects: 100% (412/412), done.").unwrap();
        assert!(p.remote && p.done && p.label == "Counting objects");
        let p = parse_progress("remote: Enumerating objects: 412, done.").unwrap();
        assert_eq!((p.current, p.total, p.done), (Some(412), None, true));
        let p = parse_progress("Writing objects: 100% (1/1), 405 bytes | 405.00 KiB/s, done.").unwrap();
        assert_eq!(p.detail.as_deref(), Some("405 bytes | 405.00 KiB/s"));
        assert!(parse_progress("Downloading LFS objects:  45% (5/12), 191 MB | 60 MB/s").is_some());
        assert!(parse_progress("fatal: could not read Username").is_none());
        assert!(parse_progress("remote: Create a pull request for 'x' on GitHub by visiting:").is_none());
        assert!(parse_progress("To https://github.com/a/b.git").is_none());
        assert!(parse_progress("hint: Updates were rejected").is_none());
        assert!(parse_progress("Total 1 (delta 0), reused 0 (delta 0), pack-reused 0").is_none());
    }

    #[test]
    fn phases_and_log() {
        let g = begin("t1");
        let op = current().unwrap();
        assert!(op.feed_line("remote: Counting objects:  50% (1/2)"));
        assert!(op.feed_line("remote: Counting objects: 100% (2/2), done."));
        assert!(op.feed_line("Receiving objects:  10% (1/10)"));
        assert!(!op.feed_line("From https://example.com/a"));
        op.feed_lfs("clean 1/1 10/10 ignored.bin");
        op.feed_lfs("download 1/2 50/100 a.bin");
        op.feed_trace(r#"{"event":"child_start","sid":"s","child_id":3,"child_class":"hook","hook_name":"post-merge"}"#);
        op.feed_trace(r#"{"event":"child_exit","sid":"s","child_id":3,"code":0,"t_rel":1.25}"#);
        let s = snapshot("t1").unwrap();
        assert_eq!(s.phases.len(), 4);
        assert!(s.phases[0].done && s.phases[1].done);
        assert_eq!(s.phases[2].kind, "lfs");
        assert_eq!(s.phases[2].file_percent, Some(50.0));
        assert!(s.phases[3].done && s.phases[3].detail.as_deref().unwrap().ends_with(" s"));
        assert!(!s.cancellable); // post-merge hook
        assert_eq!(s.log.iter().filter(|l| l.contains("Counting objects")).count(), 1);
        g.finish(true);
        assert!(snapshot("t1").unwrap().done);
    }
}
