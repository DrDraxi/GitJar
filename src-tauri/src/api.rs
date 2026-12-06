//! One entry point for everything the UI asks of the machine. Used by the
//! desktop app (Tauri command) and by the local HTTP server (browser mode).

use crate::git::{self, ApiError, Result};
use crate::workspace;
use crate::worktree as wt;
use serde_json::{json, Value};

fn s<'a>(args: &'a Value, name: &str) -> Result<&'a str> {
    args.get(name).and_then(Value::as_str).ok_or_else(|| ApiError::bad(format!("Missing \"{name}\"")))
}

fn opt<'a>(args: &'a Value, name: &str) -> &'a str {
    args.get(name).and_then(Value::as_str).unwrap_or("")
}

fn paths(args: &Value) -> Vec<String> {
    args.get("paths")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default()
}

fn flag(args: &Value, name: &str) -> bool {
    args.get(name).and_then(Value::as_bool).unwrap_or(false)
}

/// The connections' sign-ins the UI offers for each https remote.
fn remote_auths(args: &Value) -> Vec<git::RemoteAuth> {
    args.get("remotes").cloned().and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default()
}

fn out(r: Result<String>) -> Result<Value> {
    Ok(json!({ "output": r? }))
}

fn to_json<T: serde::Serialize>(v: T) -> Result<Value> {
    serde_json::to_value(v).map_err(|e| ApiError::server(e.to_string()))
}

/// Requests that carry an `opId` report live progress under that id (see
/// `progress.rs`); `op/progress` and `op/cancel` read and stop them.
pub fn dispatch(route: &str, args: &Value) -> Result<Value> {
    match route {
        "op/progress" => return to_json(crate::progress::snapshot(s(args, "id")?)),
        "op/cancel" => return Ok(json!({ "ok": crate::progress::cancel(s(args, "id")?) })),
        _ => {}
    }
    match args.get("opId").and_then(Value::as_str).filter(|id| crate::progress::valid_id(id)) {
        Some(id) => {
            let guard = crate::progress::begin(id);
            let r = dispatch_inner(route, args);
            guard.finish(r.is_ok());
            r
        }
        None => dispatch_inner(route, args),
    }
}

