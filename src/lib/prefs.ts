// App-wide preferences (theme, density, background fetch), kept in
// localStorage and shared live between tabs and components.
import { useSyncExternalStore } from 'react';

export type Theme = 'system' | 'dark' | 'light';
export type Density = 'comfortable' | 'compact';

export interface Prefs {
  theme: Theme;
  density: Density;
  /** Minutes between background fetches of local repos; 0 = off. */
  autoFetch: number;
  /** Changes panel: flat list or folder tree. */
  changesView: 'list' | 'tree';
  /** External merge tool for conflicts ('' = git's own merge.tool setting). */
  mergeTool: string;
  /** Code editor for "Open in editor": an id from launch/tools, 'auto' or 'custom'. */
  editor: string;
  /** With editor 'custom': the command, `{path}` = the folder. */
  editorCommand: string;
  /** Terminal for "Open terminal": an id, 'auto' or 'custom'. */
  terminal: string;
  terminalCommand: string;
}

const KEY = 'gj.prefs';
const DEFAULTS: Prefs = { theme: 'dark', density: 'comfortable', autoFetch: 5, changesView: 'list', editor: 'auto', editorCommand: '', terminal: 'auto', terminalCommand: '', mergeTool: '' };

function read(): Prefs {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
  } catch {
    return DEFAULTS;
  }
}

let current = read();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function getPrefs(): Prefs {
  return current;
}

export function setPrefs(patch: Partial<Prefs>) {
  current = { ...current, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* not remembered, still applied */
  }
  applyPrefs();
  emit();
}

window.addEventListener('storage', (e) => {
  if (e.key !== KEY) return;
  current = read();
  applyPrefs();
  emit();
});

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribe, getPrefs);
}

const darkQuery = window.matchMedia?.('(prefers-color-scheme: light)');

/** The theme actually shown. */
export function resolvedTheme(p = current): 'dark' | 'light' {
  if (p.theme !== 'system') return p.theme;
  return darkQuery?.matches ? 'light' : 'dark';
}

/** Puts theme and density on <html> so CSS can follow them. */
export function applyPrefs() {
  const root = document.documentElement;
  root.dataset.theme = resolvedTheme();
  root.dataset.density = current.density;
}

darkQuery?.addEventListener?.('change', () => {
  applyPrefs();
  emit();
});

/** Commit list row height for the current density. */
export const commitRowHeight = (p: Prefs) => (p.density === 'compact' ? 28 : 34);
