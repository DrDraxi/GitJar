# git-jares

A clean, fast git GUI. It works as a **desktop app** for your local repositories, and as a **website** for a quick look at any GitHub or GitLab repo's branches.

- Commit graph with coloured lanes, branch/tag labels, avatars and a row for uncommitted changes
- Sidebar with local branches, remotes (ahead/behind counts) and tags, plus a filter
- Commit details with a per-file diff viewer
- Local repos: double-click a branch to check it out; Fetch / Pull (fast-forward only) / Push buttons
- GitHub (github.com) and GitLab (gitlab.com or a self-hosted instance), public repos without a token, private ones with a token
- Search commits by message, author, id or branch name (Ctrl/Cmd+F); ↑/↓ to move through commits
- Tabs for open repos (in the title bar of the desktop app). They're remembered between launches, and you can drag them to reorder or middle-click to close. Background tabs stay loaded; local repos refresh when you come back to them. Shortcuts: Ctrl+T start screen, Ctrl+W close, Ctrl+Tab / Ctrl+Shift+Tab cycle, Ctrl+1…9 jump. Browsers keep Ctrl+T/W for themselves, so those two only work in the desktop app.

## Run it

```sh
npm install
npm run dev      # browser at http://localhost:5173, with local repo access
npm run app      # build and open the desktop app (Electron)
npm start        # after `npm run build`: serve the app with local access at http://localhost:7420
```

## The `gjar` command

```sh
npm link         # once, from this folder: puts `gjar` on your PATH
gjar             # open the repo you're in
gjar path/to/dir # open another folder; a folder full of projects is added to the start screen
```

`gjar` starts the desktop app, or opens a new window in it if it's already running. It rebuilds the UI first if the source changed since the last build.

## Your repositories

The start screen lists repositories on this computer:

- **Folders you add** (Add folder, or `gjar` in a folder of projects) are scanned up to 3 levels deep.
- **Found automatically:** your home folder is scanned (4 levels deep, skipping things like `node_modules`, `AppData` and package-manager folders) on first run and then at most once a day. Rescan runs it again.

Settings are kept in `~/.git-jares/config.json`, shared by the desktop app and the local server.

## Web-only ("peek") mode

`npm run build` produces a static site in `dist/` that you can host anywhere (GitHub Pages, Cloudflare Pages, Netlify…). Without the local server the "Local repository" card is disabled, but GitHub and GitLab work straight from the browser.

Links are shareable:

- `#/github/<owner>/<repo>`
- `#/gitlab/<host>/<group>/<project>`
- `#/local/<url-encoded path>` (desktop / local server only)

## Tokens

Tokens are optional. In the desktop app or with the local server running, git-jares borrows the token of your signed-in **`gh`** CLI (and **`glab`**, if installed) automatically. It asks for it each time and keeps it in memory only, so `gh auth logout` or switching accounts takes effect right away. A token you type in on the start screen takes priority. Typed-in tokens are stored in the browser's localStorage on that device. Either kind is sent only to the API it belongs to.

- **GitHub:** a fine-grained token with read-only *Contents* and *Metadata*. Without one, GitHub allows 60 requests an hour, so only the default branch plus 8 others are loaded. With one, the 50 most recently updated branches are loaded in a single GraphQL query.
- **GitLab:** a personal access token with `read_api`, saved per host.

## How it fits together

```
src/                React UI (Vite)
  providers/        local.ts, github.ts and gitlab.ts each implement the same Provider interface
  lib/graph.ts      lane layout for the commit graph
server/             Node: git CLI wrapper + JSON API (loopback-only)
electron/           desktop shell: starts the server on a random port and opens a window
```

The local API listens on 127.0.0.1 only. It refuses requests whose Host or Origin isn't a loopback address, and it runs git with argument arrays (never a shell).
