// Create a repository on a connected GitHub, GitLab or Gitea / Forgejo account,
// then (desktop app) clone it, or push a local repo to it.
import { authOf, connectionToken, getConnections, GITHUB_HOST, resolveTokens, type Connection, type ConnKind } from './connections';
import type { ResolvedToken } from './store';
import { routeFor } from '../components/routes';
import { call } from '../providers/local';
import { explainRemoteError, gitAuthHeader, remoteCredentials } from './remoteAuth';

export interface RepoOwner {
  /** Login, organization or GitLab namespace path. */
  name: string;
  /** The account itself, or an organization / group. */
  personal: boolean;
  /** GitLab namespace id. */
  id?: number;
}

export interface Template {
  key: string;
  name: string;
}

export interface NewRepo {
  owner: RepoOwner;
  name: string;
  description: string;
  private: boolean;
  readme: boolean;
  gitignore: string;
  license: string;
}

export interface CreatedRepo {
  kind: ConnKind;
  host: string;
  fullName: string;
  name: string;
  /** https clone URL */
  url: string;
  sshUrl?: string;
  webUrl: string;
  /** GitJar route that opens it. */
  route: string;
  /** No commits yet (nothing to browse until something is pushed). */
  empty: boolean;
  /** The token that created it, tried first for clone / push. */
  token: string;
  tokenLabel?: string;
}

/**
 * GitHub turned the request down because of what a GitHub App may do (it can't
 * always create repos, above all in a personal account). The UI offers
 * github.com/new instead.
 */
export class AppLimitError extends Error {
  constructor(message: string, public newUrl: string) {
    super(message);
  }
}

const GH = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };

const apiBase = (kind: ConnKind, host: string) =>
  kind === 'github' ? 'https://api.github.com' : kind === 'gitlab' ? `https://${host}/api/v4` : `https://${host}/api/v1`;

