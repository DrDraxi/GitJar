// Connections: the accounts and servers GitJar can reach. Any number of each
// kind: several GitHub accounts, an organization shown on its own, a few GitLab
// or Gitea hosts. The list lives in localStorage; a typed-in token is kept
// next to it, a GitHub sign-in in the system credential store (desktop) or in
// this browser's storage (web), keyed by the account's login.
import { githubAuth, completeWebSignIn, onAuthChange, type GithubAuthStatus } from './githubAuth';
import { getCliToken, type ResolvedToken } from './store';

export type ConnKind = 'github' | 'gitlab' | 'gitea';
/** app = Sign in with GitHub, token = typed in, cli = borrowed from gh / glab, none = public repos only. */
export type ConnAuth = 'app' | 'token' | 'cli' | 'none';

export interface Connection {
  id: string;
  kind: ConnKind;
  /** github.com for GitHub, else the GitLab / Gitea server. */
  host: string;
  auth: ConnAuth;
  /** The account: set at sign-in, or once a token has been checked. */
  login?: string;
  avatarUrl?: string;
  /** Show only this owner's repos (a GitHub organization, a GitLab group…). */
  owner?: string;
  /** Uses the sign-in or token of another connection (an organization seen through an account). */
  via?: string;
  /** A name the user gave it. */
  label?: string;
  addedAt: number;
}

export const GITHUB_HOST = 'github.com';
export const KIND_NAME: Record<ConnKind, string> = { github: 'GitHub', gitlab: 'GitLab', gitea: 'Gitea / Forgejo' };

const LIST = 'gj.connections';
const MIGRATED = 'gj.connections.migrated';
const tokenKey = (id: string) => `gj.conn.token.${id}`;

const listeners = new Set<() => void>();
let resolved = new Map<string, { at: number; p: Promise<ResolvedToken[]> }>();

function changed() {
  resolved = new Map();
  listeners.forEach((cb) => cb());
}
onAuthChange(() => (resolved = new Map()));
// Another window of the app (or another browser tab) changed the list.
window.addEventListener('storage', (e) => {
  if (e.key === LIST || e.key?.startsWith('gj.conn.token.')) changed();
});

export function onConnectionsChange(cb: () => void) {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}

