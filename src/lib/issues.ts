// Issues on GitHub and Gitea / Forgejo: list, read with comments, comment,
// open, close / reopen, labels and assignees. They live wherever the repo's
// pull requests do (the server it's browsed on, or the one a clone's remote
// points at), and use the same token handling.
import { GITHUB_HOST } from './connections';
import { client, type PullHost } from './pulls';
import { gitlabIssues } from './gitlab';

export type IssueState = 'open' | 'closed';
/** GitHub tells "done" from "won't do"; Gitea only has closed. */
export type CloseReason = 'completed' | 'not_planned';

export interface IssueLabel {
  /** Gitea sets labels by id; GitHub by name. */
  id?: number;
  name: string;
  color?: string;
  description?: string;
}

export interface IssueUser {
  login: string;
  avatarUrl?: string;
}

export interface Issue {
  number: number;
  title: string;
  state: IssueState;
  /** Closed as "not planned" (GitHub). */
  notPlanned?: boolean;
  author: string;
  avatarUrl?: string;
  created: number;
  updated: number;
  closed?: number;
  comments: number;
  webUrl: string;
  labels: IssueLabel[];
  assignees: IssueUser[];
  milestone?: string;
  locked?: boolean;
}

export interface IssueComment {
  id: number;
  author: string;
  avatarUrl?: string;
  body: string;
  date: number;
}

export interface IssueDetail extends Issue {
  body: string;
  conversation: IssueComment[];
  closedBy?: string;
}

export interface IssueHost {
  kind: 'github' | 'gitea' | 'gitlab';
  host: string;
  owner: string;
  repo: string;
  label: string;
  /** Newest-updated first, at most a few hundred. */
  list(state: IssueState | 'all'): Promise<Issue[]>;
  detail(n: number): Promise<IssueDetail>;
  create(o: { title: string; body: string; labels: IssueLabel[]; assignees: string[] }): Promise<Issue>;
  comment(n: number, body: string): Promise<IssueComment>;
  setState(n: number, state: IssueState, reason?: CloseReason): Promise<Issue>;
  edit(n: number, o: { title?: string; body?: string }): Promise<Issue>;
  setLabels(n: number, labels: IssueLabel[]): Promise<IssueLabel[]>;
  setAssignees(n: number, logins: string[]): Promise<IssueUser[]>;
  /** Every label the repo has. */
  labels(): Promise<IssueLabel[]>;
  /** People an issue can be assigned to. */
  assignable(): Promise<IssueUser[]>;
  /** The signed-in account's login, for "assigned to me" / "created by me". */
  me(): Promise<string | null>;
  newUrl(): string;
  /** Close reasons the server knows. */
  reasons: boolean;
}

/** Issues live next to the pull requests. */
export function issueHostFor(p: PullHost | null): IssueHost | null {
  if (!p) return null;
  if (p.kind === 'gitlab') return gitlabIssues(p.host, `${p.owner}/${p.repo}`);
  return p.kind === 'github' ? githubIssues(p.owner, p.repo) : giteaIssues(p.host, p.owner, p.repo);
}

const date = (s?: string | null) => (s ? Date.parse(s) : 0);
const color = (c?: string) => (c ? (c.startsWith('#') ? c : '#' + c) : undefined);
const toUser = (u: any): IssueUser => ({ login: u?.login ?? 'ghost', avatarUrl: u?.avatar_url || undefined });
const toComment = (c: any): IssueComment => ({ id: c.id, author: c.user?.login ?? 'ghost', avatarUrl: c.user?.avatar_url || undefined, body: c.body || '', date: date(c.created_at) });

/** Cached per host; a failure doesn't stick. */
function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | null = null;
  return () => (p ??= fn().catch((e) => {
    p = null;
    throw e;
  }));
}

// ------------------------------------------------------------------ GitHub

