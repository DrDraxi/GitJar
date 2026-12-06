//! Open a local repo in a code editor or a terminal, and turn a folder into
//! a new repository (`git init`).

use crate::git::{assert_ref_name, run, run_ok, ApiError, Result};
use serde::Serialize;
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Serialize)]
pub struct Tool {
    id: &'static str,
    name: &'static str,
}

#[derive(Serialize)]
pub struct Tools {
    editors: Vec<Tool>,
    terminals: Vec<Tool>,
}

/// A program found on this computer, with the arguments that go before the path.
struct Launch {
    program: PathBuf,
    args: Vec<OsString>,
    /// Windows: give it a console window of its own (shells).
    #[cfg_attr(not(windows), allow(dead_code))]
    new_console: bool,
}

impl Launch {
    fn new(program: PathBuf) -> Self {
        Launch { program, args: Vec::new(), new_console: false }
    }
    fn arg(mut self, a: impl Into<OsString>) -> Self {
        self.args.push(a.into());
        self
    }
}

/// Look a command up on PATH (with PATHEXT on Windows, so `code` finds `code.cmd`).
fn which(name: &str) -> Option<PathBuf> {
    let p = Path::new(name);
    if p.components().count() > 1 || p.is_absolute() {
        return p.is_file().then(|| p.to_path_buf());
    }
    let exts: Vec<String> = if cfg!(windows) {
        let pe = env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
        let mut v: Vec<String> = pe.split(';').filter(|e| !e.is_empty()).map(|e| e.to_lowercase()).collect();
        if Path::new(name).extension().is_some() {
            v.insert(0, String::new());
        }
        v
    } else {
        vec![String::new()]
    };
    let path = env::var_os("PATH")?;
    for dir in env::split_paths(&path) {
        for ext in &exts {
            let c = dir.join(format!("{name}{ext}"));
            if c.is_file() {
                return Some(c);
            }
        }
    }
    None
}

/// Known install places on Windows, relative to %LOCALAPPDATA%, %ProgramFiles% and %ProgramFiles(x86)%.
fn win_installed(rel: &[&str]) -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let roots: Vec<PathBuf> = ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
        .iter()
        .filter_map(|v| env::var_os(v).map(PathBuf::from))
        .collect();
    for r in rel {
        for root in &roots {
            let c = root.join(r);
            if c.is_file() {
                return Some(c);
            }
        }
    }
    None
}

/// macOS: an app bundle in /Applications or ~/Applications, opened with `open -a`.
fn mac_app(app: &str) -> Option<Launch> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let home = dirs::home_dir().unwrap_or_default();
    let found = [PathBuf::from("/Applications"), home.join("Applications")]
        .iter()
        .any(|d| d.join(format!("{app}.app")).exists());
    found.then(|| Launch::new("open".into()).arg("-a").arg(app))
}

struct Editor {
    id: &'static str,
    name: &'static str,
    /// Command-line launchers on PATH.
    cli: &'static [&'static str],
    /// Windows: the program itself, under LOCALAPPDATA / Program Files.
    win: &'static [&'static str],
    /// macOS app bundle name.
    mac: &'static str,
}

const EDITORS: &[Editor] = &[
    Editor {
        id: "vscode",
        name: "VS Code",
        cli: &["code"],
        win: &[r"Programs\Microsoft VS Code\Code.exe", r"Microsoft VS Code\Code.exe"],
        mac: "Visual Studio Code",
    },
    Editor {
        id: "cursor",
        name: "Cursor",
        cli: &["cursor"],
        win: &[r"Programs\cursor\Cursor.exe", r"Programs\Cursor\Cursor.exe"],
        mac: "Cursor",
    },
    Editor {
        id: "windsurf",
        name: "Windsurf",
        cli: &["windsurf"],
        win: &[r"Programs\Windsurf\Windsurf.exe"],
        mac: "Windsurf",
    },
    Editor {
        id: "vscode-insiders",
        name: "VS Code Insiders",
        cli: &["code-insiders"],
        win: &[r"Programs\Microsoft VS Code Insiders\Code - Insiders.exe", r"Microsoft VS Code Insiders\Code - Insiders.exe"],
        mac: "Visual Studio Code - Insiders",
    },
    Editor { id: "zed", name: "Zed", cli: &["zed", "zeditor"], win: &[r"Programs\Zed\Zed.exe"], mac: "Zed" },
    Editor {
        id: "sublime",
        name: "Sublime Text",
        cli: &["subl"],
        win: &[r"Sublime Text\sublime_text.exe", r"Sublime Text 3\sublime_text.exe"],
        mac: "Sublime Text",
    },
    Editor { id: "rider", name: "Rider", cli: &["rider", "rider64"], win: &[], mac: "Rider" },
    Editor { id: "idea", name: "IntelliJ IDEA", cli: &["idea", "idea64"], win: &[], mac: "IntelliJ IDEA" },
];

