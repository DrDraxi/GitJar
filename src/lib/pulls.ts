// Pull requests on GitHub and Gitea / Forgejo: list, read, open, merge, close.
// Works for a repo browsed on the server and for a local clone whose remote
// points at one (matched the same way fetch / pull / push pick a connection).
// Requests go straight to the server's REST API with the connections' tokens,
// best first; a token that can't see or change the repo hands over to the next.
import type { Commit, FileChange, RepoInfo } from '../types';
import { clip, markSubmodule, parseGitDiff } from './diff';
import { GITHUB_HOST, resolveTokens, type ConnKind } from './connections';
import { kindOf } from './remoteAuth';
import type { ResolvedToken } from './store';
import { gitlabPulls, gitlabRemote } from './gitlab';

export type PullState = 'open' | 'closed' | 'merged';
export type MergeMethod = 'merge' | 'squash' | 'rebase';

export interface PullRequest {
  number: number;
  title: string;
  state: PullState;
  draft: boolean;
  author: string;
  avatarUrl?: string;
  /** Branch the changes come from. */
  head: string;
  headSha: string;
  /** "owner/repo" when the branch lives in a fork. */
  headRepo?: string;
  /** Branch they go into. */
  base: string;
  created: number;
  updated: number;
  comments: number;
  webUrl: string;
  labels: { name: string; color?: string }[];
}

export interface PullComment {
  id: number;
  author: string;
  avatarUrl?: string;
  body: string;
  date: number;
}

export interface PullCheck {
  name: string;
  state: 'success' | 'failure' | 'pending' | 'neutral';
  description?: string;
  url?: string;
}

export interface PullDetail extends PullRequest {
  body: string;
  /** null: the server is still working it out. */
  mergeable: boolean | null;
  /** Why it can't be merged yet, in words (conflicts, blocked by rules…). */
  mergeNote?: string;
  additions: number;
  deletions: number;
  commits: Commit[];
  files: FileChange[];
  /** Not every file could be listed. */
  filesTruncated?: boolean;
  conversation: PullComment[];
  mergedBy?: string;
  mergedAt?: number;
  closedAt?: number;
}

export interface RepoPullSettings {
  methods: MergeMethod[];
  /** The server deletes the branch after merging by itself. */
  autoDeleteBranch?: boolean;
  defaultBranch?: string;
}

export interface PullHost {
  kind: 'github' | 'gitea' | 'gitlab';
  host: string;
  owner: string;
  repo: string;
  /** Local clones: the remote the pull requests belong to (branch names are `<remote>/<branch>` there). */
  remote?: string;
  /** "GitHub", or the Gitea / Forgejo server's host. */
  label: string;
  list(state: 'open' | 'closed' | 'all'): Promise<PullRequest[]>;
  detail(n: number): Promise<PullDetail>;
  checks(sha: string): Promise<PullCheck[]>;
  settings(): Promise<RepoPullSettings>;
  create(o: { title: string; body: string; head: string; base: string; draft: boolean }): Promise<PullRequest>;
  merge(n: number, method: MergeMethod, o: { title?: string; message?: string; sha?: string }): Promise<void>;
  setState(n: number, state: 'open' | 'closed'): Promise<void>;
  comment(n: number, body: string): Promise<PullComment>;
  deleteBranch(branch: string): Promise<void>;
  newUrl(head: string, base: string): string;
}

/** The server and repo a local clone's remote points at (https or SSH). */
export function parseRemote(url: string): { host: string; owner: string; repo: string } | null {
  const u = url.trim();
  let m = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)\/?$/i.exec(u);
  if (!m) m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)\/?$/i.exec(u);
  if (!m) m = /^(?:[^@/\s]+@)?([^:/\\\s]{2,}):(?!\/\/)(.+?)\/?$/.exec(u);
  if (!m) return null;
  const parts = m[2].replace(/\.git$/i, '').split('/').filter(Boolean);
  if (parts.length !== 2) return null; // GitLab subgroups and the like
  return { host: m[1].toLowerCase(), owner: parts[0], repo: parts[1] };
}

/**
 * Where a repo's pull requests (GitLab: merge requests) live, or null when
 * there's nowhere GitJar can read them (a server with no connection, no remote).
 */
