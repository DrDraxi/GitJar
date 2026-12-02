// Repository lists and account profiles for connections, per provider.
import type { Connection, ConnKind } from './connections';
import { routeFor } from '../components/routes';

export interface RemoteRepo {
  route: string;
  owner: string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  pushedAt: number;
  description: string;
}

export interface Profile {
  login: string;
  avatarUrl?: string;
}

/** Thrown when the token is rejected, so the UI can offer to replace it. */
export class AuthError extends Error {}

const GH_HEADERS = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };

function authHeaders(kind: ConnKind, token: string): Record<string, string> {
  if (!token) return kind === 'github' ? GH_HEADERS : {};
  if (kind === 'github') return { ...GH_HEADERS, Authorization: `Bearer ${token}` };
  if (kind === 'gitlab') return { 'PRIVATE-TOKEN': token };
  return { Authorization: `token ${token}` };
}

const apiBase = (kind: ConnKind, host: string) =>
  kind === 'github' ? 'https://api.github.com' : kind === 'gitlab' ? `https://${host}/api/v4` : `https://${host}/api/v1`;

async function getJson(kind: ConnKind, host: string, path: string, token: string): Promise<any> {
  let res: Response;
  try {
    res = await fetch(apiBase(kind, host) + path, { headers: authHeaders(kind, token) });
  } catch {
    throw new Error(
      kind === 'github'
        ? 'Could not reach GitHub.'
        : `Could not reach ${host}. Check the host name; a self-hosted server must also allow browser access (CORS).`,
    );
  }
  if (res.status === 401) throw new AuthError(token ? 'The token was rejected.' : 'This needs a token.');
  if (!res.ok) {
    if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
      throw new Error('Rate limit reached. Try again in a little while.');
    }
    throw new Error(`${kind === 'github' ? 'GitHub' : host} answered ${res.status}.`);
  }
  return res.json();
}

/** Who the token belongs to. */
export async function fetchProfile(kind: ConnKind, host: string, token: string): Promise<Profile> {
  const u = await getJson(kind, host, '/user', token);
  return { login: u.login || u.username, avatarUrl: u.avatar_url || undefined };
}

/** Pages through a list until it runs out (up to `pages` pages). */
async function pages(kind: ConnKind, host: string, path: string, token: string, size: number, max: number) {
  const out: any[] = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 1; page <= max; page++) {
    const list: any[] = await getJson(kind, host, `${path}${sep}page=${page}`, token);
    out.push(...(list || []));
    if (!list || list.length < size) break;
  }
  return out;
}

/**
 * The repositories a connection shows, most recently pushed first: everything
 * the account can see, or one owner's. Up to about 1,000.
 */
export async function fetchRepos(c: Connection, token: string): Promise<RemoteRepo[]> {
  const list = await (async (): Promise<RemoteRepo[]> => {
    if (c.kind === 'github') {
      // Without an account, an organization's public repos are still listed.
      const path = token
        ? '/user/repos?per_page=100&sort=pushed'
        : `/users/${encodeURIComponent(c.owner || '')}/repos?per_page=100&sort=pushed&type=owner`;
      if (!token && !c.owner) return [];
      return (await pages('github', c.host, path, token, 100, token ? 10 : 2)).map((r) => ({
        route: routeFor.github(r.owner?.login ?? r.full_name.split('/')[0], r.name),
        owner: r.owner?.login ?? r.full_name.split('/')[0],
        name: r.name,
        fullName: r.full_name,
        private: !!r.private,
        defaultBranch: r.default_branch,
        pushedAt: Date.parse(r.pushed_at) || 0,
        description: r.description || '',
      }));
    }
    if (c.kind === 'gitlab') {
      if (!token) return [];
      const path = '/projects?membership=true&simple=true&order_by=last_activity_at&per_page=100';
      return (await pages('gitlab', c.host, path, token, 100, 10)).map((p) => {
        const full: string = p.path_with_namespace;
        return {
          route: routeFor.gitlab(c.host, full),
          owner: full.slice(0, full.lastIndexOf('/')),
          name: p.path,
          fullName: full,
          private: p.visibility ? p.visibility !== 'public' : false,
          defaultBranch: p.default_branch || '',
          pushedAt: Date.parse(p.last_activity_at) || 0,
          description: p.description || '',
        };
      });
    }
    if (!token) return [];
    return (await pages('gitea', c.host, '/user/repos?limit=50', token, 50, 20)).map((r) => ({
      route: routeFor.gitea(c.host, r.owner?.login ?? r.full_name.split('/')[0], r.name),
      owner: r.owner?.login ?? r.full_name.split('/')[0],
      name: r.name,
      fullName: r.full_name,
      private: !!r.private,
      defaultBranch: r.default_branch || '',
      pushedAt: Date.parse(r.updated_at) || 0,
      description: r.description || '',
    }));
  })();
  const own = c.owner?.toLowerCase();
  const mine = own ? list.filter((r) => r.owner.toLowerCase() === own || r.owner.toLowerCase().startsWith(own + '/')) : list;
  return mine.sort((a, b) => b.pushedAt - a.pushedAt);
}
