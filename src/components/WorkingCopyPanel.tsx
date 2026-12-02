import { useEffect, useMemo, useRef, useState } from 'react';
import type { FileChange, LocalOps, OpState, WorkingCopy } from '../types';
import { FileStatus } from './FileList';
import { useDialogs, type MenuItem } from './Menu';
import { IconCheck, IconClose, IconCopy, IconExternal, IconFolder, IconMinus, IconPlus, IconStash, IconTrash, IconUndo } from './icons';

export type Side = 'staged' | 'unstaged' | 'conflicted';

/** What the panel asks the repo view to do; it handles busy state, toasts and reloading. */
export type Run = (
  what: string,
  fn: () => Promise<unknown>,
  opts?: { ok?: string | ((out: unknown) => string); reload?: boolean },
) => Promise<boolean>;

const drafts = new Map<string, { summary: string; body: string }>();

const OP_LABEL: Record<OpState['kind'], string> = {
  merge: 'Merging',
  rebase: 'Rebasing',
  'cherry-pick': 'Cherry-picking',
  revert: 'Reverting',
};

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function opTitle(s: OpState): string {
  if (s.kind === 'rebase') {
    const step = s.step ? ` (${s.step[0]}/${s.step[1]})` : '';
    return `Rebasing ${s.subject ?? 'HEAD'}${s.onto ? ` onto ${s.onto}` : ''}${step}`;
  }
  return `${OP_LABEL[s.kind]} ${s.subject ?? ''}`.trim();
}

function OpBanner({ state, conflicts, run, ops, onCommitMerge }: {
  state: OpState; conflicts: number; run: Run; ops: LocalOps; onCommitMerge: () => void;
}) {
  const { confirm } = useDialogs();
  const name = state.kind === 'cherry-pick' ? 'cherry-pick' : state.kind;
  return (
    <div className="op-banner">
      <div className="op-title">{opTitle(state)}</div>
      <div className="op-hint">
        {conflicts > 0
          ? `${plural(conflicts, 'file')} with conflicts. Fix them (or pick a side from the right-click menu), mark them resolved, then continue.`
          : state.kind === 'merge'
            ? 'All conflicts are resolved. Commit to finish the merge.'
            : 'Ready to continue.'}
      </div>
      <div className="op-actions">
        <button
          className="btn small primary"
          disabled={conflicts > 0}
          onClick={() => (state.kind === 'merge' ? onCommitMerge() : run('Continue', () => ops.op('continue'), { ok: 'Continued' }))}
        >
          {state.kind === 'merge' ? 'Commit merge' : 'Continue'}
        </button>
        {(state.kind === 'rebase' || state.kind === 'cherry-pick' || state.kind === 'revert') && (
          <button className="btn small" onClick={() => run('Skip', () => ops.op('skip'), { ok: 'Skipped that commit' })} title="Leave this commit out and go on">
            Skip
          </button>
        )}
        <button
          className="btn small"
          onClick={async () => {
            const ok = await confirm({
              title: `Abort the ${name}?`,
              body: `Everything goes back to how it was before the ${name} started. Conflict fixes you made are lost.`,
              confirm: 'Abort',
              danger: true,
            });
            if (ok) run('Abort', () => ops.op('abort'), { ok: `${name[0].toUpperCase() + name.slice(1)} aborted` });
          }}
        >
          Abort
        </button>
      </div>
    </div>
  );
}

function Section({ title, count, actions, children, tone }: {
  title: string; count: number; actions?: React.ReactNode; children: React.ReactNode; tone?: 'warn';
}) {
  return (
    <section className={'wc-section' + (tone ? ' ' + tone : '')}>
      <div className="wc-head">
        <span className="wc-title">{title}</span>
        <span className="count">{count}</span>
        <span className="wc-actions">{actions}</span>
      </div>
      {children}
    </section>
  );
}

