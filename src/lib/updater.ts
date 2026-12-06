// Auto-update for the desktop app. Checks https://git.jares.io/update/latest.json
// (the worker reads it from the private repo's newest GitHub release) at
// start and every few hours. A newer version shows an "Update" button in the
// tab bar; clicking it downloads the signed installer and restarts GitJar.
// Nothing happens in the browser build.
import { useSyncExternalStore } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { desktop } from './desktop';

export type UpdateState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'current'; checkedAt: number }
  | { kind: 'available'; version: string; notes?: string }
  | { kind: 'downloading'; version: string; percent: number | null }
  | { kind: 'installing'; version: string }
  | { kind: 'error'; message: string; version?: string };

const EVERY = 6 * 60 * 60 * 1000;

let state: UpdateState = { kind: 'idle' };
let pending: Update | null = null;
let appVersion = '';
const listeners = new Set<() => void>();

function set(s: UpdateState) {
  state = s;
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useUpdate(): UpdateState {
  return useSyncExternalStore(subscribe, () => state);
}

export const currentVersion = () => appVersion;

/** Look for a newer release. `quiet` keeps network errors out of the UI. */
export async function checkForUpdate(quiet = false): Promise<void> {
  if (!desktop) return;
  if (state.kind === 'checking' || state.kind === 'downloading' || state.kind === 'installing') return;
  const before = state;
  set({ kind: 'checking' });
  try {
    const u = await check({ timeout: 30_000 });
    if (u) {
      pending = u;
      set({ kind: 'available', version: u.version, notes: u.body || undefined });
    } else {
      pending = null;
      set({ kind: 'current', checkedAt: Date.now() });
    }
  } catch (e) {
    if (quiet) set(before);
    else set({ kind: 'error', message: errText(e) });
  }
}

/** Download, install and restart. On Windows the installer closes GitJar itself. */
export async function installUpdate(): Promise<void> {
  const u = pending;
  if (!u || state.kind === 'downloading' || state.kind === 'installing') return;
  let total = 0;
  let got = 0;
  set({ kind: 'downloading', version: u.version, percent: null });
  try {
    await u.downloadAndInstall((ev) => {
      if (ev.event === 'Started') total = ev.data.contentLength ?? 0;
      else if (ev.event === 'Progress') {
        got += ev.data.chunkLength;
        set({ kind: 'downloading', version: u.version, percent: total ? Math.min(100, Math.round((got / total) * 100)) : null });
      } else if (ev.event === 'Finished') set({ kind: 'installing', version: u.version });
    });
    await relaunch();
  } catch (e) {
    set({ kind: 'error', message: errText(e), version: u.version });
  }
}

function errText(e: unknown): string {
  const m = typeof e === 'string' ? e : (e as Error)?.message ?? String(e);
  return m.length > 200 ? m.slice(0, 200) + '…' : m;
}

// Each window keeps its own copy of this module, so each checks; that's one
// small request per window.
if (desktop) {
  getVersion().then((v) => {
    appVersion = v;
    listeners.forEach((l) => l());
  });
  setTimeout(() => void checkForUpdate(true), 5_000);
  setInterval(() => void checkForUpdate(true), EVERY);
}
