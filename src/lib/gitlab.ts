// GitLab merge requests, issues and pipelines, behind the same PullHost /
// IssueHost / ActionsHost shapes the GitHub and Gitea ones use, so the views
// don't need to know. Works for a project browsed on the server and for a
// local clone whose remote points at gitlab.com or a GitLab connection.
// GitLab numbers merge requests and issues per project (iid); that's what
// `number` holds here. `owner` is the whole namespace ("group/sub").
import type { Commit, FileChange } from '../types';
import { clip, countLines, markSubmodule } from './diff';
import { client, type MergeMethod, type PullCheck, type PullComment, type PullDetail, type PullHost, type PullRequest, type Req, type RepoPullSettings } from './pulls';
import type { Issue, IssueComment, IssueHost, IssueLabel, IssueUser } from './issues';
import type { Actor, ActionsHost, Deployment, DeploymentStatus, DispatchInput, Environment, Job, RunState, Workflow, WorkflowRun } from './actions';
import { kindOf } from './remoteAuth';
import type { ResolvedToken } from './store';

export const GITLAB_COM = 'gitlab.com';

/** A clone's remote on gitlab.com or a GitLab connection: host and full project path (subgroups allowed). */
export function gitlabRemote(url: string): { host: string; path: string } | null {
  const u = url.trim();
  let m = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)\/?$/i.exec(u);
  if (!m) m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)\/?$/i.exec(u);
  if (!m) m = /^(?:[^@/\s]+@)?([^:/\\\s]{2,}):(?!\/\/)(.+?)\/?$/.exec(u);
  if (!m) return null;
  const host = m[1].toLowerCase();
  if (host !== GITLAB_COM && kindOf(host) !== 'gitlab') return null;
  const path = m[2].replace(/\.git$/i, '').split('/').filter(Boolean).join('/');
  return path.includes('/') ? { host, path } : null;
}

const date = (s?: string | null) => (s ? Date.parse(s) || 0 : 0);
const color = (c?: string) => (c ? (c.startsWith('#') ? c : '#' + c) : undefined);

/** Splits "group/sub/project" into the namespace and the project's name. */
function split(path: string) {
  const i = path.lastIndexOf('/');
  return { owner: path.slice(0, i), repo: path.slice(i + 1) };
}

/** One request client per project; errors explained the GitLab way. */
function gitlabClient(host: string, path: string, what: string): Req {
  return client('gitlab', host, path.split('/')[0], (res: Response, msg: string, auth: ResolvedToken, write: boolean) => {
    if (!auth.token && (res.status === 401 || res.status === 403 || res.status === 404)) {
      return write ? `Changing ${what} on ${host} needs a token. Add this server on the start screen.` : `${path} on ${host} needs a token. Add this server on the start screen.`;
    }
    if (res.status === 401) return `${host} rejected the saved token${auth.label ? ` of ${auth.label}` : ''}. It may have expired.`;
    if (res.status === 403) {
      return `${auth.label || 'The token'} isn't allowed to do this on ${host}. It needs the "api" scope${write ? ' and at least the Developer role on the project' : ' (or "read_api")'}${msg && !/^403/.test(msg) ? ` (${msg})` : ''}.`;
    }
    if (res.status === 404) return msg && !/^404/.test(msg) ? msg : write ? `${auth.label || 'The token'} can't change ${what} in ${path}.` : `Not found on ${host}. ${what[0].toUpperCase() + what.slice(1)} may be turned off for ${path}.`;
    if (res.status === 405 || res.status === 406 || res.status === 409 || res.status === 422) return msg || `${host} refused: it can't be done in this state.`;
    if (res.status === 429) return 'GitLab rate limit reached. Try again shortly.';
    return msg || `${host} request failed (${res.status})`;
  });
}

const enc = (s: string) => encodeURIComponent(s);
const toUser = (u: any): IssueUser => ({ login: u?.username ?? 'ghost', avatarUrl: u?.avatar_url || undefined });
const toNote = (n: any): PullComment & IssueComment => ({ id: n.id, author: n.author?.username ?? 'ghost', avatarUrl: n.author?.avatar_url || undefined, body: n.body || '', date: date(n.created_at) });

