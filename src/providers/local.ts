import type { CommitDetail, Comparison, FileChange, HeadInfo, LocalOps, Provider, RebasePlan, ReflogEntry, Ref, RepoData, Stash, SubmoduleLog, WorkingCopy } from '../types';
import { routeFor } from '../components/routes';
import { parseGitDiff } from '../lib/diff';
import { desktop } from '../lib/desktop';
import { explainRemoteError, remoteCredentials, usedLabel } from '../lib/remoteAuth';
import { checkAccess } from '../lib/remoteAccess';
import { parseBlame, parseHistory } from '../lib/blame';
import { isCancelled } from '../lib/progress';
import { getPrefs } from '../lib/prefs';

/**
 * Ask the machine for something: straight to the Rust backend in the desktop
 * app, or over HTTP to `gitjar --serve` when running in a browser.
 */
export async function call<T>(route: string, args: Record<string, unknown> = {}): Promise<T> {
  if (desktop) return desktop.api<T>(route, args);
  const res = await fetch('./api/' + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    /* not JSON */
  }
  if (!res.ok) throw new Error(body?.error || `Request failed (${res.status})`);
  return body as T;
}

export interface RepoSummary {
  path: string;
  name: string;
  branch: string | null;
  lastActive: number;
}

export interface Workspace {
  folders: { path: string; repos: RepoSummary[] }[];
  discovered: RepoSummary[];
  scannedAt: number | null;
  home: string;
}

export interface LaunchTools {
  editors: { id: string; name: string }[];
  terminals: { id: string; name: string }[];
}

let tools: Promise<LaunchTools> | null = null;
/** Code editors and terminals installed on this computer (asked once). */
export function launchTools(): Promise<LaunchTools> {
  tools ??= call<LaunchTools>('launch/tools').catch((e) => {
    tools = null;
    throw e;
  });
  return tools;
}

export interface InitResult {
  path: string;
  committed: boolean;
  note?: string;
}

/** `git init` a folder (created if missing). */
export const initRepo = (o: { folder: string; branch: string; gitignore: string; commit: boolean }) => call<InitResult>('init', o);

export const workspaceApi = {
  get: () => call<Workspace>('workspace'),
  addFolder: (path: string) => call<Workspace>('workspace/folder', { path }),
  removeFolder: (path: string) => call<Workspace>('workspace/folder', { path, remove: true }),
  discover: () => call<Workspace>('workspace/discover'),
};

let healthy: Promise<boolean> | null = null;
/** True in the desktop app, or when a local `gitjar --serve` is reachable. */
export function localAvailable(): Promise<boolean> {
  healthy ??= call<{ ok: boolean; app: string }>('health')
    .then((r) => r.ok && r.app === 'gitjar')
    .catch(() => false);
  return healthy;
}

