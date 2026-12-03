// Pull requests of a repo: the list in the middle, the selected one on the
// right (overview with checks, merge and conversation; its commits; its files,
// whose diffs open in the middle like a commit's do).
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FileChange, Provider } from '../types';
import type { MergeMethod, PullCheck, PullDetail, PullHost, PullRequest, RepoPullSettings } from '../lib/pulls';
import { fullDate, timeAgo } from '../lib/format';
import { Avatar } from './Avatar';
import { FileList } from './FileList';
import { DiffView } from './DiffView';
import { useDialogs } from './Menu';
import { IconBranch, IconCheck, IconChevron, IconClose, IconComment, IconDot, IconExternal, IconMerge, IconPlus, IconPull, IconRefresh } from './icons';

export type PullFilter = 'open' | 'closed' | 'all';

const METHOD_LABEL: Record<MergeMethod, { label: string; hint: string }> = {
  merge: { label: 'Merge commit', hint: 'All commits are added to the base branch with a merge commit.' },
  squash: { label: 'Squash and merge', hint: 'All commits are combined into one commit on the base branch.' },
  rebase: { label: 'Rebase and merge', hint: 'The commits are replayed onto the base branch, without a merge commit.' },
};

export function PullStateIcon({ pr, size = 15 }: { pr: Pick<PullRequest, 'state' | 'draft'>; size?: number }) {
  const cls = 'pr-state ' + (pr.state === 'open' && pr.draft ? 'draft' : pr.state);
  if (pr.state === 'merged') return <IconMerge size={size} className={cls} />;
  if (pr.state === 'closed') return <IconPull size={size} className={cls} />;
  return <IconPull size={size} className={cls} />;
}

const stateWord = (pr: Pick<PullRequest, 'state' | 'draft'>) => (pr.state === 'open' ? (pr.draft ? 'Draft' : 'Open') : pr.state === 'merged' ? 'Merged' : 'Closed');

/** Branch names; a fork's branch shows its owner. */
function BranchFlow({ pr }: { pr: PullRequest }) {
  return (
    <span className="pr-flow">
      <span className="pr-branch" title={pr.headRepo ? `${pr.headRepo}:${pr.head}` : pr.head}>{pr.headRepo ? `${pr.headRepo.split('/')[0]}:${pr.head}` : pr.head}</span>
      <IconChevron size={11} className="muted" />
      <span className="pr-branch" title={pr.base}>{pr.base}</span>
    </span>
  );
}

type Toast = (kind: 'ok' | 'err', text: string) => void;

