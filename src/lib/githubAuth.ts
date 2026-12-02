// "Sign in with GitHub" through the GitJar GitHub App, in two flavours:
//
// - Desktop app / `gitjar --serve`: the Rust side runs GitHub's device flow and
//   keeps the tokens in the OS credential store; the UI only asks it for the
//   current access token.
// - Web version: GitHub's usual redirect sign-in (with PKCE). GitHub's token
//   endpoint needs the app's secret and blocks browser calls, so the small
//   worker that hosts the site (worker/index.js) does that one exchange. The
//   tokens are kept in this browser's localStorage and refreshed silently.
//
// Several accounts can be signed in at once. Each call names the account (its
// GitHub login); the list of accounts lives with the connections (connections.ts).
import appConfig from '../../github-app.json';
import { call, localAvailable } from '../providers/local';

export interface GithubAuthStatus {
  /** False when sign-in isn't available here (no client ID, or no way to finish it). */
  configured: boolean;
  signedIn: boolean;
  login?: string;
  avatarUrl?: string;
  /** Where to install the app so private repos show up. */
  installUrl?: string | null;
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
}

export type PollResult =
  | ({ status: 'done' } & GithubAuthStatus)
  | { status: 'pending' }
  | { status: 'slow_down'; interval?: number }
  | { status: 'expired' }
  | { status: 'denied' };

const OFF: GithubAuthStatus = { configured: false, signedIn: false };
const clientId = (import.meta.env.VITE_GITHUB_CLIENT_ID as string | undefined) || appConfig.clientId;
/** The GitJar GitHub App's slug (for install and settings links). */
export const githubAppSlug: string | undefined = appConfig.appSlug || undefined;
const installUrl = appConfig.appSlug ? `https://github.com/apps/${appConfig.appSlug}/installations/new` : null;

const listeners = new Set<() => void>();
/** Re-run whenever someone signs in or out (e.g. to re-resolve tokens). */
export function onAuthChange(cb: () => void) {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}
const changed = () => listeners.forEach((cb) => cb());

// ---------------------------------------------------------------- web flavour

/** Before multiple accounts: one sign-in under this key. */
const LEGACY_WEB_KEY = 'gj.github.auth';
const webKey = (login: string) => `${LEGACY_WEB_KEY}:${login.toLowerCase()}`;
const PENDING_KEY = 'gj.github.pending';

interface WebAuth {
  access_token: string;
  refresh_token?: string;
  /** ms since epoch; absent = doesn't expire */
  expires_at?: number;
  refresh_expires_at?: number;
  login: string;
  avatar_url?: string;
}

const webAvailable = () => !!clientId && !!appConfig.webAuthUrl;
const authUrl = (path: string) => new URL(appConfig.webAuthUrl.replace(/\/$/, '') + path, location.href).toString();
/** The page GitHub sends the user back to: this page, without query or hash. */
const redirectUri = () => location.origin + location.pathname;

function readKey(key: string): WebAuth | null {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch {
    return null;
  }
}
const readWeb = (login: string) => (login ? readKey(webKey(login)) : null);
const writeWeb = (login: string, a: WebAuth | null) =>
  a ? localStorage.setItem(webKey(a.login), JSON.stringify(a)) : localStorage.removeItem(webKey(login));

function fromTokenResponse(v: any, prev?: Pick<WebAuth, 'login' | 'avatar_url'>): Omit<WebAuth, 'login'> & Partial<WebAuth> {
  const t = Date.now();
  return {
    access_token: v.access_token,
    refresh_token: v.refresh_token,
    expires_at: v.expires_in ? t + v.expires_in * 1000 : undefined,
    refresh_expires_at: v.refresh_token_expires_in ? t + v.refresh_token_expires_in * 1000 : undefined,
    ...prev,
  };
}

