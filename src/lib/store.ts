import type { ProviderKind } from '../types';
import { call, localAvailable } from '../providers/local';

// Recent repos live in localStorage on this device only. Tokens belong to
// connections (connections.ts).

export type TokenKind = 'github' | 'gitlab' | 'gitea';
const RECENTS = 'gj.recents';

export interface ResolvedToken {
  token: string;
  /**
   * 'app' = Sign in with GitHub, 'saved' = typed in on the start screen,
   * 'gh'/'glab' = borrowed from a signed-in CLI
   */
  source: 'app' | 'saved' | 'gh' | 'glab' | 'none';
  /** Name of the connection it came from, for error messages. */
  label?: string;
  connId?: string;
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