function headers(kind: ConnKind, token: string): Record<string, string> {
  if (kind === 'github') return { ...GH, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  if (!token) return {};
  return kind === 'gitlab' ? { 'PRIVATE-TOKEN': token } : { Authorization: `token ${token}` };
}

async function api(kind: ConnKind, host: string, token: string, path: string, body?: unknown): Promise<Response> {
  try {
    return await fetch(apiBase(kind, host) + path, {
      method: body ? 'POST' : 'GET',
      headers: { ...headers(kind, token), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error(
      kind === 'github'
        ? 'Could not reach GitHub.'
        : `Could not reach ${host}. A self-hosted server must allow browser access (CORS) for this to work outside the desktop app.`,
    );
  }
}

async function getList<T>(kind: ConnKind, host: string, token: string, path: string): Promise<T[]> {
  const res = await api(kind, host, token, path);
  if (!res.ok) return [];
  const v = await res.json().catch(() => []);
  return Array.isArray(v) ? v : [];
}

/** Connections that can create repos: anything with a sign-in or token. */
export function creatableConnections(): Connection[] {
  return getConnections().filter((c) => authOf(c).auth !== 'none');
}

/** Where a new repo can go for this connection: the account, then its organizations / groups. */
export async function listOwners(c: Connection): Promise<RepoOwner[]> {
  const a = authOf(c);
  const { token } = await connectionToken(c);
  const out: RepoOwner[] = [];
  const add = (o: RepoOwner) => o.name && !out.some((x) => x.name.toLowerCase() === o.name.toLowerCase()) && out.push(o);
  if (c.kind === 'gitlab') {
    const ns = await getList<any>('gitlab', c.host, token, '/namespaces?per_page=100');
    // The user's own namespace first.
    ns.sort((x, y) => (x.kind === 'user' ? -1 : y.kind === 'user' ? 1 : x.full_path.localeCompare(y.full_path)));
    ns.forEach((n) => add({ name: n.full_path, personal: n.kind === 'user', id: n.id }));
  } else {
    const login = a.login || (await api(c.kind, c.host, token, '/user').then((r) => (r.ok ? r.json() : {})).then((u: any) => u.login || u.username || ''));
    if (c.owner) add({ name: c.owner, personal: false });
    if (login) add({ name: login, personal: true });
    const orgs = await getList<any>(c.kind, c.host, token, c.kind === 'github' ? '/user/orgs?per_page=100' : '/user/orgs?limit=50');
    orgs.forEach((o) => add({ name: o.login || o.username || o.name, personal: false }));
    // Organizations shown through this account on the start screen.
    getConnections()
      .filter((x) => x.via === a.id && x.owner)
      .forEach((x) => add({ name: x.owner!, personal: false }));
  }
  return out;
}

/** .gitignore and license templates the server offers (none for GitLab here). */
export async function listTemplates(c: Connection): Promise<{ gitignore: string[]; licenses: Template[] }> {
  if (c.kind === 'gitlab') return { gitignore: [], licenses: [] };
  const { token } = await connectionToken(c);
  const [gi, lic] = await Promise.all([
    getList<string>(c.kind, c.host, token, '/gitignore/templates'),
    getList<any>(c.kind, c.host, token, '/licenses'),
  ]);
  return {
    gitignore: gi.filter((x) => typeof x === 'string').sort((a, b) => a.localeCompare(b)),
    licenses: lic.map((l) => ({ key: l.key, name: l.name || l.key })).filter((l) => l.key),
  };
}

export const validRepoName = (s: string) => /^[A-Za-z0-9_.-]+$/.test(s) && s !== '.' && s !== '..' && !/\.git$/i.test(s);

/** github.com/new with the form filled in, for when the app isn't allowed to create it. */
export function githubNewUrl(r: NewRepo): string {
  const q = new URLSearchParams({ name: r.name, owner: r.owner.name, visibility: r.private ? 'private' : 'public' });
  if (r.description) q.set('description', r.description);
  return `https://github.com/new?${q}`;
}

/** What the connection would show the repo as, before it exists (for "created on the website"). */
export function expectedRepo(c: Connection, r: NewRepo): CreatedRepo {
  const full = `${r.owner.name}/${r.name}`;
  const web = c.kind === 'github' ? `https://${GITHUB_HOST}/${full}` : `https://${c.host}/${full}`;
  return {
    kind: c.kind,
    host: c.kind === 'github' ? GITHUB_HOST : c.host,
    fullName: full,
    name: r.name,
    url: `${web}.git`,
    sshUrl: `git@${c.kind === 'github' ? GITHUB_HOST : c.host}:${full}.git`,
    webUrl: web,
    route: c.kind === 'github' ? routeFor.github(r.owner.name, r.name) : c.kind === 'gitlab' ? routeFor.gitlab(c.host, full) : routeFor.gitea(c.host, r.owner.name, r.name),
    empty: true,
    token: '',
  };
}

async function errorText(res: Response): Promise<string> {
  const b: any = await res.json().catch(() => null);
  if (!b) return '';
  const parts = [b.message, ...(Array.isArray(b.errors) ? b.errors.map((e: any) => e?.message || e?.code || '') : [])];
  if (b.message && typeof b.message === 'object') parts.splice(0, 1, ...Object.entries(b.message).map(([k, v]) => `${k} ${v}`));
  if (b.error) parts.push(b.error);
  return parts.filter((x) => typeof x === 'string' && x).join(' · ');
}

function payload(kind: ConnKind, r: NewRepo): unknown {
  if (kind === 'gitlab') {
    return {
      name: r.name,
      path: r.name,
      namespace_id: r.owner.personal ? undefined : r.owner.id,
      description: r.description || undefined,
      visibility: r.private ? 'private' : 'public',
      initialize_with_readme: r.readme,
    };
  }
  if (kind === 'github') {
    return {
      name: r.name,
      description: r.description || undefined,
      private: r.private,
      auto_init: r.readme || !!r.gitignore || !!r.license,
      gitignore_template: r.gitignore || undefined,
      license_template: r.license || undefined,
    };
  }
  return {
    name: r.name,
    description: r.description || undefined,
    private: r.private,
    auto_init: r.readme || !!r.gitignore || !!r.license,
    gitignores: r.gitignore || undefined,
    license: r.license || undefined,
    readme: r.readme || r.gitignore || r.license ? 'Default' : undefined,
  };
}

function created(c: Connection, b: any, t: ResolvedToken, r: NewRepo): CreatedRepo {
  const init = r.readme || (c.kind !== 'gitlab' && (!!r.gitignore || !!r.license));
  if (c.kind === 'gitlab') {
    const full: string = b.path_with_namespace;
    return {
      kind: 'gitlab', host: c.host, fullName: full, name: b.path, url: b.http_url_to_repo, sshUrl: b.ssh_url_to_repo, webUrl: b.web_url,
      route: routeFor.gitlab(c.host, full), empty: !init, token: t.token, tokenLabel: t.label,
    };
  }
  const owner = b.owner?.login ?? b.full_name.split('/')[0];
  return {
    kind: c.kind, host: c.kind === 'github' ? GITHUB_HOST : c.host, fullName: b.full_name, name: b.name, url: b.clone_url, sshUrl: b.ssh_url, webUrl: b.html_url,
    route: c.kind === 'github' ? routeFor.github(owner, b.name) : routeFor.gitea(c.host, owner, b.name),
    empty: !init, token: t.token, tokenLabel: t.label,
  };
}

/**
 * Creates the repository. Tries the connection's own sign-in first, then any
 * other token for the same server and owner (a GitHub App sign-in may not be
 * allowed to create repos, while a gh login or a saved token is).
 */
export async function createRepo(c: Connection, r: NewRepo): Promise<CreatedRepo> {
  const host = c.kind === 'github' ? GITHUB_HOST : c.host;
  const own = await connectionToken(c);
  const others = await resolveTokens(c.kind, host, r.owner.name).catch(() => [] as ResolvedToken[]);
  const tries = [own, ...others.filter((t) => t.token !== own.token)].filter((t) => t.token);
  if (!tries.length) throw new Error('This connection has no sign-in or token, so it can only read public repos.');

  const path =
    c.kind === 'gitlab' ? '/projects' : r.owner.personal ? '/user/repos' : `/orgs/${encodeURIComponent(r.owner.name)}/repos`;
  let firstErr: Error | null = null;
  let appBlocked = false;
  for (const t of tries) {
    const res = await api(c.kind, c.host, t.token, path, payload(c.kind, r));
    if (res.ok) return created(c, await res.json(), t, r);
    const msg = await errorText(res);
    const who = t.label ? ` (${t.label})` : '';
    // Same name already there: no point trying another token.
    if ((res.status === 422 || res.status === 409 || res.status === 400) && /already (exists|been taken)|name already/i.test(msg)) {
      throw new Error(`${r.owner.name}/${r.name} already exists.`);
    }
    if (res.status === 422 || res.status === 400) throw new Error(msg || 'The server turned the request down.');
    let err: Error;
    if (res.status === 401) err = new Error(`The sign-in${who} was rejected. It may have expired.`);
    else if (c.kind === 'github' && res.status === 403 && /not accessible by integration/i.test(msg)) {
      appBlocked = true;
      err = new Error(msg);
    } else if (res.status === 403 || res.status === 404) {
      err = new Error(
        r.owner.personal
          ? `The sign-in${who} isn't allowed to create repositories.${msg ? ` (${msg})` : ''}`
          : `The sign-in${who} isn't allowed to create repositories in ${r.owner.name}.${msg ? ` (${msg})` : ''}`,
      );
    } else err = new Error(`${c.kind === 'github' ? 'GitHub' : c.host} answered ${res.status}${msg ? `: ${msg}` : ''}.`);
    firstErr ??= err;
  }
  if (appBlocked && c.kind === 'github') {
    throw new AppLimitError(
      r.owner.personal
        ? 'GitHub didn’t let the GitJar app create a repository in your personal account. GitHub Apps often can’t, even with the Administration permission. Create it on github.com and GitJar carries on from there, or add a personal access token or gh login for this account, which can create repos.'
        : `The GitJar app isn’t allowed to create repositories in ${r.owner.name}. It needs the Administration (read and write) permission, accepted on ${r.owner.name}’s installation. Or create it on github.com.`,
      githubNewUrl(r),
    );
  }
  throw firstErr ?? new Error('Could not create the repository.');
}

/** Is the repo there yet (after creating it on the website)? */
export async function findRepo(c: Connection, r: NewRepo): Promise<CreatedRepo | null> {
  const host = c.kind === 'github' ? GITHUB_HOST : c.host;
  const tries = [await connectionToken(c), ...(await resolveTokens(c.kind, host, r.owner.name).catch(() => []))];
  const path = c.kind === 'gitlab' ? `/projects/${encodeURIComponent(`${r.owner.name}/${r.name}`)}` : `/repos/${encodeURIComponent(r.owner.name)}/${encodeURIComponent(r.name)}`;
  for (const t of tries) {
    const res = await api(c.kind, c.host, t.token, path);
    if (res.ok) {
      const b = await res.json();
      const repo = created(c, b, t, r);
      // Whatever the website did, ask the server whether it has commits.
      repo.empty = c.kind === 'gitlab' ? !b.default_branch && b.empty_repo !== false : !!b.empty || b.size === 0;
      return repo;
    }
  }
  return null;
}

/** Authorization headers for git, the creating token first. */
async function gitAuths(repo: CreatedRepo): Promise<{ auths: string[]; labels: string[] }> {
  const more = await remoteCredentials([{ name: 'origin', url: repo.url }]);
  const auths: string[] = [];
  const labels: string[] = [];
  if (repo.token) {
    auths.push(gitAuthHeader(repo.kind, repo.token));
    labels.push(repo.tokenLabel || 'this connection');
  }
  for (const c of more) {
    c.auths.forEach((a, i) => {
      if (!auths.includes(a)) {
        auths.push(a);
        labels.push(c.labels[i]);
      }
    });
  }
  return { auths: auths.slice(0, 4), labels: labels.slice(0, 4) };
}

/** The Authorization header to clone the new repo with. */
export async function cloneAuth(repo: CreatedRepo): Promise<string> {
  return (await gitAuths(repo)).auths[0] ?? '';
}

/**
 * Adds the new repo as a remote of a local one and pushes the current branch
 * to it (setting it as upstream). Returns what git said.
 */
export async function publishLocal(path: string, repo: CreatedRepo, remote: string): Promise<{ output: string; remote: string; via?: string }> {
  const { auths, labels } = await gitAuths(repo);
  try {
    const r = await call<{ output: string; used: number | null; remote: string }>('publish', {
      path,
      url: repo.url,
      remote,
      remotes: auths.length ? [{ url: repo.url, auths }] : [],
    });
    return { output: r.output, remote: r.remote, via: r.used == null ? "this computer's git login" : labels[r.used] };
  } catch (e: any) {
    const creds = auths.length ? [{ url: repo.url, auths, labels, sources: [], kind: repo.kind }] : [];
    throw new Error(explainRemoteError('push', e.message || String(e), creds as any));
  }
}

