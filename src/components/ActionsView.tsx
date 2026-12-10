// CI of a repo: workflow runs in the middle, the selected run on the right
// (jobs and steps, re-run / cancel, approvals, artifacts), a job's log over
// the middle like a diff; plus the workflows (turn on / off, run by hand) and,
// on GitHub, deployments with their environments.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  bytes, duration, isActive, parseLog,
  type ActionsHost, type Artifact, type Deployment, type DeploymentStatus, type Environment, type Job, type LogLine, type PendingDeployment, type RunFilter, type RunState, type Workflow, type WorkflowRun,
} from '../lib/actions';
import { fullDate, timeAgo } from '../lib/format';
import { Avatar } from './Avatar';
import { useDialogs } from './Menu';
import { ActionsDispatchDialog } from './ActionsDispatchDialog';
import {
  IconActions, IconBranch, IconCheck, IconChevron, IconClock, IconClose, IconCopy, IconDot, IconExternal, IconMinus, IconPlay, IconPull, IconRefresh, IconRocket, IconSearch, IconStop, IconTrash,
} from './icons';

export type ActionsSection = 'runs' | 'workflows' | 'deployments';
type Toast = (kind: 'ok' | 'err', text: string) => void;

const STATE_WORD: Record<RunState, string> = {
  queued: 'Queued', waiting: 'Waiting', running: 'Running', success: 'Succeeded', failure: 'Failed', cancelled: 'Cancelled', skipped: 'Skipped', neutral: 'Done',
};

export function RunStateIcon({ state, size = 15 }: { state: RunState; size?: number }) {
  const cls = 'run-state ' + state;
  if (state === 'success') return <IconCheck size={size} className={cls} />;
  if (state === 'failure') return <IconClose size={size} className={cls} />;
  if (state === 'running') return <span className={cls + ' spinner'} style={{ width: size - 3, height: size - 3 }} />;
  if (state === 'queued' || state === 'waiting') return <IconClock size={size} className={cls} />;
  if (state === 'cancelled' || state === 'skipped') return <IconMinus size={size} className={cls} />;
  return <IconDot size={size} className={cls} />;
}

/** How long a run or job took, or has been going. */
function took(start: number, end: number, state: RunState, now: number) {
  if (!start) return '';
  if (isActive(state)) return state === 'running' ? duration(now - start) : '';
  return duration(end - start);
}