export function WorkingCopyPanel({ ops, repoKey, wc, loading, error, active, onOpen, run, openMenu, busy }: {
  ops: LocalOps;
  repoKey: string;
  wc: WorkingCopy | null;
  loading: boolean;
  error: string | null;
  active?: { side: Side; path: string };
  onOpen: (side: Side, f: FileChange) => void;
  run: Run;
  openMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
  busy: boolean;
}) {
  const { confirm, prompt } = useDialogs();
  const draft = drafts.get(repoKey) ?? { summary: '', body: '' };
  const [summary, setSummary] = useState(draft.summary);
  const [body, setBody] = useState(draft.body);
  const [amend, setAmend] = useState(false);
  const [sel, setSel] = useState<{ side: Side; paths: Set<string> }>({ side: 'unstaged', paths: new Set() });
  const anchor = useRef<string | null>(null);

  useEffect(() => {
    drafts.set(repoKey, { summary, body });
  }, [repoKey, summary, body]);

  // Forget selected files that went away.
  useEffect(() => {
    if (!wc) return;
    const list = wc[sel.side].map((f) => f.path);
    const kept = [...sel.paths].filter((p) => list.includes(p));
    if (kept.length !== sel.paths.size) setSel({ side: sel.side, paths: new Set(kept) });
  }, [wc]); // eslint-disable-line react-hooks/exhaustive-deps

  const staged = wc?.staged ?? [];
  const unstaged = wc?.unstaged ?? [];
  const conflicted = wc?.conflicted ?? [];
  const state = wc?.state;
  const merging = state?.kind === 'merge';

  /** Paths a click / menu acts on: the selection if the file is part of it, else just that file. */
  const targets = (side: Side, f: FileChange): FileChange[] => {
    const list = wc?.[side] ?? [];
    if (sel.side === side && sel.paths.has(f.path) && sel.paths.size > 1) return list.filter((x) => sel.paths.has(x.path));
    return [f];
  };
  const pathsOf = (files: FileChange[]) => files.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]));
  const what = (files: FileChange[]) => (files.length === 1 ? files[0].path.split('/').pop()! : plural(files.length, 'file'));

  const stage = (files: FileChange[]) => run('Stage', () => ops.stage(pathsOf(files)));
  const unstage = (files: FileChange[]) => run('Unstage', () => ops.unstage(pathsOf(files)));

  async function discard(files: FileChange[], side: Side) {
    const worktreeOnly = side === 'unstaged';
    const untracked = files.every((f) => f.status === 'untracked');
    const ok = await confirm({
      title: untracked ? `Delete ${what(files)}?` : `Discard changes to ${what(files)}?`,
      body: untracked
        ? `${files.length === 1 ? 'It’s a new file' : 'These are new files'}, not in git yet, so ${files.length === 1 ? 'it is' : 'they are'} deleted from disk. This can’t be undone.`
        : worktreeOnly
          ? 'Your unstaged edits are thrown away and the files go back to their staged (or last committed) version. This can’t be undone.'
          : 'All changes, staged and unstaged, are thrown away and the files go back to the last commit. New files are deleted. This can’t be undone.',
      confirm: untracked ? 'Delete' : 'Discard',
      danger: true,
    });
    if (!ok) return;
    run('Discard', () => ops.discard(pathsOf(files), worktreeOnly), { ok: untracked ? `Deleted ${what(files)}` : `Discarded changes to ${what(files)}` });
  }

  async function stashFiles(files?: FileChange[]) {
    const r = await prompt({
      title: files ? `Stash ${what(files)}` : 'Stash all changes',
      body: files
        ? 'Puts these changes aside and cleans them out of your working folder. Bring them back from Stashes in the sidebar.'
        : 'Puts all uncommitted changes (new files too) aside and leaves a clean working folder. Bring them back from Stashes in the sidebar.',
      label: 'Message (optional)',
      placeholder: 'What were you working on?',
      optional: true,
      confirm: 'Stash',
    });
    if (!r) return;
    run('Stash', () => ops.stashPush({ message: r.value, paths: files ? pathsOf(files) : undefined }), { ok: 'Changes stashed' });
  }

  function fileMenu(e: React.MouseEvent, side: Side, f: FileChange) {
    e.preventDefault();
    if (!(sel.side === side && sel.paths.has(f.path))) setSel({ side, paths: new Set([f.path]) });
    const files = targets(side, f);
    const one = files.length === 1;
    const items: MenuItem[] = [{ heading: one ? f.path : plural(files.length, 'file') }];
    if (side === 'unstaged') {
      items.push({ label: 'Stage', icon: <IconPlus size={14} />, onClick: () => stage(files) });
      items.push({ label: files.every((x) => x.status === 'untracked') ? 'Delete file…' : 'Discard changes…', icon: <IconTrash size={14} />, danger: true, onClick: () => discard(files, side) });
    } else if (side === 'staged') {
      items.push({ label: 'Unstage', icon: <IconMinus size={14} />, onClick: () => unstage(files) });
      items.push({ label: 'Discard all changes…', icon: <IconTrash size={14} />, danger: true, onClick: () => discard(files, side), hint: 'Staged and unstaged, back to the last commit' });
    } else {
      items.push({ label: 'Mark as resolved', icon: <IconCheck size={14} />, onClick: () => run('Resolve', () => ops.resolve(pathsOf(files), 'mark'), { ok: 'Marked as resolved' }), hint: 'Stage the file as it is now. Do this after removing the conflict markers.' });
      items.push({ label: 'Use my version (ours)', icon: <IconUndo size={14} />, onClick: () => run('Resolve', () => ops.resolve(pathsOf(files), 'ours'), { ok: 'Kept your version' }) });
      items.push({ label: 'Use their version (theirs)', icon: <IconUndo size={14} style={{ transform: 'scaleX(-1)' }} />, onClick: () => run('Resolve', () => ops.resolve(pathsOf(files), 'theirs'), { ok: 'Took their version' }) });
    }
    if (side !== 'conflicted') {
      items.push({ separator: true });
      items.push({ label: one ? 'Stash this file…' : 'Stash these files…', icon: <IconStash size={14} />, onClick: () => stashFiles(files) });
      if (one && f.status === 'untracked') {
        items.push({ label: 'Add to .gitignore', icon: <IconClose size={14} />, onClick: () => run('Ignore', () => ops.ignore(f.path), { ok: (o) => String(o) }) });
      }
    }
    items.push({ separator: true });
    if (one && f.status !== 'deleted') {
      items.push({ label: 'Open file', icon: <IconExternal size={14} />, onClick: () => run('Open', () => ops.openFile(f.path, false), { ok: '', reload: false }) });
    }
    if (one) {
      items.push({ label: 'Show in folder', icon: <IconFolder size={14} />, onClick: () => run('Show', () => ops.openFile(f.path, true), { ok: '', reload: false }) });
    }
    items.push({ label: one ? 'Copy path' : 'Copy paths', icon: <IconCopy size={14} />, onClick: () => navigator.clipboard?.writeText(files.map((x) => x.path).join('\n')) });
    openMenu(e, items);
  }

  function click(e: React.MouseEvent, side: Side, f: FileChange) {
    const list = wc?.[side] ?? [];
    if (e.shiftKey && anchor.current && sel.side === side) {
      const a = list.findIndex((x) => x.path === anchor.current);
      const b = list.findIndex((x) => x.path === f.path);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        setSel({ side, paths: new Set(list.slice(lo, hi + 1).map((x) => x.path)) });
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      const paths = new Set(sel.side === side ? sel.paths : []);
      if (paths.has(f.path)) paths.delete(f.path);
      else paths.add(f.path);
      setSel({ side, paths });
      anchor.current = f.path;
      return;
    }
    setSel({ side, paths: new Set([f.path]) });
    anchor.current = f.path;
    onOpen(side, f);
  }

  const row = (side: Side, f: FileChange) => {
    const slash = f.path.lastIndexOf('/');
    const isActive = active?.side === side && active.path === f.path;
    const isSel = sel.side === side && sel.paths.has(f.path);
    return (
      <li key={side + f.path}>
        <div
          className={'file-row wc-row' + (isActive ? ' active' : '') + (isSel && !isActive ? ' selected' : '')}
          onClick={(e) => click(e, side, f)}
          onDoubleClick={() => (side === 'unstaged' ? stage([f]) : side === 'staged' ? unstage([f]) : undefined)}
          onContextMenu={(e) => fileMenu(e, side, f)}
          title={(f.oldPath ? `${f.oldPath} → ${f.path}` : f.path) + (side === 'conflicted' ? '' : `\nDouble-click to ${side === 'unstaged' ? 'stage' : 'unstage'} · right-click for more`)}
        >
          <FileStatus status={side === 'conflicted' ? 'conflict' : f.status} />
          <span className="fname">
            <span className="name">{f.path.slice(slash + 1)}</span>
            {slash > 0 && <span className="dir">{f.path.slice(0, slash)}</span>}
          </span>
          {(f.additions > 0 || f.deletions > 0) && (
            <span className="fstat">
              {f.additions > 0 && <span className="add">+{f.additions}</span>}
              {f.deletions > 0 && <span className="del">−{f.deletions}</span>}
            </span>
          )}
          <span className="row-btns" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
            {side === 'unstaged' && (
              <>
                <button className="icon-btn tiny" disabled={busy} title={f.status === 'untracked' ? 'Delete file…' : 'Discard changes…'} onClick={() => discard(targets(side, f), side)}>
                  <IconTrash size={13} />
                </button>
                <button className="icon-btn tiny" disabled={busy} title="Stage" onClick={() => stage(targets(side, f))}><IconPlus size={14} /></button>
              </>
            )}
            {side === 'staged' && (
              <button className="icon-btn tiny" disabled={busy} title="Unstage" onClick={() => unstage(targets(side, f))}><IconMinus size={14} /></button>
            )}
            {side === 'conflicted' && (
              <button className="icon-btn tiny" disabled={busy} title="Mark as resolved (stage it as it is now)" onClick={() => run('Resolve', () => ops.resolve(pathsOf(targets(side, f)), 'mark'), { ok: 'Marked as resolved' })}>
                <IconCheck size={14} />
              </button>
            )}
          </span>
        </div>
      </li>
    );
  };

  async function toggleAmend(on: boolean) {
    setAmend(on);
    if (on && !summary.trim() && !body.trim()) {
      try {
        const msg = await ops.lastMessage();
        const [s, ...rest] = msg.split('\n');
        setSummary(s);
        setBody(rest.join('\n').trim());
      } catch {
        /* fine, type it */
      }
    }
  }

  const stageAllFirst = !staged.length && !amend && !merging && unstaged.length > 0;
  const commitCount = stageAllFirst ? unstaged.length : staged.length;
  const message = [summary.trim(), body.trim()].filter(Boolean).join('\n\n');
  const canCommit =
    !busy && !conflicted.length && (commitCount > 0 || amend || merging) && (!!summary.trim() || merging || (amend && !!message));

  async function commit() {
    if (!canCommit) return;
    const ok = await run(
      amend ? 'Amend' : 'Commit',
      async () => {
        if (stageAllFirst) await ops.stage();
        return ops.commit(message, amend);
      },
      { ok: amend ? 'Commit amended' : merging ? 'Merge committed' : 'Committed' },
    );
    if (ok) {
      setSummary('');
      setBody('');
      setAmend(false);
    }
  }

  const mergeSubject = merging ? state?.message?.split('\n')[0] : undefined;
  const commitLabel = amend
    ? 'Amend last commit'
    : merging
      ? 'Commit merge'
      : stageAllFirst
        ? `Stage all and commit (${commitCount})`
        : `Commit ${plural(commitCount, 'file')}`;

  const empty = wc && !staged.length && !unstaged.length && !conflicted.length;
  const totalFiles = useMemo(() => new Set([...staged, ...unstaged, ...conflicted].map((f) => f.path)).size, [staged, unstaged, conflicted]);

  return (
    <aside className="detail wc-panel">
      <div className="wc-top">
        <h2 className="detail-subject">Uncommitted changes</h2>
        <button className="btn small" disabled={busy || !totalFiles || !!state} onClick={() => stashFiles()} title="git stash push --include-untracked">
          <IconStash size={14} /> Stash
        </button>
      </div>
      {error && <div className="error-box">{error}</div>}
      {state && wc && <OpBanner state={state} conflicts={conflicted.length} run={run} ops={ops} onCommitMerge={commit} />}
      {loading && !wc ? (
        <div className="skeleton tall" />
      ) : (
        wc && (
          <div className="wc-lists">
            {conflicted.length > 0 && (
              <Section title="Conflicts" count={conflicted.length} tone="warn">
                <ul className="file-list">{conflicted.map((f) => row('conflicted', f))}</ul>
              </Section>
            )}
            <Section
              title="Unstaged"
              count={unstaged.length}
              actions={unstaged.length > 0 && (
                <button className="link-btn" disabled={busy} onClick={() => stage(unstaged)}>Stage all</button>
              )}
            >
              {unstaged.length ? <ul className="file-list">{unstaged.map((f) => row('unstaged', f))}</ul> : <div className="wc-none">Nothing here.</div>}
            </Section>
            <Section
              title="Staged"
              count={staged.length}
              actions={staged.length > 0 && <button className="link-btn" disabled={busy} onClick={() => unstage(staged)}>Unstage all</button>}
            >
              {staged.length ? (
                <ul className="file-list">{staged.map((f) => row('staged', f))}</ul>
              ) : (
                <div className="wc-none">{empty ? 'Working folder is clean.' : 'Stage files (or single lines from the diff) to choose what goes into the commit.'}</div>
              )}
            </Section>
          </div>
        )
      )}
      <div
        className="commit-box"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            commit();
          }
        }}
      >
        <div className="commit-summary">
          <input
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            placeholder={mergeSubject ?? 'Summary (required)'}
            maxLength={500}
          />
          <span className={'char-count' + (summary.length > 72 ? ' over' : '')} title="Keep the summary under ~72 characters">{summary.length || ''}</span>
        </div>
        <textarea value={body} onChange={(e) => setBody(e.target.value)} placeholder="Description" rows={3} />
        <div className="commit-row-actions">
          <label className="check" title="Replace the last commit with this one (adds what's staged and lets you reword it)">
            <input type="checkbox" checked={amend} disabled={merging} onChange={(e) => toggleAmend(e.target.checked)} />
            <span>Amend</span>
          </label>
          <button className="btn primary commit-btn" disabled={!canCommit} onClick={commit} title="Ctrl+Enter">
            {commitLabel}
          </button>
        </div>
      </div>
    </aside>
  );
}
