// CI on GitHub Actions and Gitea / Forgejo Actions (GitLab pipelines in gitlab.ts): workflow runs with their
// jobs, steps and logs, re-running and cancelling, workflows (turn on / off,
// run by hand with their inputs), and GitHub deployments and environments.
// Same as pull requests: a repo browsed on the server, or a local clone whose
// remote points at one, and the connections' tokens, best first.
import { client, parseRemote, type Req } from './pulls';
import { GITHUB_HOST, resolveTokens, type ConnKind } from './connections';
import { kindOf } from './remoteAuth';
import { desktop } from './desktop';
import { call } from '../providers/local';
import type { RepoInfo } from '../types';
import { gitlabActions, gitlabRemote } from './gitlab';

/** One word for where a run, job or step is: running, or how it ended. */
export type RunState = 'queued' | 'waiting' | 'running' | 'success' | 'failure' | 'cancelled' | 'skipped' | 'neutral';

export interface Actor {
  login: string;
  avatarUrl?: string;
}

export interface WorkflowRun {
  id: number;
  /** The workflow's name. */
  name: string;
  /** The commit subject or PR title that started it. */
  title: string;
  number: number;
  attempt: number;
  event: string;
  state: RunState;
  branch: string;
  sha: string;
  /** Workflow file, e.g. ".github/workflows/ci.yml". */
  path: string;
  workflowId?: number | string;
  actor?: Actor;
  created: number;
  started: number;
  /** Last change; for a finished run, about when it ended. */
  updated: number;
  webUrl: string;
  pulls: number[];
}

export interface Step {
  number: number;
  name: string;
  state: RunState;
  started: number;
  completed: number;
}

export interface Job {
  id: number;
  name: string;
  state: RunState;
  started: number;
  completed: number;
  webUrl: string;
  runner?: string;
  labels: string[];
  steps: Step[];
}

export interface Artifact {
  id: number;
  name: string;
  size: number;
  expired: boolean;
  webUrl?: string;
}

export interface PendingDeployment {
  envId: number;
  env: string;
  canApprove: boolean;
  /** Seconds left on a wait timer, if one is set. */
  waitTimer?: number;
  reviewers: string[];
}

export interface Workflow {
  /** GitHub: a number. Gitea / Forgejo: the file name, e.g. "ci.yml". */
  id: number | string;
  name: string;
  path: string;
  /** active, disabled_manually, disabled_inactivity… */
  state: string;
  webUrl?: string;
}

export interface DispatchInput {
  name: string;
  description?: string;
  required: boolean;
  type: 'string' | 'boolean' | 'choice' | 'number' | 'environment';
  default?: string;
  options?: string[];
}

export interface DispatchInfo {
  /** false: the workflow has no `workflow_dispatch` trigger, so it can't be started by hand. */
  manual: boolean;
  inputs: DispatchInput[];
}

export interface Environment {
  id: number;
  name: string;
  webUrl?: string;
  /** "2 reviewers", "wait 5 min", "protected branches"… */
  rules: string[];
}

export interface DeploymentStatus {
  state: 'success' | 'failure' | 'error' | 'inactive' | 'in_progress' | 'queued' | 'pending';
  description?: string;
  /** The deployed site. */
  envUrl?: string;
  logUrl?: string;
  creator?: string;
  date: number;
}

export interface Deployment {
  id: number;
  env: string;
  ref: string;
  sha: string;
  task: string;
  description?: string;
  creator?: Actor;
  created: number;
  production: boolean;
  /** Newest first. Only the latest is loaded with the list. */
  statuses: DeploymentStatus[];
}

export interface RunFilter {
  workflow?: Workflow | null;
  branch?: string;
  status?: 'all' | 'running' | 'failure' | 'success';
}

