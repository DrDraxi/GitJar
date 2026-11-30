// Folders you add + repositories found by scanning your home folder.
// Settings live in ~/.git-jares/config.json so the desktop app, `npm start`
// and the dev server all share them.
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitError } from './git.mjs';

const CONFIG_DIR = path.join(os.homedir(), '.git-jares');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

// Folders that are huge, generated, or system-owned and never hold your repos.
const SKIP = new Set([
  'node_modules', 'bower_components', 'vendor', 'Library', 'Temp', 'obj', 'Logs', 'venv', '__pycache__',
  'AppData', 'Application Data', 'Local Settings', 'Program Files', 'Program Files (x86)', 'ProgramData',
  'Windows', '$Recycle.Bin', 'System Volume Information',
  // package managers / toolchains that keep their own git checkouts
  'scoop', 'go', 'miniconda3', 'anaconda3', 'vcpkg_installed',
]);

export async function readConfig() {
  try {
    const c = JSON.parse(await readFile(CONFIG_FILE, 'utf8'));
    return { folders: [], discovered: [], scannedAt: null, ...c };
  } catch {
    return { folders: [], discovered: [], scannedAt: null };
  }
}

async function writeConfig(c) {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_FILE, JSON.stringify(c, null, 2));
}

const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
};

/** Breadth-first search for folders containing `.git`; does not descend into repos. */
export async function findRepos(root, { maxDepth = 3, deadline = Date.now() + 5000, limit = 800 } = {}) {
  const found = [];
  const queue = [{ dir: root, depth: 0 }];
  while (queue.length && found.length < limit && Date.now() < deadline) {
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // permission denied etc.
    }
    if (entries.some((e) => e.name === '.git')) {
      found.push(dir);
      continue;
    }
    if (depth >= maxDepth) continue;
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      if (e.name.startsWith('.') || e.name.startsWith('$') || SKIP.has(e.name)) continue;
      queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
    }
  }
  return found;
}

/** Branch and last activity read straight from .git files (no git process per repo). */
export async function summarize(repoPath) {
  let gitDir = path.join(repoPath, '.git');
  try {
    if ((await stat(gitDir)).isFile()) {
      const m = /gitdir:\s*(.+)/.exec(await readFile(gitDir, 'utf8'));
      if (m) gitDir = path.resolve(repoPath, m[1].trim());
    }
  } catch {
    return null;
  }
  let branch = null;
  try {
    const head = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
    const m = /^ref: refs\/heads\/(.+)$/.exec(head);
    branch = m ? m[1] : head.slice(0, 7);
  } catch {
    /* unreadable HEAD */
  }
  let lastActive = 0;
  for (const f of ['logs/HEAD', 'index', 'HEAD', 'FETCH_HEAD']) {
    try {
      lastActive = Math.max(lastActive, (await stat(path.join(gitDir, f))).mtimeMs);
    } catch {
      /* missing */
    }
  }
  return { path: repoPath, name: path.basename(repoPath), branch, lastActive: Math.round(lastActive) };
}

async function assertFolder(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p.trim())) throw new GitError('Give a full folder path');
  const abs = path.resolve(p.trim());
  try {
    if (!(await stat(abs)).isDirectory()) throw new Error();
  } catch {
    throw new GitError(`Folder not found: ${abs}`, 404);
  }
  return abs;
}

const byActivity = (a, b) => b.lastActive - a.lastActive || a.name.localeCompare(b.name);

export async function getWorkspace() {
  const config = await readConfig();
  const deadline = Date.now() + 6000;
  const folders = await Promise.all(
    config.folders.map(async (f) => {
      const paths = await findRepos(f, { maxDepth: 3, deadline });
      const repos = (await Promise.all(paths.map(summarize))).filter(Boolean).sort(byActivity);
      return { path: f, repos };
    }),
  );
  const discovered = (
    await Promise.all(config.discovered.filter((d) => !config.folders.some((f) => inside(d, f))).map(summarize))
  ).filter(Boolean).sort(byActivity);
  return { folders, discovered, scannedAt: config.scannedAt, home: os.homedir() };
}

export async function addFolder(p) {
  const abs = await assertFolder(p);
  const config = await readConfig();
  if (!config.folders.some((f) => samePath(f, abs))) config.folders.push(abs);
  await writeConfig(config);
  return getWorkspace();
}

export async function removeFolder(p) {
  const config = await readConfig();
  config.folders = config.folders.filter((f) => !samePath(f, String(p)));
  await writeConfig(config);
  return getWorkspace();
}

/** Scan the home folder for repositories and remember what was found. */
export async function discover() {
  const home = os.homedir();
  const found = await findRepos(home, { maxDepth: 4, deadline: Date.now() + 10000, limit: 600 });
  const config = await readConfig();
  config.discovered = found;
  config.scannedAt = Date.now();
  await writeConfig(config);
  return getWorkspace();
}