/** Comments people wrote, oldest first, without GitLab's "changed the title"-style system notes. */
async function notes(req: Req, path: string): Promise<(PullComment & IssueComment)[]> {
  const out: any[] = [];
  for (let page = 1; page <= 3; page++) {
    const got = await req<any[]>('GET', `${path}/notes?sort=asc&order_by=created_at&per_page=100&page=${page}`);
    out.push(...(got || []));
    if (!got || got.length < 100) break;
  }
  return out.filter((n) => !n.system).map(toNote);
}

// ------------------------------------------------------------------ merge requests

const MERGE_NOTE: Record<string, string> = {
  conflict: 'This branch has conflicts with the target branch. Resolve them first (merge or rebase locally, then push).',
  broken_status: 'The branch can’t be merged as it is (conflicts or a broken diff).',
  ci_must_pass: 'The pipeline has to succeed before this can be merged.',
  ci_still_running: 'The pipeline is still running.',
  discussions_not_resolved: 'All threads have to be resolved before merging.',
  draft_status: 'It’s a draft. Mark it ready on GitLab (or remove "Draft:" from the title) before merging.',
  not_approved: 'It still needs approvals.',
  requested_changes: 'A reviewer requested changes.',
  blocked_status: 'It’s blocked by another merge request.',
  need_rebase: 'The project merges by fast-forward only; rebase the branch first.',
  jira_association_missing: 'The title or description has to mention a Jira issue.',
  external_status_checks: 'External status checks haven’t passed.',
  merge_request_blocked: 'It’s blocked by another merge request.',
  security_policy_violations: 'Security policies block it.',
  title_regex: 'The title doesn’t match the project’s required pattern.',
  locked_paths: 'It changes locked paths.',
  locked_lfs_files: 'It changes locked LFS files.',
  commits_status: 'Some commits don’t meet the project’s rules.',
};

const isDraftTitle = (t: string) => /^\s*(\[draft\]|\(draft\)|draft:|draft\s-|\[wip\]|wip:)/i.test(t);