fn find_editor(e: &Editor) -> Option<Launch> {
    // The program itself first on Windows: a .cmd launcher would flash a console.
    if let Some(p) = win_installed(e.win) {
        return Some(Launch::new(p));
    }
    if let Some(l) = mac_app(e.mac) {
        return Some(l);
    }
    e.cli.iter().find_map(|c| which(c)).map(Launch::new)
}

struct Terminal {
    id: &'static str,
    name: &'static str,
}

const TERMINALS: &[Terminal] = &[
    Terminal { id: "wt", name: "Windows Terminal" },
    Terminal { id: "pwsh", name: "PowerShell 7" },
    Terminal { id: "powershell", name: "Windows PowerShell" },
    Terminal { id: "cmd", name: "Command Prompt" },
    Terminal { id: "git-bash", name: "Git Bash" },
    Terminal { id: "terminal", name: "Terminal" },
    Terminal { id: "iterm", name: "iTerm" },
    Terminal { id: "ghostty", name: "Ghostty" },
    Terminal { id: "wezterm", name: "WezTerm" },
    Terminal { id: "kitty", name: "kitty" },
    Terminal { id: "alacritty", name: "Alacritty" },
    Terminal { id: "gnome-terminal", name: "GNOME Terminal" },
    Terminal { id: "konsole", name: "Konsole" },
    Terminal { id: "xfce4-terminal", name: "Xfce Terminal" },
    Terminal { id: "x-terminal-emulator", name: "Default terminal" },
    Terminal { id: "xterm", name: "xterm" },
];

fn git_bash() -> Option<PathBuf> {
    if let Some(p) = win_installed(&[r"Git\git-bash.exe", r"Programs\Git\git-bash.exe"]) {
        return Some(p);
    }
    // ...\Git\cmd\git.exe -> ...\Git\git-bash.exe
    let git = which("git")?;
    let p = git.parent()?.parent()?.join("git-bash.exe");
    p.is_file().then_some(p)
}

/// How to open terminal `id` in `dir`; None if it isn't on this computer.
fn find_terminal(id: &str, dir: &Path) -> Option<Launch> {
    let d = dir.as_os_str().to_owned();
    let with_dir = |flag: &str| {
        let mut s = OsString::from(flag);
        s.push(&d);
        s
    };
    let shell = |name: &str| {
        which(name).map(|p| Launch { program: p, args: Vec::new(), new_console: true })
    };
    if cfg!(windows) {
        return match id {
            "wt" => which("wt").map(|p| Launch::new(p).arg("-d").arg(&d)),
            "pwsh" => shell("pwsh").map(|l| l.arg("-NoLogo").arg("-NoExit")),
            "powershell" => shell("powershell").map(|l| l.arg("-NoLogo").arg("-NoExit")),
            "cmd" => shell("cmd").map(|l| l.arg("/K")),
            "git-bash" => git_bash().map(|p| Launch::new(p).arg(with_dir("--cd="))),
            "wezterm" => which("wezterm").map(|p| Launch::new(p).arg("start").arg("--cwd").arg(&d)),
            "alacritty" => which("alacritty").map(|p| Launch::new(p).arg("--working-directory").arg(&d)),
            _ => None,
        };
    }
    if cfg!(target_os = "macos") {
        return match id {
            "terminal" => mac_app("Terminal").or_else(|| Some(Launch::new("open".into()).arg("-a").arg("Terminal"))).map(|l| l.arg(&d)),
            "iterm" => mac_app("iTerm").map(|l| l.arg(&d)),
            "ghostty" => mac_app("Ghostty").map(|l| l.arg(&d)),
            "wezterm" => mac_app("WezTerm").map(|l| l.arg(&d)),
            "kitty" => mac_app("kitty").map(|l| l.arg(&d)),
            "alacritty" => mac_app("Alacritty").map(|l| l.arg(&d)),
            _ => None,
        };
    }
    let found = |name: &str| which(name).map(Launch::new);
    match id {
        "gnome-terminal" => found("gnome-terminal").map(|l| l.arg(with_dir("--working-directory="))),
        "konsole" => found("konsole").map(|l| l.arg("--workdir").arg(&d)),
        "xfce4-terminal" => found("xfce4-terminal").map(|l| l.arg(with_dir("--working-directory="))),
        "kitty" => found("kitty").map(|l| l.arg("--directory").arg(&d)),
        "alacritty" => found("alacritty").map(|l| l.arg("--working-directory").arg(&d)),
        "wezterm" => found("wezterm").map(|l| l.arg("start").arg("--cwd").arg(&d)),
        "ghostty" => found("ghostty").map(|l| l.arg(with_dir("--working-directory="))),
        // These start in the folder they are started from.
        "x-terminal-emulator" | "xterm" => found(id),
        _ => None,
    }
}