export function pullHostFor(kind: RepoInfo['kind'], key: string, repo?: RepoInfo): PullHost | null {
  if (kind === 'github') {
    const [owner, name] = key.split('/');
    return githubPulls(owner, name);
  }
  if (kind === 'gitea') {
    const [host, owner, name] = key.split('/');
    return giteaPulls(host, owner, name);
  }
  if (kind === 'gitlab') {
    const i = key.indexOf('/');
    return gitlabPulls(key.slice(0, i), key.slice(i + 1));
  }
  if (kind !== 'local' || !repo?.remotes?.length) return null;
  // origin first, then the rest in order.
  const order = [...repo.remotes].sort((a, b) => Number(b.name === 'origin') - Number(a.name === 'origin'));
  for (const r of order) {
    const g = gitlabRemote(r.url);
    if (g) return { ...gitlabPulls(g.host, g.path), remote: r.name };
    const p = parseRemote(r.url);
    if (!p) continue;
    const k: ConnKind | null = p.host === GITHUB_HOST ? 'github' : kindOf(p.host);
    if (k === 'github') return { ...githubPulls(p.owner, p.repo), remote: r.name };
    if (k === 'gitea') return { ...giteaPulls(p.host, p.owner, p.repo), remote: r.name };
  }
  return null;
}

// ------------------------------------------------------------------ requests

export class PullError extends Error {}

export type Req = <T>(method: string, path: string, body?: unknown, opts?: { text?: boolean }) => Promise<T>;

/**
 * A REST client for one repo: every token for the server, best first. Reads
 * move on when a token gets 401 / 404, writes also on 403 (a read-only token
 * or a GitHub App without that permission), so a gh login can step in.
 */
export function client(kind: 'github' | 'gitea' | 'gitlab', host: string, owner: string, explain: (res: Response, msg: string, auth: ResolvedToken, write: boolean) => string): Req {
  let preferred: string | null = null;
  const api = kind === 'github' ? 'https://api.github.com' : kind === 'gitlab' ? `https://${host}/api/v4` : `https://${host}/api/v1`;
  return async function req<T>(method: string, path: string, body?: unknown, opts: { text?: boolean } = {}): Promise<T> {
    const write = method !== 'GET';
    const list = await resolveTokens(kind, host, owner);
    const tries: ResolvedToken[] = list.length ? [...list] : [{ token: '', source: 'none' }];
    const pi = tries.findIndex((t) => t.token === preferred);
    if (pi > 0) tries.unshift(...tries.splice(pi, 1));
    let res!: Response;
    let auth!: ResolvedToken;
    for (let i = 0; i < tries.length; i++) {
      auth = tries[i];
      const headers: Record<string, string> =
        kind === 'github'
          ? { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}) }
          : kind === 'gitlab'
            ? { Accept: 'application/json', ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}) }
            : { Accept: 'application/json', ...(auth.token ? { Authorization: `token ${auth.token}` } : {}) };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      try {
        res = await fetch(api + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      } catch {
        throw new PullError(
          kind === 'github'
            ? 'Could not reach GitHub.'
            : kind === 'gitlab'
              ? `Could not reach ${host}. Check the host name; a self-hosted GitLab must allow browser access (CORS) to its API.`
              : `Could not reach ${host}. A self-hosted server must allow browser access: set ENABLED = true under [cors] in its app.ini (with the methods GET, POST, PATCH, PUT, DELETE).`,
        );
      }
      if (res.ok) {
        preferred = auth.token;
        if (res.status === 204 || opts.text) return (opts.text ? await res.text() : undefined) as T;
        const t = await res.text();
        return (t ? JSON.parse(t) : undefined) as T;
      }
      const retry = res.status === 401 || res.status === 404 || (write && res.status === 403);
      if (!retry || i === tries.length - 1) break;
    }
    let msg = '';
    try {
      const j = await res.json();
      msg = typeof j.message === 'string' ? j.message : '';
      // GitLab: { message: { field: ["is invalid"] } } or { error: "..." }.
      if (j.message && typeof j.message === 'object') {
        msg = Object.entries(j.message).map(([k, v]) => (k === 'base' ? '' : k + ' ') + (Array.isArray(v) ? v.join(', ') : String(v))).join('; ');
      }
      if (!msg && typeof j.error === 'string') msg = j.error;
      // GitHub puts the useful part in errors[] for 422s.
      const extra = (j.errors || []).map((e: any) => e.message || (e.code === 'custom' ? '' : `${e.field} ${e.code}`)).filter(Boolean);
      if (extra.length) msg = `${msg ? msg + ': ' : ''}${extra.join('; ')}`;
    } catch {
      /* not JSON */
    }
    throw new PullError(explain(res, msg, auth, write));
  };
}

