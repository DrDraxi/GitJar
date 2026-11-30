import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

let baseUrl;

async function createWindow() {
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

  await win.loadURL(baseUrl);
}

ipcMain.handle('pick-folder', async (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  const res = await dialog.showOpenDialog(win, {
    title: 'Open repository',
    properties: ['openDirectory'],
  });
  return res.canceled ? null : res.filePaths[0];
});

app.whenReady().then(async () => {
  // A dev URL can be passed in to get hot reload from `npm run dev`.
  if (process.env.GIT_JARES_DEV_URL) {
    baseUrl = process.env.GIT_JARES_DEV_URL;
  } else {
    const { port } = await startServer({ port: 0, staticDir: path.join(here, '..', 'dist') });
    baseUrl = `http://127.0.0.1:${port}/`;
  }
  await createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
