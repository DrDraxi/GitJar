//! "Sign in with GitHub" for the desktop app (and `--serve`), using the GitJar
//! GitHub App and GitHub's device flow: GitHub shows the user a code to approve
//! on github.com, the same way `gh auth login` works.
//!
//! GitHub's login endpoints don't allow calls from a web page (no CORS), so the
//! exchange happens here. The tokens are kept in the OS credential store
//! (Windows Credential Manager, macOS Keychain, Linux keyutils) and the UI only
//! ever gets the short-lived access token. Device-flow tokens can be refreshed
//! without a client secret, so the app ships no secret at all.
//!
//! Several GitHub accounts can be signed in at once: each is kept in its own
//! credential entry, `github.com:<login>`. The UI keeps the list of accounts
//! (its connections) and names the one it wants. Versions before 0.5 kept a
//! single sign-in under `github.com`; `migrate` moves that one over.

use crate::git::{ApiError, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const CONFIG: &str = include_str!("../../github-app.json");
const KEYRING_SERVICE: &str = "GitJar";
/// The single entry used before multiple accounts were supported.
const LEGACY_USER: &str = "github.com";
const USER_AGENT: &str = concat!("GitJar/", env!("CARGO_PKG_VERSION"));

/// Refresh tokens are single use, so only one refresh may run at a time.
static REFRESH: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize, Clone)]
struct Stored {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    /// Unix seconds; None = the token doesn't expire.
    #[serde(default)]
    expires_at: Option<u64>,
    #[serde(default)]
    refresh_expires_at: Option<u64>,
    login: String,
    #[serde(default)]
    avatar_url: Option<String>,
}

fn config(key: &str) -> String {
    let v: Value = serde_json::from_str(CONFIG).unwrap_or(Value::Null);
    v.get(key).and_then(Value::as_str).unwrap_or("").trim().to_string()
}

/// The GitHub App's client ID: `GITJAR_GITHUB_CLIENT_ID` at build time wins
/// over github-app.json (handy for testing with your own app).
fn client_id() -> Option<String> {
    let id = option_env!("GITJAR_GITHUB_CLIENT_ID").map(str::to_string).unwrap_or_else(|| config("clientId"));
    (!id.is_empty()).then_some(id)
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// GitHub logins are letters, digits and single hyphens; anything else isn't one.
fn valid_login(l: &str) -> bool {
    !l.is_empty() && l.len() <= 39 && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn entry_user(account: &str) -> String {
    format!("{LEGACY_USER}:{}", account.to_ascii_lowercase())
}

fn entry(user: &str) -> Option<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, user).ok()
}

fn load_user(user: &str) -> Option<Stored> {
    serde_json::from_str(&entry(user)?.get_password().ok()?).ok()
}

fn load(account: &str) -> Option<Stored> {
    if !valid_login(account) {
        return None;
    }
    load_user(&entry_user(account))
}

fn save(s: &Stored) -> Result<()> {
    if !valid_login(&s.login) {
        return Err(ApiError::server("GitHub didn't say which account signed in"));
    }
    let e = entry(&entry_user(&s.login)).ok_or_else(|| ApiError::server("The system credential store isn't available"))?;
    e.set_password(&serde_json::to_string(s).unwrap())
        .map_err(|err| ApiError::server(format!("Couldn't save the GitHub sign-in: {err}")))
}

fn forget_user(user: &str) {
    if let Some(e) = entry(user) {
        let _ = e.delete_credential();
    }
}

fn forget(account: &str) {
    if valid_login(account) {
        forget_user(&entry_user(account));
    }
}

fn alive(s: &Stored) -> bool {
    s.refresh_expires_at.map_or(true, |t| t > now()) || s.expires_at.map_or(true, |t| t > now())
}

/// Uses the system's TLS (SChannel on Windows), so certificates trusted by
/// Windows (e.g. a company proxy's) work, and honours HTTPS_PROXY.
pub(crate) fn agent() -> ureq::Agent {
    let mut b = ureq::AgentBuilder::new().timeout(Duration::from_secs(20)).user_agent(USER_AGENT).try_proxy_from_env(true);
    if let Ok(tls) = native_tls::TlsConnector::new() {
        b = b.tls_connector(std::sync::Arc::new(tls));
    }
    b.build()
}

