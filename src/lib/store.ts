import type { ProviderKind } from '../types';
import { call, localAvailable } from '../providers/local';
import { githubAuth, onAuthChange } from './githubAuth';

// Tokens and recents live in localStorage on this device only. They are sent
// only to the API host they belong to (api.github.com, or the GitLab / Gitea host).

const TOKEN_PREFIX = 'gj.token.';

export type TokenKind = 'github' | 'gitlab' | 'gitea';
const RECENTS = 'gj.recents';

export function getToken(kind: TokenKind, host = ''): string {
  return localStorage.getItem(TOKEN_PREFIX + kind + (host ? ':' + host : '')) || '';
}

export function setToken(kind: TokenKind, token: string, host = '') {
  const key = TOKEN_PREFIX + kind + (host ? ':' + host : '');
  if (token) localStorage.setItem(key, token.trim());
  else localStorage.removeItem(key);
  githubTokens = null;
}

export interface ResolvedToken {
  token: string;
  /**
   * 'app' = Sign in with GitHub, 'saved' = typed in on the start screen,
   * 'gh'/'glab' = borrowed from a signed-in CLI
   */
  source: 'app' | 'saved' | 'gh' | 'glab' | 'none';
}

const cliCache = new Map<string, Promise<ResolvedToken>>();

/**
 * Token from the signed-in gh / glab CLI, via the local server. Only exists in
 * the desktop app / local server; kept in memory, never stored.
 */
export function getCliToken(kind: TokenKind, host = ''): Promise<ResolvedToken> {
  const key = kind + ':' + host;
  let p = cliCache.get(key);
  if (!p) {
    p = (async (): Promise<ResolvedToken> => {
      if (!(await localAvailable())) return { token: '', source: 'none' };
      try {
        const body = await call<{ token: string | null; source?: 'gh' | 'glab' }>('cli-token', { kind, host });
        return body.token ? { token: body.token, source: body.source ?? 'gh' } : { token: '', source: 'none' };
      } catch {
        return { token: '', source: 'none' };
      }
    })();
    cliCache.set(key, p);
  }
  return p;
}

let githubTokens: { at: number; p: Promise<ResolvedToken[]> } | null = null;
onAuthChange(() => (githubTokens = null));

/**
 * Every GitHub token we could use, best first: the GitHub sign-in, a token
 * typed in on the start screen, then the gh CLI login. A provider falls back
 * to the next one when a repo isn't visible with the first (the GitHub App
 * only sees accounts it's installed on). Re-read every minute so a refreshed
 * sign-in token is picked up.
 */
export function resolveGithubTokens(): Promise<ResolvedToken[]> {
  if (!githubTokens || Date.now() - githubTokens.at > 60_000) {
    const p = (async () => {
      const [app, cli] = await Promise.all([githubAuth.token(), getCliToken('github')]);
      const saved = getToken('github');
      const list: ResolvedToken[] = [];
      if (app) list.push({ token: app, source: 'app' });
      if (saved) list.push({ token: saved, source: 'saved' });
      if (cli.token && cli.token !== saved) list.push(cli);
      return list;
    })();
    githubTokens = { at: Date.now(), p };
  }
  return githubTokens.p;
}

/** A token saved on the start screen wins; otherwise fall back to the CLI login. */
export async function resolveToken(kind: TokenKind, host = ''): Promise<ResolvedToken> {
  const saved = getToken(kind, kind === 'github' ? '' : host);
  if (saved) return { token: saved, source: 'saved' };
  // Gitea's `tea` CLI has no way to print its token, so there is nothing to borrow.
  if (kind === 'gitea') return { token: '', source: 'none' };
  return getCliToken(kind, host);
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