export function githubIssues(owner: string, repo: string): IssueHost {
  const base = `/repos/${owner}/${repo}`;
  const web = `https://github.com/${owner}/${repo}`;
  const req = client('github', GITHUB_HOST, owner, (res, msg, auth, write) => {
    const who = auth.label || (auth.source === 'gh' ? 'your gh login' : '');
    if (!auth.token && (res.status === 401 || res.status === 404 || res.status === 403)) {
      return write
        ? 'Opening, commenting on or closing issues needs a GitHub account. Add one on the start screen.'
        : `${owner}/${repo} isn't visible without a GitHub account. Add one on the start screen.`;
    }
    if (res.status === 410) return `Issues are turned off for ${owner}/${repo}.`;
    if (res.status === 401) return `GitHub rejected the sign-in of ${who || 'the saved token'}. Sign in again on the start screen.`;
    if (res.status === 403 && /not accessible by integration/i.test(msg)) {
      return auth.source === 'app'
        ? 'The GitJar GitHub app isn’t allowed to do this. It needs the "Issues: Read and write" permission, accepted on each installation.'
        : `${who || 'This token'} isn’t allowed to do this. A fine-grained token needs "Issues: Read and write".`;
    }
    if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') return 'GitHub rate limit reached. Try again in a little while.';
    if (res.status === 404) return write ? `${who || 'The sign-in'} can’t change issues in ${owner}/${repo}.` : `${owner}/${repo} or that issue wasn’t found.`;
    if (res.status === 422) return msg || 'GitHub didn’t accept that.';
    return msg || `GitHub request failed (${res.status})`;
  });

  const toIssue = (i: any): Issue => ({
    number: i.number,
    title: i.title,
    state: i.state === 'closed' ? 'closed' : 'open',
    notPlanned: i.state_reason === 'not_planned',
    author: i.user?.login ?? 'ghost',
    avatarUrl: i.user?.avatar_url,
    created: date(i.created_at),
    updated: date(i.updated_at),
    closed: date(i.closed_at) || undefined,
    comments: i.comments ?? 0,
    webUrl: i.html_url,
    labels: (i.labels || []).map((l: any) => (typeof l === 'string' ? { name: l } : { id: l.id, name: l.name, color: color(l.color), description: l.description || undefined })),
    assignees: (i.assignees || (i.assignee ? [i.assignee] : [])).map(toUser),
    milestone: i.milestone?.title,
    locked: !!i.locked,
  });

  return {
    kind: 'github',
    host: GITHUB_HOST,
    owner,
    repo,
    label: 'GitHub',
    reasons: true,
    async list(state) {
      const out: Issue[] = [];
      // The issues endpoint also returns pull requests: skip those.
      for (let page = 1; page <= 3; page++) {
        const got = await req<any[]>('GET', `${base}/issues?state=${state}&sort=updated&direction=desc&per_page=100&page=${page}`);
        out.push(...got.filter((i) => !i.pull_request).map(toIssue));
        if (got.length < 100) break;
      }
      return out;
    },
    async detail(n) {
      const [i, comments] = await Promise.all([
        req<any>('GET', `${base}/issues/${n}`),
        (async () => {
          const out: any[] = [];
          for (let page = 1; page <= 5; page++) {
            const got = await req<any[]>('GET', `${base}/issues/${n}/comments?per_page=100&page=${page}`);
            out.push(...got);
            if (got.length < 100) break;
          }
          return out;
        })().catch(() => []),
      ]);
      return { ...toIssue(i), body: i.body || '', conversation: comments.map(toComment), closedBy: i.closed_by?.login };
    },
    async create(o) {
      const i = await req<any>('POST', `${base}/issues`, {
        title: o.title,
        body: o.body || undefined,
        labels: o.labels.length ? o.labels.map((l) => l.name) : undefined,
        assignees: o.assignees.length ? o.assignees : undefined,
      });
      return toIssue(i);
    },
    async comment(n, body) {
      return toComment(await req<any>('POST', `${base}/issues/${n}/comments`, { body }));
    },
    async setState(n, state, reason) {
      return toIssue(await req<any>('PATCH', `${base}/issues/${n}`, { state, state_reason: state === 'closed' ? reason ?? 'completed' : 'reopened' }));
    },
    async edit(n, o) {
      return toIssue(await req<any>('PATCH', `${base}/issues/${n}`, o));
    },
    async setLabels(n, labels) {
      const got = await req<any[]>('PUT', `${base}/issues/${n}/labels`, { labels: labels.map((l) => l.name) });
      return got.map((l) => ({ id: l.id, name: l.name, color: color(l.color), description: l.description || undefined }));
    },
    async setAssignees(n, logins) {
      const i = await req<any>('PATCH', `${base}/issues/${n}`, { assignees: logins });
      return (i.assignees || []).map(toUser);
    },
    labels: once(async () => {
      const out: IssueLabel[] = [];
      for (let page = 1; page <= 3; page++) {
        const got = await req<any[]>('GET', `${base}/labels?per_page=100&page=${page}`);
        out.push(...got.map((l) => ({ id: l.id, name: l.name, color: color(l.color), description: l.description || undefined })));
        if (got.length < 100) break;
      }
      return out;
    }),
    assignable: once(async () => (await req<any[]>('GET', `${base}/assignees?per_page=100`)).map(toUser)),
    me: once(async () => (await req<any>('GET', '/user').catch(() => null))?.login ?? null),
    newUrl: () => `${web}/issues/new`,
  };
}

