//! Borrow the token of an already signed-in `gh` / `glab` CLI, so private repos
//! work without asking for a token. It's handed only to the UI on this machine
//! and never written anywhere by git-jares.

use crate::git::quiet;
use serde_json::{json, Value};

fn valid_host(h: &str) -> bool {
    !h.is_empty() && h.chars().all(|c| c.is_ascii_alphanumeric() || ".-:".contains(c))
}

fn run(program: &str, args: &[&str]) -> Option<String> {
    let out = quiet(program).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let t = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!t.is_empty()).then_some(t)
}

pub fn cli_token(kind: &str, host: &str) -> Value {
    let (program, args, default_host): (&str, &[&str], &str) = match kind {
        "github" => ("gh", &["auth", "token", "--hostname"], "github.com"),
        "gitlab" => ("glab", &["config", "get", "token", "--host"], "gitlab.com"),
        _ => return json!({ "token": null }),
    };
    let host = if valid_host(host) { host } else { default_host };
    let mut all: Vec<&str> = args.to_vec();
    all.push(host);
    match run(program, &all) {
        Some(token) => json!({ "token": token, "source": program }),
        None => json!({ "token": null }),
    }
}