export interface ActionsHost {
  kind: 'github' | 'gitea' | 'gitlab';
  host: string;
  owner: string;
  repo: string;
  remote?: string;
  label: string;
  webUrl: string;
  /** What this server's API allows; the rest opens on the web. */
  can: { rerun: boolean; cancel: boolean; deleteRun: boolean; toggle: boolean; logs: boolean; deployments: boolean; approve: boolean; jobs: boolean };
  runs(f: RunFilter, page: number): Promise<{ runs: WorkflowRun[]; more: boolean }>;
  run(id: number): Promise<WorkflowRun>;
  jobs(run: WorkflowRun): Promise<Job[]>;
  log(job: Job): Promise<string>;
  artifacts(run: WorkflowRun): Promise<Artifact[]>;
  pending(run: WorkflowRun): Promise<PendingDeployment[]>;
  review(run: WorkflowRun, envIds: number[], approve: boolean, comment: string): Promise<void>;
  rerun(run: WorkflowRun, failedOnly: boolean): Promise<void>;
  rerunJob(job: Job): Promise<void>;
  cancel(run: WorkflowRun, force?: boolean): Promise<void>;
  deleteRun(run: WorkflowRun): Promise<void>;
  workflows(): Promise<Workflow[]>;
  setEnabled(w: Workflow, on: boolean): Promise<void>;
  dispatchInfo(w: Workflow, ref: string): Promise<DispatchInfo>;
  dispatch(w: Workflow, ref: string, inputs: Record<string, string>): Promise<void>;
  environments(): Promise<Environment[]>;
  deployments(env?: string): Promise<Deployment[]>;
  deploymentStatuses(d: Deployment): Promise<DeploymentStatus[]>;
  deleteDeployment(d: Deployment): Promise<void>;
}

/** Where a repo's CI lives (GitLab: pipelines), or null (no remote, a server with no connection). */
export function actionsHostFor(kind: RepoInfo['kind'], key: string, repo?: RepoInfo): ActionsHost | null {
  if (kind === 'github') {
    const [owner, name] = key.split('/');
    return githubActions(owner, name);
  }
  if (kind === 'gitea') {
    const [host, owner, name] = key.split('/');
    return giteaActions(host, owner, name);
  }
  if (kind === 'gitlab') {
    const i = key.indexOf('/');
    return gitlabActions(key.slice(0, i), key.slice(i + 1));
  }
  if (kind !== 'local' || !repo?.remotes?.length) return null;
  const order = [...repo.remotes].sort((a, b) => Number(b.name === 'origin') - Number(a.name === 'origin'));
  for (const r of order) {
    const g = gitlabRemote(r.url);
    if (g) return { ...gitlabActions(g.host, g.path), remote: r.name };
    const p = parseRemote(r.url);
    if (!p) continue;
    const k: ConnKind | null = p.host === GITHUB_HOST ? 'github' : kindOf(p.host);
    if (k === 'github') return { ...githubActions(p.owner, p.repo), remote: r.name };
    if (k === 'gitea') return { ...giteaActions(p.host, p.owner, p.repo), remote: r.name };
  }
  return null;
}

// ------------------------------------------------------------------ shared

const date = (s?: string | null) => (s ? Date.parse(s) || 0 : 0);

/** GitHub-style status + conclusion (Gitea's API uses the same words, mostly). */
export function stateOf(status?: string | null, conclusion?: string | null): RunState {
  const s = (status || '').toLowerCase();
  const c = (conclusion || '').toLowerCase();
  if (s === 'queued' || s === 'pending' || s === 'requested' || s === 'blocked') return 'queued';
  if (s === 'waiting') return 'waiting';
  if (s === 'in_progress' || s === 'running') return 'running';
  const end = c || s;
  if (end === 'success') return 'success';
  if (end === 'failure' || end === 'timed_out' || end === 'startup_failure' || end === 'error') return 'failure';
  if (end === 'cancelled') return 'cancelled';
  if (end === 'skipped') return 'skipped';
  if (end === 'action_required') return 'waiting';
  if (end === 'stale' || end === 'neutral') return 'neutral';
  return s === 'completed' ? 'neutral' : 'queued';
}

export const isActive = (s: RunState) => s === 'queued' || s === 'waiting' || s === 'running';

