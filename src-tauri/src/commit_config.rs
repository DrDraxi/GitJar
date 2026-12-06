//! Per-repo commit identity and signing (git config --local), and the people
//! who committed to the repo (for the co-author picker).

use crate::git::{run, run_ok, ApiError, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Value {
    /// Set in this repo's .git/config.
    local: String,
    /// What git uses when the repo sets nothing (global / system config).
    inherited: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitConfig {
    name: Value,
    email: Value,
    /// commit.gpgsign: "true" / "false" / "" (unset)
    sign: Value,
    /// gpg.format: "openpgp" (default), "ssh" or "x509"
    format: Value,
    /// user.signingkey: GPG key id, or SSH public key / path to it
    key: Value,
}

fn get(root: &Path, scope: &str, key: &str) -> String {
    run_ok(root, &["config", scope, "--get", key]).trim().to_string()
}

/// What the repo sets, and what applies without it (git's own lookup with the
/// repo's file left out).
fn value(root: &Path, key: &str) -> Value {
    let local = get(root, "--local", key);
    let mut inherited = get(root, "--global", key);
    if inherited.is_empty() {
        inherited = get(root, "--system", key);
    }
    Value { local, inherited }
}

pub fn get_config(root: &Path) -> CommitConfig {
    std::thread::scope(|s| {
        let v = |k: &'static str| s.spawn(move || value(root, k));
        let (n, e, g, f, k) = (v("user.name"), v("user.email"), v("commit.gpgsign"), v("gpg.format"), v("user.signingkey"));
        CommitConfig {
            name: n.join().unwrap_or_default(),
            email: e.join().unwrap_or_default(),
            sign: g.join().unwrap_or_default(),
            format: f.join().unwrap_or_default(),
            key: k.join().unwrap_or_default(),
        }
    })
}

/// Fields that are present are set in .git/config; an empty string removes
/// the repo's own value (falls back to the global one).
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    name: Option<String>,
    email: Option<String>,
    sign: Option<String>,
    format: Option<String>,
    key: Option<String>,
}

fn set(root: &Path, key: &str, val: &str) -> Result<()> {
    let val = val.trim();
    if val.chars().any(|c| c.is_control()) {
        return Err(ApiError::bad(format!("{key} can't contain line breaks")));
    }
    if val.is_empty() {
        // Exit code 5: wasn't set. Fine.
        let _ = run(root, &["config", "--local", "--unset-all", key]);
        return Ok(());
    }
    run(root, &["config", "--local", key, val])?;
    Ok(())
}

pub fn set_config(root: &Path, u: &Update) -> Result<CommitConfig> {
    if let Some(sign) = &u.sign {
        if !matches!(sign.as_str(), "" | "true" | "false") {
            return Err(ApiError::bad("Signing is on, off, or as in global settings"));
        }
    }
    if let Some(f) = &u.format {
        if !matches!(f.as_str(), "" | "openpgp" | "ssh" | "x509") {
            return Err(ApiError::bad("Unknown signing format"));
        }
    }
    if let Some(e) = &u.email {
        let e = e.trim();
        if !e.is_empty() && (!e.contains('@') || e.contains(['<', '>'])) {
            return Err(ApiError::bad("That doesn't look like an email address"));
        }
    }
    if let Some(n) = &u.name {
        if n.contains(['<', '>']) {
            return Err(ApiError::bad("Names can't contain < or >"));
        }
    }
    for (key, v) in [("user.name", &u.name), ("user.email", &u.email), ("commit.gpgsign", &u.sign), ("gpg.format", &u.format), ("user.signingkey", &u.key)] {
        if let Some(v) = v {
            set(root, key, v)?;
        }
    }
    Ok(get_config(root))
}

#[derive(Serialize)]
pub struct Person {
    name: String,
    email: String,
    commits: u32,
}

/// Authors and co-authors of recent commits on any branch, most active first.
pub fn people(root: &Path) -> Vec<Person> {
    let out = run_ok(root, &["log", "--branches", "--remotes", "HEAD", "-n", "3000", "--no-merges", "--format=%an%x1f%ae%x1f%(trailers:key=Co-authored-by,valueonly,separator=%x1e)"]);
    let mut by_email: HashMap<String, Person> = HashMap::new();
    let mut add = |name: &str, email: &str| {
        let (name, email) = (name.trim(), email.trim());
        if email.is_empty() || name.is_empty() {
            return;
        }
        let p = by_email.entry(email.to_lowercase()).or_insert_with(|| Person { name: name.into(), email: email.into(), commits: 0 });
        p.commits += 1;
    };
    for line in out.lines() {
        let mut f = line.split('\x1f');
        let (name, email, co) = (f.next().unwrap_or(""), f.next().unwrap_or(""), f.next().unwrap_or(""));
        add(name, email);
        for c in co.split('\x1e').filter(|c| !c.trim().is_empty()) {
            // "Name <email>"
            if let (Some(lt), Some(gt)) = (c.find('<'), c.rfind('>')) {
                if lt < gt {
                    add(&c[..lt], &c[lt + 1..gt]);
                }
            }
        }
    }
    let mut list: Vec<Person> = by_email.into_values().collect();
    list.sort_by(|a, b| b.commits.cmp(&a.commits).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    list.truncate(300);
    list
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn repo() -> std::path::PathBuf {
        let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("gj-cfg-{n}"));
        std::fs::create_dir_all(&dir).unwrap();
        let g = |a: &[&str]| assert!(Command::new("git").current_dir(&dir).args(a).output().unwrap().status.success());
        g(&["init", "-q"]);
        g(&["-c", "user.name=Ann", "-c", "user.email=ann@x", "commit", "-q", "--allow-empty", "-m", "a\n\nCo-authored-by: Bob <bob@x>"]);
        g(&["-c", "user.name=Ann", "-c", "user.email=ann@x", "commit", "-q", "--allow-empty", "-m", "b"]);
        dir
    }

    #[test]
    fn set_and_unset_local_identity_and_signing() {
        let dir = repo();
        let c = set_config(&dir, &Update { name: Some("Repo Name".into()), email: Some("r@x".into()), sign: Some("true".into()), format: Some("ssh".into()), key: Some("~/.ssh/id_ed25519.pub".into()) }).unwrap();
        assert_eq!(c.name.local, "Repo Name");
        assert_eq!(c.sign.local, "true");
        assert_eq!(c.format.local, "ssh");
        let c = set_config(&dir, &Update { name: Some("".into()), sign: Some("".into()), ..Default::default() }).unwrap();
        assert_eq!(c.name.local, "");
        assert_eq!(c.sign.local, "");
        assert_eq!(c.email.local, "r@x");
        assert!(set_config(&dir, &Update { email: Some("nope".into()), ..Default::default() }).is_err());
        assert!(set_config(&dir, &Update { name: Some("a\nb".into()), ..Default::default() }).is_err());
        assert!(set_config(&dir, &Update { format: Some("pgp2".into()), ..Default::default() }).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn people_include_co_authors() {
        let dir = repo();
        let p = people(&dir);
        assert_eq!(p[0].email, "ann@x");
        assert_eq!(p[0].commits, 2);
        assert!(p.iter().any(|x| x.email == "bob@x" && x.name == "Bob"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