export function PullsView({
  host, provider, openPulls, openError, filter, setFilter, query, selected, setSelected, active, toast, onNew, onShowCommit, onCheckout, onChanged,
}: {
  host: PullHost;
  provider: Provider;
  /** Open pull requests, loaded by the repo view (also used for the sidebar and the count). */
  openPulls: PullRequest[] | null;
  openError: string | null;
  filter: PullFilter;
  setFilter: (f: PullFilter) => void;
  query: string;
  selected: number | null;
  setSelected: (n: number | null) => void;
  active: boolean;
  toast: Toast;
  onNew: () => void;
  /** Show a commit in the history; false when it isn't loaded there. */
  onShowCommit: (sha: string) => boolean;
  /** Local clones: check out the pull request's branch. */
  onCheckout?: (pr: PullRequest) => void;
  /** Something changed on the server (merged, closed, reopened): reload. */
  onChanged: (opts?: { merged?: boolean }) => void;
}) {
  const [other, setOther] = useState<{ filter: PullFilter; list: PullRequest[] } | null>(null);
  const [otherError, setOtherError] = useState<string | null>(null);
  const [otherLoading, setOtherLoading] = useState(false);
  const [tick, setTick] = useState(0);

  // Closed / all are loaded here on demand; open ones come from the repo view.
  useEffect(() => {
    if (filter === 'open') return;
    let cancelled = false;
    setOtherLoading(true);
    setOtherError(null);
    host
      .list(filter)
      .then((list) => !cancelled && setOther({ filter, list }))
      .catch((e) => !cancelled && setOtherError(e.message || String(e)))
      .finally(() => !cancelled && setOtherLoading(false));
    return () => {
      cancelled = true;
    };
  }, [host, filter, tick]);

  const list = filter === 'open' ? openPulls : other?.filter === filter ? other.list : null;
  const error = filter === 'open' ? openError : otherError;
  const loading = filter === 'open' ? !openPulls && !openError : otherLoading && !list;

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!list || !q) return list ?? [];
    return list.filter((p) =>
      `#${p.number} ${p.title} ${p.author} ${p.head} ${p.base} ${p.labels.map((l) => l.name).join(' ')}`.toLowerCase().includes(q.replace(/^#(?=\d)/, '#')),
    );
  }, [list, query]);

  // ----- the selected one
  const [detail, setDetail] = useState<PullDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailTick, setDetailTick] = useState(0);
  const [openFile, setOpenFile] = useState<FileChange | null>(null);

  // Nothing picked yet: the first in the list.
  useEffect(() => {
    if (selected == null && shown.length) setSelected(shown[0].number);
  }, [selected, shown, setSelected]);

  useEffect(() => {
    setOpenFile(null);
    if (selected == null) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailError(null);
    setDetail((d) => (d?.number === selected ? d : null));
    host
      .detail(selected)
      .then((d) => !cancelled && setDetail(d))
      .catch((e) => !cancelled && setDetailError(e.message || String(e)));
    return () => {
      cancelled = true;
    };
  }, [host, selected, detailTick]);

  const refresh = useCallback(() => {
    setTick((t) => t + 1);
    setDetailTick((t) => t + 1);
  }, []);

  const changed = useCallback(
    (opts?: { merged?: boolean }) => {
      refresh();
      onChanged(opts);
    },
    [refresh, onChanged],
  );

  const counts = { open: openPulls?.length };

  return (
    <>
      <main className="center">
        <div className="pr-toolbar">
          <div className="seg small">
            {(['open', 'closed', 'all'] as PullFilter[]).map((f) => (
              <button key={f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>
                {f === 'open' ? 'Open' : f === 'closed' ? 'Closed' : 'All'}
                {f === 'open' && counts.open != null && <span className="seg-count">{counts.open}{counts.open >= 100 ? '+' : ''}</span>}
              </button>
            ))}
          </div>
          <span className="muted small pr-where" title={`${host.owner}/${host.repo} on ${host.label}${host.remote ? ` (remote ${host.remote})` : ''}`}>
            {host.owner}/{host.repo} · {host.label}
          </span>
          <button className="icon-btn" title="Reload pull requests" onClick={() => changed()}>
            <IconRefresh size={15} />
          </button>
          <button className="btn small primary" onClick={onNew}>
            <IconPlus size={14} /> New pull request
          </button>
        </div>
        {error && !list ? (
          <div className="center-msg">
            <div className="error-box big">{error}</div>
            <button className="btn" onClick={() => changed()}>Try again</button>
          </div>
        ) : loading ? (
          <div className="center-msg"><div className="loader" /><span className="muted">Loading pull requests…</span></div>
        ) : !shown.length ? (
          <div className="center-msg muted">
            <IconPull size={28} />
            <span>{query ? 'No pull requests match the search.' : filter === 'open' ? 'No open pull requests.' : filter === 'closed' ? 'No closed pull requests.' : 'No pull requests yet.'}</span>
            {filter === 'open' && !query && <button className="btn" onClick={onNew}><IconPlus size={14} /> New pull request</button>}
          </div>
        ) : (
          <div className="pr-list">
            {shown.map((p) => (
              <button key={p.number} className={'pr-row' + (p.number === selected ? ' selected' : '')} onClick={() => setSelected(p.number)}>
                <PullStateIcon pr={p} />
                <span className="pr-row-main">
                  <span className="pr-row-title">
                    <span className="pr-title-text">{p.title}</span>
                    {p.labels.slice(0, 3).map((l) => (
                      <span key={l.name} className="pr-label" style={l.color ? ({ '--lc': l.color } as React.CSSProperties) : undefined}>{l.name}</span>
                    ))}
                  </span>
                  <span className="pr-row-meta">
                    <span>#{p.number}</span>
                    <BranchFlow pr={p} />
                    <span className="pr-row-who"><Avatar name={p.author} url={p.avatarUrl} size={14} /> {p.author}</span>
                    <span title={fullDate(p.updated)}>updated {timeAgo(p.updated)}</span>
                  </span>
                </span>
                {p.comments > 0 && <span className="pr-row-comments" title={`${p.comments} comment${p.comments === 1 ? '' : 's'}`}><IconComment size={13} /> {p.comments}</span>}
              </button>
            ))}
          </div>
        )}
        {openFile && detail && (
          <DiffView file={openFile} provider={provider} active={active} onClose={() => setOpenFile(null)} context={`#${detail.number}`} />
        )}
      </main>
      <PullDetailPanel
        key={selected ?? 'none'}
        host={host}
        detail={detail && detail.number === selected ? detail : null}
        error={detailError}
        selected={selected}
        activeFile={openFile?.path}
        onOpenFile={setOpenFile}
        toast={toast}
        onShowCommit={onShowCommit}
        onCheckout={onCheckout}
        onChanged={changed}
        onReload={() => setDetailTick((t) => t + 1)}
        setDetail={setDetail}
      />
    </>
  );
}