/** Re-render every second while something is running, for the clocks. */
function useNow(on: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

const EVENT_WORD: Record<string, string> = {
  push: 'push', pull_request: 'pull request', pull_request_target: 'pull request', workflow_dispatch: 'manual', schedule: 'scheduled', release: 'release', merge_group: 'merge queue', workflow_run: 'after workflow', repository_dispatch: 'API', dynamic: 'dynamic',
};

export function ActionsView({
  host, active, query, toast, branches, defaultBranch, section, setSection, dispatchTick, onShowCommit, onShowPull, onRunsChanged,
}: {
  host: ActionsHost;
  active: boolean;
  query: string;
  toast: Toast;
  /** Branch names on the server, for filters and "Run workflow". */
  branches: string[];
  defaultBranch?: string;
  section: ActionsSection;
  setSection: (s: ActionsSection) => void;
  /** Goes up when "Run workflow…" is picked elsewhere (command palette). */
  dispatchTick: number;
  onShowCommit: (sha: string) => boolean;
  onShowPull?: (n: number) => void;
  /** The newest runs changed: for the badge on the Actions switch. */
  onRunsChanged?: (runs: WorkflowRun[]) => void;
}) {
  const [workflows, setWorkflows] = useState<Workflow[] | null>(null);
  const [wfError, setWfError] = useState<string | null>(null);
  const [wfTick, setWfTick] = useState(0);
  const [filter, setFilter] = useState<{ workflow: string; status: NonNullable<RunFilter['status']>; branch: string }>({ workflow: '', status: 'all', branch: '' });
  const [runs, setRuns] = useState<WorkflowRun[] | null>(null);
  const [more, setMore] = useState(false);
  const [page, setPage] = useState(1);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [runsTick, setRunsTick] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const [log, setLog] = useState<{ job: Job; run: WorkflowRun } | null>(null);
  const [dispatch, setDispatch] = useState<{ workflow?: Workflow } | null>(null);
  const [selWorkflow, setSelWorkflow] = useState<Workflow | null>(null);

  // Workflows: needed for names, the filter and "Run workflow".
  useEffect(() => {
    let cancelled = false;
    setWfError(null);
    host
      .workflows()
      .then((w) => !cancelled && setWorkflows(w))
      .catch((e) => {
        if (cancelled) return;
        setWorkflows([]);
        setWfError(e.message || String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [host, wfTick]);

  const wf = workflows?.find((w) => String(w.id) === filter.workflow) ?? null;
  const filterKey = `${filter.workflow}|${filter.status}|${filter.branch}`;

  // Runs: the first page, again whenever the filter changes; later pages on demand.
  const load = useCallback(
    async (p: number, quiet = false) => {
      if (!quiet) setRunsError(null);
      try {
        const r = await host.runs({ workflow: wf, status: filter.status, branch: filter.branch || undefined }, p);
        setRuns((old) => (p === 1 ? r.runs : [...(old ?? []), ...r.runs.filter((x) => !old?.some((y) => y.id === x.id))]));
        setMore(r.more);
        setPage(p);
        if (p === 1 && !filter.workflow && filter.status === 'all' && !filter.branch) onRunsChanged?.(r.runs);
      } catch (e: any) {
        if (!quiet) setRunsError(e.message || String(e));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [host, filterKey, wf],
  );
  useEffect(() => {
    if (filter.workflow && !workflows) return; // wait for the id to mean something
    setRuns(null);
    load(1);
  }, [load, runsTick, filter.workflow, workflows]);

  // Keep the list fresh while something runs, quietly.
  const anyActive = !!runs?.some((r) => isActive(r.state));
  useEffect(() => {
    if (!active || !anyActive || section !== 'runs') return;
    const t = setInterval(() => load(1, true), 8000);
    return () => clearInterval(t);
  }, [active, anyActive, load, section]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!runs || !q) return runs ?? [];
    return runs.filter((r) => `#${r.number} ${r.title} ${r.name} ${r.branch} ${r.event} ${r.actor?.login ?? ''} ${r.sha.slice(0, 7)}`.toLowerCase().includes(q));
  }, [runs, query]);

  // Nothing picked, or the pick isn't in the list anymore (other filter): the first one.
  useEffect(() => {
    if (!runs || !shown.length) return;
    if (selected == null || !runs.some((r) => r.id === selected)) setSelected(shown[0].id);
  }, [selected, shown, runs]);

  // "Run workflow…" from the palette.
  const lastTick = useRef(dispatchTick);
  useEffect(() => {
    if (dispatchTick === lastTick.current) return;
    lastTick.current = dispatchTick;
    setDispatch({});
  }, [dispatchTick]);

  // Esc closes the log.
  useEffect(() => {
    if (!log || !active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target as HTMLElement)?.closest?.('input, textarea, select')) setLog(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [log, active]);

  const showWorkflowRuns = (w: Workflow) => {
    setFilter((f) => ({ ...f, workflow: String(w.id) }));
    setSelected(null);
    setSection('runs');
  };

  const afterDispatch = (w: Workflow) => {
    setDispatch(null);
    setFilter({ workflow: String(w.id), status: 'all', branch: '' });
    setSelected(null);
    setSection('runs');
    // The new run shows up after a moment.
    setTimeout(() => setRunsTick((t) => t + 1), 2500);
    setTimeout(() => setRunsTick((t) => t + 1), 7000);
  };

  const where = (
    <span className="muted small pr-where" title={`${host.owner}/${host.repo} on ${host.label}${host.remote ? ` (remote ${host.remote})` : ''}`}>
      {host.owner}/{host.repo} · {host.label}
    </span>
  );

  const sectionSeg = (
    <div className="seg small">
      <button className={section === 'runs' ? 'on' : ''} onClick={() => setSection('runs')}>Runs</button>
      <button className={section === 'workflows' ? 'on' : ''} onClick={() => setSection('workflows')}>
        Workflows{workflows && <span className="seg-count">{workflows.length}</span>}
      </button>
      {host.can.deployments && <button className={section === 'deployments' ? 'on' : ''} onClick={() => setSection('deployments')}>Deployments</button>}
    </div>
  );

  const runButton = (
    <button className="btn small primary" onClick={() => setDispatch({ workflow: section === 'workflows' ? selWorkflow ?? undefined : wf ?? undefined })} title={host.kind === 'gitlab' ? 'Start a new pipeline on a branch' : 'Start a workflow that has a workflow_dispatch trigger'}>
      <IconPlay size={13} /> {host.kind === 'gitlab' ? 'Run pipeline' : 'Run workflow'}
    </button>
  );

  let center: React.ReactNode;
  let aside: React.ReactNode;

  if (section === 'deployments' && host.can.deployments) {
    return (
      <>
        <DeploymentsSection host={host} active={active} query={query} toast={toast} toolbar={<>{sectionSeg}{where}</>} onShowCommit={onShowCommit} />
      </>
    );
  }

  if (section === 'workflows') {
    const list = (workflows ?? []).filter((w) => !query.trim() || `${w.name} ${w.path}`.toLowerCase().includes(query.trim().toLowerCase()));
    center = (
      <main className="center">
        <div className="pr-toolbar">
          {sectionSeg}
          {where}
          <button className="icon-btn" title="Reload workflows" onClick={() => setWfTick((t) => t + 1)}><IconRefresh size={15} /></button>
          {runButton}
        </div>
        {!workflows ? (
          <div className="center-msg"><div className="loader" /><span className="muted">Loading workflows…</span></div>
        ) : wfError && !workflows.length ? (
          <div className="center-msg"><div className="error-box big">{wfError}</div><button className="btn" onClick={() => setWfTick((t) => t + 1)}>Try again</button></div>
        ) : !list.length ? (
          <div className="center-msg muted"><IconActions size={28} /><span>{query ? 'No workflows match the search.' : 'No workflows in this repository.'}</span></div>
        ) : (
          <div className="pr-list">
            {list.map((w) => (
              <button key={String(w.id)} className={'pr-row wf-row' + (selWorkflow?.id === w.id ? ' selected' : '')} onClick={() => setSelWorkflow(w)} onDoubleClick={() => showWorkflowRuns(w)}>
                <IconActions size={15} className={'wf-icon' + (w.state === 'active' ? '' : ' off')} />
                <span className="pr-row-main">
                  <span className="pr-row-title">
                    <span className="pr-title-text" title={w.name}>{w.name}</span>
                    {w.state !== 'active' && <span className="run-chip neutral">{w.state === 'disabled_inactivity' ? 'Disabled (inactive)' : w.state.startsWith('disabled') ? 'Disabled' : w.state}</span>}
                  </span>
                  <span className="pr-row-meta mono-meta">{w.path}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </main>
    );
    aside = selWorkflow ? (
      <WorkflowPanel key={String(selWorkflow.id)} host={host} workflow={selWorkflow} toast={toast}
        onChanged={(w) => {
          setSelWorkflow(w);
          setWorkflows((l) => l?.map((x) => (x.id === w.id ? w : x)) ?? l);
        }}
        onRun={() => setDispatch({ workflow: selWorkflow })}
        onShowRuns={() => showWorkflowRuns(selWorkflow)}
        onOpenRun={(r) => {
          setFilter((f) => ({ ...f, workflow: String(selWorkflow.id) }));
          setSelected(r.id);
          setSection('runs');
        }}
      />
    ) : (
      <aside className="detail empty-detail"><p>Select a workflow.</p></aside>
    );
  } else {
    center = (
      <main className="center">
        <div className="pr-toolbar">
          {sectionSeg}
          <select className="pr-select run-filter" value={filter.workflow} onChange={(e) => (setFilter((f) => ({ ...f, workflow: e.target.value })), setSelected(null))} title="Workflow">
            <option value="">All workflows</option>
            {(workflows ?? []).map((w) => <option key={String(w.id)} value={String(w.id)}>{w.name}</option>)}
          </select>
          <select className="pr-select run-filter" value={filter.status} onChange={(e) => (setFilter((f) => ({ ...f, status: e.target.value as any })), setSelected(null))} title="Status">
            <option value="all">Any status</option>
            <option value="running">Running or queued</option>
            <option value="failure">Failed</option>
            <option value="success">Succeeded</option>
          </select>
          <select className="pr-select run-filter" value={filter.branch} onChange={(e) => (setFilter((f) => ({ ...f, branch: e.target.value })), setSelected(null))} title="Branch">
            <option value="">All branches</option>
            {branches.map((b) => <option key={b} value={b}>{b}</option>)}
          </select>
          {where}
          <button className="icon-btn" title="Reload runs" onClick={() => setRunsTick((t) => t + 1)}><IconRefresh size={15} /></button>
          {runButton}
        </div>
        {runsError && !runs ? (
          <div className="center-msg">
            <div className="error-box big">{runsError}</div>
            <button className="btn" onClick={() => setRunsTick((t) => t + 1)}>Try again</button>
          </div>
        ) : !runs ? (
          <div className="center-msg"><div className="loader" /><span className="muted">Loading runs…</span></div>
        ) : !shown.length ? (
          <div className="center-msg muted">
            <IconActions size={28} />
            <span>{query ? 'No runs match the search.' : filter.workflow || filter.branch || filter.status !== 'all' ? 'No runs match these filters.' : host.kind === 'gitlab' ? 'No pipelines yet.' : 'No workflow runs yet.'}</span>
            {!query && workflows && workflows.length > 0 && <button className="btn" onClick={() => setDispatch({ workflow: wf ?? undefined })}><IconPlay size={13} /> {host.kind === 'gitlab' ? 'Run pipeline' : 'Run workflow'}</button>}
          </div>
        ) : (
          <div className="pr-list">
            {shown.map((r) => <RunRow key={r.id} run={r} selected={r.id === selected} onClick={() => setSelected(r.id)} />)}
            {more && !query && (
              <div className="run-more"><button className="btn small" onClick={() => load(page + 1)}>Show older runs</button></div>
            )}
          </div>
        )}
        {log && <LogView host={host} job={log.job} run={log.run} active={active} onClose={() => setLog(null)} toast={toast} />}
      </main>
    );
    const run = runs?.find((r) => r.id === selected) ?? null;
    aside = selected == null ? (
      <aside className="detail empty-detail"><p>Select a run.</p></aside>
    ) : (
      <RunPanel
        key={selected}
        host={host}
        id={selected}
        listed={run}
        active={active}
        toast={toast}
        openLog={log?.job.id}
        onOpenLog={(job, r) => setLog({ job, run: r })}
        onShowCommit={onShowCommit}
        onShowPull={onShowPull}
        onUpdated={(r) => setRuns((l) => l?.map((x) => (x.id === r.id ? r : x)) ?? l)}
        onChanged={() => setTimeout(() => load(1, true), 1500)}
        onDeleted={(r) => {
          setRuns((l) => l?.filter((x) => x.id !== r.id) ?? l);
          setSelected(null);
          setLog(null);
        }}
      />
    );
  }

  return (
    <>
      {center}
      {aside}
      {dispatch && workflows && (
        <ActionsDispatchDialog
          host={host}
          workflows={workflows}
          initial={dispatch.workflow}
          branches={branches}
          defaultBranch={defaultBranch}
          onCancel={() => setDispatch(null)}
          onDone={(w, ref) => {
            toast('ok', `Started ${w.name} on ${ref}`);
            afterDispatch(w);
          }}
        />
      )}
    </>
  );
}

function RunRow({ run, selected, onClick }: { run: WorkflowRun; selected: boolean; onClick: () => void }) {
  const now = useNow(run.state === 'running');
  return (
    <button className={'pr-row run-row' + (selected ? ' selected' : '')} onClick={onClick}>
      <RunStateIcon state={run.state} />
      <span className="pr-row-main">
        <span className="pr-row-title">
          <span className="pr-title-text" title={run.title || run.name}>{run.title || run.name}</span>
        </span>
        <span className="pr-row-meta">
          <span className="run-wf" title={run.name}>{run.name}</span>
          <span>#{run.number}{run.attempt > 1 ? ` · attempt ${run.attempt}` : ''}</span>
          {run.branch && <span className="pr-branch" title={run.branch}>{run.branch}</span>}
          <span>{EVENT_WORD[run.event] ?? run.event}</span>
          {run.actor && <span className="pr-row-who" title={run.actor.login}><Avatar name={run.actor.login} url={run.actor.avatarUrl} size={14} /> <span className="pr-row-who-name">{run.actor.login}</span></span>}
        </span>
      </span>
      <span className="run-when">
        <span title={fullDate(run.created)}>{timeAgo(run.created)}</span>
        <span className="muted">{took(run.started, run.updated, run.state, now) || STATE_WORD[run.state]}</span>
      </span>
    </button>
  );
}

// ------------------------------------------------------------------ the selected run

function RunPanel({
  host, id, listed, active, toast, openLog, onOpenLog, onShowCommit, onShowPull, onUpdated, onChanged, onDeleted,
}: {
  host: ActionsHost;
  id: number;
  listed: WorkflowRun | null;
  active: boolean;
  toast: Toast;
  openLog?: number;
  onOpenLog: (job: Job, run: WorkflowRun) => void;
  onShowCommit: (sha: string) => boolean;
  onShowPull?: (n: number) => void;
  onUpdated: (r: WorkflowRun) => void;
  onChanged: () => void;
  onDeleted: (r: WorkflowRun) => void;
}) {
  const [run, setRun] = useState<WorkflowRun | null>(listed);
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [artifacts, setArtifacts] = useState<Artifact[] | null>(null);
  const [pending, setPending] = useState<PendingDeployment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const { confirm, prompt } = useDialogs();
  const now = useNow(!!run && run.state === 'running');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await host.run(id);
        if (cancelled) return;
        setRun(r);
        onUpdated(r);
        const [j, a, p] = await Promise.all([
          host.can.jobs ? host.jobs(r) : Promise.resolve([] as Job[]),
          isActive(r.state) ? Promise.resolve(null) : host.artifacts(r).catch(() => []),
          host.pending(r).catch(() => []),
        ]);
        if (cancelled) return;
        setJobs(j);
        if (a) setArtifacts(a);
        setPending(p);
        setError(null);
        // Failed jobs open by themselves, to show which step broke.
        setOpen((o) => (o.size ? o : new Set(j.filter((x) => x.state === 'failure').map((x) => x.id))));
      } catch (e: any) {
        if (!cancelled) setError(e.message || String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, id, tick]);

  // Follow a run while it goes.
  const going = !!run && isActive(run.state);
  useEffect(() => {
    if (!going || !active) return;
    const t = setInterval(() => setTick((x) => x + 1), 5000);
    return () => clearInterval(t);
  }, [going, active]);

  if (!run) {
    return error ? (
      <aside className="detail"><div className="error-box">{error}</div></aside>
    ) : (
      <aside className="detail"><div className="skeleton" style={{ width: '70%' }} /><div className="skeleton" style={{ width: '45%' }} /><div className="skeleton tall" /></aside>
    );
  }
  const r = run;

  async function act(what: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(what);
    try {
      await fn();
      toast('ok', ok);
      setTimeout(() => setTick((x) => x + 1), 1200);
      onChanged();
    } catch (e: any) {
      toast('err', e.message || String(e));
    } finally {
      setBusy(null);
    }
  }

  async function del() {
    const ok = await confirm({ title: `Delete run #${r.number}?`, body: <>Its logs and artifacts are deleted from {host.label} too. This can’t be undone.</>, confirm: 'Delete run', danger: true });
    if (!ok) return;
    setBusy('delete');
    try {
      await host.deleteRun(r);
      toast('ok', `Deleted run #${r.number}`);
      onDeleted(r);
    } catch (e: any) {
      toast('err', e.message || String(e));
    } finally {
      setBusy(null);
    }
  }

  async function review(p: PendingDeployment, approve: boolean) {
    const res = await prompt({
      title: `${approve ? 'Approve' : 'Reject'} deployment to ${p.env}?`,
      body: approve ? <>The jobs waiting for <b>{p.env}</b> start right away.</> : <>The jobs waiting for <b>{p.env}</b> fail and the run stops.</>,
      label: 'Comment',
      placeholder: 'Optional',
      optional: true,
      confirm: approve ? 'Approve and deploy' : 'Reject',
      danger: !approve,
    });
    if (!res) return;
    act('review', () => host.review(r, [p.envId], approve, res.value.trim()), approve ? `Approved ${p.env}` : `Rejected ${p.env}`);
  }

  const failed = jobs?.some((j) => j.state === 'failure' || j.state === 'cancelled');
  const toggle = (j: Job) => setOpen((o) => {
    const n = new Set(o);
    if (n.has(j.id)) n.delete(j.id);
    else n.add(j.id);
    return n;
  });

  return (
    <aside className="detail pr-detail run-detail">
      <div className="detail-top">
        <span className={'run-chip ' + r.state}><RunStateIcon state={r.state} size={13} /> {STATE_WORD[r.state]}</span>
        <span className="row-gap">
          <span className="muted mono small">#{r.number}{r.attempt > 1 ? ` · attempt ${r.attempt}` : ''}</span>
          {r.webUrl && <a className="icon-btn" href={r.webUrl} target="_blank" rel="noreferrer" title={`Open on ${host.label}`}><IconExternal /></a>}
        </span>
      </div>
      <h2 className="detail-subject">{r.title || r.name}</h2>
      <div className="pr-meta small">
        <IconActions size={14} className="muted" />
        <span className="who-inline">{r.name}</span>
        {r.path && <span className="muted mono run-path" title={r.path}>{r.path.split('/').pop()}</span>}
      </div>
      <div className="pr-meta small run-facts">
        {r.branch && <span className="pr-branch" title={r.branch}><IconBranch size={11} /> <span className="pr-branch-text">{r.branch}</span></span>}
        {r.sha && (
          <button className="link-btn mono" title={`${r.sha}\nShow it in the history`} onClick={() => {
            if (!onShowCommit(r.sha)) window.open(`${host.webUrl}/commit/${r.sha}`, '_blank');
          }}>{r.sha.slice(0, 7)}</button>
        )}
        <span className="muted">{EVENT_WORD[r.event] ?? r.event}</span>
        {r.pulls.map((n) => (
          <button key={n} className="link-btn" title={`Pull request #${n}`} onClick={() => onShowPull?.(n)}><IconPull size={11} /> #{n}</button>
        ))}
      </div>
      <div className="pr-meta muted small">
        {r.actor && <Avatar name={r.actor.login} url={r.actor.avatarUrl} size={16} />}
        <span>
          {r.actor && <><b className="who-inline">{r.actor.login}</b> · </>}
          <span title={fullDate(r.created)}>{timeAgo(r.created)}</span>
          {took(r.started, r.updated, r.state, now) && <> · {isActive(r.state) ? 'running for ' : 'took '}{took(r.started, r.updated, r.state, now)}</>}
        </span>
      </div>

      <div className="pr-actions-row run-actions">
        {going && host.can.cancel && (
          <button className="btn small danger-ghost" disabled={!!busy} onClick={() => act('cancel', () => host.cancel(r), `Cancelling run #${r.number}`)}>
            {busy === 'cancel' ? <span className="loader tiny" /> : <IconStop size={12} />} Cancel
          </button>
        )}
        {!going && host.can.rerun && (
          <>
            <button className="btn small" disabled={!!busy} onClick={() => act('rerun', () => host.rerun(r, false), `Re-running #${r.number}`)}>
              {busy === 'rerun' ? <span className="loader tiny" /> : <IconRefresh size={13} />} Re-run all
            </button>
            {failed && (
              <button className="btn small" disabled={!!busy} onClick={() => act('rerun', () => host.rerun(r, true), `Re-running the failed jobs of #${r.number}`)}>
                <IconRefresh size={13} /> Re-run failed
              </button>
            )}
          </>
        )}
        {!host.can.rerun && r.webUrl && (
          <a className="btn small" href={r.webUrl} target="_blank" rel="noreferrer" title={`${host.label} can’t re-run or cancel through its API`}>
            <IconExternal size={12} /> Re-run or cancel on {host.label}
          </a>
        )}
        {!going && host.can.deleteRun && (
          <button className="icon-btn run-del" disabled={!!busy} onClick={del} title="Delete this run"><IconTrash size={14} /></button>
        )}
      </div>

      {pending.length > 0 && (
        <div className="pr-merge-box run-review">
          {pending.map((p) => (
            <div key={p.envId} className="run-review-row">
              <div className="small">
                <IconRocket size={13} /> Waiting for approval to deploy to <b>{p.env}</b>
                {p.reviewers.length > 0 && <div className="muted">Reviewers: {p.reviewers.join(', ')}</div>}
              </div>
              {p.canApprove ? (
                <div className="pr-merge-row">
                  <button className="btn small danger-ghost" disabled={!!busy} onClick={() => review(p, false)}>Reject</button>
                  <button className="btn small primary" disabled={!!busy} onClick={() => review(p, true)}><IconCheck size={13} /> Approve</button>
                </div>
              ) : (
                <div className="muted small">You aren’t one of its reviewers.</div>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="files-head">
        <span>Jobs</span>
        <span className="muted">{jobs?.length ?? ''}</span>
      </div>
      {error && <div className="error-box">{error}</div>}
      {!jobs ? (
        <div className="skeleton tall" />
      ) : !jobs.length ? (
        <div className="muted small">{host.can.jobs ? 'No jobs yet.' : `Jobs are on ${host.label}.`}</div>
      ) : (
        <ul className="run-jobs">
          {jobs.map((j) => (
            <li key={j.id}>
              <div className={'run-job' + (openLog === j.id ? ' current' : '')}>
                <button className="run-job-toggle" onClick={() => toggle(j)} disabled={!j.steps.length} title={j.steps.length ? 'Show the steps' : undefined}>
                  <IconChevron size={12} className={'chev' + (open.has(j.id) ? ' open' : '')} style={{ visibility: j.steps.length ? 'visible' : 'hidden' }} />
                  <RunStateIcon state={j.state} size={14} />
                  <span className="run-job-name">{j.name}</span>
                  <span className="muted small run-job-time">{took(j.started, j.completed, j.state, now)}</span>
                </button>
                <span className="run-job-actions">
                  {host.can.logs && j.id > 0 && j.state !== 'skipped' && (
                    <button className="btn small ghost" onClick={() => onOpenLog(j, r)} title={isActive(j.state) ? 'The log is complete once the job finishes' : 'Show the log'}>Log</button>
                  )}
                  {!host.can.logs || j.id < 0 ? (
                    j.webUrl && <a className="icon-btn" href={j.webUrl} target="_blank" rel="noreferrer" title={`Open on ${host.label}`}><IconExternal size={13} /></a>
                  ) : null}
                  {host.can.rerun && !going && (
                    <button className="icon-btn" disabled={!!busy} title="Re-run this job" onClick={() => act('rerun', () => host.rerunJob(j), `Re-running ${j.name}`)}><IconRefresh size={13} /></button>
                  )}
                </span>
              </div>
              {open.has(j.id) && j.steps.length > 0 && (
                <ul className="run-steps">
                  {j.steps.map((s) => (
                    <li key={s.number} className={'run-step ' + s.state}>
                      <RunStateIcon state={s.state} size={12} />
                      <span className="run-step-name" title={s.name}>{s.name}</span>
                      <span className="muted small">{took(s.started, s.completed, s.state, now)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}

      {artifacts && artifacts.length > 0 && (
        <>
          <div className="files-head">
            <span>Artifacts</span>
            <span className="muted">{artifacts.length}</span>
          </div>
          <ul className="run-artifacts">
            {artifacts.map((a) => (
              <li key={a.id}>
                <span className={'run-artifact-name' + (a.expired ? ' expired' : '')}>{a.name}</span>
                <span className="muted small">{a.expired ? 'expired' : bytes(a.size)}</span>
                {!a.expired && a.webUrl && <a className="icon-btn" href={a.webUrl} target="_blank" rel="noreferrer" title={`Download from ${host.label}`}><IconExternal size={13} /></a>}
              </li>
            ))}
          </ul>
        </>
      )}
    </aside>
  );
}

// ------------------------------------------------------------------ a job's log

const MAX_LINES = 20000;

function LogView({ host, job, run, active, onClose, toast }: { host: ActionsHost; job: Job; run: WorkflowRun; active: boolean; onClose: () => void; toast: Toast }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [times, setTimes] = useState(false);
  const [find, setFind] = useState('');
  const [openGroups, setOpenGroups] = useState<Set<number>>(new Set());
  const [all, setAll] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const findRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    host
      .log(job)
      .then((t) => !cancelled && setText(t))
      .catch((e) => !cancelled && setError(e.message || String(e)));
    return () => {
      cancelled = true;
    };
  }, [host, job, tick]);

  const lines = useMemo(() => (text == null ? [] : parseLog(text)), [text]);
  const firstError = useMemo(() => lines.find((l) => l.kind === 'error'), [lines]);

  // The group with the first error opens by itself, and the view goes there.
  useEffect(() => {
    if (!firstError) return;
    if (firstError.group !== undefined) setOpenGroups(new Set([firstError.group]));
    requestAnimationFrame(() => body.current?.querySelector(`[data-n="${firstError.n}"]`)?.scrollIntoView({ block: 'center' }));
  }, [firstError]);

  // Ctrl+F searches the log.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        findRef.current?.focus();
        findRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);

  const q = find.trim().toLowerCase();
  const visible = useMemo(() => {
    if (q) return lines.filter((l) => l.text.toLowerCase().includes(q));
    return lines.filter((l) => l.kind === 'group' || l.group === undefined || openGroups.has(l.group));
  }, [lines, q, openGroups]);
  const cut = !all && visible.length > MAX_LINES;
  const rows = cut ? visible.slice(visible.length - MAX_LINES) : visible;

  const toggle = (n: number) => setOpenGroups((o) => {
    const s = new Set(o);
    if (s.has(n)) s.delete(n);
    else s.add(n);
    return s;
  });

  return (
    <div className="diff-view log-view">
      <div className="diff-head">
        <RunStateIcon state={job.state} />
        <div className="diff-title" title={`${run.name} #${run.number} · ${job.name}`}>
          <span className="dir">{run.name} #{run.number} · </span>
          <span>{job.name}</span>
        </div>
        <label className="search log-find" title="Ctrl+F">
          <IconSearch size={13} />
          <input ref={findRef} placeholder="Find in log" value={find} onChange={(e) => setFind(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), setFind(''))} />
          {q && <span className="muted small">{visible.length}</span>}
        </label>
        <label className="check small" title="Show when each line was written">
          <input type="checkbox" checked={times} onChange={(e) => setTimes(e.target.checked)} /> Times
        </label>
        <button className="icon-btn" title="Copy the whole log" disabled={!text} onClick={() => {
          navigator.clipboard?.writeText(lines.map((l) => l.text).join('\n'));
          toast('ok', 'Copied the log');
        }}><IconCopy size={14} /></button>
        <button className="icon-btn" title="Reload the log" onClick={() => (setText(null), setTick((t) => t + 1))}><IconRefresh size={14} /></button>
        {job.webUrl && <a className="icon-btn" href={job.webUrl} target="_blank" rel="noreferrer" title={`Open on ${host.label}`}><IconExternal size={14} /></a>}
        <button className="icon-btn" title="Close (Esc)" onClick={onClose}><IconClose /></button>
      </div>
      {error ? (
        <div className="center-msg">
          <div className="error-box big">{error}</div>
          <div className="row-gap">
            <button className="btn" onClick={() => setTick((t) => t + 1)}>Try again</button>
            {job.webUrl && <a className="btn" href={job.webUrl} target="_blank" rel="noreferrer"><IconExternal size={13} /> Open on {host.label}</a>}
          </div>
        </div>
      ) : text == null ? (
        <div className="center-msg"><div className="loader" /><span className="muted">Loading the log…</span></div>
      ) : (
        <div className="log-body" ref={body}>
          {cut && (
            <div className="log-cut">
              Showing the last {MAX_LINES.toLocaleString('en')} of {visible.length.toLocaleString('en')} lines.{' '}
              <button className="link-btn" onClick={() => setAll(true)}>Show all</button>
            </div>
          )}
          {!rows.length && <div className="muted small log-cut">{q ? 'No lines match.' : 'The log is empty.'}</div>}
          {rows.map((l) => <LogRow key={l.n} line={l} times={times} open={l.kind === 'group' && openGroups.has(l.n - 1)} onToggle={() => toggle(l.n - 1)} hl={q} />)}
          {isActive(job.state) && <div className="log-cut muted">The job is still running. Reload once it finishes for the rest.</div>}
        </div>
      )}
    </div>
  );
}

function LogRow({ line: l, times, open, onToggle, hl }: { line: LogLine; times: boolean; open: boolean; onToggle: () => void; hl: string }) {
  let text: React.ReactNode = l.text || ' ';
  if (hl && l.text) {
    const i = l.text.toLowerCase().indexOf(hl);
    if (i >= 0) text = <>{l.text.slice(0, i)}<mark>{l.text.slice(i, i + hl.length)}</mark>{l.text.slice(i + hl.length)}</>;
  }
  return (
    <div className={'log-line' + (l.kind ? ' ' + l.kind : '') + (l.group !== undefined ? ' in-group' : '')} data-n={l.n} onClick={l.kind === 'group' ? onToggle : undefined}>
      <span className="log-n">{l.n}</span>
      {times && <span className="log-time">{l.time ? l.time.slice(11, 19) : ''}</span>}
      {l.kind === 'group' && <IconChevron size={11} className={'chev' + (open ? ' open' : '')} />}
      <span className="log-text">{text}</span>
    </div>
  );
}

// ------------------------------------------------------------------ a workflow

function WorkflowPanel({ host, workflow: w, toast, onChanged, onRun, onShowRuns, onOpenRun }: {
  host: ActionsHost;
  workflow: Workflow;
  toast: Toast;
  onChanged: (w: Workflow) => void;
  onRun: () => void;
  onShowRuns: () => void;
  onOpenRun: (r: WorkflowRun) => void;
}) {
  const [runs, setRuns] = useState<WorkflowRun[] | null>(null);
  const [busy, setBusy] = useState(false);
  const on = w.state === 'active';

  useEffect(() => {
    let cancelled = false;
    host.runs({ workflow: w }, 1).then((r) => !cancelled && setRuns(r.runs.slice(0, 10))).catch(() => !cancelled && setRuns([]));
    return () => {
      cancelled = true;
    };
  }, [host, w]);

  async function toggle() {
    setBusy(true);
    try {
      await host.setEnabled(w, !on);
      onChanged({ ...w, state: on ? 'disabled_manually' : 'active' });
      toast('ok', `${on ? 'Turned off' : 'Turned on'} ${w.name}`);
    } catch (e: any) {
      toast('err', e.message || String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="detail pr-detail">
      <div className="detail-top">
        <span className={'run-chip ' + (on ? 'success' : 'neutral')}>{on ? 'Active' : 'Turned off'}</span>
        {w.webUrl && <a className="icon-btn" href={w.webUrl} target="_blank" rel="noreferrer" title={`Open on ${host.label}`}><IconExternal /></a>}
      </div>
      <h2 className="detail-subject">{w.name}</h2>
      <div className="pr-meta muted small mono">{w.path}</div>
      <div className="pr-actions-row">
        <button className="btn small primary" disabled={!on} onClick={onRun} title={on ? (host.kind === 'gitlab' ? 'Start a new pipeline' : 'Start it by hand (needs a workflow_dispatch trigger)') : 'Turn it on first'}><IconPlay size={12} /> {host.kind === 'gitlab' ? 'Run pipeline' : 'Run workflow'}</button>
        {host.can.toggle && (
          <button className="btn small" disabled={busy} onClick={toggle} title={on ? 'Stop it from running on any trigger until turned on again' : 'Let it run again'}>
            {busy ? <span className="loader tiny" /> : null} {on ? 'Turn off' : 'Turn on'}
          </button>
        )}
      </div>
      <div className="files-head">
        <span>Recent runs</span>
        <button className="link-btn small" onClick={onShowRuns}>Show all</button>
      </div>
      {!runs ? <div className="skeleton tall" /> : !runs.length ? <div className="muted small">No runs yet.</div> : (
        <ul className="pr-commits">
          {runs.map((r) => (
            <li key={r.id}>
              <button className="pr-commit" onClick={() => onOpenRun(r)} title={`#${r.number} · ${STATE_WORD[r.state]}`}>
                <RunStateIcon state={r.state} size={13} />
                <span className="pr-commit-subject">{r.title || r.name}</span>
                <span className="muted small">{timeAgo(r.created)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

// ------------------------------------------------------------------ deployments (GitHub)

const DEPLOY_STATE: Record<DeploymentStatus['state'], { word: string; run: RunState }> = {
  success: { word: 'Active', run: 'success' },
  failure: { word: 'Failed', run: 'failure' },
  error: { word: 'Error', run: 'failure' },
  inactive: { word: 'Inactive', run: 'skipped' },
  in_progress: { word: 'Deploying', run: 'running' },
  queued: { word: 'Queued', run: 'queued' },
  pending: { word: 'Pending', run: 'queued' },
};
const deployState = (d: Deployment) => (d.statuses[0] ? DEPLOY_STATE[d.statuses[0].state] ?? { word: d.statuses[0].state, run: 'neutral' as RunState } : { word: 'No status', run: 'neutral' as RunState });

function DeploymentsSection({ host, active, query, toast, toolbar, onShowCommit }: {
  host: ActionsHost;
  active: boolean;
  query: string;
  toast: Toast;
  toolbar: React.ReactNode;
  onShowCommit: (sha: string) => boolean;
}) {
  const [envs, setEnvs] = useState<Environment[] | null>(null);
  const [env, setEnv] = useState('');
  const [list, setList] = useState<Deployment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [sel, setSel] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    host.environments().then((e) => !cancelled && setEnvs(e)).catch(() => !cancelled && setEnvs([]));
    return () => {
      cancelled = true;
    };
  }, [host, tick]);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setList(null);
    host
      .deployments(env || undefined)
      .then((l) => !cancelled && setList(l))
      .catch((e) => !cancelled && setError(e.message || String(e)));
    return () => {
      cancelled = true;
    };
  }, [host, env, tick]);

  const deploying = !!list?.some((d) => isActive(deployState(d).run));
  useEffect(() => {
    if (!deploying || !active) return;
    const t = setInterval(() => setTick((x) => x + 1), 10000);
    return () => clearInterval(t);
  }, [deploying, active]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!list || !q) return list ?? [];
    return list.filter((d) => `${d.env} ${d.ref} ${d.sha.slice(0, 7)} ${d.creator?.login ?? ''} ${d.description ?? ''}`.toLowerCase().includes(q));
  }, [list, query]);

  useEffect(() => {
    if (sel == null && shown.length) setSel(shown[0].id);
  }, [sel, shown]);

  // The newest deployment per environment is the one that's live.
  const latest = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of list ?? []) if (!m.has(d.env)) m.set(d.env, d.id);
    return new Set(m.values());
  }, [list]);

  const d = list?.find((x) => x.id === sel) ?? null;
  const envInfo = envs?.find((e) => e.name === d?.env);

  return (
    <>
      <main className="center">
        <div className="pr-toolbar">
          {toolbar}
          <button className="icon-btn" title="Reload deployments" onClick={() => setTick((t) => t + 1)}><IconRefresh size={15} /></button>
        </div>
        {envs && envs.length > 0 && (
          <div className="env-bar">
            <button className={'env-chip' + (!env ? ' on' : '')} onClick={() => (setEnv(''), setSel(null))}>All environments</button>
            {envs.map((e) => (
              <button key={e.id} className={'env-chip' + (env === e.name ? ' on' : '')} onClick={() => (setEnv(e.name), setSel(null))} title={e.rules.length ? `Protection: ${e.rules.join(', ')}` : 'No protection rules'}>
                <span>{e.name}</span>{e.rules.length > 0 && <IconCheck size={11} className="env-protected" />}
              </button>
            ))}
          </div>
        )}
        {error && !list ? (
          <div className="center-msg"><div className="error-box big">{error}</div><button className="btn" onClick={() => setTick((t) => t + 1)}>Try again</button></div>
        ) : !list ? (
          <div className="center-msg"><div className="loader" /><span className="muted">Loading deployments…</span></div>
        ) : !shown.length ? (
          <div className="center-msg muted"><IconRocket size={28} /><span>{query ? 'No deployments match the search.' : env ? `Nothing deployed to ${env} yet.` : 'No deployments yet. They appear when a workflow or tool deploys to an environment.'}</span></div>
        ) : (
          <div className="pr-list">
            {shown.map((x) => {
              const st = deployState(x);
              return (
                <button key={x.id} className={'pr-row run-row' + (x.id === sel ? ' selected' : '')} onClick={() => setSel(x.id)}>
                  <RunStateIcon state={st.run} />
                  <span className="pr-row-main">
                    <span className="pr-row-title">
                      <span className="env-name">{x.env}</span>
                      {latest.has(x.id) && st.run === 'success' && <span className="run-chip success small">Live</span>}
                      {x.production && <span className="run-chip neutral small">Production</span>}
                      <span className="pr-title-text muted">{x.description || ''}</span>
                    </span>
                    <span className="pr-row-meta">
                      <span className="pr-branch" title={x.ref}>{x.ref}</span>
                      <span className="mono">{x.sha.slice(0, 7)}</span>
                      {x.creator && <span className="pr-row-who" title={x.creator.login}><Avatar name={x.creator.login} url={x.creator.avatarUrl} size={14} /> <span className="pr-row-who-name">{x.creator.login}</span></span>}
                    </span>
                  </span>
                  <span className="run-when">
                    <span title={fullDate(x.created)}>{timeAgo(x.created)}</span>
                    <span className="muted">{st.word}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </main>
      {d ? (
        <DeploymentPanel key={d.id} host={host} d={d} env={envInfo} toast={toast} onShowCommit={onShowCommit}
          onDeleted={() => {
            setList((l) => l?.filter((x) => x.id !== d.id) ?? l);
            setSel(null);
          }} />
      ) : (
        <aside className="detail empty-detail"><p>Select a deployment.</p></aside>
      )}
    </>
  );
}

function DeploymentPanel({ host, d, env, toast, onShowCommit, onDeleted }: {
  host: ActionsHost;
  d: Deployment;
  env?: Environment;
  toast: Toast;
  onShowCommit: (sha: string) => boolean;
  onDeleted: () => void;
}) {
  const [statuses, setStatuses] = useState<DeploymentStatus[] | null>(null);
  const [busy, setBusy] = useState(false);
  const { confirm } = useDialogs();
  useEffect(() => {
    let cancelled = false;
    host.deploymentStatuses(d).then((s) => !cancelled && setStatuses(s)).catch(() => !cancelled && setStatuses(d.statuses));
    return () => {
      cancelled = true;
    };
  }, [host, d]);

  const st = deployState(d);
  const site = (statuses ?? d.statuses).find((s) => s.envUrl)?.envUrl;

  async function del() {
    const ok = await confirm({
      title: `Delete this deployment to ${d.env}?`,
      body: <>It’s marked inactive, then removed from {host.label}’s list. Nothing that’s running on {d.env} is touched.</>,
      confirm: 'Delete deployment',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await host.deleteDeployment(d);
      toast('ok', `Deleted the deployment to ${d.env}`);
      onDeleted();
    } catch (e: any) {
      toast('err', e.message || String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="detail pr-detail">
      <div className="detail-top">
        <span className={'run-chip ' + st.run}><RunStateIcon state={st.run} size={13} /> {st.word}</span>
        {env?.webUrl && <a className="icon-btn" href={env.webUrl} target="_blank" rel="noreferrer" title={`Open on ${host.label}`}><IconExternal /></a>}
      </div>
      <h2 className="detail-subject"><IconRocket size={16} /> {d.env}</h2>
      <div className="pr-meta small run-facts">
        <span className="pr-branch" title={d.ref}><IconBranch size={11} /> <span className="pr-branch-text">{d.ref}</span></span>
        <button className="link-btn mono" title={`${d.sha}\nShow it in the history`} onClick={() => {
          if (!onShowCommit(d.sha)) window.open(`${host.webUrl}/commit/${d.sha}`, '_blank');
        }}>{d.sha.slice(0, 7)}</button>
        {d.task !== 'deploy' && <span className="muted">{d.task}</span>}
      </div>
      <div className="pr-meta muted small">
        {d.creator && <Avatar name={d.creator.login} url={d.creator.avatarUrl} size={16} />}
        <span>{d.creator && <><b className="who-inline">{d.creator.login}</b> · </>}<span title={fullDate(d.created)}>{timeAgo(d.created)}</span></span>
      </div>
      {d.description && <pre className="detail-body pr-body">{d.description}</pre>}
      <div className="pr-actions-row">
        {site && <a className="btn small primary" href={site} target="_blank" rel="noreferrer"><IconExternal size={12} /> Open site</a>}
        <button className="icon-btn run-del" disabled={busy} onClick={del} title="Delete this deployment"><IconTrash size={14} /></button>
      </div>
      {env && (
        <div className="muted small env-rules">
          {env.rules.length ? <>Protection: {env.rules.join(', ')}</> : 'No protection rules on this environment.'}
        </div>
      )}
      <div className="files-head"><span>History</span><span className="muted">{statuses?.length ?? ''}</span></div>
      {!statuses ? <div className="skeleton tall" /> : !statuses.length ? <div className="muted small">No status reported.</div> : (
        <ul className="run-steps deploy-history">
          {statuses.map((s, i) => {
            const k = DEPLOY_STATE[s.state] ?? { word: s.state, run: 'neutral' as RunState };
            return (
              <li key={i} className="run-step">
                <RunStateIcon state={k.run} size={12} />
                <span className="run-step-name" title={s.description}>{k.word}{s.description ? ` · ${s.description}` : ''}</span>
                {s.logUrl && <a className="muted" href={s.logUrl} target="_blank" rel="noreferrer" title="Log"><IconExternal size={11} /></a>}
                <span className="muted small" title={fullDate(s.date)}>{timeAgo(s.date)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