/// POST a form to github.com/login/…; GitHub reports OAuth errors in the JSON
/// body (`error`), sometimes with a 4xx status, so both are returned as JSON.
fn post_form(url: &str, form: &[(&str, &str)]) -> Result<Value> {
    let res = agent().post(url).set("Accept", "application/json").send_form(form);
    let resp = match res {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(e) => return Err(ApiError::server(format!("Couldn't reach GitHub: {e}"))),
    };
    resp.into_json::<Value>().map_err(|e| ApiError::server(format!("Unexpected answer from GitHub: {e}")))
}

fn fetch_user(token: &str) -> Result<(String, Option<String>)> {
    let u: Value = agent()
        .get("https://api.github.com/user")
        .set("Accept", "application/vnd.github+json")
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .map_err(|e| ApiError::server(format!("Couldn't read your GitHub profile: {e}")))?
        .into_json()
        .map_err(|e| ApiError::server(e.to_string()))?;
    let login = u.get("login").and_then(Value::as_str).unwrap_or("").to_string();
    let avatar = u.get("avatar_url").and_then(Value::as_str).map(str::to_string);
    Ok((login, avatar))
}

/// Turn a token response into what we store. `prev` keeps the profile on refresh.
fn from_token_response(v: &Value, prev: Option<&Stored>) -> Result<Stored> {
    let access = v.get("access_token").and_then(Value::as_str).filter(|t| !t.is_empty());
    let Some(access) = access else {
        let msg = v.get("error_description").or_else(|| v.get("error")).and_then(Value::as_str).unwrap_or("no token");
        return Err(ApiError::server(format!("GitHub didn't issue a token: {msg}")));
    };
    let t = now();
    let secs = |k: &str| v.get(k).and_then(Value::as_u64).filter(|s| *s > 0).map(|s| t + s);
    let (login, avatar_url) = match prev {
        Some(p) => (p.login.clone(), p.avatar_url.clone()),
        None => fetch_user(access)?,
    };
    Ok(Stored {
        access_token: access.to_string(),
        refresh_token: v.get("refresh_token").and_then(Value::as_str).map(str::to_string),
        expires_at: secs("expires_in"),
        refresh_expires_at: secs("refresh_token_expires_in"),
        login,
        avatar_url,
    })
}

fn signed_in_json(s: &Stored) -> Value {
    json!({ "configured": true, "signedIn": true, "login": s.login, "avatarUrl": s.avatar_url, "installUrl": install_url() })
}

/// Whether `account` is still signed in here (never includes the token). With
/// no account, only says whether sign-in is available in this build.
pub fn status(account: &str) -> Value {
    if client_id().is_none() {
        return json!({ "configured": false, "signedIn": false });
    }
    match load(account) {
        Some(s) if alive(&s) => signed_in_json(&s),
        _ => json!({ "configured": true, "signedIn": false, "installUrl": install_url() }),
    }
}

/// Moves a sign-in saved by an older version (one account only) to its own
/// per-account entry, and says who it was. `signedIn: false` when there was none.
pub fn migrate() -> Value {
    let _guard = REFRESH.lock().unwrap_or_else(|e| e.into_inner());
    let Some(old) = load_user(LEGACY_USER) else {
        return json!({ "configured": client_id().is_some(), "signedIn": false });
    };
    if !alive(&old) || save(&old).is_err() {
        forget_user(LEGACY_USER);
        return json!({ "configured": client_id().is_some(), "signedIn": false });
    }
    forget_user(LEGACY_USER);
    signed_in_json(&old)
}

