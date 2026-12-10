// Issues of a repo: the list in the middle (state, label and people filters),
// the selected one on the right with its labels, assignees and conversation.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CloseReason, Issue, IssueDetail, IssueHost, IssueLabel, IssueUser } from '../lib/issues';
import { fullDate, timeAgo } from '../lib/format';
import { Avatar } from './Avatar';
import { ContextMenu, useDialogs, type MenuState } from './Menu';
import { IconCheck, IconClose, IconComment, IconExternal, IconGear, IconIssue, IconPencil, IconPlus, IconRefresh, IconSearch } from './icons';

export type IssueFilter = 'open' | 'closed' | 'all';
type Toast = (kind: 'ok' | 'err', text: string) => void;

/** The open issues, for the count on the switch and the first list. */
export function useOpenIssues(host: IssueHost | null, active: boolean) {
  const key = host ? `${host.kind}:${host.host}/${host.owner}/${host.repo}` : '';
  const [list, setList] = useState<Issue[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    setList(null);
    setError(null);
  }, [key]);
  useEffect(() => {
    if (!host || !active) return;
    let cancelled = false;
    host
      .list('open')
      .then((l) => {
        if (cancelled) return;
        setList(l);
        setError(null);
      })
      .catch((e) => !cancelled && setError(e.message || String(e)));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, active, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { list, setList, error, reload };
}

export function IssueStateIcon({ issue, size = 15 }: { issue: Pick<Issue, 'state' | 'notPlanned'>; size?: number }) {
  const cls = 'issue-state ' + (issue.state === 'open' ? 'open' : issue.notPlanned ? 'not-planned' : 'closed');
  return issue.state === 'open' ? <IconIssue size={size} className={cls} /> : issue.notPlanned ? <IconClose size={size} className={cls} /> : <IconCheck size={size} className={cls} />;
}

const stateWord = (i: Pick<Issue, 'state' | 'notPlanned'>) => (i.state === 'open' ? 'Open' : i.notPlanned ? 'Not planned' : 'Closed');

export function LabelChip({ label }: { label: IssueLabel }) {
  return <span className="pr-label" title={label.description || label.name} style={label.color ? ({ '--lc': label.color } as React.CSSProperties) : undefined}>{label.name}</span>;
}

/** "Who" filter: everyone, me, nobody, or one person. */
type Who = '' | 'assigned:@me' | 'author:@me' | 'unassigned' | `assigned:${string}` | `author:${string}`;

export function IssuesView({
  host, openIssues, openError, filter, setFilter, query, selected, setSelected, toast, onNew, onChanged, setOpenIssues,
}: {
  host: IssueHost;
  openIssues: Issue[] | null;
  openError: string | null;
  filter: IssueFilter;
  setFilter: (f: IssueFilter) => void;
  query: string;
  selected: number | null;
  setSelected: (n: number | null) => void;
  toast: Toast;
  onNew: () => void;
  onChanged: () => void;
  setOpenIssues: (fn: (l: Issue[] | null) => Issue[] | null) => void;
}) {
  const [other, setOther] = useState<{ filter: IssueFilter; list: Issue[] } | null>(null);
  const [otherError, setOtherError] = useState<string | null>(null);
  const [otherLoading, setOtherLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const [label, setLabel] = useState('');
  const [who, setWho] = useState<Who>('');
  const [me, setMe] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    host.me().then((m) => !cancelled && setMe(m), () => {});
    return () => {
      cancelled = true;
    };
  }, [host]);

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

  const list = filter === 'open' ? openIssues : other?.filter === filter ? other.list : null;
  const error = filter === 'open' ? openError : otherError;
  const loading = filter === 'open' ? !openIssues && !openError : otherLoading && !list;

  // Filter choices come from what's loaded.
  const { labels, people } = useMemo(() => {
    const labels = new Map<string, IssueLabel>();
    const people = new Set<string>();
    for (const i of list ?? []) {
      i.labels.forEach((l) => labels.set(l.name, l));
      i.assignees.forEach((a) => people.add(a.login));
      people.add(i.author);
    }
    return { labels: [...labels.values()].sort((a, b) => a.name.localeCompare(b.name)), people: [...people].sort((a, b) => a.localeCompare(b)) };
  }, [list]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const whoOk = (i: Issue) => {
      if (!who) return true;
      if (who === 'unassigned') return !i.assignees.length;
      const [k, v0] = who.split(/:(.*)/s);
      const v = (v0 === '@me' ? me ?? '' : v0).toLowerCase();
      return k === 'author' ? i.author.toLowerCase() === v : i.assignees.some((a) => a.login.toLowerCase() === v);
    };
    return (list ?? []).filter(
      (i) =>
        (!label || i.labels.some((l) => l.name === label)) &&
        whoOk(i) &&
        (!q || `#${i.number} ${i.title} ${i.author} ${i.labels.map((l) => l.name).join(' ')} ${i.assignees.map((a) => a.login).join(' ')}`.toLowerCase().includes(q)),
    );
  }, [list, query, label, who, me]);

  // ----- the selected one
  const [detail, setDetail] = useState<IssueDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailTick, setDetailTick] = useState(0);

  useEffect(() => {
    if (selected == null && shown.length) setSelected(shown[0].number);
  }, [selected, shown, setSelected]);

  useEffect(() => {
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

  const reloadAll = useCallback(() => {
    setTick((t) => t + 1);
    setDetailTick((t) => t + 1);
    onChanged();
  }, [onChanged]);

  /** Put an updated issue into every loaded list, so rows don't wait for a reload. */
  const patch = useCallback(
    (i: Partial<Issue> & { number: number }) => {
      const up = (l: Issue[] | null) => l && l.map((x) => (x.number === i.number ? { ...x, ...i } : x));
      setOther((o) => o && { ...o, list: up(o.list)! });
      setOpenIssues((l) => {
        if (!l || i.state === undefined) return up(l);
        const had = l.some((x) => x.number === i.number);
        if (i.state === 'closed') return l.filter((x) => x.number !== i.number);
        if (!had && detail?.number === i.number) return [{ ...detail, ...i }, ...l];
        return up(l);
      });
      setDetail((d) => (d && d.number === i.number ? { ...d, ...i } : d));
    },
    [setOpenIssues, detail],
  );

  const count = openIssues?.length;

  return (
    <>
      <main className="center">
        <div className="pr-toolbar issue-toolbar">
          <div className="seg small">
            {(['open', 'closed', 'all'] as IssueFilter[]).map((f) => (
              <button key={f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>
                {f === 'open' ? 'Open' : f === 'closed' ? 'Closed' : 'All'}
                {f === 'open' && count != null && <span className="seg-count">{count}{count >= 300 ? '+' : ''}</span>}
              </button>
            ))}
          </div>
          <select className={'pr-select issue-filter' + (label ? ' set' : '')} value={label} onChange={(e) => setLabel(e.target.value)} title="Show only issues with this label">
            <option value="">All labels</option>
            {label && !labels.some((l) => l.name === label) && <option value={label}>{label}</option>}
            {labels.map((l) => <option key={l.name} value={l.name}>{l.name}</option>)}
          </select>
          <select className={'pr-select issue-filter' + (who ? ' set' : '')} value={who} onChange={(e) => setWho(e.target.value as Who)} title="Filter by assignee or author">
            <option value="">Everyone</option>
            {me && <option value="assigned:@me">Assigned to me</option>}
            {me && <option value="author:@me">Created by me</option>}
            <option value="unassigned">Unassigned</option>
            {people.length > 0 && (
              <optgroup label="Assigned to">
                {people.map((p) => <option key={'a' + p} value={`assigned:${p}`}>{p}</option>)}
              </optgroup>
            )}
            {people.length > 0 && (
              <optgroup label="Created by">
                {people.map((p) => <option key={'c' + p} value={`author:${p}`}>{p}</option>)}
              </optgroup>
            )}
          </select>
          <span className="muted small pr-where" title={`${host.owner}/${host.repo} on ${host.label}`}>
            {host.owner}/{host.repo} · {host.label}
          </span>
          <button className="icon-btn" title="Reload issues" onClick={reloadAll}>
            <IconRefresh size={15} />
          </button>
          <button className="btn small primary" onClick={onNew}>
            <IconPlus size={14} /> New issue
          </button>
        </div>
        {error && !list ? (
          <div className="center-msg">
            <div className="error-box big">{error}</div>
            <button className="btn" onClick={reloadAll}>Try again</button>
          </div>
        ) : loading ? (
          <div className="center-msg"><div className="loader" /><span className="muted">Loading issues…</span></div>
        ) : !shown.length ? (
          <div className="center-msg muted">
            <IconIssue size={28} />
            <span>
              {query || label || who ? 'No issues match the filters.' : filter === 'open' ? 'No open issues.' : filter === 'closed' ? 'No closed issues.' : 'No issues yet.'}
            </span>
            {(label || who) && <button className="btn" onClick={() => (setLabel(''), setWho(''))}>Clear filters</button>}
            {filter === 'open' && !query && !label && !who && <button className="btn" onClick={onNew}><IconPlus size={14} /> New issue</button>}
          </div>
        ) : (
          <div className="pr-list">
            {shown.map((i) => (
              <button key={i.number} className={'pr-row' + (i.number === selected ? ' selected' : '')} onClick={() => setSelected(i.number)}>
                <IssueStateIcon issue={i} />
                <span className="pr-row-main">
                  <span className="pr-row-title">
                    <span className="pr-title-text" title={i.title}>{i.title}</span>
                    {i.labels.slice(0, 3).map((l) => <LabelChip key={l.name} label={l} />)}
                    {i.labels.length > 3 && <span className="muted small">+{i.labels.length - 3}</span>}
                  </span>
                  <span className="pr-row-meta">
                    <span>#{i.number}</span>
                    <span className="pr-row-who" title={i.author}><Avatar name={i.author} url={i.avatarUrl} size={14} /> <span className="pr-row-who-name">{i.author}</span></span>
                    <span title={fullDate(i.updated)}>updated {timeAgo(i.updated)}</span>
                    {i.milestone && <span className="issue-milestone" title={`Milestone: ${i.milestone}`}>{i.milestone}</span>}
                  </span>
                </span>
                {i.assignees.length > 0 && (
                  <span className="issue-row-assignees" title={'Assigned to ' + i.assignees.map((a) => a.login).join(', ')}>
                    {i.assignees.slice(0, 3).map((a) => <Avatar key={a.login} name={a.login} url={a.avatarUrl} size={18} />)}
                  </span>
                )}
                {i.comments > 0 && <span className="pr-row-comments" title={`${i.comments} comment${i.comments === 1 ? '' : 's'}`}><IconComment size={13} /> {i.comments}</span>}
              </button>
            ))}
          </div>
        )}
      </main>
      <IssueDetailPanel
        key={selected ?? 'none'}
        host={host}
        detail={detail && detail.number === selected ? detail : null}
        error={detailError}
        selected={selected}
        toast={toast}
        patch={patch}
        setDetail={setDetail}
      />
    </>
  );
}

function IssueDetailPanel({
  host, detail, error, selected, toast, patch, setDetail,
}: {
  host: IssueHost;
  detail: IssueDetail | null;
  error: string | null;
  selected: number | null;
  toast: Toast;
  patch: (i: Partial<Issue> & { number: number }) => void;
  setDetail: (d: IssueDetail) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [picker, setPicker] = useState<{ kind: 'labels' | 'assignees'; anchor: DOMRect } | null>(null);
  const [bodyDraft, setBodyDraft] = useState<string | null>(null);
  const { prompt } = useDialogs();

  if (error && !detail) return <aside className="detail"><div className="error-box">{error}</div></aside>;
  if (selected == null) return <aside className="detail empty-detail"><p>Select an issue.</p></aside>;
  if (!detail) {
    return (
      <aside className="detail">
        <div className="skeleton" style={{ width: '70%' }} />
        <div className="skeleton" style={{ width: '45%' }} />
        <div className="skeleton tall" />
      </aside>
    );
  }
  const issue = detail;

  async function run<T>(what: string, fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(what);
    try {
      return await fn();
    } catch (e: any) {
      toast('err', e.message || String(e));
    } finally {
      setBusy(null);
    }
  }

  /** Posts the comment (if any) first, then closes / reopens. */
  async function setState(state: 'open' | 'closed', reason?: CloseReason) {
    const body = comment.trim();
    await run(state, async () => {
      let conversation = issue.conversation;
      if (body) {
        const c = await host.comment(issue.number, body);
        conversation = [...conversation, c];
        setComment('');
      }
      const i = await host.setState(issue.number, state, reason);
      setDetail({ ...issue, ...i, labels: issue.labels, assignees: issue.assignees, conversation, comments: issue.comments + (body ? 1 : 0) });
      patch({ number: issue.number, state: i.state, notPlanned: i.notPlanned, closed: i.closed, updated: i.updated, comments: issue.comments + (body ? 1 : 0) });
      toast('ok', state === 'closed' ? `Closed #${issue.number}${reason === 'not_planned' ? ' as not planned' : ''}` : `Reopened #${issue.number}`);
    });
  }

  async function sendComment() {
    const body = comment.trim();
    if (!body) return;
    await run('comment', async () => {
      const c = await host.comment(issue.number, body);
      setComment('');
      setDetail({ ...issue, comments: issue.comments + 1, conversation: [...issue.conversation, c] });
      patch({ number: issue.number, comments: issue.comments + 1, updated: c.date || Date.now() });
    });
  }

  async function rename() {
    const r = await prompt({ title: `Rename #${issue.number}`, label: 'Title', initial: issue.title, confirm: 'Save', validate: (v) => (v.trim() ? null : 'Write a title.') });
    if (!r || r.value.trim() === issue.title) return;
    await run('rename', async () => {
      const i = await host.edit(issue.number, { title: r.value.trim() });
      setDetail({ ...issue, title: i.title });
      patch({ number: issue.number, title: i.title });
    });
  }

  async function saveBody() {
    const body = bodyDraft ?? '';
    if (body === issue.body) return setBodyDraft(null);
    await run('body', async () => {
      await host.edit(issue.number, { body });
      setDetail({ ...issue, body });
      setBodyDraft(null);
    });
  }

  async function applyLabels(next: IssueLabel[]) {
    if (sameSet(next.map((l) => l.name), issue.labels.map((l) => l.name))) return;
    setDetail({ ...issue, labels: next });
    const got = await run('labels', () => host.setLabels(issue.number, next));
    const labels = got ?? issue.labels;
    setDetail({ ...issue, labels });
    patch({ number: issue.number, labels });
  }

  async function applyAssignees(next: IssueUser[]) {
    if (sameSet(next.map((a) => a.login), issue.assignees.map((a) => a.login))) return;
    setDetail({ ...issue, assignees: next });
    const got = await run('assignees', () => host.setAssignees(issue.number, next.map((a) => a.login)));
    const assignees = got ?? issue.assignees;
    setDetail({ ...issue, assignees });
    patch({ number: issue.number, assignees });
  }

  function closeMenu(e: React.MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setMenu({
      x: r.left,
      y: r.bottom + 4,
      items: [
        { label: 'Close as completed', hint: 'Done, fixed or answered', icon: <IconCheck size={14} />, onClick: () => setState('closed', 'completed') },
        { label: 'Close as not planned', hint: 'Won’t fix, duplicate or stale', icon: <IconClose size={14} />, onClick: () => setState('closed', 'not_planned') },
      ],
    });
  }

  const hasText = !!comment.trim();

  return (
    <aside className="detail pr-detail issue-detail">
      <div className="detail-top">
        <span className={'pr-state-chip ' + (issue.state === 'open' ? 'open' : issue.notPlanned ? 'draft' : 'merged')}>
          <IssueStateIcon issue={issue} size={13} /> {stateWord(issue)}
        </span>
        <span className="row-gap">
          <span className="muted mono small">#{issue.number}</span>
          <a className="icon-btn" href={issue.webUrl} target="_blank" rel="noreferrer" title={`Open on ${host.label}`}><IconExternal /></a>
        </span>
      </div>
      <h2 className="detail-subject issue-title">
        {issue.title}
        <button className="icon-btn issue-edit" title="Rename" disabled={!!busy} onClick={rename}><IconPencil size={13} /></button>
      </h2>
      <div className="pr-meta muted small">
        <Avatar name={issue.author} url={issue.avatarUrl} size={16} />
        <span>
          <b className="who-inline">{issue.author}</b> opened {timeAgo(issue.created)}
          {issue.state === 'closed' && issue.closed ? ` · closed ${timeAgo(issue.closed)}${issue.closedBy ? ` by ${issue.closedBy}` : ''}` : ''}
          {issue.milestone ? ` · ${issue.milestone}` : ''}
        </span>
      </div>

      <div className="issue-fields">
        <div className="issue-field">
          <button className="issue-field-head" onClick={(e) => setPicker({ kind: 'labels', anchor: e.currentTarget.getBoundingClientRect() })} disabled={busy === 'labels'}>
            <span>Labels</span>
            {busy === 'labels' ? <span className="loader tiny" /> : <IconGear size={13} />}
          </button>
          <div className="pr-labels">
            {issue.labels.length ? issue.labels.map((l) => <LabelChip key={l.name} label={l} />) : <span className="muted small">None</span>}
          </div>
        </div>
        <div className="issue-field">
          <button className="issue-field-head" onClick={(e) => setPicker({ kind: 'assignees', anchor: e.currentTarget.getBoundingClientRect() })} disabled={busy === 'assignees'}>
            <span>Assignees</span>
            {busy === 'assignees' ? <span className="loader tiny" /> : <IconGear size={13} />}
          </button>
          <div className="issue-people">
            {issue.assignees.length ? (
              issue.assignees.map((a) => (
                <span key={a.login} className="issue-person"><Avatar name={a.login} url={a.avatarUrl} size={16} /> {a.login}</span>
              ))
            ) : (
              <span className="muted small">
                Nobody{' '}
                <button className="link-btn" disabled={!!busy} onClick={async () => {
                  const m = await host.me();
                  if (m) applyAssignees([{ login: m }]);
                }}>· assign yourself</button>
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="files-head">
        <span>Description</span>
        {bodyDraft == null && <button className="icon-btn" title="Edit the description" disabled={!!busy} onClick={() => setBodyDraft(issue.body)}><IconPencil size={13} /></button>}
      </div>
      {bodyDraft != null ? (
        <div className="pr-comment-box issue-body-edit">
          <textarea
            autoFocus
            rows={8}
            value={bodyDraft}
            placeholder="Describe the issue"
            onChange={(e) => setBodyDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                saveBody();
              } else if (e.key === 'Escape') {
                e.stopPropagation();
                setBodyDraft(null);
              }
            }}
          />
          <div className="pr-comment-actions">
            <span />
            <span className="row-gap">
              <button className="btn small ghost" disabled={busy === 'body'} onClick={() => setBodyDraft(null)}>Cancel</button>
              <button className="btn small primary" disabled={busy === 'body'} onClick={saveBody} title="Ctrl+Enter">
                {busy === 'body' && <span className="loader tiny" />} Save
              </button>
            </span>
          </div>
        </div>
      ) : issue.body.trim() ? (
        <pre className="detail-body pr-body">{issue.body.trim()}</pre>
      ) : (
        <div className="muted small pr-body-empty">No description.</div>
      )}

      <div className="files-head">
        <span>Conversation</span>
        <span className="muted">{issue.conversation.length}</span>
      </div>
      {issue.conversation.length === 0 && <div className="muted small">No comments yet.</div>}
      <ul className="pr-comments">
        {issue.conversation.map((c) => (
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
        {issue.locked && <div className="muted small">The conversation is locked. Only people with write access can comment.</div>}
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
          {issue.state === 'open' ? (
            <span className="issue-close">
              <button className="btn small danger-ghost" disabled={!!busy} onClick={() => setState('closed', 'completed')} title={host.reasons ? 'Close as completed' : 'Close the issue'}>
                {busy === 'closed' ? <span className="loader tiny" /> : <IconCheck size={13} />} {hasText ? 'Close with comment' : 'Close issue'}
              </button>
              {host.reasons && (
                <button className="btn small danger-ghost issue-close-more" disabled={!!busy} onClick={closeMenu} title="Close as completed or not planned">▾</button>
              )}
            </span>
          ) : (
            <button className="btn small" disabled={!!busy} onClick={() => setState('open')}>
              {busy === 'open' ? <span className="loader tiny" /> : <IconIssue size={13} />} {hasText ? 'Reopen with comment' : 'Reopen'}
            </button>
          )}
          <button className="btn small" disabled={!!busy || !hasText} onClick={sendComment} title="Ctrl+Enter">
            {busy === 'comment' ? <span className="loader tiny" /> : <IconComment size={13} />} Comment
          </button>
        </div>
      </div>

      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
      {picker?.kind === 'labels' && (
        <Picker
          anchor={picker.anchor}
          title="Labels"
          load={() => host.labels().then((all) => mergeLabels(all, issue.labels))}
          keyOf={(l) => l.name}
          initial={issue.labels}
          render={(l) => <><span className="issue-swatch" style={{ background: l.color || 'var(--muted)' }} /><span className="issue-pick-name">{l.name}</span>{l.description && <span className="issue-pick-desc">{l.description}</span>}</>}
          empty={`No labels in ${host.owner}/${host.repo} yet.`}
          onDone={(next) => {
            setPicker(null);
            applyLabels(next);
          }}
        />
      )}
      {picker?.kind === 'assignees' && (
        <Picker
          anchor={picker.anchor}
          title="Assignees"
          load={() => host.assignable().then((all) => mergeUsers(all, issue.assignees))}
          keyOf={(u) => u.login}
          initial={issue.assignees}
          render={(u) => <><Avatar name={u.login} url={u.avatarUrl} size={16} /><span className="issue-pick-name">{u.login}</span></>}
          empty="Nobody can be assigned."
          max={host.kind === 'github' ? 10 : undefined}
          onDone={(next) => {
            setPicker(null);
            applyAssignees(next);
          }}
        />
      )}
    </aside>
  );
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
export const mergeLabels = (all: IssueLabel[], have: IssueLabel[]) => [...all, ...have.filter((h) => !all.some((a) => a.name === h.name))];
export const mergeUsers = (all: IssueUser[], have: IssueUser[]) => [...all, ...have.filter((h) => !all.some((a) => a.login === h.login))];

/**
 * A checklist popover under a button: tick labels or people, applied when it
 * closes (click outside, Escape, or Apply), like on GitHub.
 */
export function Picker<T>({
  anchor, title, load, keyOf, initial, render, empty, max, onDone,
}: {
  anchor: DOMRect;
  title: string;
  load: () => Promise<T[]>;
  keyOf: (t: T) => string;
  initial: T[];
  render: (t: T) => React.ReactNode;
  empty: string;
  max?: number;
  onDone: (picked: T[]) => void;
}) {
  const [items, setItems] = useState<T[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState(() => new Map(initial.map((t) => [keyOf(t), t])));
  const [q, setQ] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 4 });
  const done = useRef(false);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;

  const finish = useCallback(
    (apply: boolean) => {
      if (done.current) return;
      done.current = true;
      onDone(apply ? [...pickedRef.current.values()] : initial);
    },
    [onDone, initial],
  );

  useEffect(() => {
    let cancelled = false;
    load().then((l) => !cancelled && setItems(l), (e) => !cancelled && setError(e.message || String(e)));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      left: Math.max(6, Math.min(anchor.left, window.innerWidth - r.width - 8)),
      top: anchor.bottom + 4 + r.height > window.innerHeight - 8 ? Math.max(6, anchor.top - r.height - 4) : anchor.bottom + 4,
    });
  }, [anchor, items]);

  useEffect(() => {
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && finish(true);
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        finish(true);
      }
    };
    window.addEventListener('mousedown', down, true);
    window.addEventListener('keydown', key, true);
    return () => {
      window.removeEventListener('mousedown', down, true);
      window.removeEventListener('keydown', key, true);
    };
  }, [finish]);

  const f = q.trim().toLowerCase();
  const shown = (items ?? []).filter((t) => !f || keyOf(t).toLowerCase().includes(f));
  const full = max != null && picked.size >= max;

  return (
    <div className="ctx-menu issue-picker" ref={ref} style={pos}>
      <div className="ctx-heading">{title}{max ? <span className="muted"> · up to {max}</span> : null}</div>
      <label className="search issue-pick-search">
        <IconSearch size={13} />
        <input autoFocus placeholder="Filter" value={q} onChange={(e) => setQ(e.target.value)} />
      </label>
      <div className="issue-pick-list">
        {error ? (
          <div className="error-box">{error}</div>
        ) : !items ? (
          <div className="muted small pad-x"><span className="loader tiny" /> Loading…</div>
        ) : !shown.length ? (
          <div className="muted small pad-x">{items.length ? 'Nothing matches.' : empty}</div>
        ) : (
          shown.map((t) => {
            const k = keyOf(t);
            const on = picked.has(k);
            return (
              <button
                key={k}
                className={'ctx-item issue-pick' + (on ? ' on' : '')}
                disabled={!on && full}
                onClick={() =>
                  setPicked((m) => {
                    const n = new Map(m);
                    if (on) n.delete(k);
                    else n.set(k, t);
                    return n;
                  })
                }
              >
                <span className="issue-pick-check">{on && <IconCheck size={13} />}</span>
                {render(t)}
              </button>
            );
          })
        )}
      </div>
      <div className="issue-pick-actions">
        <button className="btn small ghost" onClick={() => finish(false)}>Cancel</button>
        <button className="btn small primary" onClick={() => finish(true)}>Apply</button>
      </div>
    </div>
  );
}