fn dispatch_inner(route: &str, args: &Value) -> Result<Value> {
    let repo = || git::resolve_repo(s(args, "path")?);
    match route {
        "health" => Ok(json!({ "ok": true, "app": "gitjar" })),
        "repo" => to_json(git::get_repo(&repo()?)?),
        "log" => to_json(git::get_log(&repo()?, args.get("limit").and_then(Value::as_u64))?),
        "commit" => to_json(git::get_commit(&repo()?, s(args, "sha")?)?),
        "compare" => to_json(git::compare(&repo()?, s(args, "base")?, s(args, "head")?, flag(args, "direct"))?),
        "launch/tools" => to_json(crate::launch::tools()),
        "launch/editor" => out(crate::launch::open_editor(&repo()?, opt(args, "editor"), opt(args, "command"), opt(args, "file"))),
        "launch/terminal" => out(crate::launch::open_terminal(&repo()?, opt(args, "terminal"), opt(args, "command"))),
        "init" => to_json(crate::launch::init(s(args, "folder")?, opt(args, "branch"), opt(args, "gitignore"), flag(args, "commit"))?),
        "wip" => to_json(wt::working_copy(&repo()?)?),
        "stage" => out(wt::stage(&repo()?, &paths(args))),
        "unstage" => out(wt::unstage(&repo()?, &paths(args))),
        "discard" => out(wt::discard(&repo()?, &paths(args), flag(args, "worktreeOnly"))),
        "apply-patch" => out(wt::apply_patch(&repo()?, s(args, "patch")?, flag(args, "cached"), flag(args, "reverse"))),
        "commit-changes" => out(wt::commit(&repo()?, opt(args, "message"), flag(args, "amend"))),
        "last-message" => Ok(json!({ "message": wt::last_message(&repo()?) })),
        "resolve" => out(wt::resolve(&repo()?, &paths(args), s(args, "how")?)),
        "conflict/versions" => to_json(crate::conflicts::versions(&repo()?, s(args, "file")?)?),
        "conflict/save" => out(crate::conflicts::save(&repo()?, s(args, "file")?, s(args, "content")?, flag(args, "mark"))),
        "conflict/restart" => out(crate::conflicts::restart(&repo()?, s(args, "file")?)),
        "conflict/mergetool" => {
            let root = repo()?;
            let file = s(args, "file")?;
            let output = crate::conflicts::launch(&root, file, opt(args, "tool"))?;
            Ok(json!({ "output": output, "resolved": !crate::conflicts::still_conflicted(&root, file) }))
        }
        "commit-config" => to_json(crate::commit_config::get_config(&repo()?)),
        "commit-config/set" => {
            let u: crate::commit_config::Update = serde_json::from_value(args.get("set").cloned().unwrap_or_default()).map_err(|e| ApiError::bad(e.to_string()))?;
            to_json(crate::commit_config::set_config(&repo()?, &u)?)
        }
        "people" => to_json(crate::commit_config::people(&repo()?)),
        "open-file" => out(wt::open_file(&repo()?, s(args, "file")?, flag(args, "reveal"))),
        "ignore" => out(wt::ignore(&repo()?, s(args, "file")?)),
        "stash/list" => to_json(wt::stash_list(&repo()?)),
        "stash/push" => out(wt::stash_push(&repo()?, opt(args, "message"), &paths(args), flag(args, "keepIndex"))),
        "stash/apply" => out(wt::stash_do(&repo()?, "apply", s(args, "name")?)),
        "stash/pop" => out(wt::stash_do(&repo()?, "pop", s(args, "name")?)),
        "stash/drop" => out(wt::stash_do(&repo()?, "drop", s(args, "name")?)),
        "merge" => out(wt::merge(&repo()?, s(args, "rev")?, flag(args, "noFf"))),
        "rebase" => out(wt::rebase(&repo()?, s(args, "onto")?)),
        "cherry-pick" => out(wt::cherry_pick(&repo()?, s(args, "sha")?)),
        "revert" => out(wt::revert(&repo()?, s(args, "sha")?)),
        "op" => out(wt::op(&repo()?, s(args, "action")?)),
        "reset" => out(wt::reset(&repo()?, s(args, "sha")?, s(args, "mode")?)),
        "rebase/plan" => to_json(crate::history::rebase_plan(&repo()?, s(args, "from")?)?),
        "rebase/interactive" => {
            let steps: Vec<crate::history::Step> = args
                .get("steps")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .ok_or_else(|| ApiError::bad("Missing \"steps\""))?;
            out(crate::history::interactive_rebase(&repo()?, s(args, "from")?, &steps))
        }
        "commit/head-info" => to_json(crate::history::head_info(&repo()?)?),
        "commit/undo" => Ok(json!({ "message": crate::history::undo_commit(&repo()?, opt(args, "sha"))? })),
        "reflog" => to_json(crate::history::reflog(&repo()?, args.get("limit").and_then(Value::as_u64).unwrap_or(300) as usize)?),
        "checkout-commit" => out(wt::checkout_detached(&repo()?, s(args, "sha")?)),
        "branch/create" => out(wt::branch_create(&repo()?, s(args, "name")?, opt(args, "at"), flag(args, "checkout"))),
        "branch/delete" => out(wt::branch_delete(&repo()?, s(args, "name")?, flag(args, "force"))),
        "branch/rename" => out(wt::branch_rename(&repo()?, s(args, "from")?, s(args, "to")?)),
        "tag/delete" => out(wt::tag_delete(&repo()?, s(args, "name")?)),
        "tag/create" => out(wt::tag_create(&repo()?, s(args, "name")?, s(args, "at")?)),
        "checkout" => Ok(json!({ "output": git::checkout(&repo()?, s(args, "ref")?, opt(args, "kind"))? })),
        "fetch" => to_json(if flag(args, "quiet") { git::fetch_quiet(&repo()?, &remote_auths(args))? } else { git::fetch_all(&repo()?, &remote_auths(args))? }),
        "index-snapshot" => out(wt::index_snapshot(&repo()?)),
        "index-restore" => out(wt::index_restore(&repo()?, s(args, "tree")?)),
        "blame" => out(wt::blame(&repo()?, s(args, "file")?, Some(opt(args, "rev")))),
        "file-history" => out(wt::file_history(&repo()?, s(args, "file")?)),
        "ls-files" => Ok(json!({ "output": wt::list_files(&repo()?) })),
        "pull" => to_json(git::pull(&repo()?, opt(args, "mode"), &remote_auths(args))?),
        "push" => to_json(if flag(args, "force") { git::push_force(&repo()?, opt(args, "expect"), &remote_auths(args))? } else { git::push(&repo()?, &remote_auths(args))? }),
        "tag/push" => to_json(git::push_tag(&repo()?, s(args, "remote")?, opt(args, "name"), &remote_auths(args))?),
        "tag/delete-remote" => to_json(git::delete_remote_tag(&repo()?, s(args, "remote")?, s(args, "name")?, &remote_auths(args))?),
        "branch/delete-remote" => to_json(git::delete_remote_branch(&repo()?, s(args, "remote")?, s(args, "branch")?, &remote_auths(args))?),
        "push-branch" => to_json(git::push_branch(&repo()?, s(args, "remote")?, s(args, "branch")?, &remote_auths(args))?),
        "publish" => to_json(git::publish(&repo()?, s(args, "url")?, opt(args, "remote"), &remote_auths(args))?),
        "remote-access" => to_json(git::remote_access(&repo()?, &remote_auths(args), args.get("quiet").and_then(Value::as_bool).unwrap_or(false))?),
        "remote/set-url" => out(git::remote_set_url(&repo()?, s(args, "name")?, s(args, "url")?)),
        "remote/add" => out(git::remote_add(&repo()?, s(args, "name")?, s(args, "url")?)),
        "remote/remove" => out(git::remote_remove(&repo()?, s(args, "name")?)),
        "remote/rename" => out(git::remote_rename(&repo()?, s(args, "from")?, s(args, "to")?)),
        "submodule-update" => Ok(json!({ "output": git::update_submodules(&repo()?)? })),
        "submodule-log" => to_json(git::submodule_log(&repo()?, s(args, "sub")?, opt(args, "from"), opt(args, "to"))?),
        "clone" => {
            let out = git::clone(s(args, "url")?, s(args, "parent")?, s(args, "name")?, opt(args, "auth"))?;
            if let Some(parent) = args.get("parent").and_then(Value::as_str) {
                // Where you clone to is where your repos live: list it on the start screen.
                let _ = workspace::add_folder(parent);
            }
            to_json(out)
        }
        "actions-log" => {
            let tokens: Vec<String> = args.get("tokens").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default();
            let job = args.get("job").and_then(Value::as_u64).ok_or_else(|| ApiError::bad("Missing \"job\""))?;
            crate::ci::job_log(s(args, "owner")?, s(args, "repo")?, job, &tokens)
        }
        "cli-token" => Ok(crate::cli_token::cli_token(opt(args, "kind"), opt(args, "host"))),
        "github-auth/status" => Ok(crate::github_auth::status(opt(args, "account"))),
        "github-auth/migrate" => Ok(crate::github_auth::migrate()),
        "github-auth/start" => crate::github_auth::start(),
        "github-auth/poll" => crate::github_auth::poll(s(args, "deviceCode")?),
        "github-auth/token" => Ok(crate::github_auth::token(opt(args, "account"))),
        "github-auth/sign-out" => Ok(crate::github_auth::sign_out(opt(args, "account"))),
        "workspace" => to_json(workspace::get_workspace()),
        "workspace/folder" => {
            let p = s(args, "path")?;
            to_json(if args.get("remove").and_then(Value::as_bool).unwrap_or(false) {
                workspace::remove_folder(p)?
            } else {
                workspace::add_folder(p)?
            })
        }
        "workspace/discover" => to_json(workspace::discover()?),
        _ => Err(ApiError::not_found(format!("Unknown request: {route}"))),
    }
}