export function gitlabPulls(host: string, path: string): PullHost {
  const { owner, repo } = split(path);
  const base = `/projects/${enc(path)}`;
  const web = `https://${host}/${path}`;
  const req = gitlabClient(host, path, 'merge requests');

  const toPull = (p: any): PullRequest => ({
    number: p.iid,
    title: p.title,
    state: p.state === 'merged' ? 'merged' : p.state === 'opened' || p.state === 'locked' ? 'open' : 'closed',
    draft: !!(p.draft ?? p.work_in_progress),
    author: p.author?.username ?? 'ghost',
    avatarUrl: p.author?.avatar_url || undefined,
    head: p.source_branch ?? '',
    headSha: p.sha ?? '',
    headRepo: p.source_project_id && p.target_project_id && p.source_project_id !== p.target_project_id ? 'a fork' : undefined,
    base: p.target_branch ?? '',
    created: date(p.created_at),
    updated: date(p.updated_at),
    comments: p.user_notes_count ?? 0,
    webUrl: p.web_url,
    labels: (p.labels || []).map((l: any) => (typeof l === 'string' ? { name: l } : { name: l.name, color: color(l.color) })),
  });

  const toCommit = (c: any): Commit => ({
    sha: c.id,
    parents: c.parent_ids || [],
    author: c.author_name || 'unknown',
    email: c.author_email,
    date: date(c.committed_date || c.authored_date || c.created_at),
    subject: c.title || (c.message || '').split('\n')[0],
  });

  const toFile = (d: any): FileChange => {
    const status: FileChange['status'] = d.new_file ? 'added' : d.deleted_file ? 'deleted' : d.renamed_file ? 'renamed' : 'modified';
    const clipped = clip(d.diff || undefined);
    return markSubmodule({
      path: d.deleted_file ? d.old_path : d.new_path,
      oldPath: d.renamed_file ? d.old_path : undefined,
      status,
      ...countLines(d.diff || ''),
      binary: !d.diff && !d.too_large && !d.collapsed && status !== 'renamed',
      patch: clipped.patch,
      truncated: d.too_large || d.collapsed || clipped.truncated,
    });
  };

  async function diffs(n: number): Promise<any[]> {
    try {
      const out: any[] = [];
      for (let page = 1; page <= 5; page++) {
        const got = await req<any[]>('GET', `${base}/merge_requests/${n}/diffs?per_page=100&page=${page}`);
        out.push(...(got || []));
        if (!got || got.length < 100) break;
      }
      return out;
    } catch {
      // GitLab before 15.7: the older /changes call.
      return (await req<any>('GET', `${base}/merge_requests/${n}/changes`)).changes || [];
    }
  }

  let settings: Promise<RepoPullSettings> | null = null;

  return {
    kind: 'gitlab',
    host,
    owner,
    repo,
    label: host === GITLAB_COM ? 'GitLab' : host,
    async list(state) {
      // GitHub's "closed" includes merged ones; GitLab keeps them apart.
      const q = state === 'open' ? 'opened' : 'all';
      const out: PullRequest[] = [];
      for (let page = 1; page <= 3; page++) {
        const got = await req<any[]>('GET', `${base}/merge_requests?state=${q}&order_by=updated_at&sort=desc&with_labels_details=true&per_page=100&page=${page}`);
        out.push(...(got || []).map(toPull));
        if (!got || got.length < 100) break;
      }
      return state === 'closed' ? out.filter((p) => p.state !== 'open') : out;
    },
    async detail(n) {
      const [p, commits, files, conversation] = await Promise.all([
        req<any>('GET', `${base}/merge_requests/${n}`),
        req<any[]>('GET', `${base}/merge_requests/${n}/commits?per_page=100`).catch(() => []),
        diffs(n).catch(() => null),
        notes(req, `${base}/merge_requests/${n}`).catch(() => []),
      ]);
      const pr = toPull(p);
      const list = (files || []).map(toFile);
      const status: string = p.detailed_merge_status || p.merge_status || '';
      const open = pr.state === 'open';
      const mergeable = !open ? null : status === 'mergeable' || status === 'can_be_merged' ? true : !status || status === 'checking' || status === 'unchecked' || status === 'preparing' || status === 'approvals_syncing' ? null : false;
      const changed = parseInt(String(p.changes_count || '0'), 10);
      return {
        ...pr,
        body: p.description || '',
        mergeable,
        mergeNote: open && mergeable === false ? MERGE_NOTE[status] || (p.has_conflicts ? MERGE_NOTE.conflict : `GitLab says it can't be merged yet (${status.replace(/_/g, ' ')}).`) : undefined,
        additions: list.reduce((s, f) => s + f.additions, 0),
        deletions: list.reduce((s, f) => s + f.deletions, 0),
        // GitLab lists them newest first.
        commits: (commits || []).map(toCommit),
        files: list,
        filesTruncated: files === null || /\+$/.test(String(p.changes_count || '')) || changed > list.length,
        conversation,
        mergedBy: (p.merge_user || p.merged_by)?.username,
        mergedAt: date(p.merged_at) || undefined,
        closedAt: date(p.closed_at) || undefined,
      } satisfies PullDetail;
    },
    async checks(sha) {
      const r = await req<any[]>('GET', `${base}/repository/commits/${sha}/statuses?per_page=100&all=false`).catch(() => []);
      return (r || []).map((s): PullCheck => ({
        name: s.name,
        state: s.status === 'success' ? 'success' : s.status === 'failed' ? (s.allow_failure ? 'neutral' : 'failure') : s.status === 'canceled' || s.status === 'skipped' || s.status === 'manual' ? 'neutral' : 'pending',
        description: s.description || (s.stage ? `stage ${s.stage}` : undefined),
        url: s.target_url || undefined,
      }));
    },
    settings() {
      settings ??= req<any>('GET', base).then(
        (r) => {
          // The project picks one merge style (merge commit / semi-linear / fast-forward); squashing is the choice left.
          const sq = r.squash_option as string | undefined;
          const methods: MergeMethod[] = sq === 'always' ? ['squash'] : sq === 'never' ? ['merge'] : sq === 'default_on' ? ['squash', 'merge'] : ['merge', 'squash'];
          return { methods, autoDeleteBranch: !!r.remove_source_branch_after_merge, defaultBranch: r.default_branch };
        },
        () => ({ methods: ['merge', 'squash'] as MergeMethod[] }),
      );
      return settings;
    },
    async create(o) {
      const title = o.draft && !isDraftTitle(o.title) ? `Draft: ${o.title}` : o.title;
      return toPull(await req<any>('POST', `${base}/merge_requests`, { source_branch: o.head, target_branch: o.base, title, description: o.body }));
    },
    async merge(n, method, o) {
      const msg = [o.title, o.message].filter(Boolean).join('\n\n') || undefined;
      await req('PUT', `${base}/merge_requests/${n}/merge`, {
        squash: method === 'squash',
        ...(method === 'squash' ? { squash_commit_message: msg } : { merge_commit_message: msg }),
        sha: o.sha || undefined,
      });
    },
    async setState(n, state) {
      await req('PUT', `${base}/merge_requests/${n}`, { state_event: state === 'open' ? 'reopen' : 'close' });
    },
    async comment(n, body) {
      return toNote(await req<any>('POST', `${base}/merge_requests/${n}/notes`, { body }));
    },
    async deleteBranch(branch) {
      await req('DELETE', `${base}/repository/branches/${enc(branch)}`);
    },
    newUrl: (head, baseBranch) => `${web}/-/merge_requests/new?${new URLSearchParams({ 'merge_request[source_branch]': head, 'merge_request[target_branch]': baseBranch })}`,
  };
}