// ------------------------------------------------------------------ Gitea / Forgejo

export function giteaIssues(host: string, owner: string, repo: string): IssueHost {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const web = `https://${host}/${owner}/${repo}`;
  const req = client('gitea', host, owner, (res, msg, auth, write) => {
    if (!auth.token && (res.status === 401 || res.status === 403 || res.status === 404)) {
      return write ? `Opening, commenting on or closing issues on ${host} needs a token. Add this server on the start screen.` : `${owner}/${repo} on ${host} needs a token. Add this server on the start screen.`;
    }
    if (res.status === 401) return `${host} rejected the saved token${auth.label ? ` of ${auth.label}` : ''}.`;
    if (res.status === 403) return `${auth.label || 'The token'} isn’t allowed to do this on ${host}. It needs the "issue: Read and write" scope${msg ? ` (${msg})` : ''}.`;
    if (res.status === 404) return msg || `${owner}/${repo} has no issues on ${host}, or that issue wasn’t found. Issues may be turned off for the repo.`;
    if (res.status === 422) return msg || `${host} didn’t accept that.`;
    return msg || `${host} request failed (${res.status})`;
  });

  const toLabel = (l: any): IssueLabel => ({ id: l.id, name: l.name, color: color(l.color), description: l.description || undefined });
  const toIssue = (i: any): Issue => ({
    number: i.number,
    title: i.title,
    state: i.state === 'closed' ? 'closed' : 'open',
    author: i.user?.login ?? 'ghost',
    avatarUrl: i.user?.avatar_url || undefined,
    created: date(i.created_at),
    updated: date(i.updated_at),
    closed: date(i.closed_at) || undefined,
    comments: i.comments ?? 0,
    webUrl: i.html_url,
    labels: (i.labels || []).map(toLabel),
    assignees: (i.assignees || (i.assignee ? [i.assignee] : [])).map(toUser),
    milestone: i.milestone?.title,
    locked: !!i.is_locked,
  });

  return {
    kind: 'gitea',
    host,
    owner,
    repo,
    label: host,
    reasons: false,
    async list(state) {
      const out: Issue[] = [];
      for (let page = 1; page <= 4; page++) {
        const got = await req<any[]>('GET', `${base}/issues?type=issues&state=${state}&limit=50&page=${page}`);
        out.push(...(got || []).map(toIssue));
        if (!got || got.length < 50) break;
      }
      // Gitea sorts by creation; show recently active first like GitHub.
      return out.sort((a, b) => b.updated - a.updated);
    },
    async detail(n) {
      const [i, comments] = await Promise.all([req<any>('GET', `${base}/issues/${n}`), req<any[]>('GET', `${base}/issues/${n}/comments`).catch(() => [])]);
      return { ...toIssue(i), body: i.body || '', conversation: (comments || []).map(toComment) };
    },
    async create(o) {
      const i = await req<any>('POST', `${base}/issues`, {
        title: o.title,
        body: o.body,
        labels: o.labels.map((l) => l.id).filter((x): x is number => x != null),
        assignees: o.assignees,
      });
      return toIssue(i);
    },
    async comment(n, body) {
      return toComment(await req<any>('POST', `${base}/issues/${n}/comments`, { body }));
    },
    async setState(n, state) {
      return toIssue(await req<any>('PATCH', `${base}/issues/${n}`, { state }));
    },
    async edit(n, o) {
      return toIssue(await req<any>('PATCH', `${base}/issues/${n}`, o));
    },
    async setLabels(n, labels) {
      const got = await req<any[]>('PUT', `${base}/issues/${n}/labels`, { labels: labels.map((l) => l.id).filter((x) => x != null) });
      return (got || []).map(toLabel);
    },
    async setAssignees(n, logins) {
      const i = await req<any>('PATCH', `${base}/issues/${n}`, { assignees: logins });
      return (i.assignees || []).map(toUser);
    },
    labels: once(async () => {
      const out: IssueLabel[] = [];
      for (let page = 1; page <= 3; page++) {
        const got = await req<any[]>('GET', `${base}/labels?limit=50&page=${page}`);
        out.push(...(got || []).map(toLabel));
        if (!got || got.length < 50) break;
      }
      return out;
    }),
    assignable: once(async () => ((await req<any[]>('GET', `${base}/assignees`)) || []).map(toUser)),
    me: once(async () => (await req<any>('GET', '/user').catch(() => null))?.login ?? null),
    newUrl: () => `${web}/issues/new`,
  };
}