const toActor = (u: any): Actor | undefined => (u?.login ? { login: u.login, avatarUrl: u.avatar_url || undefined } : undefined);

function toRun(r: any): WorkflowRun {
  return {
    id: r.id,
    name: r.name || (r.path || '').split('/').pop()?.replace(/@.*$/, '') || 'Workflow',
    title: r.display_title || r.head_commit?.message?.split('\n')[0] || r.name || '',
    number: r.run_number ?? 0,
    attempt: r.run_attempt ?? 1,
    event: r.event || '',
    state: stateOf(r.status, r.conclusion),
    branch: r.head_branch || '',
    sha: r.head_sha || '',
    path: (r.path || '').replace(/@.*$/, ''),
    workflowId: r.workflow_id,
    actor: toActor(r.triggering_actor) || toActor(r.actor),
    created: date(r.created_at),
    started: date(r.run_started_at || r.started_at) || date(r.created_at),
    updated: date(r.completed_at || r.updated_at) || date(r.created_at),
    webUrl: r.html_url || '',
    pulls: (r.pull_requests || []).map((p: any) => p.number).filter(Boolean),
  };
}

function toJob(j: any): Job {
  return {
    id: j.id,
    name: j.name,
    state: stateOf(j.status, j.conclusion),
    started: date(j.started_at),
    completed: date(j.completed_at),
    webUrl: j.html_url || '',
    runner: j.runner_name || undefined,
    labels: j.labels || [],
    steps: (j.steps || []).map((s: any) => ({ number: s.number, name: s.name, state: stateOf(s.status, s.conclusion), started: date(s.started_at), completed: date(s.completed_at) })),
  };
}

/** The `workflow_dispatch` trigger and its inputs, from the workflow file. */
export async function parseDispatch(text: string): Promise<DispatchInfo> {
  const { parse } = await import('yaml');
  let doc: any;
  try {
    doc = parse(text);
  } catch {
    return { manual: false, inputs: [] };
  }
  // YAML 1.1 readers turn a bare `on:` key into true; the `yaml` package doesn't, but be safe.
  const on = doc?.on ?? doc?.true;
  const has = typeof on === 'string' ? on === 'workflow_dispatch' : Array.isArray(on) ? on.includes('workflow_dispatch') : !!on && typeof on === 'object' && 'workflow_dispatch' in on;
  if (!has) return { manual: false, inputs: [] };
  const raw = on && typeof on === 'object' && !Array.isArray(on) ? on.workflow_dispatch?.inputs : null;
  const inputs: DispatchInput[] = [];
  for (const [name, v] of Object.entries<any>(raw || {})) {
    const type = ['boolean', 'choice', 'number', 'environment'].includes(v?.type) ? v.type : 'string';
    inputs.push({
      name,
      description: v?.description ? String(v.description) : undefined,
      required: !!v?.required,
      type,
      default: v?.default === undefined || v?.default === null ? undefined : String(v.default),
      options: Array.isArray(v?.options) ? v.options.map(String) : undefined,
    });
  }
  return { manual: true, inputs };
}

const b64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s/g, '')), (c) => c.charCodeAt(0)));

/** A workflow file's text on a branch, through the contents API (same on GitHub and Gitea). */
async function fileText(req: Req, base: string, path: string, ref: string): Promise<string> {
  const f = await req<any>('GET', `${base}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`);
  return f?.content ? b64(f.content) : '';
}

// ------------------------------------------------------------------ GitHub