const date = (s?: string | null) => (s ? Date.parse(s) : 0);

// ------------------------------------------------------------------ GitHub

export function githubPulls(owner: string, repo: string): PullHost {
  const base = `/repos/${owner}/${repo}`;
  const web = `https://github.com/${owner}/${repo}`;
  const req = client('github', GITHUB_HOST, owner, (res, msg, auth, write) => {
    const who = auth.label || (auth.source === 'gh' ? 'your gh login' : '');
    if (!auth.token && (res.status === 401 || res.status === 404 || res.status === 403)) {
      return write
        ? 'Opening, merging or closing pull requests needs a GitHub account. Add one on the start screen.'
        : `${owner}/${repo} isn't visible without a GitHub account. Add one on the start screen.`;
    }
    if (res.status === 401) return `GitHub rejected the sign-in of ${who || 'the saved token'}. Sign in again on the start screen.`;
    if (res.status === 403 && /not accessible by integration/i.test(msg)) {
      return auth.source === 'app'
        ? `The GitJar GitHub app isn't allowed to do this. It needs the "Pull requests: Read and write" permission${write ? ' (merging also needs "Contents: Read and write")' : ''}, accepted on each installation.`
        : `${who || 'This token'} isn't allowed to do this. A fine-grained token needs "Pull requests: Read and write"${write ? ' (and "Contents: Read and write" to merge)' : ''}.`;
    }
    if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') return 'GitHub rate limit reached. Try again in a little while.';
    if (res.status === 404) return write ? `${who || 'The sign-in'} can't change ${owner}/${repo}.` : `${owner}/${repo} or that pull request wasn't found.`;
    if (res.status === 405 || res.status === 409) return msg || 'GitHub refused: the pull request can’t be merged as it is.';
    return msg || `GitHub request failed (${res.status})`;
  });

  const toPull = (p: any): PullRequest => ({
    number: p.number,
    title: p.title,
    state: p.merged_at ? 'merged' : p.state === 'closed' ? 'closed' : 'open',
    draft: !!p.draft,
    author: p.user?.login ?? 'ghost',
    avatarUrl: p.user?.avatar_url,
    head: p.head?.ref ?? '',
    headSha: p.head?.sha ?? '',
    headRepo: p.head?.repo && p.head.repo.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ? p.head.repo.full_name : undefined,
    base: p.base?.ref ?? '',
    created: date(p.created_at),
    updated: date(p.updated_at),
    comments: (p.comments ?? 0) + (p.review_comments ?? 0),
    webUrl: p.html_url,
    labels: (p.labels || []).map((l: any) => ({ name: l.name, color: l.color ? '#' + l.color : undefined })),
  });

  const toCommit = (c: any): Commit => ({
    sha: c.sha,
    parents: (c.parents || []).map((p: any) => p.sha),
    author: c.commit?.author?.name || c.author?.login || 'unknown',
    email: c.commit?.author?.email,
    date: date(c.commit?.committer?.date || c.commit?.author?.date),
    subject: (c.commit?.message || '').split('\n')[0],
    avatarUrl: c.author?.avatar_url,
  });

  const STATUS: Record<string, FileChange['status']> = { added: 'added', removed: 'deleted', renamed: 'renamed', copied: 'copied' };
  const toFile = (f: any): FileChange =>
    markSubmodule({
      path: f.filename,
      oldPath: f.previous_filename,
      status: STATUS[f.status] || 'modified',
      additions: f.additions,
      deletions: f.deletions,
      binary: !f.patch && !f.changes,
      ...clip(f.patch),
      ...(!f.patch && f.changes ? { truncated: true } : {}),
    });

  const MERGE_NOTE: Record<string, string> = {
    dirty: 'This branch has conflicts with the base branch. Resolve them first (merge or rebase locally, then push).',
    blocked: 'Blocked by the repository’s rules: required reviews or checks are missing.',
    behind: 'The branch is behind its base branch, and the rules require it to be up to date.',
    unstable: 'Some checks failed or are still running.',
    draft: 'It’s a draft. Mark it ready for review on GitHub before merging.',
  };

  let settings: Promise<RepoPullSettings> | null = null;

  return {
    kind: 'github',
    host: GITHUB_HOST,
    owner,
    repo,
    label: 'GitHub',
    async list(state) {
      const list = await req<any[]>('GET', `${base}/pulls?state=${state}&sort=updated&direction=desc&per_page=100`);
      return list.map(toPull);
    },
    async detail(n) {
      const filesPage = (page: number) => req<any[]>('GET', `${base}/pulls/${n}/files?per_page=100&page=${page}`);
      const [p, commits, files, comments] = await Promise.all([
        req<any>('GET', `${base}/pulls/${n}`),
        req<any[]>('GET', `${base}/pulls/${n}/commits?per_page=100`).catch(() => []),
        (async () => {
          const out: any[] = [];
          for (let page = 1; page <= 5; page++) {
            const got = await filesPage(page);
            out.push(...got);
            if (got.length < 100) break;
          }
          return out;
        })().catch(() => []),
        req<any[]>('GET', `/repos/${owner}/${repo}/issues/${n}/comments?per_page=100`).catch(() => []),
      ]);
      const pr = toPull(p);
      return {
        ...pr,
        body: p.body || '',
        mergeable: pr.state === 'open' ? p.mergeable ?? null : null,
        mergeNote: pr.state === 'open' ? (p.mergeable === false ? MERGE_NOTE.dirty : MERGE_NOTE[p.mergeable_state]) : undefined,
        additions: p.additions ?? 0,
        deletions: p.deletions ?? 0,
        commits: commits.map(toCommit),
        files: files.map(toFile),
        filesTruncated: (p.changed_files ?? 0) > files.length,
        conversation: comments.map((c) => ({ id: c.id, author: c.user?.login ?? 'ghost', avatarUrl: c.user?.avatar_url, body: c.body || '', date: date(c.created_at) })),
        mergedBy: p.merged_by?.login,
        mergedAt: date(p.merged_at) || undefined,
        closedAt: date(p.closed_at) || undefined,
      };
    },
    async checks(sha) {
      const [runs, status] = await Promise.all([
        req<any>('GET', `${base}/commits/${sha}/check-runs?per_page=100`).catch(() => null),
        req<any>('GET', `${base}/commits/${sha}/status`).catch(() => null),
      ]);
      const out: PullCheck[] = [];
      for (const r of runs?.check_runs ?? []) {
        const c = r.conclusion;
        out.push({
          name: r.name,
          state: r.status !== 'completed' ? 'pending' : c === 'success' ? 'success' : c === 'failure' || c === 'timed_out' || c === 'cancelled' || c === 'action_required' ? 'failure' : 'neutral',
          description: r.output?.title || undefined,
          url: r.html_url,
        });
      }
      for (const s of status?.statuses ?? []) {
        out.push({ name: s.context, state: s.state === 'success' ? 'success' : s.state === 'pending' ? 'pending' : 'failure', description: s.description || undefined, url: s.target_url || undefined });
      }
      return out;
    },
    settings() {
      settings ??= req<any>('GET', base).then(
        (r) => {
          // These are only reported to people who can push; otherwise offer all three.
          const known = r.allow_merge_commit !== undefined;
          const methods: MergeMethod[] = known
            ? (['merge', 'squash', 'rebase'] as MergeMethod[]).filter((m) => r[{ merge: 'allow_merge_commit', squash: 'allow_squash_merge', rebase: 'allow_rebase_merge' }[m]])
            : ['merge', 'squash', 'rebase'];
          return { methods: methods.length ? methods : ['merge'], autoDeleteBranch: !!r.delete_branch_on_merge, defaultBranch: r.default_branch };
        },
        () => ({ methods: ['merge', 'squash', 'rebase'] as MergeMethod[] }),
      );
      return settings;
    },
    async create(o) {
      return toPull(await req<any>('POST', `${base}/pulls`, { title: o.title, body: o.body, head: o.head, base: o.base, draft: o.draft }));
    },
    async merge(n, method, o) {
      await req('PUT', `${base}/pulls/${n}/merge`, { merge_method: method, commit_title: o.title || undefined, commit_message: o.message || undefined, sha: o.sha || undefined });
    },
    async setState(n, state) {
      await req('PATCH', `${base}/pulls/${n}`, { state });
    },
    async comment(n, body) {
      const c = await req<any>('POST', `${base}/issues/${n}/comments`, { body });
      return { id: c.id, author: c.user?.login ?? '', avatarUrl: c.user?.avatar_url, body: c.body || '', date: date(c.created_at) };
    },
    async deleteBranch(branch) {
      await req('DELETE', `${base}/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`);
    },
    newUrl: (head, baseBranch) => `${web}/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(head)}?expand=1`,
  };
}