/// Editors and terminals installed on this computer, best first.
pub fn tools() -> Tools {
    let editors = EDITORS.iter().filter(|e| find_editor(e).is_some()).map(|e| Tool { id: e.id, name: e.name }).collect();
    let here = env::temp_dir();
    let terminals = TERMINALS.iter().filter(|t| find_terminal(t.id, &here).is_some()).map(|t| Tool { id: t.id, name: t.name }).collect();
    Tools { editors, terminals }
}

/// Split a command line, keeping "quoted parts" together.
fn split_command(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;
    for c in s.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => cur.push(c),
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                started = true;
            }
            None if c.is_whitespace() => {
                if started || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                    started = false;
                }
            }
            None => cur.push(c),
        }
    }
    if started || !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// A command you typed in Settings: `{path}` is replaced by the folder
/// (or the file), and the folder is added at the end when it isn't there.
fn custom(command: &str, target: &Path) -> Result<Launch> {
    let parts = split_command(command.trim());
    let Some((prog, rest)) = parts.split_first() else {
        return Err(ApiError::bad("Type the command to run in Settings first"));
    };
    let program = which(prog).ok_or_else(|| ApiError::bad(format!("Can't find {prog} on this computer")))?;
    let t = target.to_string_lossy();
    let mut l = Launch::new(program);
    let mut used = false;
    for a in rest {
        if a.contains("{path}") {
            used = true;
            l = l.arg(a.replace("{path}", &t));
        } else {
            l = l.arg(a);
        }
    }
    if !used {
        l = l.arg(target.as_os_str());
    }
    Ok(l)
}

fn spawn(l: Launch, dir: &Path) -> Result<String> {
    let mut c = Command::new(&l.program);
    c.args(&l.args).current_dir(dir);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let script = l.program.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
        if l.new_console {
            c.creation_flags(0x0000_0010); // CREATE_NEW_CONSOLE
        } else if script {
            c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flash for code.cmd and friends
        }
    }
    let name = l.program.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut child = c.spawn().map_err(|e| ApiError::server(format!("Could not start {name}: {e}")))?;
    // Reap it when it exits; we never wait for it.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(String::new())
}

/// Open the repo (and optionally one of its files) in a code editor.
/// `editor`: an id from `tools()`, "auto" (first one installed), or "custom".
pub fn open_editor(root: &Path, editor: &str, command: &str, file: &str) -> Result<String> {
    let file_path = if file.is_empty() { None } else { Some(crate::worktree::file_in_repo(root, file)?) };
    let l = if editor == "custom" {
        custom(command, file_path.as_deref().unwrap_or(root))?
    } else {
        let pick = EDITORS.iter().filter(|e| editor == "auto" || editor.is_empty() || e.id == editor);
        let mut found = None;
        for e in pick {
            if let Some(l) = find_editor(e) {
                found = Some(l);
                break;
            }
        }
        let l = found.ok_or_else(|| {
            ApiError::bad(match EDITORS.iter().find(|e| e.id == editor) {
                Some(e) => format!("{} isn't installed on this computer (or GitJar can't find it). Pick another editor in Settings.", e.name),
                None => "No code editor found. Install VS Code, or pick an editor in Settings.".to_string(),
            })
        })?;
        let l = l.arg(root.as_os_str());
        match file_path {
            Some(f) => l.arg(f.as_os_str()),
            None => l,
        }
    };
    spawn(l, root)
}