// ------------------------------------------------------------------ issues

export function gitlabIssues(host: string, path: string): IssueHost {
  const { owner, repo } = split(path);
  const base = `/projects/${enc(path)}`;
  const web = `https://${host}/${path}`;
  const req = gitlabClient(host, path, 'issues');

  /** Labels by name, so the plain names GitLab returns on single issues get their colors. */
  let known = new Map<string, IssueLabel>();
  /** People by login: GitLab assigns by user id. */
  const ids = new Map<string, number>();

  const toLabel = (l: any): IssueLabel => (typeof l === 'string' ? known.get(l) ?? { name: l } : { id: l.id, name: l.name, color: color(l.color), description: l.description || undefined });
  const toIssue = (i: any): Issue => {
    for (const a of i.assignees || []) if (a?.username && a.id) ids.set(a.username, a.id);
    return {
      number: i.iid,
      title: i.title,
      state: i.state === 'closed' ? 'closed' : 'open',
      author: i.author?.username ?? 'ghost',
      avatarUrl: i.author?.avatar_url || undefined,
      created: date(i.created_at),
      updated: date(i.updated_at),
      closed: date(i.closed_at) || undefined,
      comments: i.user_notes_count ?? 0,
      webUrl: i.web_url,
      labels: (i.labels || []).map(toLabel),
      assignees: (i.assignees || (i.assignee ? [i.assignee] : [])).map(toUser),
      milestone: i.milestone?.title,
      locked: !!i.discussion_locked,
    };
  };

  const labels = once(async () => {
    const out: IssueLabel[] = [];
    for (let page = 1; page <= 3; page++) {
      const got = await req<any[]>('GET', `${base}/labels?include_ancestor_groups=true&per_page=100&page=${page}`);
      out.push(...(got || []).map(toLabel));
      if (!got || got.length < 100) break;
    }
    known = new Map(out.map((l) => [l.name, l]));
    return out;
  });

  const assignable = once(async () => {
    const got = await req<any[]>('GET', `${base}/members/all?per_page=100`);
    const people = (got || []).filter((u) => u.state !== 'blocked' && u.username);
    for (const u of people) ids.set(u.username, u.id);
    return people.map(toUser);
  });

  async function idsOf(logins: string[]): Promise<number[]> {
    if (logins.some((l) => !ids.has(l))) await assignable().catch(() => []);
    const out: number[] = [];
    for (const l of logins) {
      let id = ids.get(l);
      if (id === undefined) {
        const u = await req<any[]>('GET', `/users?username=${enc(l)}`).catch(() => []);
        id = u?.[0]?.id;
        if (id !== undefined) ids.set(l, id);
      }
      if (id !== undefined) out.push(id);
    }
    return out;
  }

  /** Single-issue answers carry label names only; fill in colors when the list is at hand. */
  const withColors = async (i: any) => {
    if ((i.labels || []).some((l: any) => typeof l === 'string')) await labels().catch(() => []);
    return toIssue(i);
  };

  return {
    kind: 'gitlab',
    host,
    owner,
    repo,
    label: host === GITLAB_COM ? 'GitLab' : host,
    reasons: false,
    async list(state) {
      const q = state === 'open' ? 'opened' : state;
      const out: Issue[] = [];
      for (let page = 1; page <= 3; page++) {
        const got = await req<any[]>('GET', `${base}/issues?state=${q}&order_by=updated_at&sort=desc&with_labels_details=true&per_page=100&page=${page}`);
        out.push(...(got || []).map(toIssue));
        if (!got || got.length < 100) break;
      }
      return out;
    },
    async detail(n) {
      const [i, conversation] = await Promise.all([req<any>('GET', `${base}/issues/${n}`), notes(req, `${base}/issues/${n}`).catch(() => [])]);
      return { ...(await withColors(i)), body: i.description || '', conversation, closedBy: i.closed_by?.username };
    },
    async create(o) {
      const assignee_ids = o.assignees.length ? await idsOf(o.assignees) : undefined;
      return withColors(await req<any>('POST', `${base}/issues`, { title: o.title, description: o.body, labels: o.labels.map((l) => l.name).join(','), assignee_ids }));
    },
    async comment(n, body) {
      return toNote(await req<any>('POST', `${base}/issues/${n}/notes`, { body }));
    },
    async setState(n, state) {
      return withColors(await req<any>('PUT', `${base}/issues/${n}`, { state_event: state === 'closed' ? 'close' : 'reopen' }));
    },
    async edit(n, o) {
      return withColors(await req<any>('PUT', `${base}/issues/${n}`, { title: o.title, description: o.body }));
    },
    async setLabels(n, list) {
      const i = await req<any>('PUT', `${base}/issues/${n}`, { labels: list.map((l) => l.name).join(',') });
      return (await withColors(i)).labels;
    },
    async setAssignees(n, logins) {
      const assignee_ids = await idsOf(logins);
      // An empty list leaves them as they are; 0 clears them.
      const i = await req<any>('PUT', `${base}/issues/${n}`, { assignee_ids: assignee_ids.length ? assignee_ids : [0] });
      return (i.assignees || []).map(toUser);
    },
    labels,
    assignable,
    me: once(async () => (await req<any>('GET', '/user').catch(() => null))?.username ?? null),
    newUrl: () => `${web}/-/issues/new`,
  };
}