async function postAuth(path: string, body: Record<string, string>): Promise<any> {
  const res = await fetch(authUrl(path), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let v: any = null;
  try {
    v = await res.json();
  } catch {
    /* not JSON */
  }
  if (!v || typeof v !== 'object') throw Object.assign(new Error(`Sign-in server answered ${res.status}`), { network: true });
  return v;
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomString = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

/** `another`: ask GitHub to show its account picker instead of reusing the signed-in account. */
async function webStart(another = false) {
  const state = randomString();
  const verifier = randomString();
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  sessionStorage.setItem(PENDING_KEY, JSON.stringify({ state, verifier, hash: location.hash }));
  const u = new URL('https://github.com/login/oauth/authorize');
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', redirectUri());
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  if (another) u.searchParams.set('prompt', 'select_account');
  location.assign(u.toString());
}

let webError = '';

/**
 * Call once at startup: when GitHub has just sent the user back here with
 * `?code=…`, swap it for tokens, then clean the address bar and return to the
 * page the sign-in started from. Returns the account that signed in.
 */
export async function completeWebSignIn(): Promise<GithubAuthStatus | null> {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return null;
  let pending: { state: string; verifier: string; hash: string } | null = null;
  try {
    pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null');
  } catch {
    /* ignore */
  }
  sessionStorage.removeItem(PENDING_KEY);
  history.replaceState(null, '', location.pathname + (pending?.hash || location.hash));
  if (!pending || q.get('state') !== pending.state) return null; // not ours, or stale
  if (q.has('error')) {
    webError = q.get('error') === 'access_denied' ? 'Sign-in was cancelled on GitHub.' : q.get('error_description') || 'GitHub sign-in failed.';
    return null;
  }
  try {
    const v = await postAuth('/token', { code: q.get('code')!, code_verifier: pending.verifier, redirect_uri: redirectUri() });
    if (!v.access_token) throw new Error(v.error_description || v.error || 'GitHub didn\'t issue a token.');
    const user = await fetch('https://api.github.com/user', {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${v.access_token}` },
    }).then((r) => (r.ok ? r.json() : Promise.reject(new Error('Couldn\'t read your GitHub profile.'))));
    writeWeb(user.login, { ...fromTokenResponse(v), login: user.login, avatar_url: user.avatar_url });
    changed();
    return webStatus(user.login);
  } catch (e) {
    webError = (e as Error).message;
    return null;
  }
}

/** Only one refresh at a time, across tabs too: refresh tokens are single use. */
async function withLock<T>(login: string, fn: () => Promise<T>): Promise<T> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  return locks ? locks.request('gj-github-refresh:' + login.toLowerCase(), fn) : fn();
}

async function webToken(login: string): Promise<string> {
  const cur = readWeb(login);
  if (!cur) return '';
  if (!cur.expires_at || cur.expires_at > Date.now() + 120_000) return cur.access_token;
  return withLock(login, async () => {
    const a = readWeb(login); // another tab may have refreshed it meanwhile
    if (!a) return '';
    if (!a.expires_at || a.expires_at > Date.now() + 120_000) return a.access_token;
    const usable = a.expires_at > Date.now() ? a.access_token : '';
    if (!a.refresh_token || (a.refresh_expires_at && a.refresh_expires_at <= Date.now())) {
      writeWeb(login, null);
      changed();
      return '';
    }
    try {
      const v = await postAuth('/refresh', { refresh_token: a.refresh_token });
      if (!v.access_token) {
        // GitHub said no: the sign-in is over.
        writeWeb(login, null);
        changed();
        return '';
      }
      const next = { ...fromTokenResponse(v), login: a.login, avatar_url: a.avatar_url };
      writeWeb(login, next);
      return next.access_token;
    } catch {
      return usable; // offline: keep the old one while it lasts
    }
  });
}

const webAlive = (a: WebAuth) => !a.refresh_expires_at || a.refresh_expires_at > Date.now() || !a.expires_at || a.expires_at > Date.now();

function webStatus(login: string): GithubAuthStatus {
  const a = readWeb(login);
  return a && webAlive(a)
    ? { configured: true, signedIn: true, login: a.login, avatarUrl: a.avatar_url, installUrl }
    : { configured: true, signedIn: false, installUrl };
}

/** Moves the one sign-in older versions kept to its per-account key. */
function webMigrate(): GithubAuthStatus {
  const old = readKey(LEGACY_WEB_KEY);
  localStorage.removeItem(LEGACY_WEB_KEY);
  if (!old?.login || !webAlive(old)) return { configured: true, signedIn: false, installUrl };
  writeWeb(old.login, old);
  return webStatus(old.login);
}

// -------------------------------------------------------------------- public

/** 'device' = desktop app / local server shows a code; 'redirect' = web, goes to github.com and back. */
export async function authMode(): Promise<'device' | 'redirect' | null> {
  if (await localAvailable()) return 'device';
  return webAvailable() ? 'redirect' : null;
}

export const githubAuth = {
  /** Whether `account` is still signed in. With no account: only whether sign-in is available here. */
  async status(account = ''): Promise<GithubAuthStatus> {
    const mode = await authMode();
    if (mode === 'redirect') return webStatus(account);
    if (mode !== 'device') return OFF;
    try {
      return await call<GithubAuthStatus>('github-auth/status', { account });
    } catch {
      return OFF;
    }
  },

  /** `account`'s access token, or '' (refreshed when needed). */
  async token(account: string): Promise<string> {
    if (!account) return '';
    const mode = await authMode();
    if (mode === 'redirect') return webToken(account);
    if (mode !== 'device') return '';
    try {
      return (await call<{ token: string | null }>('github-auth/token', { account })).token || '';
    } catch {
      return '';
    }
  },

  /** The sign-in an older version saved (just one account), moved to its own entry. */
  async migrateLegacy(): Promise<GithubAuthStatus> {
    const mode = await authMode();
    if (mode === 'redirect') return webMigrate();
    if (mode !== 'device') return OFF;
    return call<GithubAuthStatus>('github-auth/migrate');
  },

  /** An error from coming back from github.com, shown once. */
  takeWebError(): string {
    const e = webError;
    webError = '';
    return e;
  },

  /** Web: leaves the page for github.com. */
  startRedirect: webStart,

  /** Desktop: get a code to approve on github.com/login/device. */
  start: () => call<DeviceCode>('github-auth/start'),

  async poll(deviceCode: string): Promise<PollResult> {
    const r = await call<PollResult>('github-auth/poll', { deviceCode });
    if (r.status === 'done') changed();
    return r;
  },

  async signOut(account: string): Promise<void> {
    if (!account) return;
    if ((await authMode()) === 'redirect') writeWeb(account, null);
    else await call('github-auth/sign-out', { account }).catch(() => {});
    changed();
  },
};