export function githubActions(owner: string, repo: string): ActionsHost {
  const base = `/repos/${owner}/${repo}`;
  const web = `https://github.com/${owner}/${repo}`;
  const req = client('github', GITHUB_HOST, owner, (res, msg, auth, write) => {
    const who = auth.label || (auth.source === 'gh' ? 'your gh login' : '');
    if (!auth.token && (res.status === 401 || res.status === 404 || res.status === 403)) {
      return write ? 'Running, re-running or cancelling workflows needs a GitHub account. Add one on the start screen.' : `${owner}/${repo} isn't visible without a GitHub account. Add one on the start screen.`;
    }
    if (res.status === 401) return `GitHub rejected the sign-in of ${who || 'the saved token'}. Sign in again on the start screen.`;
    if (res.status === 403 && /not accessible by integration|resource not accessible/i.test(msg)) {
      return auth.source === 'app'
        ? `The GitJar GitHub app isn't allowed to do this. It needs "Actions: Read and write" (deployments: "Deployments: Read and write", environments: "Environments: Read"), accepted on each installation.`
        : `${who || 'This token'} isn't allowed to do this. A fine-grained token needs "Actions: Read and write"; a classic token needs the "repo" and "workflow" scopes.`;
    }
    if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') return 'GitHub rate limit reached. Try again in a little while.';
    if (res.status === 404) return write ? `${who || 'The sign-in'} can't change ${owner}/${repo}'s workflows.` : msg && !/^not found$/i.test(msg) ? msg : `Not found on GitHub (or not visible to ${who || 'this sign-in'}).`;
    if (res.status === 409) return msg || 'GitHub refused: the run is in a state where that isn’t possible.';
    if (res.status === 422) return msg || 'GitHub didn’t accept that.';
    return msg || `GitHub request failed (${res.status})`;
  });

  const STATUS_Q: Record<string, string> = { running: 'in_progress', failure: 'failure', success: 'success' };

  return {
    kind: 'github',
    host: GITHUB_HOST,
    owner,
    repo,
    label: 'GitHub',
    webUrl: web,
    can: { rerun: true, cancel: true, deleteRun: true, toggle: true, logs: true, deployments: true, approve: true, jobs: true },
    async runs(f, page) {
      const q = new URLSearchParams({ per_page: '40', page: String(page) });
      if (f.branch) q.set('branch', f.branch);
      if (f.status && f.status !== 'all') q.set('status', STATUS_Q[f.status]);
      const path = f.workflow ? `${base}/actions/workflows/${f.workflow.id}/runs` : `${base}/actions/runs`;
      const r = await req<any>('GET', `${path}?${q}`);
      const runs = (r.workflow_runs || []).map(toRun);
      // "in progress" on GitHub doesn't include queued / waiting ones; add those.
      if (f.status === 'running' && page === 1) {
        for (const st of ['queued', 'waiting']) {
          q.set('status', st);
          const more = await req<any>('GET', `${path}?${q}`).catch(() => null);
          for (const x of more?.workflow_runs || []) if (!runs.some((y: WorkflowRun) => y.id === x.id)) runs.push(toRun(x));
        }
        runs.sort((a: WorkflowRun, b: WorkflowRun) => b.created - a.created);
      }
      return { runs, more: page * 40 < (r.total_count ?? 0) };
    },
    async run(id) {
      return toRun(await req<any>('GET', `${base}/actions/runs/${id}`));
    },
    async jobs(run) {
      const out: any[] = [];
      for (let page = 1; page <= 3; page++) {
        const r = await req<any>('GET', `${base}/actions/runs/${run.id}/jobs?filter=latest&per_page=100&page=${page}`);
        out.push(...(r.jobs || []));
        if ((r.jobs || []).length < 100) break;
      }
      return out.map(toJob);
    },
    async log(job) {
      // The API answers with a redirect to a storage server that browsers
      // can't read (no CORS), so the app's backend fetches it.
      const viaBackend = async () => {
        const tokens = (await resolveTokens('github', GITHUB_HOST, owner)).map((t) => t.token).filter(Boolean);
        return (await call<{ text: string }>('actions-log', { owner, repo, job: job.id, tokens })).text;
      };
      if (desktop) return viaBackend();
      try {
        return await req<string>('GET', `${base}/actions/jobs/${job.id}/logs`, undefined, { text: true });
      } catch (e) {
        // `gjar --serve` has the backend too; the web version doesn't.
        return viaBackend().catch(() => Promise.reject(e));
      }
    },
    async artifacts(run) {
      const r = await req<any>('GET', `${base}/actions/runs/${run.id}/artifacts?per_page=100`);
      return (r.artifacts || []).map((a: any) => ({ id: a.id, name: a.name, size: a.size_in_bytes ?? 0, expired: !!a.expired, webUrl: `${web}/actions/runs/${run.id}/artifacts/${a.id}` }));
    },
    async pending(run) {
      if (run.state !== 'waiting') return [];
      const r = await req<any[]>('GET', `${base}/actions/runs/${run.id}/pending_deployments`).catch(() => []);
      return (r || []).map((p) => ({
        envId: p.environment?.id,
        env: p.environment?.name || 'environment',
        canApprove: !!p.current_user_can_approve,
        waitTimer: p.wait_timer || undefined,
        reviewers: (p.reviewers || []).map((x: any) => x.reviewer?.login || x.reviewer?.slug || x.reviewer?.name).filter(Boolean),
      }));
    },
    async review(run, envIds, approve, comment) {
      await req('POST', `${base}/actions/runs/${run.id}/pending_deployments`, { environment_ids: envIds, state: approve ? 'approved' : 'rejected', comment: comment || (approve ? 'Approved in GitJar' : 'Rejected in GitJar') });
    },
    async rerun(run, failedOnly) {
      await req('POST', `${base}/actions/runs/${run.id}/${failedOnly ? 'rerun-failed-jobs' : 'rerun'}`, {});
    },
    async rerunJob(job) {
      await req('POST', `${base}/actions/jobs/${job.id}/rerun`, {});
    },
    async cancel(run, force) {
      await req('POST', `${base}/actions/runs/${run.id}/${force ? 'force-cancel' : 'cancel'}`, {});
    },
    async deleteRun(run) {
      await req('DELETE', `${base}/actions/runs/${run.id}`);
    },
    async workflows() {
      const r = await req<any>('GET', `${base}/actions/workflows?per_page=100`);
      return (r.workflows || [])
        .map((w: any): Workflow => ({ id: w.id, name: w.name, path: w.path, state: w.state, webUrl: w.html_url }))
        .sort((a: Workflow, b: Workflow) => a.name.localeCompare(b.name));
    },
    async setEnabled(w, on) {
      await req('PUT', `${base}/actions/workflows/${w.id}/${on ? 'enable' : 'disable'}`);
    },
    async dispatchInfo(w, ref) {
      if (w.path.startsWith('dynamic/')) return { manual: false, inputs: [] };
      return parseDispatch(await fileText(req, base, w.path, ref));
    },
    async dispatch(w, ref, inputs) {
      await req('POST', `${base}/actions/workflows/${w.id}/dispatches`, { ref, inputs });
    },
    async environments() {
      const r = await req<any>('GET', `${base}/environments?per_page=100`);
      return (r.environments || []).map((e: any): Environment => {
        const rules: string[] = [];
        for (const p of e.protection_rules || []) {
          if (p.type === 'required_reviewers') rules.push(`${(p.reviewers || []).length || 'needs'} reviewer${(p.reviewers || []).length === 1 ? '' : 's'}`);
          else if (p.type === 'wait_timer') rules.push(`wait ${p.wait_timer} min`);
          else if (p.type === 'branch_policy') rules.push('branch rules');
        }
        if (e.deployment_branch_policy?.protected_branches) rules.push('protected branches only');
        else if (e.deployment_branch_policy?.custom_branch_policies) rules.push('selected branches only');
        return { id: e.id, name: e.name, webUrl: `${web}/deployments/${encodeURIComponent(e.name)}`, rules: [...new Set(rules)] };
      });
    },
    async deployments(env) {
      const q = new URLSearchParams({ per_page: '50' });
      if (env) q.set('environment', env);
      const list = await req<any[]>('GET', `${base}/deployments?${q}`);
      const out: Deployment[] = (list || []).map((d) => ({
        id: d.id,
        env: d.environment || d.original_environment || '',
        ref: d.ref,
        sha: d.sha,
        task: d.task,
        description: d.description || undefined,
        creator: toActor(d.creator),
        created: date(d.created_at),
        production: !!d.production_environment,
        statuses: [],
      }));
      // The latest status of each, a handful at a time.
      for (let i = 0; i < out.length; i += 10) {
        await Promise.all(
          out.slice(i, i + 10).map(async (d) => {
            const s = await req<any[]>('GET', `${base}/deployments/${d.id}/statuses?per_page=1`).catch(() => []);
            d.statuses = (s || []).map(toStatus);
          }),
        );
      }
      return out;
    },
    async deploymentStatuses(d) {
      const s = await req<any[]>('GET', `${base}/deployments/${d.id}/statuses?per_page=100`);
      return (s || []).map(toStatus);
    },
    async deleteDeployment(d) {
      // Only inactive deployments can be deleted: mark it inactive first.
      if (d.statuses[0]?.state !== 'inactive') {
        await req('POST', `${base}/deployments/${d.id}/statuses`, { state: 'inactive', description: 'Removed in GitJar' });
      }
      await req('DELETE', `${base}/deployments/${d.id}`);
    },
  };
}

