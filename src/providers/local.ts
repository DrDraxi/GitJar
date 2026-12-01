import type { CommitDetail, FileChange, Provider, Ref, RepoData, SubmoduleLog } from '../types';
import { routeFor } from '../components/routes';
import { parseGitDiff } from '../lib/diff';
import { desktop } from '../lib/desktop';

/**
 * Ask the machine for something: straight to the Rust backend in the desktop
 * app, or over HTTP to `git-jares --serve` when running in a browser.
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

export const workspaceApi = {
  get: () => call<Workspace>('workspace'),
  addFolder: (path: string) => call<Workspace>('workspace/folder', { path }),
  removeFolder: (path: string) => call<Workspace>('workspace/folder', { path, remove: true }),
  discover: () => call<Workspace>('workspace/discover'),
};

let healthy: Promise<boolean> | null = null;
/** True in the desktop app, or when a local `git-jares --serve` is reachable. */
export function localAvailable(): Promise<boolean> {
  healthy ??= call<{ ok: boolean; app: string }>('health')
    .then((r) => r.ok && r.app === 'git-jares')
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

    async getWorkingChanges(): Promise<FileChange[]> {
      const w = await call<{ files: { path: string; oldPath?: string; index: string; worktree: string }[]; diff: string }>('wip', {
        path,
      });
      const parsed = new Map(parseGitDiff(w.diff).map((f) => [f.path, f]));
      return w.files.map((f) => {
        const d = parsed.get(f.path);
        if (d) return d;
        const untracked = f.index === '?';
        return {
          path: f.path,
          oldPath: f.oldPath,
          status: untracked ? 'untracked' : f.index === 'D' || f.worktree === 'D' ? 'deleted' : f.index === 'A' ? 'added' : 'modified',
          additions: 0,
          deletions: 0,
        } satisfies FileChange;
      });
    },

    async checkout(ref: Ref) {
      await call('checkout', { path, ref: ref.name, kind: ref.kind });
    },

    async action(name) {
      const r = await call<{ output: string }>(name, { path });
      return r.output;
    },

    submoduleLog(sub, from, to) {
      return call<SubmoduleLog>('submodule-log', { path, sub, from: from ?? '', to: to ?? '' });
    },

    submoduleRoute(sub) {
      return routeFor.local(joinPath(root, sub));
    },

    commitUrl(sha) {
      if (!web) return;
      return /gitlab/i.test(web) ? `${web}/-/commit/${sha}` : `${web}/commit/${sha}`;
    },
  };
}
