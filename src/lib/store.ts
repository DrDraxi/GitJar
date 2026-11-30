import type { ProviderKind } from '../types';

// Tokens and recents live in localStorage on this device only. They are sent
// only to the API host they belong to (api.github.com or the GitLab host).

const TOKEN_PREFIX = 'gj.token.';
const RECENTS = 'gj.recents';

export function getToken(kind: 'github' | 'gitlab', host = ''): string {
  return localStorage.getItem(TOKEN_PREFIX + kind + (host ? ':' + host : '')) || '';
}

export function setToken(kind: 'github' | 'gitlab', token: string, host = '') {
  const key = TOKEN_PREFIX + kind + (host ? ':' + host : '');
  if (token) localStorage.setItem(key, token.trim());
  else localStorage.removeItem(key);
}

export interface Recent {
  kind: ProviderKind;
  route: string;
  label: string;
  sub: string;
  at: number;
}

export function getRecents(): Recent[] {
  try {
    return JSON.parse(localStorage.getItem(RECENTS) || '[]');
  } catch {
    return [];
  }
}

export function addRecent(r: Omit<Recent, 'at'>) {
  const list = getRecents().filter((x) => x.route !== r.route);
  list.unshift({ ...r, at: Date.now() });
  localStorage.setItem(RECENTS, JSON.stringify(list.slice(0, 12)));
}

export function removeRecent(route: string) {
  localStorage.setItem(RECENTS, JSON.stringify(getRecents().filter((x) => x.route !== route)));
}
