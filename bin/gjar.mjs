#!/usr/bin/env node
// gjar [folder]  — open GitJar on a folder (default: the current one).
//
//   gjar            open the repo you're in
//   gjar ../other   open another folder; a folder with several repos is added
//                   to the start screen instead
//
// If GitJar is already open, the repo opens as a new tab there.
// Install once from the GitJar folder with `npm link`.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

if (args.includes('-h') || args.includes('--help')) {
  console.log('Usage: gjar [folder]\n\nOpens GitJar on the folder (default: the current folder).');
  process.exit(0);
}

const target = path.resolve(args[0] ?? process.cwd());
if (!existsSync(target)) {
  console.error(`gjar: no such folder: ${target}`);
  process.exit(1);
}

const exeName = process.platform === 'win32' ? 'gitjar.exe' : 'gitjar';
const devExe = path.join(appDir, 'src-tauri', 'target', 'release', exeName);
// Installed app: Windows installer folder, or the Linux .deb's /usr/bin/gitjar.
const installedExe =
  process.platform === 'win32'
    ? process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'GitJar', 'GitJar.exe')
      : null
    : process.platform === 'linux'
      ? ['/usr/bin/gitjar', '/usr/local/bin/gitjar'].find((p) => existsSync(p)) ?? null
      : null;

// In a source checkout: build on first run, and again whenever the source is
// newer than the build (the app embeds the UI, so UI edits need a rebuild too).
function newest(p) {
  if (!existsSync(p)) return 0;
  const s = statSync(p);
  if (!s.isDirectory()) return s.mtimeMs;
  return Math.max(0, ...readdirSync(p).map((f) => newest(path.join(p, f))));
}
const sources = ['src', 'index.html', 'public', 'src-tauri/src', 'src-tauri/capabilities', 'src-tauri/Cargo.toml', 'src-tauri/tauri.conf.json'];
const isCheckout = existsSync(path.join(appDir, 'src-tauri', 'Cargo.toml'));
let exe = devExe;

if (isCheckout) {
  const stale = !existsSync(devExe) || Math.max(...sources.map((s) => newest(path.join(appDir, s)))) > statSync(devExe).mtimeMs;
  if (stale) {
    console.log('gjar: building GitJar (first time takes a few minutes)…');
    const r = spawnSync('npx tauri build --no-bundle', { cwd: appDir, stdio: 'inherit', shell: true });
    if (r.status !== 0) {
      if (!existsSync(devExe)) process.exit(r.status ?? 1);
      // Usually because the app is open and Windows locks its .exe.
      console.warn('gjar: rebuild failed (is GitJar open?); opening the previous build.');
    }
  }
} else if (installedExe && existsSync(installedExe)) {
  exe = installedExe;
}

if (!existsSync(exe)) {
  console.error('gjar: GitJar is not built or installed.');
  process.exit(1);
}

spawn(exe, [`--open=${target}`], { detached: true, stdio: 'ignore' }).unref();
