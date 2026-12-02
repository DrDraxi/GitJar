// "Can GitJar pull from and push to this repo?" For each remote the backend
// tries a read (ls-remote) and a dry-run push with every sign-in GitJar has for
// it, then with the computer's own login. This file turns the answers into
// plain words and fixes that fit the server: GitHub, GitLab, Gitea / Forgejo,
// SSH, or a server GitJar knows nothing about.
import { call } from '../providers/local';
import { getConnections, GITHUB_HOST, KIND_NAME, type ConnKind } from './connections';
import { githubAppSlug } from './githubAuth';
import { isSshRemote, kindOf, parseHttpsRemote, remoteCredentials, type RemoteCreds } from './remoteAuth';

interface AccessResult {
  ok: boolean;
  used: number | null;
  offeredError?: string | null;
  ownError?: string | null;
}

export interface Fix {
  text: string;
  /** A page to open (token settings, SSH keys, app permissions…). */
  link?: { href: string; label: string };
  /** A command to run in a terminal. */
  command?: string;
  /** Something GitJar can do right here. */
  action?: { label: string; run: () => Promise<unknown> };
}

/** ok: pull and push work. warn: pull works, push doesn't. bad: can't even pull. */
export type AccessLevel = 'ok' | 'warn' | 'bad';

export interface AccessReport {
  level: AccessLevel;
  name: string;
  url: string;
  /** What kind of server, in words: "GitHub", "Gitea / Forgejo", "git.example.com"… */
  server: string;
  transport: 'https' | 'ssh' | 'other';
  read: { ok: boolean; via?: string; error?: string };
  write: { ok: boolean; via?: string; error?: string };
  /** One line: what works. */
  summary: string;
  fixes: Fix[];
}

/** host and repo path of an SSH remote (git@host:path or ssh://user@host[:port]/path). */
function parseSshRemote(url: string): { host: string; path: string } | null {
  let m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i.exec(url);
  if (m) return { host: m[1].toLowerCase(), path: m[2] };
  m = /^[\w.-]+@([\w.-]+):(?!\/\/)(.+?)(?:\.git)?\/?$/.exec(url);
  return m ? { host: m[1].toLowerCase(), path: m[2] } : null;
}

const firstLine = (s?: string | null) => (s || '').split('\n').map((l) => l.replace(/^(fatal|error|remote): /, '').trim()).filter(Boolean)[0];

