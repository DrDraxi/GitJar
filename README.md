# GitJar

A clean, fast git GUI. It works as a **desktop app** for your local repositories, and as a **website** for a quick look at any GitHub, GitLab or Gitea / Forgejo repo's branches.

- Commit graph with coloured lanes, branch/tag labels, avatars and a row for uncommitted changes
- Sidebar with local branches, remotes (ahead/behind counts) and tags, plus a filter
- Commit details with a per-file diff viewer
- Local repos: double-click a branch to check it out; Fetch / Pull (fast-forward only) / Push buttons
- Local repos, working with changes: click **Uncommitted changes** for separate *Unstaged* and *Staged* lists. Stage or unstage a file with its +/− button, a double-click or the right-click menu (Ctrl/Shift-click to pick several). In a file's diff, stage, unstage or discard a whole hunk, or click lines (Shift-click for a range) to stage just those. Write a summary and description and commit (Ctrl+Enter), or tick **Amend** to redo the last commit. Discarding and deleting always ask first.
- Local repos, branches and history (right-click a branch or a commit): merge into the current branch, rebase the current branch onto it, cherry-pick, revert, reset (keep staged / keep unstaged / discard), create a branch or tag, rename or delete a branch, check out a commit. When a merge, rebase, cherry-pick or revert stops on conflicts, the changes panel lists the conflicted files (pick ours / theirs or mark resolved) with Continue, Skip and Abort.
- Local repos, stashes: **Stash** in the changes panel (or a file's right-click menu) puts changes aside, new files included; they're listed under *Stashes* in the sidebar, where a click shows what's in one and right-click pops, applies or drops it.
- New repositories: **New repository** on a connection (start screen) creates one on GitHub (your account or an organization), GitLab or Gitea / Forgejo, with a description, private or public, and optionally a README, .gitignore and license. Then clone it, or push a local repo to it. A local repo without a remote gets a **Publish** button (also in the command palette) that does the same for that repo. The GitHub App sign-in can only create repos where GitHub allows it (an organization's installation needs Administration read and write; a personal account often can't at all); otherwise GitJar uses a token or gh login for the account, or opens github.com/new with the form filled in and continues once it's there.
- Submodules: listed in the sidebar with their state (not cloned, moved to another commit, changed inside, conflict). Double-click one to open it in its own tab; **Update** runs `git submodule update --init --recursive`. A commit that moves a submodule shows the commits it brings in or takes out instead of a raw diff (GitHub, GitLab and Gitea show the old and new commit)
- GitHub (github.com), GitLab (gitlab.com or a self-hosted instance) and Gitea / Forgejo (Codeberg, gitea.com or a self-hosted instance), public repos without signing in, private ones after **Sign in with GitHub** or with a token
- Search commits by message, author, id or branch name (Ctrl/Cmd+F); ↑/↓ to move through commits
- Tabs for open repos (in the title bar of the desktop app). They're remembered between launches, and you can drag them to reorder or middle-click to close. Background tabs stay loaded; local repos refresh when you come back to them. Shortcuts: Ctrl+T start screen, Ctrl+W close, Ctrl+Tab / Ctrl+Shift+Tab cycle, Ctrl+1…9 jump. Browsers keep Ctrl+T/W for themselves, so those two only work in the desktop app.

## Install

Download `GitJar_<version>_x64-setup.exe` from the Releases page and run it. It installs for your user only (no admin rights), adds a Start menu entry, and uses the WebView2 runtime that ships with Windows 10/11. You need `git` on your PATH.

**Linux:** the same release has `GitJar_<version>_amd64.deb` (Debian, Ubuntu, Mint: `sudo apt install ./GitJar_<version>_amd64.deb`, which also installs git) and `GitJar_<version>_amd64.AppImage` (any distro: `chmod +x` it and run it; needs `git`). They're built by GitHub Actions (`.github/workflows/linux.yml`) when a release is published. Sign-ins are kept in the desktop's Secret Service (GNOME Keyring or KWallet).

## Build from source

Needs Node.js, Rust and (on Windows) WebView2.

```sh
npm install
npm run dev          # desktop app with hot reload (Tauri)
npm run dev:browser  # the UI in a normal browser at http://localhost:5173, with local repo access
npm run build        # installer: src-tauri/target/release/bundle/nsis/
npx tauri build --bundles appimage,deb   # Linux (needs libwebkit2gtk-4.1-dev and friends)
npm run build:app    # just the app: src-tauri/target/release/gitjar.exe
npm run build:web    # static web version in dist/
```

## The `gjar` command

```sh
npm link         # once, from this folder: puts `gjar` on your PATH
gjar             # open the repo you're in
gjar path/to/dir # open another folder; a folder full of projects is added to the start screen
```

`gjar` starts the desktop app, or opens the repo as a new tab if it's already running. In a source checkout it rebuilds the app first when the source has changed; otherwise it uses the installed app.

## Your repositories

The start screen lists repositories on this computer:

- **Folders you add** (Add folder, or `gjar` in a folder of projects) are scanned up to 3 levels deep.
- **Found automatically:** your home folder is scanned (4 levels deep, skipping things like `node_modules`, `AppData` and package-manager folders) on first run and then at most once a day. Rescan runs it again.

Settings are kept in `~/.gitjar/config.json`.

## Web-only ("peek") mode

`npm run build:web` produces a static site in `dist/` that you can host anywhere (GitHub Pages, Cloudflare Pages, Netlify…). There the "Local repository" card is disabled, but GitHub, GitLab and Gitea work straight from the browser. A self-hosted Gitea / Forgejo server has to allow that first: set `ENABLED = true` under `[cors]` in its `app.ini` (Codeberg and gitea.com already do).

To use local repos from a browser, run the app's backend on its own: `gitjar --serve --dist <path to dist>` (or `npm run serve`) and open http://localhost:7420.

### Hosting it on Cloudflare (with GitHub sign-in)

`worker/` is a small Cloudflare Worker that serves `dist/` and finishes the GitHub sign-in: GitHub's token endpoint needs the app's client secret and doesn't accept calls from a web page, so the worker swaps the one-time code (and later the refresh token) for the browser. It stores and logs nothing.

1. Put the GitHub App's client ID in `github-app.json` and in `worker/wrangler.jsonc` (`GITHUB_CLIENT_ID`).
2. In the GitHub App's settings, generate a client secret, then from `worker/`: `npx wrangler secret put GITHUB_CLIENT_SECRET` and paste it.
3. `npm run deploy:web` (builds the site and deploys the worker).
4. Add the site's address (`https://git.jares.io/`, set in `worker/wrangler.jsonc`) as a **Callback URL** in the GitHub App.

Links are shareable:

- `#/github/<owner>/<repo>`
- `#/gitlab/<host>/<group>/<project>`
- `#/gitea/<host>/<owner>/<repo>` (Gitea and Forgejo, e.g. `#/gitea/codeberg.org/forgejo/forgejo`)
- `#/local/<url-encoded path>` (desktop / `--serve` only)

## Connections

The start screen has one field that opens anything: a repo link, `owner/repo` (GitHub), or a folder path. Everything you've set up is listed as **connections**, each with its own sign-in or token and a searchable list of its repositories:

- several **GitHub accounts** (each signed in on its own, or with a token, or your `gh` login),
- **GitHub organizations** as their own entry, seen through one of your accounts (or just their public repos, with no account),
- any number of **GitLab** and **Gitea / Forgejo** servers, or several accounts on one server.

With nothing set up, the start screen shows a big panel per provider. Once there's one connection, they're tabs, and **+ Add** opens a dialog to pick a provider. In a GitHub account's list, pick an owner chip and **Give … its own tab** to split an organization out. Connections are kept in localStorage; settings from older versions (the GitHub sign-in, saved tokens) are moved over on first start.

When you open a repo, GitJar tries the connections for that host (the ones for the repo's owner first) and moves to the next when the repo isn't visible with one.

## Signing in to GitHub

In the desktop app (or `--serve`), **Sign in with GitHub** on the start screen shows a code that you approve on github.com, like `gh auth login`. On the web version it's the usual GitHub sign-in page. That unlocks private repos and all branches, and lifts the 60-requests-an-hour limit.

- It uses the GitJar GitHub App. It can push only if the app has *Contents: Read and write* (and you can write to the repo); with read-only Contents, pushes fall back to your computer's git login. It sees private repos only on accounts and organizations where the app is installed (the start screen links to the install page). So adding an organization means installing GitJar on it; its repos then show up in your account's list.
- You can sign in several accounts. GitHub signs in whichever account the browser is using, so switch accounts on github.com before adding another one (the web version shows GitHub's account picker).
- The desktop app keeps the sign-in in the system credential store (Windows Credential Manager, macOS Keychain, Secret Service on Linux); the web version keeps it in that browser's localStorage. The access token lasts 8 hours and is renewed automatically; the renewal lasts 6 months.
- Removing the connection signs it out on this computer. To revoke it on GitHub as well, use [Authorized GitHub Apps](https://github.com/settings/apps/authorizations).
- The app's client ID lives in `github-app.json` (`clientId`, plus `appSlug` for the install link). It isn't a secret. To build against your own GitHub App, set `GITJAR_GITHUB_CLIENT_ID` when building.

## Tokens

Tokens are optional, and a GitHub sign-in replaces them. Each token is its own connection (checked against the server when you add it). For a repo, GitJar tries sign-ins, then typed-in tokens, then your signed-in **`gh`** CLI. The `gh` (and **`glab`**) token is borrowed each time and kept in memory only, so `gh auth logout` or switching accounts takes effect right away. Typed-in tokens are stored in the browser's localStorage on that device. Every token is sent only to the API it belongs to.

- **GitHub:** a fine-grained token with *Metadata* and *Contents*. Read-only is enough to browse, clone, fetch and pull; *Read and write* Contents also lets GitJar push. Without any token, GitHub allows 60 requests an hour, so only the default branch plus 8 others are loaded. With one, the 50 most recently updated branches are loaded.
- **GitLab:** a personal access token with `read_api` and `read_repository`; add `write_repository` to push.
- **Gitea / Forgejo:** an access token with *user: Read* and *repository: Read* (Settings → Applications); *repository: Read and write* to push. There is no CLI login to borrow here.

## Clone, fetch, pull and push

- **Clone** (desktop app) goes over HTTPS with the connection you browsed the repo with, or over SSH with your SSH keys (the arrow next to Clone; the choice is remembered). The token is handed to that one `git` command through the environment; it's never written into the repo's `.git/config` or the remote URL.
- **Fetch, pull and push** in a local repo look up the connections for each `https://` remote's server (for GitHub, the ones for the repo's owner first) and sign the command the same way. If the server refuses them (a read-only token on push, an account that can't see the repo), GitJar runs the command again with your computer's own git login (Git Credential Manager and the like). The message afterwards says which one was used.
- Remotes with an SSH address (`git@host:owner/repo.git`, `ssh://…`) always use your SSH keys; GitJar never sends them a token.
- **Check access** (the key button next to Push, and it opens by itself when a fetch, pull or push is refused) asks each remote whether it can be read (`git ls-remote`) and pushed to (a dry-run push, nothing is sent), with each of GitJar's sign-ins and then the computer's own login. For what doesn't work it suggests fixes for that server: the GitJar GitHub app's permissions or installation, a token's scopes on GitHub, GitLab or Gitea / Forgejo, `gh auth refresh`, SSH keys and host keys, or switching the remote between HTTPS and SSH (one click).

## Pull requests

GitHub and Gitea / Forgejo repos get a **Pull requests** tab next to History, both when browsing on the server and in a local clone whose remote (origin first) is on github.com or on a Gitea server you've added.

- The list shows open, closed or all pull requests; the search box filters them. Branches with an open pull request get a `#123` chip in the sidebar.
- The selected one shows its description, checks, whether it can be merged, the conversation (with a comment box), its commits (click to jump to one in History) and its files (diffs open in the middle).
- **Merge** with any style the repo allows (merge commit, squash, rebase), optionally deleting the branch afterwards. **Close** and **Reopen**. In a clone, **Check out** the pull request's branch, and after a merge GitJar fetches so the base branch is current.
- **New pull request** (toolbar, the branch right-click menu, or Ctrl+K) picks the branch and the base, suggests a title from the last commit, and can open it as a draft (Gitea: a "WIP:" title). In a clone, a branch that isn't on the server yet, or has unpushed commits, is pushed first (`git push -u`).
- It uses the same connections as browsing. The GitJar GitHub app needs **Pull requests: Read and write** (and Contents: Read and write to merge); a fine-grained token needs the same. Gitea tokens need the *repository* write scope. Pull requests from forks are listed and can be merged, but not checked out.

## Actions (CI)

Next to History and Pull requests there's an **Actions** tab, for GitHub Actions and Gitea / Forgejo Actions, on the server or in a clone (same remote matching as pull requests). The tab shows a light for the newest run on the checked-out branch.

- **Runs**: filter by workflow, status and branch; the search box filters too. Running runs refresh by themselves. The selected run shows its jobs and steps (failed jobs open by themselves), **Re-run all**, **Re-run failed**, re-run one job, **Cancel**, **Delete**, its artifacts, and approve or reject a deployment that waits for review.
- **Log** opens a job's log over the middle: collapsible groups, errors and warnings highlighted, the first error in view, Ctrl+F to find, timestamps on demand, copy. On GitHub the desktop app (and `--serve`) fetch logs through the backend, because the browser can't read GitHub's log storage.
- **Workflows**: turn them on or off, see their recent runs, and **Run workflow** (also Ctrl+K) for workflows with a `workflow_dispatch` trigger. The form is built from the workflow file on the chosen branch: text, number, choice, boolean and environment inputs, required ones checked.
- **Deployments** (GitHub): deployments per environment with their status history, the live one marked, a link to the deployed site, the environment's protection rules, and deleting old ones.
- The GitJar GitHub app needs **Actions: Read and write**, **Deployments: Read and write** and **Environments: Read**; a classic token needs the `repo` and `workflow` scopes. Gitea 1.25+ lists runs, jobs and logs through its API; older Gitea and Forgejo show runs and jobs from their task list, with logs on the web. Neither can re-run or cancel through its API, so those buttons open the web page.

## UI audit (nothing cut off, anywhere)

`npm run audit:ui` opens the app on a throwaway repo full of edge cases (very long branch, tag, remote and author names, long and unbroken commit subjects, deep paths, Japanese/Russian text, a stash, every kind of working-copy change) with a fake GitHub API (pull requests, issues, Actions, deployments, connections) and walks every main screen and dialog at three window sizes (900×560, the smallest the window gets, 1280×800 and 1920×1080) and three pane layouts (narrowest, default, widest). In each state it looks for text or buttons cut off by their container, things spilling into the next pane or off the window, controls drawn on top of each other, and panels that scroll sideways. It exits non-zero if it finds anything and writes `ui-audit-out/report.md`.

```sh
cargo build --manifest-path src-tauri/Cargo.toml   # the backend it talks to
npm run build:web
npx playwright install chromium                     # once
npm run audit:ui                                     # all states
npm run audit:ui -- --only=commit,pulls --sizes=900x560 --shots   # a few, with screenshots
```

It never touches your real repos or settings: the repo is created in the temp folder, GitHub and the start screen's repo list are answered by the script, and the browser profile is fresh. The scenarios live in `scripts/ui-audit/audit.mjs`, the checks in `scripts/ui-audit/detect.js`. When a new screen or dialog is added, add a scenario for it. Text that is cut short with "…" gets its full text as a tooltip on hover everywhere (`src/lib/autoTips.ts`), so truncating is fine; clipping without "…" is not.

## How it fits together

```
src/                  React UI (Vite)
  providers/          local.ts, github.ts, gitlab.ts and gitea.ts each implement the same Provider interface
  lib/graph.ts        lane layout for the commit graph
  lib/desktop.ts      bridge to the desktop app (null in a browser)
src-tauri/            desktop app (Tauri 2, Rust)
  src/git.rs          git CLI wrapper
  src/workspace.rs    folders + repo discovery
  src/github_auth.rs  Sign in with GitHub (device flow, credential store)
  src/api.rs          one dispatcher used by both front doors:
  src/main.rs           - the Tauri command `api` (desktop)
  src/server.rs         - `--serve`: the same API over HTTP on 127.0.0.1 (browser)
bin/gjar.mjs          the `gjar` command
worker/               Cloudflare Worker that hosts the web version and finishes its GitHub sign-in
github-app.json       GitHub App client ID (public), used by the desktop app and the web version
```

The HTTP server listens on 127.0.0.1 only and refuses requests whose Host or Origin isn't a loopback address. Git always runs with argument lists, never through a shell.
