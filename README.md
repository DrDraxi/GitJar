# GitJar

A clean, fast git GUI. It works as a **desktop app** for your local repositories, and as a **website** for a quick look at any GitHub, GitLab or Gitea / Forgejo repo's branches.

- Commit graph with coloured lanes, branch/tag labels, avatars and a row for uncommitted changes
- Sidebar with local branches, remotes (ahead/behind counts) and tags, plus a filter
- Commit details with a per-file diff viewer
- Local repos: double-click a branch to check it out; Fetch / Pull (fast-forward only) / Push buttons
- Submodules: listed in the sidebar with their state (not cloned, moved to another commit, changed inside, conflict). Double-click one to open it in its own tab; **Update** runs `git submodule update --init --recursive`. A commit that moves a submodule shows the commits it brings in or takes out instead of a raw diff (GitHub, GitLab and Gitea show the old and new commit)
- GitHub (github.com), GitLab (gitlab.com or a self-hosted instance) and Gitea / Forgejo (Codeberg, gitea.com or a self-hosted instance), public repos without a token, private ones with a token
- Search commits by message, author, id or branch name (Ctrl/Cmd+F); ↑/↓ to move through commits
- Tabs for open repos (in the title bar of the desktop app). They're remembered between launches, and you can drag them to reorder or middle-click to close. Background tabs stay loaded; local repos refresh when you come back to them. Shortcuts: Ctrl+T start screen, Ctrl+W close, Ctrl+Tab / Ctrl+Shift+Tab cycle, Ctrl+1…9 jump. Browsers keep Ctrl+T/W for themselves, so those two only work in the desktop app.

## Install

Download `GitJar_<version>_x64-setup.exe` from the Releases page and run it. It installs for your user only (no admin rights), adds a Start menu entry, and uses the WebView2 runtime that ships with Windows 10/11. You need `git` on your PATH.

## Build from source

Needs Node.js, Rust and (on Windows) WebView2.

```sh
npm install
npm run dev          # desktop app with hot reload (Tauri)
npm run dev:browser  # the UI in a normal browser at http://localhost:5173, with local repo access
npm run build        # installer: src-tauri/target/release/bundle/nsis/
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

Links are shareable:

- `#/github/<owner>/<repo>`
- `#/gitlab/<host>/<group>/<project>`
- `#/gitea/<host>/<owner>/<repo>` (Gitea and Forgejo, e.g. `#/gitea/codeberg.org/forgejo/forgejo`)
- `#/local/<url-encoded path>` (desktop / `--serve` only)

## Tokens

Tokens are optional. In the desktop app (or `--serve`), GitJar borrows the token of your signed-in **`gh`** CLI (and **`glab`**, if installed) automatically. It asks for it each time and keeps it in memory only, so `gh auth logout` or switching accounts takes effect right away. A token you type in on the start screen takes priority. Typed-in tokens are stored in the browser's localStorage on that device. Either kind is sent only to the API it belongs to.

- **GitHub:** a fine-grained token with read-only *Contents* and *Metadata*. Without one, GitHub allows 60 requests an hour, so only the default branch plus 8 others are loaded. With one, the 50 most recently updated branches are loaded.
- **GitLab:** a personal access token with `read_api`, saved per host.
- **Gitea / Forgejo:** an access token with `read:repository` (Settings → Applications), saved per host. There is no CLI login to borrow here.

## How it fits together

```
src/                  React UI (Vite)
  providers/          local.ts, github.ts, gitlab.ts and gitea.ts each implement the same Provider interface
  lib/graph.ts        lane layout for the commit graph
  lib/desktop.ts      bridge to the desktop app (null in a browser)
src-tauri/            desktop app (Tauri 2, Rust)
  src/git.rs          git CLI wrapper
  src/workspace.rs    folders + repo discovery
  src/api.rs          one dispatcher used by both front doors:
  src/main.rs           - the Tauri command `api` (desktop)
  src/server.rs         - `--serve`: the same API over HTTP on 127.0.0.1 (browser)
bin/gjar.mjs          the `gjar` command
```

The HTTP server listens on 127.0.0.1 only and refuses requests whose Host or Origin isn't a loopback address. Git always runs with argument lists, never through a shell.
