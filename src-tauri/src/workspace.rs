//! Folders you add + repositories found by scanning your home folder.
//! Settings live in ~/.gitjar/config.json (moved from ~/.git-jares).

use crate::git::{ApiError, Result};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Folders that are huge, generated, or system-owned and never hold your repos.
const SKIP: &[&str] = &[
    "node_modules", "bower_components", "vendor", "Library", "Temp", "obj", "Logs", "venv", "__pycache__",
    "AppData", "Application Data", "Local Settings", "Program Files", "Program Files (x86)", "ProgramData",
    "Windows", "System Volume Information",
    // package managers / toolchains that keep their own git checkouts
    "scoop", "go", "miniconda3", "anaconda3", "vcpkg_installed",
];

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    folders: Vec<String>,
    discovered: Vec<String>,
    scanned_at: Option<i64>,
}

fn config_path() -> PathBuf {
    let home = dirs::home_dir().unwrap_or_default();
    let p = home.join(".gitjar").join("config.json");
    // Carry settings over from before the rename to GitJar.
    if !p.exists() {
        let old = home.join(".git-jares").join("config.json");
        if old.exists() {
            if let Some(dir) = p.parent() {
                let _ = fs::create_dir_all(dir);
            }
            let _ = fs::copy(&old, &p);
        }
    }
    p
}

fn read_config() -> Config {
    fs::read_to_string(config_path()).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn write_config(c: &Config) -> Result<()> {
    let p = config_path();
    if let Some(dir) = p.parent() {
        fs::create_dir_all(dir).map_err(|e| ApiError::server(e.to_string()))?;
    }
    fs::write(&p, serde_json::to_string_pretty(c).unwrap()).map_err(|e| ApiError::server(e.to_string()))
}

fn key(p: &str) -> String {
    if cfg!(windows) { p.to_lowercase() } else { p.to_string() }
}

fn inside(child: &str, parent: &str) -> bool {
    let (c, p) = (key(child), key(parent.trim_end_matches(['\\', '/'])));
    c == p || c.starts_with(&format!("{p}{}", std::path::MAIN_SEPARATOR))
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Breadth-first search for folders containing `.git`; does not descend into repos.
pub fn find_repos(root: &Path, max_depth: usize, deadline: Instant, limit: usize) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut queue = VecDeque::from([(root.to_path_buf(), 0usize)]);
    while let Some((dir, depth)) = queue.pop_front() {
        if found.len() >= limit || Instant::now() > deadline {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        let entries: Vec<_> = entries.flatten().collect();
        if entries.iter().any(|e| e.file_name() == ".git") {
            found.push(dir);
            continue;
        }
        if depth >= max_depth {
            continue;
        }
        for e in entries {
            let Ok(ft) = e.file_type() else { continue };
            if !ft.is_dir() || ft.is_symlink() {
                continue;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name.starts_with('$') || SKIP.contains(&name.as_str()) {
                continue;
            }
            queue.push_back((e.path(), depth + 1));
        }
    }
    found
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSummary {
    path: String,
    name: String,
    branch: Option<String>,
    last_active: i64,
}

/// Branch and last activity read straight from .git files (no git process per repo).
pub fn summarize(repo: &Path) -> Option<RepoSummary> {
    let mut git_dir = repo.join(".git");
    let meta = fs::metadata(&git_dir).ok()?;
    if meta.is_file() {
        let text = fs::read_to_string(&git_dir).ok()?;
        let target = text.trim().strip_prefix("gitdir:")?.trim().to_string();
        git_dir = repo.join(target);
    }
    let branch = fs::read_to_string(git_dir.join("HEAD")).ok().map(|h| {
        let h = h.trim();
        h.strip_prefix("ref: refs/heads/").map(String::from).unwrap_or_else(|| h.chars().take(7).collect())
    });
    let last_active = ["logs/HEAD", "index", "HEAD", "FETCH_HEAD"]
        .iter()
        .filter_map(|f| fs::metadata(git_dir.join(f)).and_then(|m| m.modified()).ok())
        .filter_map(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .max()
        .unwrap_or(0);
    Some(RepoSummary {
        path: repo.display().to_string(),
        name: repo.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        branch,
        last_active,
    })
}

fn by_activity(list: &mut [RepoSummary]) {
    list.sort_by(|a, b| b.last_active.cmp(&a.last_active).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
}

#[derive(Serialize)]
pub struct Folder {
    path: String,
    repos: Vec<RepoSummary>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    folders: Vec<Folder>,
    discovered: Vec<RepoSummary>,
    scanned_at: Option<i64>,
    home: String,
}

pub fn get_workspace() -> Workspace {
    let config = read_config();
    let deadline = Instant::now() + Duration::from_secs(6);
    let folders = std::thread::scope(|s| {
        let handles: Vec<_> = config
            .folders
            .iter()
            .map(|f| {
                s.spawn(move || {
                    let mut repos: Vec<_> = find_repos(Path::new(f), 3, deadline, 800).iter().filter_map(|p| summarize(p)).collect();
                    by_activity(&mut repos);
                    Folder { path: f.clone(), repos }
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let mut discovered: Vec<_> = config
        .discovered
        .iter()
        .filter(|d| !config.folders.iter().any(|f| inside(d, f)))
        .filter_map(|d| summarize(Path::new(d)))
        .collect();
    by_activity(&mut discovered);
    Workspace {
        folders,
        discovered,
        scanned_at: config.scanned_at,
        home: dirs::home_dir().map(|h| h.display().to_string()).unwrap_or_default(),
    }
}

fn assert_folder(p: &str) -> Result<String> {
    let p = p.trim();
    if !Path::new(p).is_absolute() {
        return Err(ApiError::bad("Give a full folder path"));
    }
    let abs = std::path::absolute(p).map_err(|_| ApiError::bad("Bad path"))?;
    if !abs.is_dir() {
        return Err(ApiError::not_found(format!("Folder not found: {}", abs.display())));
    }
    Ok(abs.display().to_string().trim_end_matches(['\\', '/']).to_string())
}

pub fn add_folder(p: &str) -> Result<Workspace> {
    let abs = assert_folder(p)?;
    let mut config = read_config();
    if !config.folders.iter().any(|f| key(f) == key(&abs)) {
        config.folders.push(abs);
    }
    write_config(&config)?;
    Ok(get_workspace())
}

pub fn remove_folder(p: &str) -> Result<Workspace> {
    let mut config = read_config();
    config.folders.retain(|f| key(f) != key(p));
    write_config(&config)?;
    Ok(get_workspace())
}

/// Scan the home folder for repositories and remember what was found.
pub fn discover() -> Result<Workspace> {
    let home = dirs::home_dir().ok_or_else(|| ApiError::server("No home folder"))?;
    let found = find_repos(&home, 4, Instant::now() + Duration::from_secs(10), 600);
    let mut config = read_config();
    config.discovered = found.iter().map(|p| p.display().to_string()).collect();
    config.scanned_at = Some(now_ms());
    write_config(&config)?;
    Ok(get_workspace())
}