function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | null = null;
  return () => (p ??= fn().catch((e) => {
    p = null;
    throw e;
  }));
}

// ------------------------------------------------------------------ pipelines

/** GitLab's pipeline / job statuses in the shared words. */
export function gitlabState(s?: string | null): RunState {
  switch (s) {
    case 'success':
      return 'success';
    case 'failed':
      return 'failure';
    case 'canceled':
    case 'canceling':
      return 'cancelled';
    case 'skipped':
      return 'skipped';
    case 'running':
      return 'running';
    case 'manual':
    case 'waiting_for_resource':
    case 'waiting_for_callback':
      return 'waiting';
    case 'created':
    case 'pending':
    case 'preparing':
    case 'scheduled':
      return 'queued';
    default:
      return 'neutral';
  }
}

const SOURCE: Record<string, string> = {
  push: 'push', web: 'workflow_dispatch', api: 'repository_dispatch', trigger: 'repository_dispatch', schedule: 'schedule',
  merge_request_event: 'pull_request', external_pull_request_event: 'pull_request', parent_pipeline: 'workflow_run', pipeline: 'workflow_run', chat: 'chat',
};

/**
 * GitLab section markers ("section_start:<time>:<name>\r\e[0K<header>") turned
 * into the ##[group] lines the log view folds, and "ERROR:" lines marked.
 */