/// Open a terminal in the repo folder. `terminal`: an id from `tools()`,
/// "auto" (the usual one for this system), or "custom".
pub fn open_terminal(root: &Path, terminal: &str, command: &str) -> Result<String> {
    let l = if terminal == "custom" {
        custom(command, root)?
    } else if terminal.is_empty() || terminal == "auto" {
        let order: &[&str] = if cfg!(windows) {
            &["wt", "pwsh", "powershell", "cmd"]
        } else if cfg!(target_os = "macos") {
            &["terminal"]
        } else {
            &["x-terminal-emulator", "gnome-terminal", "konsole", "xfce4-terminal", "kitty", "alacritty", "wezterm", "ghostty", "xterm"]
        };
        order
            .iter()
            .find_map(|id| find_terminal(id, root))
            .ok_or_else(|| ApiError::bad("No terminal found. Pick one in Settings."))?
    } else {
        find_terminal(terminal, root).ok_or_else(|| {
            let name = TERMINALS.iter().find(|t| t.id == terminal).map(|t| t.name).unwrap_or(terminal);
            ApiError::bad(format!("{name} isn't on this computer (or GitJar can't find it). Pick another terminal in Settings."))
        })?
    };
    spawn(l, root)
}

#[derive(Serialize)]
pub struct InitResult {
    path: String,
    committed: bool,
    /// Set when the repo was made but the first commit failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
}

/// `git init` a folder (made if missing), on branch `branch`, optionally
/// with a .gitignore and a first commit of everything in it.
pub fn init(folder: &str, branch: &str, gitignore: &str, first_commit: bool) -> Result<InitResult> {
    let folder = folder.trim();
    if folder.is_empty() {
        return Err(ApiError::bad("Choose a folder"));
    }
    let dir = std::path::absolute(folder).map_err(|_| ApiError::bad(format!("Bad path: {folder}")))?;
    if dir.exists() && !dir.is_dir() {
        return Err(ApiError::bad(format!("Not a folder: {}", dir.display())));
    }
    let branch = branch.trim();
    let branch = if branch.is_empty() { "main" } else { assert_ref_name(branch).map_err(|_| ApiError::bad("That isn't a valid branch name"))? };
    if dir.join(".git").exists() {
        return Err(ApiError::bad(format!("{} is already a git repository", dir.display())));
    }
    std::fs::create_dir_all(&dir).map_err(|e| ApiError::server(format!("Could not create {}: {e}", dir.display())))?;
    run(&dir, &["init", "-q"])?;
    // `init -b` needs git 2.28; this works everywhere.
    run(&dir, &["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")])?;
    if !gitignore.trim().is_empty() {
        let p = dir.join(".gitignore");
        if !p.exists() {
            let mut text = gitignore.trim_end().to_string();
            text.push('\n');
            std::fs::write(&p, text).map_err(|e| ApiError::server(format!("Could not write .gitignore: {e}")))?;
        }
    }
    let mut committed = false;
    let mut note = None;
    if first_commit {
        let r = crate::worktree::stage(&dir, &[]).and_then(|_| {
            if run_ok(&dir, &["diff", "--cached", "--name-only", "-z"]).is_empty() {
                Err(ApiError::bad("The folder is empty, so there was nothing to commit yet"))
            } else {
                crate::worktree::commit(&dir, "Initial commit", false)
            }
        });
        match r {
            Ok(_) => committed = true,
            Err(e) => note = Some(e.message),
        }
    }
    Ok(InitResult { path: dir.to_string_lossy().into_owned(), committed, note })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_commands() {
        assert_eq!(split_command(r#"code -n {path}"#), vec!["code", "-n", "{path}"]);
        assert_eq!(split_command(r#""C:\Program Files\X\x.exe" --dir "{path}""#), vec![r"C:\Program Files\X\x.exe", "--dir", "{path}"]);
        assert_eq!(split_command("  a  ''  b "), vec!["a", "", "b"]);
    }

    #[test]
    fn init_and_first_commit() {
        let dir = env::temp_dir().join(format!("gj-init-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.txt"), "hi\n").unwrap();
        std::fs::write(dir.join("b.log"), "x\n").unwrap();
        // Tests can't rely on a global git identity.
        env::set_var("GIT_AUTHOR_NAME", "t");
        env::set_var("GIT_AUTHOR_EMAIL", "t@example.com");
        env::set_var("GIT_COMMITTER_NAME", "t");
        env::set_var("GIT_COMMITTER_EMAIL", "t@example.com");
        let r = init(dir.to_str().unwrap(), "trunk", "*.log", true).unwrap();
        assert!(r.committed, "{:?}", r.note);
        assert_eq!(run(&dir, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap().trim(), "trunk");
        let files = run(&dir, &["ls-files"]).unwrap();
        assert!(files.contains("a.txt") && files.contains(".gitignore") && !files.contains("b.log"));
        assert!(init(dir.to_str().unwrap(), "main", "", false).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
