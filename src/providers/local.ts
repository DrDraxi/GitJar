import type { CommitDetail, FileChange, Provider, Ref, RepoData } from '../types';
import { parseGitDiff } from '../lib/diff';

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    /* not JSON */
  }
  if (!res.ok) throw new Error(body?.error || `Request failed (${res.status})`);
  return body as T;
}

const post = <T>(path: string, body: unknown) =>
  api<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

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
  get: () => api<Workspace>('./api/workspace'),
  addFolder: (path: string) => post<Workspace>('./api/workspace/folder', { path }),
  removeFolder: (path: string) => post<Workspace>('./api/workspace/folder', { path, remove: true }),
  discover: () => post<Workspace>('./api/workspace/discover', {}),
};

let healthy: Promise<boolean> | null = null;
/** True when a local git-jares server (dev, npm start or desktop) is reachable. */
export function localAvailable(): Promise<boolean> {
  healthy ??= api<{ ok: boolean; app: string }>('./api/health')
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

export function localProvider(path: string): Provider {
  const q = (extra = '') => `?path=${encodeURIComponent(path)}${extra}`;
  let web: string | undefined;

  return {
    kind: 'local',
    key: path,

    async load(): Promise<RepoData> {
      const [repo, commits] = await Promise.all([
        api<any>('./api/repo' + q()),
        api<any[]>('./api/log' + q('&limit=2000')),
      ]);
      const origin = repo.remotes.find((r: any) => r.name === 'origin') ?? repo.remotes[0];
      web = webUrlFromRemote(origin?.url);
      return {
        repo: {
          kind: 'local',
          name: repo.name,
          fullName: repo.root,
          head: repo.head,
          refs: repo.refs,
          remotes: repo.remotes,
          changes: repo.changes,
          webUrl: web,
        },
        commits,
      };
    },

    async getCommit(sha): Promise<CommitDetail> {
      const c = await api<any>('./api/commit' + q('&sha=' + encodeURIComponent(sha)));
      return { ...c, files: parseGitDiff(c.diff), webUrl: this.commitUrl?.(sha) };
    },

    async getWorkingChanges(): Promise<FileChange[]> {
      const w = await api<{ files: { path: string; oldPath?: string; index: string; worktree: string }[]; diff: string }>(
        './api/wip' + q(),
      );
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
      await post('./api/checkout', { path, ref: ref.name, kind: ref.kind });
    },

    async action(name) {
      const r = await post<{ output: string }>(`./api/${name}`, { path });
      return r.output;
    },

    commitUrl(sha) {
      if (!web) return;
      return /gitlab/i.test(web) ? `${web}/-/commit/${sha}` : `${web}/commit/${sha}`;
    },
  };
}