export function gitlabLog(text: string): string {
  const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const marked = raw.replace(/(?:\x1b\[0K)?section_(start|end):\d+:[^\r\n]*?\r(?:\x1b\[0K)?/g, (_m, k) => (k === 'start' ? '\n##[group]' : '\n##[endgroup]\n'));
    const pieces = marked === raw ? [raw] : marked.split('\n').filter(Boolean);
    for (const piece of pieces) {
      if (piece.startsWith('##[group]') || piece === '##[endgroup]') {
        out.push(piece.replace(ANSI, ''));
        continue;
      }
      // Progress bars rewrite the line with \r; keep what's left visible.
      const shown = piece.includes('\r') ? piece.split('\r').filter((x) => x.replace(ANSI, '')).pop() ?? '' : piece;
      const plain = shown.replace(ANSI, '');
      out.push(/^(ERROR|FATAL):/.test(plain) ? '##[error]' + shown : /^WARNING:/.test(plain) ? '##[warning]' + shown : shown);
    }
  }
  return out.join('\n');
}

/** Pipeline variables the CI file offers to fill in ("Run pipeline" prefills the ones with a description). */
export async function parseCiVariables(text: string): Promise<DispatchInput[]> {
  const { parseAllDocuments } = await import('yaml');
  const docs = (() => {
    try {
      return parseAllDocuments(text).map((d) => d.toJS());
    } catch {
      return [];
    }
  })();
  const out: DispatchInput[] = [];
  for (const doc of docs) {
    // spec:inputs in a header document (GitLab 17+).
    for (const [name, v] of Object.entries<any>(doc?.spec?.inputs || {})) {
      const options = Array.isArray(v?.options) ? v.options.map(String) : undefined;
      out.push({
        name,
        description: v?.description ? String(v.description) : undefined,
        required: v?.default === undefined,
        type: options ? 'choice' : v?.type === 'boolean' ? 'boolean' : v?.type === 'number' ? 'number' : 'string',
        default: v?.default === undefined || v?.default === null ? undefined : String(v.default),
        options,
      });
    }
    for (const [name, v] of Object.entries<any>(doc?.variables || {})) {
      if (!v || typeof v !== 'object' || !v.description) continue;
      const options = Array.isArray(v.options) ? v.options.map(String) : undefined;
      out.push({ name, description: String(v.description), required: false, type: options ? 'choice' : 'string', default: v.value === undefined ? undefined : String(v.value), options });
    }
  }
  return out;
}

export function gitlabActions(host: string, path: string): ActionsHost {
  const { owner, repo } = split(path);
  const base = `/projects/${enc(path)}`;
  const web = `https://${host}/${path}`;
  const req = gitlabClient(host, path, 'pipelines');

  /** Commit titles by sha: pipelines don't carry them. */
  const titles = new Map<string, string>();
  /** Raw job statuses: manual jobs are started with "play", not retried. */
  const jobStatus = new Map<number, string>();
  /** spec:inputs names, sent as inputs rather than variables. */
  let inputNames = new Set<string>();
  let ciPath: Promise<string> | null = null;
  const ciFile = () => (ciPath ??= req<any>('GET', base).then((r) => (r.ci_config_path && !r.ci_config_path.includes('@') ? r.ci_config_path : '.gitlab-ci.yml'), () => '.gitlab-ci.yml'));

  const toActor = (u: any): Actor | undefined => (u?.username ? { login: u.username, avatarUrl: u.avatar_url || undefined } : undefined);

  function toRun(p: any): WorkflowRun {
    const mr = /^refs\/merge-requests\/(\d+)\//.exec(p.ref || '');
    return {
      id: p.id,
      name: p.name || 'Pipeline',
      title: titles.get(p.sha) || p.name || p.ref || '',
      number: p.iid ?? p.id,
      attempt: 1,
      event: SOURCE[p.source] || p.source || '',
      state: gitlabState(p.status),
      branch: mr ? `!${mr[1]}` : p.ref || '',
      sha: p.sha || '',
      path: '.gitlab-ci.yml',
      workflowId: 'pipeline',
      actor: toActor(p.user),
      created: date(p.created_at),
      started: date(p.started_at) || date(p.created_at),
      updated: date(p.finished_at || p.updated_at) || date(p.created_at),
      webUrl: p.web_url || `${web}/-/pipelines/${p.id}`,
      pulls: mr ? [Number(mr[1])] : [],
    };
  }

  async function fillTitles(list: any[]) {
    const want = [...new Set(list.map((p) => p.sha).filter((s) => s && !titles.has(s)))];
    for (let i = 0; i < want.length; i += 10) {
      await Promise.all(
        want.slice(i, i + 10).map(async (sha) => {
          const c = await req<any>('GET', `${base}/repository/commits/${sha}`).catch(() => null);
          if (c?.title) titles.set(sha, c.title);
        }),
      );
    }
  }

  function toJob(j: any): Job {
    jobStatus.set(j.id, j.status);
    return {
      id: j.id,
      name: j.name,
      state: j.status === 'failed' && j.allow_failure ? 'neutral' : gitlabState(j.status),
      started: date(j.started_at),
      completed: date(j.finished_at),
      webUrl: j.web_url || `${web}/-/jobs/${j.id}`,
      runner: j.runner?.description || undefined,
      labels: [j.stage, ...(j.tag_list || [])].filter(Boolean),
      steps: [],
    };
  }

  async function rawJobs(run: WorkflowRun): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; page <= 3; page++) {
      const got = await req<any[]>('GET', `${base}/pipelines/${run.id}/jobs?per_page=100&page=${page}`);
      out.push(...(got || []));
      if (!got || got.length < 100) break;
    }
    // GitLab lists newest first; show them in pipeline order.
    return out.sort((a, b) => a.id - b.id);
  }

  const DEPLOY_STATE: Record<string, DeploymentStatus['state']> = { success: 'success', failed: 'failure', canceled: 'inactive', skipped: 'inactive', running: 'in_progress', created: 'queued', blocked: 'pending' };
  const toDeployStatus = (d: any): DeploymentStatus => ({
    state: DEPLOY_STATE[d.status] || 'pending',
    description: d.deployable?.name ? `job ${d.deployable.name}` : undefined,
    envUrl: d.environment?.external_url || undefined,
    logUrl: d.deployable?.web_url || undefined,
    creator: d.user?.username,
    date: date(d.updated_at || d.created_at),
  });

  const STATUS_Q: Record<string, string[]> = { running: ['running', 'pending', 'created', 'waiting_for_resource', 'preparing', 'manual'], failure: ['failed'], success: ['success'] };

  return {
    kind: 'gitlab',
    host,
    owner,
    repo,
    label: host === GITLAB_COM ? 'GitLab' : host,
    webUrl: web,
    can: { rerun: true, cancel: true, deleteRun: true, toggle: false, logs: true, deployments: true, approve: false, jobs: true },
    async runs(f, page) {
      const per = 40;
      const q = new URLSearchParams({ per_page: String(per), page: String(page), order_by: 'id', sort: 'desc' });
      if (f.branch) q.set('ref', f.branch);
      let list: any[];
      if (f.status && f.status !== 'all') {
        const all = await Promise.all(STATUS_Q[f.status].map((st) => req<any[]>('GET', `${base}/pipelines?${q}&status=${st}`).catch(() => [] as any[])));
        list = all.flat().sort((a, b) => b.id - a.id);
      } else list = (await req<any[]>('GET', `${base}/pipelines?${q}`)) || [];
      await fillTitles(list);
      return { runs: list.map(toRun), more: list.length >= per };
    },
    async run(id) {
      const p = await req<any>('GET', `${base}/pipelines/${id}`);
      await fillTitles([p]);
      return toRun(p);
    },
    async jobs(run) {
      return (await rawJobs(run)).map(toJob);
    },
    async log(job) {
      return gitlabLog(await req<string>('GET', `${base}/jobs/${job.id}/trace`, undefined, { text: true }));
    },
    async artifacts(run) {
      const jobs = await rawJobs(run).catch(() => []);
      return jobs
        .filter((j) => j.artifacts_file?.filename)
        .map((j) => ({
          id: j.id,
          name: `${j.name} (${j.artifacts_file.filename})`,
          size: j.artifacts_file.size ?? 0,
          expired: !!j.artifacts_expire_at && date(j.artifacts_expire_at) < Date.now(),
          webUrl: `${web}/-/jobs/${j.id}/artifacts/browse`,
        }));
    },
    pending: async () => [],
    review: async () => {
      throw new Error('Deployment approvals are on the GitLab web page.');
    },
    async rerun(run, failedOnly) {
      // "Retry" re-runs the failed and cancelled jobs; a fresh run is a new pipeline on the same branch.
      if (failedOnly || !run.branch || run.branch.startsWith('!')) await req('POST', `${base}/pipelines/${run.id}/retry`);
      else await req('POST', `${base}/pipeline`, { ref: run.branch });
    },
    async rerunJob(job) {
      await req('POST', `${base}/jobs/${job.id}/${jobStatus.get(job.id) === 'manual' ? 'play' : 'retry'}`);
    },
    async cancel(run) {
      await req('POST', `${base}/pipelines/${run.id}/cancel`);
    },
    async deleteRun(run) {
      await req('DELETE', `${base}/pipelines/${run.id}`);
    },
    async workflows() {
      // One pipeline per project, defined by its CI file.
      const file = await ciFile();
      return [{ id: 'pipeline', name: 'Pipeline', path: file, state: 'active', webUrl: `${web}/-/pipelines` } satisfies Workflow];
    },
    setEnabled: async () => {
      throw new Error('GitLab pipelines can’t be turned off one by one. Change the project’s CI/CD settings instead.');
    },
    async dispatchInfo(w, ref) {
      const text = await req<string>('GET', `${base}/repository/files/${enc(w.path)}/raw?ref=${enc(ref)}`, undefined, { text: true }).catch(() => '');
      const inputs = text ? await parseCiVariables(text) : [];
      const first = text ? await import('yaml').then(({ parseAllDocuments }) => {
        try {
          return parseAllDocuments(text)[0]?.toJS();
        } catch {
          return null;
        }
      }) : null;
      inputNames = new Set(Object.keys(first?.spec?.inputs || {}));
      return { manual: true, inputs };
    },
    async dispatch(_w, ref, values) {
      const inputs: Record<string, string> = {};
      const variables: { key: string; value: string; variable_type: string }[] = [];
      for (const [k, v] of Object.entries(values)) {
        if (inputNames.has(k)) inputs[k] = v;
        else variables.push({ key: k, value: v, variable_type: 'env_var' });
      }
      await req('POST', `${base}/pipeline`, { ref, variables, ...(Object.keys(inputs).length ? { inputs } : {}) });
    },
    async environments() {
      const r = await req<any[]>('GET', `${base}/environments?per_page=100`);
      return (r || []).map((e): Environment => ({
        id: e.id,
        name: e.name,
        webUrl: `${web}/-/environments/${e.id}`,
        // Protected environments and approval rules are a paid GitLab feature behind another API; not shown.
        rules: [],
      }));
    },
    async deployments(env) {
      const q = new URLSearchParams({ per_page: '50', order_by: 'created_at', sort: 'desc' });
      if (env) q.set('environment', env);
      const list = await req<any[]>('GET', `${base}/deployments?${q}`);
      return (list || []).map((d): Deployment => ({
        id: d.id,
        env: d.environment?.name || '',
        ref: d.ref,
        sha: d.sha,
        task: d.deployable?.name || 'deploy',
        description: d.deployable?.pipeline?.id ? `pipeline #${d.deployable.pipeline.iid ?? d.deployable.pipeline.id}` : undefined,
        creator: toActor(d.user),
        created: date(d.created_at),
        production: d.environment?.tier === 'production' || /^prod(uction)?$/i.test(d.environment?.name || ''),
        statuses: [toDeployStatus(d)],
      }));
    },
    async deploymentStatuses(d) {
      return [toDeployStatus(await req<any>('GET', `${base}/deployments/${d.id}`))];
    },
    async deleteDeployment(d) {
      await req('DELETE', `${base}/deployments/${d.id}`);
    },
  };
}
