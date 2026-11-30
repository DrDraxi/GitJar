//! `git-jares --serve`: the same API over HTTP for using local repos from a
//! normal browser (and for UI development). Listens on 127.0.0.1 only and
//! refuses requests whose Host or Origin isn't a loopback address, which
//! stops other websites (and DNS-rebinding tricks) from driving git here.

use crate::api;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use tiny_http::{Header, Method, Request, Response, Server};

const LOOPBACK: &[&str] = &["localhost", "127.0.0.1", "[::1]", "::1"];

fn hostname(host: &str) -> &str {
    if host.starts_with('[') {
        return host.split(']').next().map(|h| &host[..h.len() + 1]).unwrap_or(host);
    }
    host.split(':').next().unwrap_or(host)
}

fn header<'a>(req: &'a Request, name: &str) -> Option<&'a str> {
    req.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str())
}

fn is_local(req: &Request) -> bool {
    let host_ok = header(req, "Host").map(|h| LOOPBACK.contains(&hostname(h))).unwrap_or(false);
    let origin_ok = match header(req, "Origin") {
        None => true,
        Some(o) => {
            let rest = o.split_once("://").map(|(_, r)| r).unwrap_or("");
            LOOPBACK.contains(&hostname(rest.split('/').next().unwrap_or("")))
        }
    };
    host_ok && origin_ok
}

fn json(status: u16, body: String) -> Response<std::io::Cursor<Vec<u8>>> {
    Response::from_string(body)
        .with_status_code(status)
        .with_header(Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap())
        .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap())
}

fn mime(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "json" => "application/json",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn handle(mut req: Request, dist: Option<&Path>) {
    let url = req.url().to_string();
    let path = url.split('?').next().unwrap_or("/").to_string();

    if let Some(route) = path.strip_prefix("/api/") {
        if !is_local(&req) {
            let _ = req.respond(json(403, r#"{"error":"Local API is only available on this machine"}"#.into()));
            return;
        }
        let is_json = header(&req, "Content-Type").map(|c| c.contains("application/json")).unwrap_or(false);
        if *req.method() != Method::Post || !is_json {
            let _ = req.respond(json(405, r#"{"error":"POST JSON only"}"#.into()));
            return;
        }
        let mut body = String::new();
        if req.as_reader().take(1_000_000).read_to_string(&mut body).is_err() {
            let _ = req.respond(json(400, r#"{"error":"Bad body"}"#.into()));
            return;
        }
        let args: serde_json::Value = serde_json::from_str(&body).unwrap_or(serde_json::json!({}));
        let route = route.to_string();
        let resp = match api::dispatch(&route, &args) {
            Ok(v) => json(200, v.to_string()),
            Err(e) => json(e.status, serde_json::json!({ "error": e.message }).to_string()),
        };
        let _ = req.respond(resp);
        return;
    }

    let Some(dist) = dist else {
        let _ = req.respond(Response::from_string("Not found").with_status_code(404));
        return;
    };
    // Static UI files, with index.html as the fallback for anything else.
    let rel = PathBuf::from(path.trim_start_matches('/'));
    let safe = rel.components().all(|c| matches!(c, Component::Normal(_)));
    let mut file = if safe && !rel.as_os_str().is_empty() { dist.join(&rel) } else { dist.join("index.html") };
    if !file.is_file() {
        file = dist.join("index.html");
    }
    match std::fs::read(&file) {
        Ok(data) => {
            let _ = req.respond(Response::from_data(data).with_header(Header::from_bytes("Content-Type", mime(&file)).unwrap()));
        }
        Err(_) => {
            let _ = req.respond(Response::from_string("Not found; build the UI first (npm run build:web)").with_status_code(404));
        }
    }
}

pub fn run(port: u16, dist: Option<PathBuf>) {
    let server = match Server::http(("127.0.0.1", port)) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("git-jares: could not listen on port {port}: {e}");
            std::process::exit(1);
        }
    };
    println!("git-jares running at http://localhost:{port}");
    let dist: Option<&'static Path> = dist.map(|d| &*Box::leak(d.into_boxed_path()));
    for req in server.incoming_requests() {
        std::thread::spawn(move || handle(req, dist));
    }
}