export function getConnections(): Connection[] {
  try {
    const v = JSON.parse(localStorage.getItem(LIST) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function save(list: Connection[]) {
  localStorage.setItem(LIST, JSON.stringify(list));
  changed();
}

export const getConnection = (id: string) => getConnections().find((c) => c.id === id);

const newId = () => Math.random().toString(36).slice(2, 10);
const same = (a?: string, b?: string) => (a || '').toLowerCase() === (b || '').toLowerCase();

/** Is there already a connection for the same thing? (Same account, or same token, on the same host.) */
function findDuplicate(list: Connection[], c: Omit<Connection, 'id' | 'addedAt'>, token?: string) {
  if (c.via) return list.find((x) => x.via === c.via && same(x.owner, c.owner));
  return list.find(
    (x) =>
      x.kind === c.kind &&
      same(x.host, c.host) &&
      same(x.owner, c.owner) &&
      !x.via &&
      ((c.auth === 'app' && x.auth === 'app' && same(x.login, c.login)) ||
        (c.auth === 'token' && x.auth === 'token' && !!token && getStoredToken(x.id) === token.trim()) ||
        ((c.auth === 'cli' || c.auth === 'none') && x.auth === c.auth)),
  );
}

/** Adds a connection, or returns the one that already covers it (`existed: true`). */
export function addConnection(c: Omit<Connection, 'id' | 'addedAt'>, token?: string): { conn: Connection; existed: boolean } {
  const list = getConnections();
  const dup = findDuplicate(list, c, token);
  if (dup) {
    // A fresh sign-in may bring a new avatar.
    if (c.avatarUrl && c.avatarUrl !== dup.avatarUrl) updateConnection(dup.id, { avatarUrl: c.avatarUrl });
    return { conn: dup, existed: true };
  }
  const conn: Connection = { ...c, id: newId(), addedAt: Date.now() };
  if (token?.trim()) localStorage.setItem(tokenKey(conn.id), token.trim());
  save([...list, conn]);
  return { conn, existed: false };
}

export function updateConnection(id: string, patch: Partial<Omit<Connection, 'id'>>) {
  save(getConnections().map((c) => (c.id === id ? { ...c, ...patch } : c)));
}

/** Replaces a connection's saved token. */
export function setConnectionToken(id: string, token: string) {
  localStorage.setItem(tokenKey(id), token.trim());
  updateConnection(id, { auth: 'token' });
}

/**
 * Removes a connection and the organizations shown through it. A GitHub
 * sign-in is forgotten on this device once nothing uses that account any more.
 */
export async function removeConnection(id: string) {
  const list = getConnections();
  const gone = list.filter((c) => c.id === id || c.via === id);
  const keep = list.filter((c) => !gone.includes(c));
  gone.forEach((c) => localStorage.removeItem(tokenKey(c.id)));
  save(keep);
  for (const c of gone) {
    if (c.auth === 'app' && c.login && !keep.some((k) => k.auth === 'app' && same(k.login, c.login))) {
      await githubAuth.signOut(c.login);
    }
  }
}

const getStoredToken = (id: string) => localStorage.getItem(tokenKey(id)) || '';

/** The connection whose sign-in or token this one uses. */
export function authOf(c: Connection): Connection {
  const parent = c.via ? getConnection(c.via) : undefined;
  return parent ?? c;
}

/** What this connection authenticates with right now ('' token = anonymous). */
export async function connectionToken(c: Connection): Promise<ResolvedToken> {
  const a = authOf(c);
  const label = connectionName(a);
  switch (a.auth) {
    case 'app':
      return { token: await githubAuth.token(a.login || ''), source: 'app', label, connId: a.id };
    case 'token':
      return { token: getStoredToken(a.id), source: 'saved', label, connId: a.id };
    case 'cli': {
      const t = await getCliToken(a.kind, a.kind === 'github' ? '' : a.host);
      return { ...t, label, connId: a.id };
    }
    default:
      return { token: '', source: 'none', label, connId: a.id };
  }
}

/** A short name: the given label, the organization, the account, or the host. */
export function connectionName(c: Connection): string {
  return c.label || c.owner || c.login || (c.kind === 'github' ? 'GitHub' : c.host);
}

/** One line on how it's connected. */
export function connectionDetail(c: Connection): string {
  const a = authOf(c);
  const where = c.kind === 'github' ? 'GitHub' : c.host;
  if (c.owner) return `${where} · ${a.auth === 'none' ? 'public repos' : `through ${a.login || connectionName(a)}`}`;
  const how = { app: 'signed in', token: 'token', cli: c.kind === 'github' ? 'gh login' : 'glab login', none: 'public repos only' }[a.auth];
  return `${where} · ${how}`;
}

/** What GitJar uses a connection for, in one or two sentences. */
export function connectionAccess(c: Connection): string {
  const a = authOf(c);
  const fallback = "When the server refuses it, GitJar falls back to this computer's own git login.";
  switch (a.auth) {
    case 'none':
      return "Public repos only. In local clones, fetch, pull and push use this computer's git login or SSH keys.";
    case 'app':
      return `Used to browse and clone, and for fetch, pull and push in local clones of these repos. Pushing needs the GitJar app to have write access to the repo. ${fallback}`;
    case 'cli':
      return `Borrows the ${c.kind === 'github' ? 'gh' : 'glab'} login to browse and clone, and for fetch, pull and push in local clones. ${fallback}`;
    default:
      return `Used to browse and clone, and for fetch, pull and push in local clones. A read-only token can't push. ${fallback}`;
  }
}

/**
 * Every token worth trying for a repo on `host`, best first: connections for
 * the repo's owner, then sign-ins, saved tokens and CLI logins; with nothing
 * set up, the gh / glab login. A provider moves on to the next one when the
 * repo isn't visible with the first (GitHub App sign-ins only see accounts the
 * app is installed on). Re-read every minute so refreshed sign-ins are picked up.
 */
export function resolveTokens(kind: ConnKind, host: string, owner = ''): Promise<ResolvedToken[]> {
  const key = `${kind}:${host.toLowerCase()}:${owner.toLowerCase()}`;
  const hit = resolved.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.p;
  const p = (async () => {
    const rank = (c: Connection) => {
      const a = authOf(c);
      const mine = owner && (same(c.owner, owner) || same(a.login, owner)) ? 0 : 10;
      return mine + { app: 0, token: 1, cli: 2, none: 3 }[a.auth];
    };
    const conns = getConnections()
      .filter((c) => c.kind === kind && same(c.host, host))
      .sort((a, b) => rank(a) - rank(b));
    const out: ResolvedToken[] = [];
    const seen = new Set<string>();
    for (const t of await Promise.all(conns.map(connectionToken))) {
      if (t.token && !seen.has(t.token)) {
        seen.add(t.token);
        out.push(t);
      }
    }
    // The CLI login is always a last resort (Gitea's `tea` can't print its token).
    if (kind !== 'gitea') {
      const cli = await getCliToken(kind, kind === 'github' ? '' : host);
      if (cli.token && !seen.has(cli.token)) out.push(cli);
    }
    return out;
  })();
  resolved.set(key, { at: Date.now(), p });
  return p;
}

// ------------------------------------------------------------------ start-up

/** A GitHub sign-in just finished: make sure there's a connection for that account. */
export function addSignedIn(s: GithubAuthStatus): { conn: Connection; existed: boolean } | null {
  if (!s.signedIn || !s.login) return null;
  return addConnection({ kind: 'github', host: GITHUB_HOST, auth: 'app', login: s.login, avatarUrl: s.avatarUrl });
}

/** Set by start-up when a web sign-in just added an account that was already there. */
export let signInNotice = '';

/**
 * Run once before the UI starts: turn what older versions saved (one GitHub
 * sign-in, one GitHub token, a token per GitLab / Gitea host) into
 * connections, then finish a web sign-in that just came back from github.com.
 */
export async function initConnections() {
  if (!localStorage.getItem(MIGRATED)) {
    try {
      await migrateLegacy();
      localStorage.setItem(MIGRATED, '1');
    } catch {
      /* try again next start */
    }
  }
  const s = await completeWebSignIn();
  if (s) {
    const r = addSignedIn(s);
    if (r?.existed) signInNotice = `${s.login} was already added. To add a different account, pick it on GitHub's account chooser.`;
    if (r) sessionStorage.setItem('gj.home.source', r.conn.id);
  }
}

async function migrateLegacy() {
  const conns: Omit<Connection, 'id' | 'addedAt'>[] = [];
  const tokens: string[] = [];
  const keys: string[] = [];

  const s = await githubAuth.migrateLegacy();
  if (s.signedIn && s.login) {
    conns.push({ kind: 'github', host: GITHUB_HOST, auth: 'app', login: s.login, avatarUrl: s.avatarUrl });
    tokens.push('');
  }

  // gj.token.github, gj.token.gitlab:<host>, gj.token.gitea:<host>
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)!;
    const m = /^gj\.token\.(github|gitlab|gitea)(?::(.+))?$/.exec(k);
    const token = m && localStorage.getItem(k);
    if (!m || !token) continue;
    const kind = m[1] as ConnKind;
    conns.push({ kind, host: kind === 'github' ? GITHUB_HOST : m[2] || (kind === 'gitlab' ? 'gitlab.com' : 'codeberg.org'), auth: 'token' });
    tokens.push(token);
    keys.push(k);
  }

  // The "On GitHub" list used to show up for a gh CLI login too; keep that.
  if (!conns.some((c) => c.kind === 'github')) {
    const cli = await getCliToken('github');
    if (cli.token) {
      conns.push({ kind: 'github', host: GITHUB_HOST, auth: 'cli' });
      tokens.push('');
    }
  }

  conns.forEach((c, i) => addConnection(c, tokens[i]));
  keys.forEach((k) => localStorage.removeItem(k));
}