function toStatus(s: any): DeploymentStatus {
  return {
    state: s.state,
    description: s.description || undefined,
    envUrl: s.environment_url || undefined,
    logUrl: s.log_url || s.target_url || undefined,
    creator: s.creator?.login,
    date: date(s.created_at),
  };
}

// ------------------------------------------------------------------ Gitea / Forgejo

/**
 * Gitea 1.25+ has runs, jobs and logs in its API, shaped like GitHub's.
 * Older Gitea and Forgejo only list "tasks" (one per job), so there the run
 * view is built from those and logs open on the web. Neither can re-run or
 * cancel through the API.
 */
export function giteaActions(host: string, owner: string, repo: string): ActionsHost {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const web = `https://${host}/${owner}/${repo}`;
  const req = client('gitea', host, owner, (res, msg, auth, write) => {
    if (!auth.token && (res.status === 401 || res.status === 403 || res.status === 404)) {
      return write ? `Running workflows on ${host} needs a token. Add this server on the start screen.` : `${owner}/${repo}'s Actions on ${host} need a token. Add this server on the start screen.`;
    }
    if (res.status === 401) return `${host} rejected the saved token${auth.label ? ` of ${auth.label}` : ''}.`;
    if (res.status === 403) return `${auth.label || 'The token'} isn't allowed to do this on ${host}. It needs the "repository: Read and write" scope${msg ? ` (${msg})` : ''}.`;
    if (res.status === 404) return msg && !/^not found$/i.test(msg) ? msg : `Not found on ${host}. Actions may be turned off for this repository, or the server is too old for this.`;
    return msg || `${host} request failed (${res.status})`;
  });

  /** null until known: does /actions/runs exist (Gitea 1.25+)? */
  let hasRuns: boolean | null = null;
  /** Fallback mode: tasks of each run number. */
  const taskRuns = new Map<number, any[]>();

  const fileOf = (p: string) => p.split('/').pop() || p;

  function runFromTasks(tasks: any[]): WorkflowRun {
    const t = tasks[0];
    const states = tasks.map((x) => stateOf(x.status));
    const state: RunState = states.find((s) => s === 'running') || states.find((s) => s === 'waiting' || s === 'queued') || states.find((s) => s === 'failure') || states.find((s) => s === 'cancelled') || (states.every((s) => s === 'skipped') ? 'skipped' : states.includes('success') ? 'success' : states[0]);
    const runUrl = (t.url || '').replace(/\/jobs\/\d+\/?$/, '');
    return {
      id: t.run_number,
      name: t.workflow_id || 'Workflow',
      title: t.display_title || t.name || '',
      number: t.run_number,
      attempt: 1,
      event: t.event || '',
      state,
      branch: t.head_branch || '',
      sha: t.head_sha || '',
      path: t.workflow_id || '',
      workflowId: t.workflow_id,
      created: Math.min(...tasks.map((x) => date(x.created_at))),
      started: Math.min(...tasks.map((x) => date(x.run_started_at) || date(x.created_at))),
      updated: Math.max(...tasks.map((x) => date(x.updated_at))),
      webUrl: runUrl || `${web}/actions`,
      pulls: [],
    };
  }

  async function taskList(page: number) {
    const r = await req<any>('GET', `${base}/actions/tasks?page=${page}&limit=50`);
    const tasks: any[] = r.workflow_runs || r.tasks || [];
    for (const t of tasks) {
      const l = taskRuns.get(t.run_number) || [];
      if (!l.some((x) => x.id === t.id)) l.push(t);
      taskRuns.set(t.run_number, l);
    }
    return { tasks, total: r.total_count ?? 0 };
  }

  const host_: ActionsHost = {
    kind: 'gitea',
    host,
    owner,
    repo,
    label: host,
    webUrl: web,
    can: { rerun: false, cancel: false, deleteRun: false, toggle: true, logs: true, deployments: false, approve: false, jobs: true },
    async runs(f, page) {
      const match = (r: WorkflowRun) =>
        (!f.workflow || fileOf(r.path) === fileOf(f.workflow.path)) &&
        (!f.branch || r.branch === f.branch) &&
        (!f.status || f.status === 'all' || (f.status === 'running' ? isActive(r.state) : r.state === f.status));
      if (hasRuns !== false) {
        try {
          const q = new URLSearchParams({ page: String(page), limit: '40' });
          if (f.branch) q.set('branch', f.branch);
          const r = await req<any>('GET', `${base}/actions/runs?${q}`);
          hasRuns = true;
          const all = (r.workflow_runs || []).map(toRun) as WorkflowRun[];
          return { runs: all.filter(match), more: page * 40 < (r.total_count ?? 0) };
        } catch (e) {
          if (hasRuns === true) throw e;
          hasRuns = false;
          host_.can.deleteRun = false;
        }
      }
      if (page === 1) taskRuns.clear();
      const { tasks, total } = await taskList(page);
      const numbers = [...new Set(tasks.map((t) => t.run_number))];
      const runs = numbers.map((n) => runFromTasks(taskRuns.get(n)!)).filter(match);
      return { runs, more: page * 50 < total };
    },
    async run(id) {
      if (hasRuns) return toRun(await req<any>('GET', `${base}/actions/runs/${id}`));
      const t = taskRuns.get(id);
      if (!t) throw new Error('That run isn’t in the loaded list anymore.');
      return runFromTasks(t);
    },
    async jobs(run) {
      if (hasRuns) {
        const r = await req<any>('GET', `${base}/actions/runs/${run.id}/jobs?limit=100`);
        return (r.jobs || []).map(toJob);
      }
      return (taskRuns.get(run.number) || []).map((t) => ({
        id: -t.id, // a task, not a job: no logs through the API
        name: t.name,
        state: stateOf(t.status),
        started: date(t.run_started_at),
        completed: isActive(stateOf(t.status)) ? 0 : date(t.updated_at),
        webUrl: t.url || run.webUrl,
        labels: [],
        steps: [],
      }));
    },
    async log(job) {
      if (job.id < 0) throw new Error(`${host} doesn’t offer job logs through its API. Open the job on the web.`);
      return req<string>('GET', `${base}/actions/jobs/${job.id}/logs`, undefined, { text: true });
    },
    async artifacts(run) {
      const r = await req<any>('GET', `${base}/actions/runs/${run.id}/artifacts`).catch(() => null);
      return (r?.artifacts || []).map((a: any) => ({ id: a.id, name: a.name, size: a.size_in_bytes ?? 0, expired: !!a.expired, webUrl: run.webUrl }));
    },
    pending: async () => [],
    review: async () => {
      throw new Error('Not supported here.');
    },
    rerun: async () => {
      throw new Error(`${host} can't re-run through its API. Use the web page.`);
    },
    rerunJob: async () => {
      throw new Error(`${host} can't re-run through its API. Use the web page.`);
    },
    cancel: async () => {
      throw new Error(`${host} can't cancel through its API. Use the web page.`);
    },
    async deleteRun(run) {
      await req('DELETE', `${base}/actions/runs/${run.id}`);
    },
    async workflows() {
      try {
        const r = await req<any>('GET', `${base}/actions/workflows`);
        const list = (r.workflows || r || []) as any[];
        return list.map((w): Workflow => ({ id: fileOf(w.path || w.id), name: w.name || fileOf(w.path), path: w.path, state: w.state || 'active', webUrl: w.html_url || `${web}/actions?workflow=${encodeURIComponent(fileOf(w.path))}` }));
      } catch {
        // Forgejo and older Gitea: read the workflow folders instead.
        host_.can.toggle = false;
        for (const dir of ['.forgejo/workflows', '.gitea/workflows', '.github/workflows']) {
          const files = await req<any[]>('GET', `${base}/contents/${dir}`).catch(() => null);
          const ymls = (files || []).filter((f) => f.type === 'file' && /\.ya?ml$/i.test(f.name));
          if (ymls.length) return ymls.map((f) => ({ id: f.name, name: f.name.replace(/\.ya?ml$/i, ''), path: f.path, state: 'active', webUrl: `${web}/actions?workflow=${encodeURIComponent(f.name)}` }));
        }
        return [];
      }
    },
    async setEnabled(w, on) {
      await req('PUT', `${base}/actions/workflows/${encodeURIComponent(String(w.id))}/${on ? 'enable' : 'disable'}`);
    },
    async dispatchInfo(w, ref) {
      return parseDispatch(await fileText(req, base, w.path, ref));
    },
    async dispatch(w, ref, inputs) {
      await req('POST', `${base}/actions/workflows/${encodeURIComponent(String(w.id))}/dispatches`, { ref, inputs });
    },
    environments: async () => [],
    deployments: async () => [],
    deploymentStatuses: async () => [],
    deleteDeployment: async () => {
      throw new Error('Not supported here.');
    },
  };
  return host_;
}

