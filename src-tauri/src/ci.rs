//! GitHub Actions job logs. The API answers with a redirect to a storage
//! server that sends no CORS headers, so the webview can't read it; this
//! fetches it here and hands back the text.

use crate::git::{ApiError, Result};
use serde_json::{json, Value};
use std::io::Read;

/// Owner and repo names as GitHub allows them (keeps the URL on api.github.com).
fn valid(name: &str) -> bool {
    !name.is_empty() && name.len() <= 100 && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) && name != "." && name != ".."
}

/// Logs are capped so a runaway job can't fill the window's memory.
const MAX: u64 = 30 * 1024 * 1024;

pub fn job_log(owner: &str, repo: &str, job: u64, tokens: &[String]) -> Result<Value> {
    if !valid(owner) || !valid(repo) {
        return Err(ApiError::bad("Not a GitHub repository name"));
    }
    let url = format!("https://api.github.com/repos/{owner}/{repo}/actions/jobs/{job}/logs");
    // Each sign-in in turn, then none (public repos still need one, but the
    // error then says so).
    let mut tries: Vec<Option<&str>> = tokens.iter().filter(|t| !t.is_empty()).map(|t| Some(t.as_str())).collect();
    if tries.is_empty() {
        tries.push(None);
    }
    let mut last = String::new();
    for t in tries {
        // ureq follows the redirect and drops Authorization when it leaves api.github.com.
        let mut r = crate::github_auth::agent().get(&url).set("Accept", "application/vnd.github+json").set("X-GitHub-Api-Version", "2022-11-28");
        if let Some(t) = t {
            r = r.set("Authorization", &format!("Bearer {t}"));
        }
        match r.call() {
            Ok(resp) => {
                let mut buf = Vec::new();
                resp.into_reader().take(MAX).read_to_end(&mut buf).map_err(|e| ApiError::server(format!("Couldn't read the log: {e}")))?;
                return Ok(json!({ "text": String::from_utf8_lossy(&buf) }));
            }
            Err(ureq::Error::Status(code, resp)) => {
                let msg = resp.into_json::<Value>().ok().and_then(|v| v.get("message").and_then(Value::as_str).map(String::from)).unwrap_or_default();
                last = match code {
                    401 => "GitHub rejected the sign-in. Sign in again on the start screen.".into(),
                    403 if msg.to_lowercase().contains("not accessible") => {
                        "The sign-in isn't allowed to read Actions logs. The GitJar GitHub app needs \"Actions: Read\"; a fine-grained token needs \"Actions: Read\".".into()
                    }
                    404 | 410 => "The log isn't available: the job is still running, or its logs expired or were deleted.".into(),
                    _ if !msg.is_empty() => msg,
                    _ => format!("GitHub answered {code}"),
                };
                if !matches!(code, 401 | 403 | 404) {
                    break;
                }
            }
            Err(e) => return Err(ApiError::server(format!("Couldn't reach GitHub: {e}"))),
        }
    }
    Err(ApiError::server(last))
}

#[cfg(test)]
mod tests {
    use super::valid;

    #[test]
    fn names() {
        assert!(valid("DrDraxi") && valid("Git.Jar-1_x"));
        assert!(!valid("..") && !valid("a/b") && !valid("a?b") && !valid(""));
    }
}