// ------------------------------------------------------------------ Gitea / Forgejo

export function giteaPulls(host: string, owner: string, repo: string): PullHost {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const web = `https://${host}/${owner}/${repo}`;
  const req = client('gitea', host, owner, (res, msg, auth, write) => {
    if (!auth.token && (res.status === 401 || res.status === 403 || res.status === 404)) {
      return write ? `Opening, merging or closing pull requests on ${host} needs a token. Add this server on the start screen.` : `${owner}/${repo} on ${host} needs a token. Add this server on the start screen.`;
    }
    if (res.status === 401) return `${host} rejected the saved token${auth.label ? ` of ${auth.label}` : ''}.`;
    if (res.status === 403) return `${auth.label || 'The token'} isn't allowed to do this on ${host}. It needs the "repository: Read and write" scope${msg ? ` (${msg})` : ''}.`;
    if (res.status === 404) return msg || `${owner}/${repo} or that pull request wasn't found on ${host}.`;
    if (res.status === 405) return msg || 'The server refused to merge it. Check that it has no conflicts and that the merge style is allowed.';
    if (res.status === 409) return msg || 'The branch changed or has conflicts. Reload and try again.';
    if (res.status === 422) return msg || 'The server didn’t accept that. Maybe a pull request for this branch already exists.';
    return msg || `${host} request failed (${res.status})`;
  });

  const isWip = (t: string) => /^\s*(wip:|\[wip\])/i.test(t);
  const toPull = (p: any): PullRequest => ({
    number: p.number,
    title: p.title,
    state: p.merged ? 'merged' : p.state === 'closed' ? 'closed' : 'open',
    draft: p.draft ?? isWip(p.title || ''),
    author: p.user?.login ?? 'ghost',
    avatarUrl: p.user?.avatar_url || undefined,
    head: p.head?.ref ?? '',
    headSha: p.head?.sha ?? '',
    headRepo: p.head?.repo && p.head.repo.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ? p.head.repo.full_name : undefined,
    base: p.base?.ref ?? '',
    created: date(p.created_at),
    updated: date(p.updated_at),
    comments: p.comments ?? 0,
    webUrl: p.html_url,
    labels: (p.labels || []).map((l: any) => ({ name: l.name, color: l.color ? (l.color.startsWith('#') ? l.color : '#' + l.color) : undefined })),
  });

  const toCommit = (c: any): Commit => ({
    sha: c.sha,
    parents: (c.parents || []).map((p: any) => p.sha),
    author: c.commit?.author?.name || c.author?.login || 'unknown',
    email: c.commit?.author?.email,
    date: date(c.commit?.committer?.date || c.commit?.author?.date || c.created),
    subject: (c.commit?.message || '').split('\n')[0],
    avatarUrl: c.author?.avatar_url || undefined,
  });

  let settings: Promise<RepoPullSettings> | null = null;

  return {
    kind: 'gitea',
    host,
    owner,
    repo,
    label: host,
    async list(state) {
      const out: any[] = [];
      for (let page = 1; page <= 2; page++) {
        const got = await req<any[]>('GET', `${base}/pulls?state=${state}&sort=recentupdate&limit=50&page=${page}`);
        out.push(...(got || []));
        if (!got || got.length < 50) break;
      }
      return out.map(toPull);
    },
    async detail(n) {
      const [p, commits, diff, comments] = await Promise.all([
        req<any>('GET', `${base}/pulls/${n}`),
        req<any[]>('GET', `${base}/pulls/${n}/commits?limit=50&stat=false&verification=false&files=false`).catch(() => []),
        req<string>('GET', `${base}/pulls/${n}.diff`, undefined, { text: true }).catch(() => null),
        req<any[]>('GET', `${base}/issues/${n}/comments`).catch(() => []),
      ]);
      const pr = toPull(p);
      const files = diff !== null ? parseGitDiff(diff) : [];
      return {
        ...pr,
        body: p.body || '',
        mergeable: pr.state === 'open' ? p.mergeable ?? null : null,
        mergeNote: pr.state === 'open' && p.mergeable === false ? 'This branch has conflicts with the base branch. Resolve them first (merge or rebase locally, then push).' : pr.draft && pr.state === 'open' ? 'It’s marked work in progress. Remove "WIP:" from the title to merge it.' : undefined,
        additions: p.additions ?? files.reduce((s, f) => s + f.additions, 0),
        deletions: p.deletions ?? files.reduce((s, f) => s + f.deletions, 0),
        commits: (commits || []).map(toCommit),
        files,
        filesTruncated: diff === null,
        conversation: (comments || []).map((c) => ({ id: c.id, author: c.user?.login ?? 'ghost', avatarUrl: c.user?.avatar_url || undefined, body: c.body || '', date: date(c.created_at) })),
        mergedBy: p.merged_by?.login,
        mergedAt: date(p.merged_at) || undefined,
        closedAt: date(p.closed_at) || undefined,
      };
    },
    async checks(sha) {
      const r = await req<any>('GET', `${base}/commits/${sha}/status`).catch(() => null);
      return (r?.statuses ?? []).map((s: any): PullCheck => ({
        name: s.context,
        state: s.status === 'success' ? 'success' : s.status === 'pending' ? 'pending' : s.status === 'warning' ? 'neutral' : 'failure',
        description: s.description || undefined,
        url: s.target_url || undefined,
      }));
    },
    settings() {
      settings ??= req<any>('GET', base).then(
        (r) => {
          const methods = (['merge', 'squash', 'rebase'] as MergeMethod[]).filter((m) => r[{ merge: 'allow_merge_commits', squash: 'allow_squash_merge', rebase: 'allow_rebase' }[m]] !== false);
          // Put the repo's default style first.
          const def = r.default_merge_style as MergeMethod | undefined;
          if (def && methods.includes(def)) methods.sort((a, b) => Number(b === def) - Number(a === def));
          return { methods: methods.length ? methods : ['merge'], autoDeleteBranch: !!r.default_delete_branch_after_merge, defaultBranch: r.default_branch };
        },
        () => ({ methods: ['merge', 'squash', 'rebase'] as MergeMethod[] }),
      );
      return settings;
    },
    async create(o) {
      // Gitea marks drafts by a "WIP:" title.
      const title = o.draft && !isWip(o.title) ? `WIP: ${o.title}` : o.title;
      return toPull(await req<any>('POST', `${base}/pulls`, { title, body: o.body, head: o.head, base: o.base }));
    },
    async merge(n, method, o) {
      await req('POST', `${base}/pulls/${n}/merge`, { Do: method, MergeTitleField: o.title || undefined, MergeMessageField: o.message || undefined, head_commit_id: o.sha || undefined });
    },
    async setState(n, state) {
      await req('PATCH', `${base}/pulls/${n}`, { state });
    },
    async comment(n, body) {
      const c = await req<any>('POST', `${base}/issues/${n}/comments`, { body });
      return { id: c.id, author: c.user?.login ?? '', avatarUrl: c.user?.avatar_url || undefined, body: c.body || '', date: date(c.created_at) };
    },
    async deleteBranch(branch) {
      await req('DELETE', `${base}/branches/${branch.split('/').map(encodeURIComponent).join('/')}`);
    },
    newUrl: (head, baseBranch) => `${web}/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(head)}`,
  };
}
