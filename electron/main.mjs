import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/server.mjs';
import { addFolder } from '../server/workspace.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

// A fixed port keeps the page origin stable between launches, so saved
// tokens and recent repos (localStorage) survive restarts.
const PREFERRED_PORT = 47820;

let baseUrl;

/**
 * `--open=<folder>` from the gjar command (or a second launch). The `=` form
 * matters: Chromium reorders the command line it hands to `second-instance`,
 * so a separate value argument can get split from its flag.
 */
function openArg(argv) {
  const arg = argv.find((a) => a.startsWith('--open='));
  return arg ? path.resolve(arg.slice('--open='.length)) : null;
}

function isRepo(folder) {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', '--show-toplevel'], { cwd: folder, windowsHide: true }, (err, out) =>
      resolve(err ? null : path.resolve(out.trim())),
    );
  });
}

/** Repo folder -> its graph. Any other folder -> remembered and the start screen. */
async function routeFor(folder) {
  if (!folder) return '#/';
  const root = await isRepo(folder);
  if (root) return `#/local/${encodeURIComponent(root)}`;
  try {
    await addFolder(folder);
  } catch {
    /* not a folder; just show the start screen */
  }
  return '#/';
}

async function createWindow(route = '#/') {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: '#0e1016',
    title: 'git-jares',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  // Open external links (GitHub, GitLab) in the system browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(baseUrl)) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });

  await win.loadURL(baseUrl + route);
  return win;
}

ipcMain.handle('pick-folder', async (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  const res = await dialog.showOpenDialog(win, {
    title: 'Choose a folder',
    properties: ['openDirectory'],
  });
  return res.canceled ? null : res.filePaths[0];
});

async function startLocalServer() {
  const staticDir = path.join(here, '..', 'dist');
  for (let port = PREFERRED_PORT; port < PREFERRED_PORT + 10; port++) {
    try {
      return await startServer({ port, staticDir });
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
    }
  }
  return startServer({ port: 0, staticDir });
}

// One app process; running `gjar` again opens a new window in it.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', async (_e, argv) => {
    const route = await routeFor(openArg(argv));
    const existing = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(route) && route !== '#/');
    if (existing) {
      if (existing.isMinimized()) existing.restore();
      existing.focus();
    } else {
      (await createWindow(route)).focus();
    }
  });

  app.whenReady().then(async () => {
    // A dev URL can be passed in to get hot reload from `npm run dev`.
    if (process.env.GIT_JARES_DEV_URL) {
      baseUrl = process.env.GIT_JARES_DEV_URL.replace(/\/?$/, '/');
    } else {
      const { port } = await startLocalServer();
      baseUrl = `http://127.0.0.1:${port}/`;
    }
    await createWindow(await routeFor(openArg(process.argv)));
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