function webUrlFromRemote(url: string | undefined): string | undefined {
  if (!url) return;
  // https://user@gitlab.com/group/proj.git | ssh://git@host:22/o/r.git | git@github.com:owner/repo.git
  if (/^https?:\/\//.test(url)) return url.replace(/\.git$/, '').replace(/\/\/[^@/]+@/, '//');
  let m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?$/.exec(url);
  if (m) return `https://${m[1]}/${m[2]}`;
  m = /^(?:[^@/]+@)?([^:/\\]+):(?!\/\/)(.+?)(?:\.git)?$/.exec(url);
  if (m && m[1].length > 1) return `https://${m[1]}/${m[2]}`; // skip Windows drive paths like C:\repo
}

/** Join a repo root (native separators) and a submodule path (forward slashes). */
export function joinPath(root: string, sub: string): string {
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  return root.replace(/[\\/]+$/, '') + sep + sub.split('/').join(sep);
}

export function localProvider(path: string): Provider {
  let web: string | undefined;
  let root = path;
  let remotes: { name: string; url: string }[] = [];

  return {
    kind: 'local',
    key: path,

    async load(): Promise<RepoData> {
      const [repo, commits] = await Promise.all([
        call<any>('repo', { path }),
        call<any[]>('log', { path, limit: 2000 }),
      ]);
      const origin = repo.remotes.find((r: any) => r.name === 'origin') ?? repo.remotes[0];
      web = webUrlFromRemote(origin?.url);
      root = repo.root;
      remotes = repo.remotes ?? [];
      return {
        repo: {
          kind: 'local',
          name: repo.name,
          fullName: repo.root,
          head: repo.head,
          refs: repo.refs,
          remotes: repo.remotes,
          changes: repo.changes,
          submodules: repo.submodules ?? [],
          webUrl: web,
        },
        commits,
      };
    },

    async getCommit(sha): Promise<CommitDetail> {
      const c = await call<any>('commit', { path, sha });
      return { ...c, files: parseGitDiff(c.diff), webUrl: this.commitUrl?.(sha) };
    },

    async compare(base, head, opts = {}): Promise<Comparison> {
      const c = await call<any>('compare', { path, base, head, direct: !!opts.direct });
      return { ...c, mergeBase: c.mergeBase ?? undefined, files: parseGitDiff(c.diff) };
    },
    compareDirect: true,

    async checkout(ref: Ref) {
      await call('checkout', { path, ref: ref.name, kind: ref.kind });
    },

    async action(name, opts = {}) {
      if (name === 'submodule-update') return { output: (await call<{ output: string }>(name, { path })).output };
      // Sign the request with the matching connection (falls back to the computer's git login).
      const creds = await remoteCredentials(remotes);
      try {
        const r = await call<{ output: string; used: number | null }>(name, {
          path, opId: opts.opId, mode: opts.mode ?? '', force: !!opts.force, expect: opts.expect ?? '',
          remotes: creds.map(({ url, auths }) => ({ url, auths })),
        });
        return { output: r.output, via: usedLabel(creds, r.used) };
      } catch (e: any) {
        if (isCancelled(e)) throw e;
        throw new Error(explainRemoteError(name, e.message || String(e), creds));
      }
    },

    async deleteRemoteBranch(name) {
      // "origin/feature/x": the longest remote name that prefixes it wins.
      const remote = [...remotes].sort((a, b) => b.name.length - a.name.length).find((r) => name.startsWith(r.name + '/'));
      if (!remote) throw new Error(`${name} doesn't belong to a remote of this repo`);
      const branch = name.slice(remote.name.length + 1);
      const creds = await remoteCredentials(remotes);
      try {
        const r = await call<{ output: string; used: number | null }>('branch/delete-remote', {
          path, remote: remote.name, branch, remotes: creds.map(({ url, auths }) => ({ url, auths })),
        });
        return { via: /already gone/.test(r.output) ? undefined : usedLabel(creds, r.used) };
      } catch (e: any) {
        throw new Error(explainRemoteError('push', e.message || String(e), creds));
      }
    },

    checkAccess(opts) {
      return checkAccess(path, remotes, opts);
    },

    submoduleLog(sub, from, to) {
      return call<SubmoduleLog>('submodule-log', { path, sub, from: from ?? '', to: to ?? '' });
    },

    submoduleRoute(sub) {
      return routeFor.local(joinPath(root, sub));
    },

    local: localOps(path, () => remotes),

    commitUrl(sha) {
      if (!web) return;
      return /gitlab/i.test(web) ? `${web}/-/commit/${sha}` : `${web}/commit/${sha}`;
    },
  };
}

type StatusEntry = { path: string; oldPath?: string; index: string; worktree: string };

const STATUS: Record<string, FileChange['status']> = {
  M: 'modified', T: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', '?': 'untracked',
};

const isConflict = (x: string, y: string) => x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');

/** Sort `git status` entries into staged / unstaged / conflicted, each with its own diff. */
export function splitWorkingCopy(w: {
  files: StatusEntry[]; staged: string; unstaged: string; untracked: string; conflicts: string; state?: WorkingCopy['state'];
}): WorkingCopy {
  const byPath = (raw: string) => new Map(parseGitDiff(raw).map((f) => [f.path, f]));
  const staged = byPath(w.staged);
  const unstaged = byPath(w.unstaged);
  const untracked = byPath(w.untracked);
  const conflicts = byPath(w.conflicts);
  const bare = (f: StatusEntry, status: FileChange['status']): FileChange => ({
    path: f.path, oldPath: status === 'renamed' || status === 'copied' ? f.oldPath : undefined, status, additions: 0, deletions: 0,
  });
  const out: WorkingCopy = { staged: [], unstaged: [], conflicted: [], state: w.state };
  for (const f of w.files) {
    if (isConflict(f.index, f.worktree)) {
      out.conflicted.push({ ...(conflicts.get(f.path) ?? bare(f, 'modified')), status: 'modified' });
      continue;
    }
    if (f.index === '?') {
      out.unstaged.push({ ...(untracked.get(f.path) ?? bare(f, 'untracked')), status: 'untracked' });
      continue;
    }
    if (f.index !== ' ' && f.index !== '!') {
      const st = STATUS[f.index] ?? 'modified';
      out.staged.push({ ...bare(f, st), ...staged.get(f.path), status: st });
    }
    if (f.worktree !== ' ' && f.worktree !== '!') {
      const st = STATUS[f.worktree] ?? 'modified';
      out.unstaged.push({ ...bare(f, st), ...unstaged.get(f.path), status: st, oldPath: undefined });
    }
  }
  const byName = (a: FileChange, b: FileChange) => a.path.localeCompare(b.path);
  out.staged.sort(byName);
  out.unstaged.sort(byName);
  out.conflicted.sort(byName);
  return out;
}

function localOps(path: string, remotes: () => { name: string; url: string }[]): LocalOps {
  const run = async (route: string, args: Record<string, unknown> = {}) => (await call<{ output: string }>(route, { path, ...args })).output;
  /** A request that talks to a remote, signed with the matching connections. */
  const signed = async (route: string, args: Record<string, unknown>) => {
    const creds = await remoteCredentials(remotes());
    try {
      const r = await call<{ output: string; used: number | null }>(route, { path, ...args, remotes: creds.map(({ url, auths }) => ({ url, auths })) });
      return { output: r.output, via: /already gone/.test(r.output) ? undefined : usedLabel(creds, r.used) };
    } catch (e: any) {
      if (isCancelled(e)) throw e;
      throw new Error(explainRemoteError('push', e.message || String(e), creds));
    }
  };
  return {
    async workingCopy() {
      return splitWorkingCopy(await call('wip', { path }));
    },
    stage: async (paths = []) => void (await run('stage', { paths })),
    unstage: async (paths = []) => void (await run('unstage', { paths })),
    discard: async (paths, worktreeOnly) => void (await run('discard', { paths, worktreeOnly })),
    applyPatch: async (patch, o) => void (await run('apply-patch', { patch, ...o })),
    commit: (message, amend) => run('commit-changes', { message, amend }),
    indexSnapshot: () => run('index-snapshot'),
    indexRestore: async (tree) => void (await run('index-restore', { tree })),
    blame: async (file, rev) => parseBlame(await run('blame', { file, rev: rev ?? '' })),
    fileHistory: async (file) => parseHistory(await run('file-history', { file })),
    listFiles: async () => (await run('ls-files')).split('\0').filter(Boolean),
    async fetchQuiet() {
      const creds = await remoteCredentials(remotes());
      await call('fetch', { path, quiet: true, remotes: creds.map(({ url, auths }) => ({ url, auths })) });
    },
    async pushBranch(remote, branch) {
      const creds = await remoteCredentials(remotes());
      try {
        const r = await call<{ output: string; used: number | null }>('push-branch', { path, remote, branch, remotes: creds.map(({ url, auths }) => ({ url, auths })) });
        return { output: r.output, via: usedLabel(creds, r.used) };
      } catch (e: any) {
        throw new Error(explainRemoteError('push', e.message || String(e), creds));
      }
    },
    lastMessage: async () => (await call<{ message: string }>('last-message', { path })).message,
    resolve: async (paths, how) => void (await run('resolve', { paths, how })),
    ignore: (file) => run('ignore', { file }),
    stashes: () => call<Stash[]>('stash/list', { path }),
    stashPush: async (o) => void (await run('stash/push', { message: o.message ?? '', paths: o.paths ?? [], keepIndex: !!o.keepIndex })),
    stashApply: (name) => run('stash/apply', { name }),
    stashPop: (name) => run('stash/pop', { name }),
    stashDrop: async (name) => void (await run('stash/drop', { name })),
    merge: (rev, noFf = false) => run('merge', { rev, noFf }),
    rebase: (onto) => run('rebase', { onto }),
    cherryPick: (sha) => run('cherry-pick', { sha }),
    revert: (sha) => run('revert', { sha }),
    op: (action) => run('op', { action }),
    reset: async (sha, mode) => void (await run('reset', { sha, mode })),
    rebasePlan: (from) => call<RebasePlan>('rebase/plan', { path, from }),
    rebaseInteractive: (from, steps) => run('rebase/interactive', { from, steps }),
    headInfo: () => call<HeadInfo>('commit/head-info', { path }),
    undoCommit: async (sha) => (await call<{ message: string }>('commit/undo', { path, sha })).message,
    reflog: (limit = 300) => call<ReflogEntry[]>('reflog', { path, limit }),
    checkoutCommit: async (sha) => void (await run('checkout-commit', { sha })),
    createBranch: async (name, at, checkout) => void (await run('branch/create', { name, at, checkout })),
    deleteBranch: async (name, force) => void (await run('branch/delete', { name, force })),
    renameBranch: async (from, to) => void (await run('branch/rename', { from, to })),
    createTag: async (name, at) => void (await run('tag/create', { name, at })),
    deleteTag: async (name) => void (await run('tag/delete', { name })),
    pushTag: (remote, name, opId) => signed('tag/push', { remote, name, opId }),
    deleteRemoteTag: (remote, name, opId) => signed('tag/delete-remote', { remote, name, opId }),
    conflictVersions: (file) => call('conflict/versions', { path, file }),
    saveResolution: async (file, content, mark) => void (await run('conflict/save', { file, content, mark })),
    restartConflict: async (file) => void (await run('conflict/restart', { file })),
    mergeTool: (file, tool) => call('conflict/mergetool', { path, file, tool }),
    commitConfig: () => call('commit-config', { path }),
    setCommitConfig: (set) => call('commit-config/set', { path, set }),
    people: () => call('people', { path }),
    openFile: async (file, reveal) => void (await run('open-file', { file, reveal })),
    addRemote: async (name, url) => void (await run('remote/add', { name, url })),
    removeRemote: async (name) => void (await run('remote/remove', { name })),
    renameRemote: async (from, to) => void (await run('remote/rename', { from, to })),
    setRemoteUrl: async (name, url) => void (await run('remote/set-url', { name, url })),
    async openInEditor(file) {
      const p = getPrefs();
      await run('launch/editor', { editor: p.editor, command: p.editorCommand, file: file ?? '' });
    },
    async openTerminal() {
      const p = getPrefs();
      await run('launch/terminal', { terminal: p.terminal, command: p.terminalCommand });
    },
  };
}