const denied = (e?: string | null) => /permission to .* denied|write access|returned error: 403|forbidden|not allowed|denied to|pre-receive hook declined|protected branch/i.test(e || '');
const notFound = (e?: string | null) => /repository not found|returned error: 404|does not appear to be a git repository/i.test(e || '');
const noLogin = (e?: string | null) => /could not read username|terminal prompts disabled|authentication failed|returned error: 401|invalid username or password/i.test(e || '');
const sshHostKey = (e?: string | null) => /host key verification failed/i.test(e || '');
const sshDenied = (e?: string | null) => /permission denied \(publickey/i.test(e || '');
const noSsh = (e?: string | null) => /ssh: not found|'ssh' is not recognized|cannot run ssh|ssh: command not found/i.test(e || '');
const unreachable = (e?: string | null) => /could not resolve host|connect to host|connection refused|connection timed out|operation timed out|failed to connect|network is unreachable/i.test(e || '');
const noCommits = (e?: string | null) => /src refspec head does not match|does not match any/i.test(e || '');

function tokenPage(kind: ConnKind, host: string): string {
  if (kind === 'github') return 'https://github.com/settings/personal-access-tokens';
  if (kind === 'gitlab') return `https://${host}/-/user_settings/personal_access_tokens`;
  return `https://${host}/user/settings/applications`;
}

function sshKeysPage(kind: ConnKind | null, host: string): string | undefined {
  if (kind === 'github') return 'https://github.com/settings/keys';
  if (kind === 'gitlab') return `https://${host}/-/user_settings/ssh_keys`;
  if (kind === 'gitea') return `https://${host}/user/settings/keys`;
}

/** What to do when a connection of this kind can read but not push. */
function writeFixes(kind: ConnKind, host: string, path: string, creds: RemoteCreds): Fix[] {
  const fixes: Fix[] = [];
  const sources = new Set(creds.sources);
  if (kind === 'github') {
    if (sources.has('app') && githubAppSlug) {
      fixes.push({
        text: 'The GitJar GitHub app is only allowed to read code. Its owner can set Repository permissions → Contents to "Read and write", then each account or organization that installed it accepts the change.',
        link: { href: `https://github.com/settings/apps/${githubAppSlug}/permissions`, label: 'App permissions' },
      });
      fixes.push({ text: 'Accept the new permissions where GitJar is installed.', link: { href: 'https://github.com/settings/installations', label: 'Installed apps' } });
    }
    if (sources.has('saved')) {
      fixes.push({
        text: `Edit the saved token so Contents is "Read and write" and ${path} is one of its repositories, then paste it again on the start screen if it changed.`,
        link: { href: tokenPage(kind, host), label: 'Fine-grained tokens' },
      });
    }
    if (sources.has('gh')) {
      fixes.push({ text: 'Give your gh login the repo scope.', command: 'gh auth refresh -h github.com -s repo' });
    }
  } else if (kind === 'gitlab') {
    if (sources.has('saved')) {
      fixes.push({ text: 'Make a token with write_repository (plus read_api and read_repository) and add it as a connection; GitLab tokens can’t be given new scopes later.', link: { href: tokenPage(kind, host), label: 'Access tokens' } });
    }
    if (sources.has('glab')) {
      fixes.push({ text: 'Log glab in again with a token that has write_repository.', command: `glab auth login --hostname ${host}` });
    }
  } else {
    fixes.push({ text: 'Make a token with repository: "Read and write" (and user: Read) and add it as a connection. Gitea and Forgejo tokens can’t be changed after they’re made.', link: { href: tokenPage(kind, host), label: 'Applications' } });
  }
  fixes.push({ text: `If the sign-in already allows writing, your account itself may not be allowed to push to ${path}. Ask its owner for write access, or push to your own fork.` });
  return fixes;
}

/** What to do when nothing GitJar has can read the repo. */
function readFixes(kind: ConnKind | null, host: string, path: string, creds?: RemoteCreds): Fix[] {
  const owner = path.split('/')[0];
  const conns = getConnections().filter((c) => c.host.toLowerCase() === host);
  if (!kind || !conns.length) {
    const fixes: Fix[] = [];
    if (kind || host === GITHUB_HOST) {
      fixes.push({ text: `Add a ${KIND_NAME[kind ?? 'github']} connection on the start screen; GitJar will then sign fetch, pull and push with it.` });
    } else {
      fixes.push({ text: `GitJar has no connection for ${host}. If it runs GitHub, GitLab, Gitea or Forgejo, add it on the start screen with a token.` });
    }
    fixes.push({ text: `Or sign git itself in to ${host} once from a terminal; Git Credential Manager remembers it for GitJar too.`, command: `git ls-remote https://${host}/${path}.git` });
    return fixes;
  }
  const sources = new Set(creds?.sources ?? []);
  const fixes: Fix[] = [];
  if (kind === 'github') {
    if (sources.has('app') && githubAppSlug) {
      fixes.push({ text: `GitJar’s sign-in only sees accounts and organizations where the GitJar app is installed. Install it on ${owner} (or give it access to this repository).`, link: { href: `https://github.com/apps/${githubAppSlug}/installations/new`, label: `Install on ${owner}` } });
    }
    if (sources.has('saved')) {
      fixes.push({ text: `Make sure the saved token’s resource owner is ${owner} and it includes ${path} with Contents access.`, link: { href: tokenPage(kind, host), label: 'Fine-grained tokens' } });
    }
  } else if (kind === 'gitlab') {
    fixes.push({ text: 'Git over HTTPS needs read_repository on the token (read_api alone isn’t enough). Make one with read_repository, or write_repository to push too.', link: { href: tokenPage(kind, host), label: 'Access tokens' } });
  } else {
    fixes.push({ text: 'The token needs repository: Read (or Read and write to push).', link: { href: tokenPage(kind, host), label: 'Applications' } });
  }
  fixes.push({ text: `Check that your account can see ${path} on ${host}; it may be private to someone else, renamed or deleted.` });
  return fixes;
}

function sshFixes(kind: ConnKind | null, host: string, path: string, read: AccessResult, write: AccessResult, setUrl: (u: string) => Promise<unknown>): Fix[] {
  const err = read.ok ? write.ownError : read.ownError;
  const fixes: Fix[] = [];
  if (noSsh(err)) {
    fixes.push({ text: 'git can’t find an ssh program on this computer. Install OpenSSH (on Windows it comes with Git for Windows and as an optional Windows feature).' });
  } else if (unreachable(err)) {
    fixes.push({ text: `Couldn’t reach ${host} over SSH. Check the address and your network; some networks block SSH (port 22). HTTPS usually still works.` });
  } else if (sshHostKey(err)) {
    fixes.push({ text: `This computer hasn’t trusted ${host}’s SSH key yet. Connect once from a terminal and answer “yes”.`, command: `ssh -T git@${host}` });
  } else if (!read.ok && sshDenied(err)) {
    const page = sshKeysPage(kind, host);
    fixes.push({
      text: `${host} didn’t accept this computer’s SSH key. Add your public key (usually ~/.ssh/id_ed25519.pub; make one with ssh-keygen -t ed25519) to your account${kind ? '' : ` on ${host}`}.`,
      link: page ? { href: page, label: 'SSH keys' } : undefined,
    });
  } else if (read.ok && !write.ok) {
    fixes.push({ text: `Your SSH key works but your account can’t push to ${path}. Ask its owner for write access, or push to your own fork.` });
  }
  const hasConn = kindOf(host) && getConnections().some((c) => c.host.toLowerCase() === host && c.auth !== 'none');
  if (hasConn && (!read.ok || !write.ok)) {
    fixes.push({ text: 'Or switch this remote to HTTPS, so GitJar signs in with your connection instead of SSH keys.', action: { label: 'Use HTTPS', run: () => setUrl(`https://${host}/${path}.git`) } });
  }
  return fixes;
}

/** Checks every remote of the repo at `path`. Talks to each server a few times. */
export async function checkAccess(path: string, remotes: { name: string; url: string }[], opts: { quiet?: boolean } = {}): Promise<AccessReport[]> {
  const creds = await remoteCredentials(remotes);
  const raw = await call<{ name: string; url: string; read: AccessResult; write: AccessResult }[]>('remote-access', {
    path,
    remotes: creds.map(({ url, auths }) => ({ url, auths })),
    quiet: !!opts.quiet,
  });
  return raw.map((r) => {
    const setUrl = (u: string) => call('remote/set-url', { path, name: r.name, url: u });
    const c = creds.find((x) => x.url.replace(/\/$/, '') === r.url);
    const ssh = isSshRemote(r.url);
    const parsed = ssh ? parseSshRemote(r.url) : parseHttpsRemote(r.url);
    const host = parsed?.host ?? '';
    const repoPath = parsed?.path ?? r.name;
    const kind = host ? kindOf(host) : null;
    const localPath = !host && !/^[a-z][\w+.-]*:\/\//i.test(r.url);
    const server = kind ? (kind === 'github' ? 'GitHub' : `${KIND_NAME[kind]} (${host})`) : host || (localPath ? 'Folder on this computer' : 'this server');
    const own = ssh ? 'your SSH keys' : "this computer's git login";
    const via = (a: AccessResult) => (a.used != null ? c?.labels[a.used] : own);
    // The connection's answer ("Write access not granted") says more than a missing git login.
    const errOf = (a: AccessResult) => firstLine(a.offeredError) || firstLine(a.ownError);
    const read = { ok: r.read.ok, via: r.read.ok ? via(r.read) : undefined, error: r.read.ok ? undefined : errOf(r.read) };
    const write = { ok: r.write.ok, via: r.write.ok ? via(r.write) : undefined, error: r.write.ok ? undefined : errOf(r.write) };
    const transport: AccessReport['transport'] = ssh ? 'ssh' : parseHttpsRemote(r.url) ? 'https' : 'other';

    let fixes: Fix[] = [];
    if (transport === 'other') {
      fixes = !read.ok ? [{ text: 'GitJar only signs in to https:// and SSH remotes. This one uses your git setup as is.' }] : [];
    } else if (ssh) {
      fixes = sshFixes(kind, host, repoPath, r.read, r.write, setUrl);
    } else if (!r.read.ok && unreachable(r.read.ownError)) {
      fixes = [{ text: `Couldn’t reach ${host}. Check the address, your network, VPN or proxy.` }];
    } else if (!r.read.ok) {
      fixes = readFixes(kind, host, repoPath, c);
      if (kind) fixes.push({ text: 'Or switch this remote to SSH, if you have an SSH key on your account.', action: { label: 'Use SSH', run: () => setUrl(`git@${host}:${repoPath}.git`) } });
    } else if (!r.write.ok && noCommits(r.write.ownError)) {
      fixes = [];
    } else if (!r.write.ok) {
      fixes = c ? writeFixes(c.kind, host, repoPath, c) : readFixes(kind, host, repoPath);
      if (kind) fixes.push({ text: 'Or switch this remote to SSH, if you have an SSH key with push access.', action: { label: 'Use SSH', run: () => setUrl(`git@${host}:${repoPath}.git`) } });
    } else if (c && r.write.used == null && r.read.used != null) {
      // Works, but only because the computer's own login can push.
      fixes = writeFixes(c.kind, host, repoPath, c).slice(0, -1).map((f) => ({ ...f, text: `Optional: ${f.text}` }));
    }

    let summary: string;
    if (read.ok && write.ok) summary = read.via === write.via ? `Pull and push work, using ${read.via}.` : `Pull works using ${read.via}; push works using ${write.via}.`;
    else if (read.ok && noCommits(r.write.ownError)) summary = `Pull works using ${read.via}. Push can’t be checked until there’s a commit.`;
    else if (read.ok) summary = `Pull works using ${read.via}, but push is refused${denied(write.error) ? '' : notFound(write.error) ? ' (the server hides the repo from that login)' : ''}.`;
    else if (noSsh(read.error)) summary = 'Can’t use SSH: no ssh program found.';
    else if (unreachable(read.error)) summary = `Can’t reach ${host || 'the server'}.`;
    else if (sshHostKey(read.error)) summary = `Can’t reach ${host} over SSH yet: its host key isn’t trusted.`;
    else if (noLogin(read.error)) summary = `Can’t pull or push: no login was accepted by ${host || 'the server'}.`;
    else if (notFound(read.error)) summary = `Can’t pull or push: ${host || 'the server'} says the repository doesn’t exist for the logins GitJar tried.`;
    else summary = "Can't pull or push.";

    const level: AccessLevel = !read.ok ? 'bad' : write.ok || noCommits(r.write.ownError) ? 'ok' : 'warn';
    return { level, name: r.name, url: r.url, server, transport, read, write, summary, fixes };
  });
}

/** The remote that matters most: the current branch's upstream, else origin, else the first. */
export function mainReport(reports: AccessReport[], upstream?: string): AccessReport | undefined {
  const remote = upstream?.split('/')[0];
  return reports.find((r) => r.name === remote) ?? reports.find((r) => r.name === 'origin') ?? reports[0];
}

const RANK: Record<AccessLevel, number> = { ok: 0, warn: 1, bad: 2 };
export const worstLevel = (reports: AccessReport[]): AccessLevel =>
  reports.reduce<AccessLevel>((w, r) => (RANK[r.level] > RANK[w] ? r.level : w), 'ok');

/** One short line for a tooltip or a status label. */
export function shortStatus(r: AccessReport): string {
  if (r.level === 'ok') return r.read.via === r.write.via || !r.write.via ? `Pull and push work · ${r.read.via}` : `Pull and push work`;
  if (r.level === 'warn') return `Push is refused${r.read.via ? ` · pull works with ${r.read.via}` : ''}`;
  return r.summary.replace(/^Can.t pull or push: /, '').replace(/\.$/, '');
}