/// Step 1: ask GitHub for a code the user approves on github.com/login/device.
pub fn start() -> Result<Value> {
    let id = client_id().ok_or_else(|| ApiError::bad("GitHub sign-in isn't set up in this build"))?;
    let v = post_form("https://github.com/login/device/code", &[("client_id", &id)])?;
    if let Some(err) = v.get("error").and_then(Value::as_str) {
        let msg = match err {
            "device_flow_disabled" => "Device flow is turned off for the GitJar GitHub App. Enable it in the app's settings.".into(),
            _ => v.get("error_description").and_then(Value::as_str).unwrap_or(err).to_string(),
        };
        return Err(ApiError::server(msg));
    }
    if v.get("user_code").and_then(Value::as_str).is_none() {
        let msg = v.get("message").and_then(Value::as_str).unwrap_or("no code in the answer");
        return Err(ApiError::server(format!("GitHub didn't start the sign-in: {msg}")));
    }
    Ok(json!({
        "deviceCode": v.get("device_code"),
        "userCode": v.get("user_code"),
        "verificationUri": v.get("verification_uri"),
        "interval": v.get("interval").and_then(Value::as_u64).unwrap_or(5),
        "expiresIn": v.get("expires_in").and_then(Value::as_u64).unwrap_or(900),
    }))
}

/// Step 2, called every `interval` seconds until it isn't "pending".
pub fn poll(device_code: &str) -> Result<Value> {
    let id = client_id().ok_or_else(|| ApiError::bad("GitHub sign-in isn't set up in this build"))?;
    let v = post_form(
        "https://github.com/login/oauth/access_token",
        &[
            ("client_id", &id),
            ("device_code", device_code),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ],
    )?;
    match v.get("error").and_then(Value::as_str) {
        None => {
            let s = from_token_response(&v, None)?;
            save(&s)?;
            let mut out = signed_in_json(&s);
            out["status"] = json!("done");
            Ok(out)
        }
        Some("authorization_pending") => Ok(json!({ "status": "pending" })),
        Some("slow_down") => Ok(json!({ "status": "slow_down", "interval": v.get("interval") })),
        Some("expired_token") => Ok(json!({ "status": "expired" })),
        Some("access_denied") => Ok(json!({ "status": "denied" })),
        Some(other) => Err(ApiError::server(
            v.get("error_description").and_then(Value::as_str).unwrap_or(other).to_string(),
        )),
    }
}

/// `account`'s current access token for the UI, refreshed first if it's about to
/// expire. `{ token: null }` when not signed in or the sign-in can no longer be renewed.
pub fn token(account: &str) -> Value {
    let none = json!({ "token": null });
    if client_id().is_none() {
        return none;
    }
    let _guard = REFRESH.lock().unwrap_or_else(|e| e.into_inner());
    let Some(s) = load(account) else { return none };
    let fresh = s.expires_at.map_or(true, |t| t > now() + 120);
    let s = if fresh {
        s
    } else {
        match refresh(&s) {
            Ok(n) => n,
            Err(Some(())) => {
                // GitHub refused the refresh token: the sign-in is over.
                forget(account);
                return none;
            }
            // Offline etc.: hand out the old token while it's still valid.
            Err(None) if s.expires_at.is_some_and(|t| t > now()) => s,
            Err(None) => return none,
        }
    };
    json!({ "token": s.access_token, "login": s.login, "source": "app" })
}

/// Err(Some) = GitHub said no (sign in again), Err(None) = couldn't ask.
fn refresh(s: &Stored) -> std::result::Result<Stored, Option<()>> {
    let id = client_id().ok_or(None)?;
    let rt = s.refresh_token.as_deref().ok_or(Some(()))?;
    if s.refresh_expires_at.is_some_and(|t| t <= now()) {
        return Err(Some(()));
    }
    let v = post_form(
        "https://github.com/login/oauth/access_token",
        &[("client_id", &id), ("grant_type", "refresh_token"), ("refresh_token", rt)],
    )
    .map_err(|_| None)?;
    if v.get("error").is_some() {
        return Err(Some(()));
    }
    let n = from_token_response(&v, Some(s)).map_err(|_| None)?;
    save(&n).map_err(|_| None)?;
    Ok(n)
}

/// Forget `account`'s sign-in on this computer. (Revoking it on GitHub needs the
/// app's secret, so that's done at github.com/settings/apps/authorizations.)
pub fn sign_out(account: &str) -> Value {
    let _guard = REFRESH.lock().unwrap_or_else(|e| e.into_inner());
    forget(account);
    status(account)
}

/// Install link for private repos, when the app's URL name is configured.
pub fn install_url() -> Option<String> {
    let slug = config("appSlug");
    (!slug.is_empty()).then(|| format!("https://github.com/apps/{slug}/installations/new"))
}
