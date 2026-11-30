#!/usr/bin/env node
// gjar [folder]  — open git-jares on a folder (default: the current one).
//
//   gjar            open the repo you're in
//   gjar ../other   open another folder; a folder with several repos is added
//                   to the start screen instead
//
// Install once from the git-jares folder with `npm link`.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

if (args.includes('-h') || args.includes('--help')) {
  console.log('Usage: gjar [folder]\n\nOpens git-jares on the folder (default: the current folder).');
  process.exit(0);
}

const target = path.resolve(args[0] ?? process.cwd());
if (!existsSync(target)) {
  console.error(`gjar: no such folder: ${target}`);
  process.exit(1);
}

// Build the UI on first run, and again whenever its source is newer than the build.
function newestMtime(p) {
  const s = statSync(p);
  if (!s.isDirectory()) return s.mtimeMs;
  return Math.max(0, ...readdirSync(p).map((f) => newestMtime(path.join(p, f))));
}
const built = path.join(appDir, 'dist', 'index.html');
const stale = !existsSync(built) ||
  Math.max(newestMtime(path.join(appDir, 'src')), newestMtime(path.join(appDir, 'index.html'))) > statSync(built).mtimeMs;
if (stale) {
  console.log('gjar: building git-jares…');
  const r = spawnSync('npm run build', { cwd: appDir, stdio: 'inherit', shell: true });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const electron = createRequire(import.meta.url)('electron'); // path to the Electron binary
const child = spawn(electron, [appDir, `--open=${target}`], { detached: true, stdio: 'ignore', windowsHide: false });
child.unref();