// ------------------------------------------------------------------ logs

export interface LogLine {
  n: number;
  text: string;
  time?: string;
  kind?: 'group' | 'error' | 'warning' | 'notice' | 'command' | 'debug';
  /** Index of the group header this line sits under. */
  group?: number;
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** Splits a job log into lines, with the timestamps and ##[group] markers taken apart. */
export function parseLog(text: string): LogLine[] {
  const out: LogLine[] = [];
  let group: number | undefined;
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    let line = raw.replace(ANSI, '');
    let time: string | undefined;
    const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) ?/.exec(line);
    if (m) {
      time = m[1];
      line = line.slice(m[0].length);
    }
    const mk = /^##\[(\w+)\]/.exec(line);
    const cmd = mk?.[1]?.toLowerCase();
    if (cmd === 'endgroup') {
      group = undefined;
      continue;
    }
    if (cmd === 'group') {
      out.push({ n: out.length + 1, text: line.slice(mk![0].length), time, kind: 'group' });
      group = out.length - 1;
      continue;
    }
    const kind: LogLine['kind'] = cmd === 'error' ? 'error' : cmd === 'warning' ? 'warning' : cmd === 'notice' ? 'notice' : cmd === 'command' ? 'command' : cmd === 'debug' ? 'debug' : undefined;
    // GitHub's own markers, and the "::error::" commands a script echoes.
    if (mk) line = line.slice(mk[0].length);
    if (!kind && /^::(error|warning|notice)( [^:]*)?::/.test(line)) {
      const k = /^::(\w+)/.exec(line)![1] as LogLine['kind'];
      out.push({ n: out.length + 1, text: line.replace(/^::\w+( [^:]*)?::/, ''), time, kind: k, group });
      continue;
    }
    out.push({ n: out.length + 1, text: line, time, kind, group });
  }
  while (out.length && !out[out.length - 1].text && out[out.length - 1].kind === undefined) out.pop();
  return out;
}

/** "1m 23s" */
export function duration(ms: number): string {
  if (!ms || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
