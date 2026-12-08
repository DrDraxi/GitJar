// No console window for the desktop app in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod api;
mod ci;
mod cli_token;
mod commit_config;
mod conflicts;
mod git;
mod github_auth;
mod history;
mod progress;
mod server;
mod workspace;
mod worktree;
mod launch;

use serde_json::Value;
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

/// Everything the UI needs from the machine goes through this one command.
#[tauri::command]
async fn api(route: String, args: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || api::dispatch(&route, &args))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.message)
}

/// Folder from `--open=<folder>` (what `gjar` passes) or a bare path argument.
fn open_arg(argv: &[String]) -> Option<PathBuf> {
    if let Some(v) = argv.iter().find_map(|a| a.strip_prefix("--open=")) {
        return Some(PathBuf::from(v));
    }
    argv.iter().skip(1).find(|a| !a.starts_with('-')).map(PathBuf::from)
}

fn encode_component(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Repo folder -> its graph. Any other folder -> remembered and the start screen.
fn route_for(folder: Option<PathBuf>) -> String {
    let Some(folder) = folder else { return "#/".into() };
    let folder = folder.to_string_lossy().into_owned();
    if let Ok(root) = git::resolve_repo(&folder) {
        return format!("#/local/{}", encode_component(&root.display().to_string()));
    }
    if let Ok(abs) = std::path::absolute(&folder) {
        let _ = workspace::add_folder(&abs.display().to_string());
    }
    "#/".into()
}

fn create_window(app: &AppHandle, route: &str) -> tauri::Result<()> {
    let n = app.webview_windows().len();
    let label = if n == 0 { "main".to_string() } else { format!("w{n}") };
    let init = format!("window.__GJ_ROUTE__ = {};", serde_json::to_string(route).unwrap());
    #[allow(unused_mut)]
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("GitJar")
        .inner_size(1440.0, 900.0)
        .min_inner_size(900.0, 560.0)
        .background_color(tauri::window::Color(14, 16, 22, 255))
        // Lets HTML drag-and-drop (tab reordering) work on Windows.
        .disable_drag_drop_handler()
        .initialization_script(&init);
    // Tabs live in the title bar: macOS keeps its traffic lights over the
    // page, elsewhere the page draws its own window buttons.
    #[cfg(target_os = "macos")]
    {
        builder = builder.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.decorations(false);
    }
    builder.build()?;
    Ok(())
}

fn main() {
    let argv: Vec<String> = std::env::args().collect();

    // Linux: WebKitGTK's DMA-BUF renderer shows a blank or flickering window
    // on many NVIDIA and some Wayland setups. Turn it off unless the person
    // already chose. Set before any thread starts, so this is safe.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    // Headless mode: serve the API (and optionally the built UI) over HTTP.
    if argv.iter().any(|a| a == "--serve") {
        let value = |flag: &str| argv.iter().position(|a| a == flag).and_then(|i| argv.get(i + 1)).cloned();
        let port = value("--port").and_then(|p| p.parse().ok()).unwrap_or(7420);
        server::run(port, value("--dist").map(PathBuf::from));
        return;
    }

    tauri::Builder::default()
        // `gjar` while the app is running: open the repo as a tab in the last used window.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let route = route_for(open_arg(&argv));
            let windows = app.webview_windows();
            let win = windows.values().find(|w| w.is_focused().unwrap_or(false)).or_else(|| windows.values().next());
            match win {
                Some(w) => {
                    let _ = app.emit_to(w.label(), "open-route", route);
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                }
                None => {
                    let _ = create_window(app, &route);
                }
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![api])
        // Closing the last window while git is pulling or pushing: git would
        // keep running unseen and hold the repository's locks. Ask first, and
        // stop it if the person closes anyway.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.app_handle().webview_windows().len() > 1 || progress::running_pids().is_empty() {
                    return;
                }
                api.prevent_close();
                use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
                let w = window.clone();
                window
                    .app_handle()
                    .dialog()
                    .message("Git is still working (pull, push, fetch or clone). Closing GitJar stops it, which can leave a pull half done.")
                    .title("Close GitJar?")
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCancelCustom("Stop git and close".into(), "Keep open".into()))
                    .show(move |close| {
                        if close {
                            progress::kill_all();
                            let _ = w.destroy();
                        }
                    });
            }
        })
        .setup(move |app| {
            create_window(app.handle(), &route_for(open_arg(&argv)))?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running GitJar");
}
