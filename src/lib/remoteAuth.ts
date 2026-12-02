// Which connection signs fetch / pull / push in a local repo. Each https
// remote is matched to the connections for its server (for GitHub, the ones
// for the repo's owner first), and their sign-ins go to git for that one
// command. If the server turns them all down, git falls back to the
// computer's own login (credential manager). SSH remotes use your SSH keys and
// never get a token.
import { getConnections, resolveTokens, GITHUB_HOST, type ConnKind } from './connections';
import type { ResolvedToken } from './store';

/** What the backend gets for one remote: Authorization header values, best first. */
export interface RemoteAuth {
  url: string;
  auths: string[];
}

/** Plus a name for each sign-in, to say afterwards which one was used. */
export interface RemoteCreds extends RemoteAuth {
  labels: string[];
  /** Where each sign-in came from (app, saved token, gh / glab login). */
  sources: ResolvedToken['source'][];
  kind: ConnKind;
}

const basic = (user: string, pass: string) => 'Basic ' + btoa(`${user}:${pass}`);

/** The Authorization header each kind of server takes for a token over git's https. */
export function gitAuthHeader(kind: ConnKind, token: string): string {
  if (kind === 'github') return basic('x-access-token', token);
  if (kind === 'gitlab') return basic('oauth2', token);
  // Gitea / Forgejo take the token as the user name.
  return basic(token, 'x-oauth-basic');
}

/** A short name for where a token came from. */
export function tokenLabel(t: ResolvedToken): string {
  if (t.source === 'gh') return 'your gh login';
  if (t.source === 'glab') return 'your glab login';
  return t.label || 'a saved token';
}

/** Server and path of an https remote (credentials in the URL are ignored). */
export function parseHttpsRemote(url: string): { host: string; path: string } | null {
  const m = /^https:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)\/?$/i.exec(url.trim());
  return m ? { host: m[1].toLowerCase(), path: m[2].replace(/\.git$/i, '') } : null;
}

export const isSshRemote = (url: string) => /^ssh:\/\//i.test(url) || /^[\w.-]+@[\w.-]+:(?!\/\/)/.test(url);

/** What kind of server a host is, judging by the connections (github.com is always GitHub). */
export function kindOf(host: string): ConnKind | null {
  if (host === GITHUB_HOST) return 'github';
  return getConnections().find((c) => c.host.toLowerCase() === host)?.kind ?? null;
}

/** The connections' sign-ins for each https remote. Remotes on servers with no connection get none. */
export async function remoteCredentials(remotes: { name: string; url: string }[]): Promise<RemoteCreds[]> {
  const out: RemoteCreds[] = [];
  for (const r of remotes) {
    const p = parseHttpsRemote(r.url);
    const kind = p && kindOf(p.host);
    if (!p || !kind) continue;
    const tokens = (await resolveTokens(kind, p.host, p.path.split('/')[0]).catch(() => [])).slice(0, 3);
    if (!tokens.length) continue;
    out.push({ url: r.url.trim(), kind, auths: tokens.map((t) => gitAuthHeader(kind, t.token)), labels: tokens.map(tokenLabel), sources: tokens.map((t) => t.source) });
  }
  return out;
}

/** "… · using DrDraxi" — what the backend says it used, in words. */
export function usedLabel(creds: RemoteCreds[], used: number | null | undefined): string | undefined {
  if (!creds.length) return;
  if (used == null) return "this computer's git login";
  return creds.find((c) => c.labels[used])?.labels[used];
}

/**
 * A clearer message when the server refused every sign-in. Read-only tokens
 * and the read-only GitHub app are the usual reason a push fails.
 */
export function explainRemoteError(name: string, msg: string, creds: RemoteCreds[]): string {
  const denied = /permission to .* denied|write access to repository not granted|returned error: 403|forbidden|not allowed to push/i.test(msg);
  const login = /could not read username|authentication failed|terminal prompts disabled|returned error: 401/i.test(msg);
  const names = [...new Set(creds.flatMap((c) => c.labels))].join(', ');
  if (name === 'push' && denied && names) {
    return `${msg}\n\nThe server only lets ${names} read this repository. To push from GitJar, give that connection write access (see the help when adding it), or sign in to git on this computer.`;
  }
  if ((denied || login) && !names) {
    return `${msg}\n\nNo GitJar connection matches this remote, so git used this computer's own login. Add a connection for the server, or set up git credentials or SSH keys.`;
  }
  if (denied || login) {
    return `${msg}\n\nNeither ${names} nor this computer's git login was accepted.`;
  }
  return msg;
}