type Tab = 'overview' | 'commits' | 'files';

function PullDetailPanel({
  host, detail, error, selected, activeFile, onOpenFile, toast, onShowCommit, onCheckout, onChanged, onReload, setDetail,
}: {
  host: PullHost;
  detail: PullDetail | null;
  error: string | null;
  selected: number | null;
  activeFile?: string;
  onOpenFile: (f: FileChange) => void;
  toast: Toast;
  onShowCommit: (sha: string) => boolean;
  onCheckout?: (pr: PullRequest) => void;
  onChanged: (opts?: { merged?: boolean }) => void;
  onReload: () => void;
  setDetail: (d: PullDetail) => void;
}) {
  const [tab, setTab] = useState<Tab>('overview');
  const [checks, setChecks] = useState<PullCheck[] | null>(null);
  const [settings, setSettings] = useState<RepoPullSettings | null>(null);
  const [method, setMethod] = useState<MergeMethod | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const { confirm } = useDialogs();

  const headSha = detail?.state === 'open' ? detail.headSha : '';
  useEffect(() => {
    if (!headSha) return;
    let cancelled = false;
    host.checks(headSha).then((c) => !cancelled && setChecks(c)).catch(() => !cancelled && setChecks([]));
    host.settings().then((s) => {
      if (cancelled) return;
      setSettings(s);
      setMethod((m) => (m && s.methods.includes(m) ? m : s.methods[0]));
    });
    return () => {
      cancelled = true;
    };
  }, [host, headSha]);

  // GitHub works out "mergeable" in the background: ask again shortly.
  useEffect(() => {
    if (!detail || detail.state !== 'open' || detail.mergeable !== null) return;
    const t = setTimeout(onReload, 2500);
    return () => clearTimeout(t);
  }, [detail, onReload]);

  if (error && !detail) return <aside className="detail"><div className="error-box">{error}</div></aside>;
  if (selected == null) return <aside className="detail empty-detail"><p>Select a pull request.</p></aside>;
  if (!detail) {
    return (
      <aside className="detail">
        <div className="skeleton" style={{ width: '70%' }} />
        <div className="skeleton" style={{ width: '45%' }} />
        <div className="skeleton tall" />
      </aside>
    );
  }

  const pr = detail;
  const sameRepo = !pr.headRepo;

  async function act(what: string, fn: () => Promise<unknown>, ok: string, opts?: { merged?: boolean }) {
    setBusy(what);
    try {
      await fn();
      toast('ok', ok);
      onChanged(opts);
    } catch (e: any) {
      toast('err', e.message || String(e));
    } finally {
      setBusy(null);
    }
  }

  async function merge() {
    const m = method ?? 'merge';
    const canDelete = sameRepo && !settings?.autoDeleteBranch;
    const r = await confirm({
      title: `${METHOD_LABEL[m].label}: #${pr.number}?`,
      body: (
        <>
          <b>{pr.head}</b> goes into <b>{pr.base}</b> on {host.label}. {METHOD_LABEL[m].hint}
          {settings?.autoDeleteBranch && sameRepo && <> The server deletes <b>{pr.head}</b> afterwards.</>}
        </>
      ),
      checkbox: canDelete ? { label: `Delete branch ${pr.head} afterwards`, initial: true, hint: 'Only the branch on the server. Local branches stay.' } : undefined,
      confirm: METHOD_LABEL[m].label,
    });
    if (!r) return;
    setBusy('merge');
    try {
      await host.merge(pr.number, m, { sha: pr.headSha });
      let note = '';
      if (r.checked && canDelete) {
        try {
          await host.deleteBranch(pr.head);
          note = ` and deleted ${pr.head}`;
        } catch (e: any) {
          note = `, but ${pr.head} couldn’t be deleted: ${e.message || e}`;
        }
      }
      toast('ok', `Merged #${pr.number} into ${pr.base}${note}`);
      onChanged({ merged: true });
    } catch (e: any) {
      toast('err', e.message || String(e));
      onReload();
    } finally {
      setBusy(null);
    }
  }

  async function close() {
    const r = await confirm({
      title: `Close #${pr.number} without merging?`,
      body: <>It can be reopened later. <b>{pr.head}</b> stays as it is.</>,
      confirm: 'Close pull request',
      danger: true,
    });
    if (r) act('close', () => host.setState(pr.number, 'closed'), `Closed #${pr.number}`);
  }

  async function sendComment() {
    const body = comment.trim();
    if (!body) return;
    setBusy('comment');
    try {
      const c = await host.comment(pr.number, body);
      setComment('');
      setDetail({ ...pr, comments: pr.comments + 1, conversation: [...pr.conversation, c] });
    } catch (e: any) {
      toast('err', e.message || String(e));
    } finally {
      setBusy(null);
    }
  }

  const failing = checks?.filter((c) => c.state === 'failure').length ?? 0;
  const pending = checks?.filter((c) => c.state === 'pending').length ?? 0;
  const checksSummary = !checks
    ? 'Checking…'
    : !checks.length
      ? null
      : failing
        ? `${failing} failing`
        : pending
          ? `${pending} running`
          : 'All passed';

  return (
    <aside className="detail pr-detail">
      <div className="detail-top">
        <span className={'pr-state-chip ' + (pr.state === 'open' && pr.draft ? 'draft' : pr.state)}>
          <PullStateIcon pr={pr} size={13} /> {stateWord(pr)}
        </span>
        <span className="row-gap">
          <span className="muted mono small">#{pr.number}</span>
          <a className="icon-btn" href={pr.webUrl} target="_blank" rel="noreferrer" title={`Open on ${host.label}`}><IconExternal /></a>
        </span>
      </div>
      <h2 className="detail-subject">{pr.title}</h2>
      <div className="pr-meta">
        <BranchFlow pr={pr} />
      </div>
      <div className="pr-meta muted small">
        <Avatar name={pr.author} url={pr.avatarUrl} size={16} />
        <span>
          <b className="who-inline">{pr.author}</b> opened {timeAgo(pr.created)}
          {pr.state === 'merged' && pr.mergedAt ? ` · merged ${timeAgo(pr.mergedAt)}${pr.mergedBy ? ` by ${pr.mergedBy}` : ''}` : ''}
          {pr.state === 'closed' && pr.closedAt ? ` · closed ${timeAgo(pr.closedAt)}` : ''}
        </span>
      </div>
      {pr.labels.length > 0 && (
        <div className="pr-labels">
          {pr.labels.map((l) => <span key={l.name} className="pr-label" style={l.color ? ({ '--lc': l.color } as React.CSSProperties) : undefined}>{l.name}</span>)}
        </div>
      )}
      {onCheckout && sameRepo && pr.state === 'open' && (
        <div className="pr-actions-row">
          <button className="btn small" onClick={() => onCheckout(pr)} title={`Check out ${pr.head} in this clone`}>
            <IconBranch size={14} /> Check out {pr.head}
          </button>
        </div>
      )}

      <div className="seg small pr-tabs">
        <button className={tab === 'overview' ? 'on' : ''} onClick={() => setTab('overview')}>Overview</button>
        <button className={tab === 'commits' ? 'on' : ''} onClick={() => setTab('commits')}>Commits <span className="seg-count">{pr.commits.length}{pr.commits.length >= 50 && host.kind === 'gitea' ? '+' : ''}</span></button>
        <button className={tab === 'files' ? 'on' : ''} onClick={() => setTab('files')}>Files <span className="seg-count">{pr.files.length}</span></button>
      </div>

      {tab === 'overview' && (
        <>
          {pr.state === 'open' && (
            <div className={'pr-merge-box' + (pr.mergeable === false ? ' bad' : '')}>
              {checks && checks.length > 0 && (
                <details className="pr-checks">
                  <summary>
                    <CheckDot state={failing ? 'failure' : pending ? 'pending' : 'success'} />
                    <span>Checks: {checksSummary}</span>
                    <span className="muted small">{checks.length}</span>
                  </summary>
                  <ul>
                    {checks.map((c, i) => (
                      <li key={c.name + i} title={c.description}>
                        <CheckDot state={c.state} />
                        <span className="pr-check-name">{c.name}</span>
                        {c.url && <a href={c.url} target="_blank" rel="noreferrer" className="muted" title="Details"><IconExternal size={12} /></a>}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {pr.mergeable === null ? (
                <div className="muted small">Checking whether it can be merged…</div>
              ) : pr.mergeNote ? (
                <div className={'small ' + (pr.mergeable === false ? 'pr-bad' : 'pr-warn')}>{pr.mergeNote}</div>
              ) : (
                <div className="small pr-good"><IconCheck size={13} /> No conflicts with {pr.base}.</div>
              )}
              <div className="pr-merge-row">
                {settings && settings.methods.length > 1 && (
                  <select className="pr-select" value={method ?? ''} onChange={(e) => setMethod(e.target.value as MergeMethod)} title={method ? METHOD_LABEL[method].hint : ''}>
                    {settings.methods.map((m) => <option key={m} value={m}>{METHOD_LABEL[m].label}</option>)}
                  </select>
                )}
                <button className="btn small primary" disabled={!!busy || pr.mergeable === false || pr.draft} onClick={merge}
                  title={pr.draft ? 'Drafts can’t be merged' : pr.mergeable === false ? 'Resolve the conflicts first' : `Merge into ${pr.base}`}>
                  {busy === 'merge' ? <><span className="loader tiny" /> Merging…</> : <><IconMerge size={14} /> {settings && settings.methods.length === 1 ? METHOD_LABEL[settings.methods[0]].label : 'Merge'}</>}
                </button>
              </div>
            </div>
          )}

          {pr.body.trim() ? <pre className="detail-body pr-body">{pr.body.trim()}</pre> : <div className="muted small pr-body-empty">No description.</div>}

          <div className="files-head">
            <span>Conversation</span>
            <span className="muted">{pr.conversation.length}</span>
          </div>
          {pr.conversation.length === 0 && <div className="muted small">No comments yet.</div>}
          <ul className="pr-comments">
            {pr.conversation.map((c) => (
              <li key={c.id}>
                <div className="pr-comment-head">
                  <Avatar name={c.author} url={c.avatarUrl} size={18} />
                  <b>{c.author}</b>
                  <span className="muted small" title={fullDate(c.date)}>{timeAgo(c.date)}</span>
                </div>
                <pre className="detail-body">{c.body}</pre>
              </li>
            ))}
          </ul>
          <div className="pr-comment-box">
            <textarea
              placeholder="Leave a comment"
              value={comment}
              rows={3}
              onChange={(e) => setComment(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  sendComment();
                }
              }}
            />
            <div className="pr-comment-actions">
              {pr.state === 'open' ? (
                <button className="btn small danger-ghost" disabled={!!busy} onClick={close}><IconClose size={13} /> Close</button>
              ) : pr.state === 'closed' ? (
                <button className="btn small" disabled={!!busy} onClick={() => act('reopen', () => host.setState(pr.number, 'open'), `Reopened #${pr.number}`)}>Reopen</button>
              ) : <span />}
              <button className="btn small" disabled={!!busy || !comment.trim()} onClick={sendComment} title="Ctrl+Enter">
                {busy === 'comment' ? <span className="loader tiny" /> : <IconComment size={13} />} Comment
              </button>
            </div>
          </div>
        </>
      )}

      {tab === 'commits' && (
        <ul className="pr-commits">
          {pr.commits.length === 0 && <li className="muted small">No commits listed.</li>}
          {pr.commits.map((c) => (
            <li key={c.sha}>
              <button
                className="pr-commit"
                onClick={() => {
                  if (!onShowCommit(c.sha)) window.open(`${pr.webUrl}/commits/${c.sha}`, '_blank');
                }}
                title={`${c.sha}\nShow it in the history`}
              >
                <Avatar name={c.author} url={c.avatarUrl} size={18} />
                <span className="pr-commit-subject">{c.subject}</span>
                <span className="sha">{c.sha.slice(0, 7)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {tab === 'files' && (
        <>
          <div className="files-head">
            <span>{pr.files.length} file{pr.files.length === 1 ? '' : 's'} changed</span>
            <span className="fstat"><span className="add">+{pr.additions}</span><span className="del">−{pr.deletions}</span></span>
          </div>
          {pr.filesTruncated && <div className="muted small pad-x">Not every file could be listed. See the rest on {host.label}.</div>}
          <FileList files={pr.files} active={activeFile} onOpen={onOpenFile} />
        </>
      )}
    </aside>
  );
}

function CheckDot({ state }: { state: PullCheck['state'] }) {
  return <IconDot size={12} className={'check-dot ' + state} />;
}
