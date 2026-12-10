import { useEffect, useMemo, useRef, useState } from 'react';
import type { CommitConfig, FileChange, LocalOps, OpState, Person, WorkingCopy } from '../types';
import { CoAuthorChips, CoAuthorPicker, CommitSettingsDialog, signingOf } from './CommitHelpers';
import { withCoAuthors } from '../lib/merge';
import { MERGE_TOOLS } from './MergeView';
import { FileStatus } from './FileList';
import { useDialogs, type MenuItem } from './Menu';
import { IconCheck, IconChevron, IconClose, IconCode, IconCopy, IconExternal, IconFolder, IconKey, IconList, IconMinus, IconPlus, IconStash, IconTrash, IconTree, IconUndo } from './icons';
import { getPrefs, setPrefs, usePrefs } from '../lib/prefs';

/** A row of the folder tree: a folder (with every file under it) or a file. */
type TreeRow =
  | { kind: 'dir'; key: string; name: string; depth: number; files: FileChange[] }
  | { kind: 'file'; key: string; file: FileChange; depth: number };

interface Dir {
  dirs: Map<string, Dir>;
  files: FileChange[];
}

/** Folders first, then files, A to Z; folders with one subfolder and no files merge ("src/lib"). */
function treeRows(files: FileChange[], collapsed: Set<string>, side: string): TreeRow[] {
  const root: Dir = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split('/');
    let d = root;
    for (const p of parts.slice(0, -1)) {
      if (!d.dirs.has(p)) d.dirs.set(p, { dirs: new Map(), files: [] });
      d = d.dirs.get(p)!;
    }
    d.files.push(f);
  }
  const all = (d: Dir): FileChange[] => [...d.files, ...[...d.dirs.values()].flatMap(all)];
  const rows: TreeRow[] = [];
  const walk = (d: Dir, depth: number, prefix: string) => {
    for (const name of [...d.dirs.keys()].sort((a, b) => a.localeCompare(b))) {
      let sub = d.dirs.get(name)!;
      let label = name;
      while (sub.files.length === 0 && sub.dirs.size === 1) {
        const [n, only] = [...sub.dirs.entries()][0];
        label += '/' + n;
        sub = only;
      }
      const path = prefix + label;
      const key = side + ':' + path;
      rows.push({ kind: 'dir', key, name: label, depth, files: all(sub) });
      if (!collapsed.has(key)) walk(sub, depth + 1, path + '/');
    }
    for (const f of [...d.files].sort((a, b) => a.path.localeCompare(b.path))) {
      rows.push({ kind: 'file', key: side + f.path, file: f, depth });
    }
  };
  walk(root, 0, '');
  return rows;
}

export type Side = 'staged' | 'unstaged' | 'conflicted';

/** What the panel asks the repo view to do; it handles busy state, toasts and reloading. */
export type Run = (
  what: string,
  fn: () => Promise<unknown>,
  opts?: {
    ok?: string | ((out: unknown) => string);
    reload?: boolean;
    /** Snapshot the index first so the toast can offer Undo (stage / unstage). */
    undoIndex?: boolean;
    /** Any other way to take it back. */
    undo?: { label?: string; run: () => Promise<unknown> };
  },
) => Promise<boolean>;

const drafts = new Map<string, { summary: string; body: string; coAuthors: Person[] }>();
const DRAFT_EVENT = 'gitjar-commit-draft';

/** Put a message in a repo's commit box (e.g. the one of a commit just undone). */
export function setCommitDraft(repoKey: string, message: string) {
  const [summary, ...rest] = message.split('\n');
  const draft = { summary: summary.trim(), body: rest.join('\n').trim(), coAuthors: [] as Person[] };
  drafts.set(repoKey, draft);
  window.dispatchEvent(new CustomEvent(DRAFT_EVENT, { detail: { repoKey, ...draft } }));
}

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
          ? `${plural(conflicts, 'file')} with conflicts. Click one to settle it in the merge view (or open it in your merge tool from the right-click menu), then continue.`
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

export function WorkingCopyPanel({ ops, repoKey, wc, loading, error, active, onOpen, run, openMenu, busy, onUndoCommit }: {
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
  /** Take back the last commit, its changes staged and its message in the box. */
  onUndoCommit?: () => void;
}) {
  const { confirm, prompt } = useDialogs();
  const draft = drafts.get(repoKey) ?? { summary: '', body: '', coAuthors: [] };
  const [summary, setSummary] = useState(draft.summary);
  const [body, setBody] = useState(draft.body);
  const [coAuthors, setCoAuthors] = useState<Person[]>(draft.coAuthors);
  const [config, setConfig] = useState<CommitConfig | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [amend, setAmend] = useState(false);
  const [sel, setSel] = useState<{ side: Side; paths: Set<string> }>({ side: 'unstaged', paths: new Set() });
  const anchor = useRef<string | null>(null);
  const view = usePrefs().changesView;
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  useEffect(() => {
    drafts.set(repoKey, { summary, body, coAuthors });
  }, [repoKey, summary, body, coAuthors]);

  useEffect(() => {
    let gone = false;
    ops.commitConfig().then((c) => !gone && setConfig(c), () => {});
    return () => {
      gone = true;
    };
  }, [ops, repoKey]);

  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ repoKey: string; summary: string; body: string }>).detail;
      if (d.repoKey !== repoKey) return;
      setSummary(d.summary);
      setBody(d.body);
      setCoAuthors([]);
      setAmend(false);
    };
    window.addEventListener(DRAFT_EVENT, on);
    return () => window.removeEventListener(DRAFT_EVENT, on);
  }, [repoKey]);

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

  const stage = (files: FileChange[]) => run('Stage', () => ops.stage(pathsOf(files)), { ok: `Staged ${what(files)}`, undoIndex: true });
  const unstage = (files: FileChange[]) => run('Unstage', () => ops.unstage(pathsOf(files)), { ok: `Unstaged ${what(files)}`, undoIndex: true });

  async function discard(files: FileChange[], side: Side) {
    const worktreeOnly = side === 'unstaged';
    const n = files.length;
    const newFiles = files.filter((f) => f.status === 'untracked').length;
    const untracked = newFiles === n;
    const deleted =
      newFiles === 0 ? '' : untracked ? '' : ` ${newFiles === 1 ? 'One of them is a new file' : `${newFiles} of them are new files`} and ${newFiles === 1 ? 'is' : 'are'} deleted from disk.`;
    const ok = await confirm({
      title: untracked ? `Delete ${what(files)}?` : `Discard changes to ${what(files)}?`,
      body: untracked
        ? `${n === 1 ? 'It’s a new file' : 'These are new files'}, not in git yet, so ${n === 1 ? 'it is' : 'they are'} deleted from disk. This can’t be undone.`
        : worktreeOnly
          ? `Unstaged edits are thrown away and ${n === 1 ? 'the file goes' : 'the files go'} back to the staged (or last committed) version.${deleted} This can’t be undone.`
          : `All changes, staged and unstaged, are thrown away and ${n === 1 ? 'the file goes' : 'the files go'} back to the last commit. New files are deleted. This can’t be undone.`,
      confirm: untracked ? (n === 1 ? 'Delete file' : `Delete ${n} files`) : n === 1 ? 'Discard' : `Discard ${n} files`,
      danger: true,
    });
    if (!ok) return;
    run('Discard', () => ops.discard(pathsOf(files), worktreeOnly), { ok: untracked ? `Deleted ${what(files)}` : `Discarded changes to ${what(files)}` });
  }

  /** Everything back to the last commit: staged, unstaged and new files. */
  async function discardAll() {
    const files = [...staged, ...unstaged];
    if (!files.length) return;
    const ok = await confirm({
      title: `Discard all ${plural(totalFiles, 'changed file')}?`,
      body: 'Every change, staged or not, is thrown away and new files are deleted. Your folder goes back to the last commit. This can’t be undone. Stash instead if you might want them later.',
      confirm: 'Discard all',
      danger: true,
    });
    if (ok) run('Discard', () => ops.discard([...new Set(pathsOf(files))], false), { ok: 'All changes discarded' });
  }

  /** Menu and button labels for a group of files. */
  const label = (verb: string, files: FileChange[], one = '') => (files.length === 1 ? (one || verb) : `${verb} ${files.length} files`);
  const discardLabel = (files: FileChange[]) =>
    files.every((x) => x.status === 'untracked')
      ? label('Delete', files, 'Delete file') + '…'
      : files.length === 1
        ? 'Discard changes…'
        : `Discard changes to ${files.length} files…`;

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

  function fileMenu(e: React.MouseEvent, side: Side, f: FileChange, folder?: { name: string; files: FileChange[] }) {
    e.preventDefault();
    if (folder) setSel({ side, paths: new Set(folder.files.map((x) => x.path)) });
    else if (!(sel.side === side && sel.paths.has(f.path))) setSel({ side, paths: new Set([f.path]) });
    const files = folder ? folder.files : targets(side, f);
    const one = files.length === 1 && !folder;
    const items: MenuItem[] = [{ heading: folder ? `${folder.name}/ · ${plural(files.length, 'file')}` : one ? f.path : `${files.length} selected files` }];
    if (side === 'unstaged') {
      items.push({ label: label('Stage', files), icon: <IconPlus size={14} />, onClick: () => stage(files) });
      items.push({ label: discardLabel(files), icon: <IconTrash size={14} />, danger: true, onClick: () => discard(files, side) });
    } else if (side === 'staged') {
      items.push({ label: label('Unstage', files), icon: <IconMinus size={14} />, onClick: () => unstage(files) });
      items.push({
        label: one ? 'Discard all changes…' : `Discard all changes to ${files.length} files…`,
        icon: <IconTrash size={14} />,
        danger: true,
        onClick: () => discard(files, side),
        hint: 'Staged and unstaged, back to the last commit',
      });
    } else {
      items.push({ label: one ? 'Mark as resolved' : `Mark ${files.length} files as resolved`, icon: <IconCheck size={14} />, onClick: () => run('Resolve', () => ops.resolve(pathsOf(files), 'mark'), { ok: 'Marked as resolved' }), hint: 'Stage as it is now. Do this after removing the conflict markers.' });
      items.push({ label: 'Use my version (ours)', icon: <IconUndo size={14} />, onClick: () => run('Resolve', () => ops.resolve(pathsOf(files), 'ours'), { ok: 'Kept your version' }) });
      items.push({ label: 'Use their version (theirs)', icon: <IconUndo size={14} style={{ transform: 'scaleX(-1)' }} />, onClick: () => run('Resolve', () => ops.resolve(pathsOf(files), 'theirs'), { ok: 'Took their version' }) });
      if (one) {
        const tool = getPrefs().mergeTool;
        const toolName = MERGE_TOOLS.find(([t]) => t === tool)?.[1];
        items.push({
          label: tool ? `Open in ${toolName ?? tool}` : 'Open in merge tool',
          icon: <IconExternal size={14} />,
          hint: 'GitJar waits until you close it. Pick the tool in the merge view.',
          onClick: () => run('Merge tool', async () => (await ops.mergeTool(f.path, tool)).resolved, { ok: (r) => (r ? 'Resolved in the merge tool' : 'Merge tool closed; still in conflict') }),
        });
      }
    }
    if (side !== 'conflicted') {
      items.push({ separator: true });
      items.push({ label: one ? 'Stash this file…' : `Stash ${files.length} files…`, icon: <IconStash size={14} />, onClick: () => stashFiles(files) });
      if (one && f.status === 'untracked') {
        items.push({ label: 'Add to .gitignore', icon: <IconClose size={14} />, onClick: () => run('Ignore', () => ops.ignore(f.path), { ok: (o) => String(o) }) });
      }
    }
    items.push({ separator: true });
    if (one && f.status !== 'deleted') {
      items.push({ label: 'Open file', icon: <IconExternal size={14} />, onClick: () => run('Open', () => ops.openFile(f.path, false), { ok: '', reload: false }) });
      items.push({ label: 'Open in editor', icon: <IconCode size={14} />, hint: 'The editor picked in Settings, with the repo folder', onClick: () => run('Open', () => ops.openInEditor(f.path), { ok: '', reload: false }) });
    }
    if (one) {
      items.push({ label: 'Show in folder', icon: <IconFolder size={14} />, onClick: () => run('Show', () => ops.openFile(f.path, true), { ok: '', reload: false }) });
    }
    items.push({ label: one ? 'Copy path' : `Copy ${files.length} paths`, icon:<IconCopy size={14} />, onClick: () => navigator.clipboard?.writeText(files.map((x) => x.path).join('\n')) });
    openMenu(e, items);
  }

  function click(e: React.MouseEvent, side: Side, f: FileChange) {
    const list = order(side);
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

  /** Keys on a focused list: Ctrl+A selects all, Enter stages / unstages, Delete discards, Esc clears. */
  function listKeys(e: React.KeyboardEvent, side: Side) {
    const list = wc?.[side] ?? [];
    const chosen = sel.side === side ? list.filter((x) => sel.paths.has(x.path)) : [];
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      setSel({ side, paths: new Set(list.map((x) => x.path)) });
    } else if (e.key === 'Escape' && chosen.length) {
      e.stopPropagation();
      setSel({ side, paths: new Set() });
    } else if (!chosen.length || busy) {
      return;
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (side === 'unstaged') stage(chosen);
      else if (side === 'staged') unstage(chosen);
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && side !== 'conflicted') {
      e.preventDefault();
      discard(chosen, side);
    }
  }

  const row = (side: Side, f: FileChange, depth?: number) => {
    const slash = f.path.lastIndexOf('/');
    const isActive = active?.side === side && active.path === f.path;
    const isSel = sel.side === side && sel.paths.has(f.path);
    const group = targets(side, f);
    const many = group.length > 1 ? ` ${group.length} selected files` : '';
    return (
      <li key={side + f.path}>
        <div
          className={'file-row wc-row' + (isActive ? ' active' : '') + (isSel && !isActive ? ' selected' : '')}
          style={depth !== undefined ? { paddingLeft: 8 + depth * 14 + 18 } : undefined}
          onClick={(e) => click(e, side, f)}
          onDoubleClick={() => (side === 'unstaged' ? stage([f]) : side === 'staged' ? unstage([f]) : undefined)}
          onContextMenu={(e) => fileMenu(e, side, f)}
          title={(f.oldPath ? `${f.oldPath} → ${f.path}` : f.path) + (side === 'conflicted' ? '' : `\nDouble-click to ${side === 'unstaged' ? 'stage' : 'unstage'} · right-click for more`)}
        >
          <FileStatus status={side === 'conflicted' ? 'conflict' : f.status} />
          <span className="fname">
            <span className="name">{f.path.slice(slash + 1)}</span>
            {slash > 0 && depth === undefined && <span className="dir">{f.path.slice(0, slash)}</span>}
          </span>
          <span className="fstat">
            {f.additions > 0 && <span className="add">+{f.additions}</span>}
            {f.deletions > 0 && <span className="del">−{f.deletions}</span>}
          </span>
          <span className="row-btns" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
            {side === 'unstaged' && (
              <>
                <button className="icon-btn tiny" disabled={busy} title={many ? `Discard${many}…` : discardLabel([f])} onClick={() => discard(group, side)}>
                  <IconTrash size={13} />
                </button>
                <button className="icon-btn tiny" disabled={busy} title={many ? `Stage${many}` : 'Stage'} onClick={() => stage(group)}><IconPlus size={14} /></button>
              </>
            )}
            {side === 'staged' && (
              <button className="icon-btn tiny" disabled={busy} title={many ? `Unstage${many}` : 'Unstage'} onClick={() => unstage(group)}><IconMinus size={14} /></button>
            )}
            {side === 'conflicted' && (
              <button className="icon-btn tiny" disabled={busy} title={many ? `Mark${many} as resolved` : 'Mark as resolved (stage it as it is now)'} onClick={() => run('Resolve', () => ops.resolve(pathsOf(group), 'mark'), { ok: 'Marked as resolved' })}>
                <IconCheck size={14} />
              </button>
            )}
          </span>
        </div>
      </li>
    );
  };

  const trees = useMemo(() => {
    if (view !== 'tree' || !wc) return null;
    return {
      staged: treeRows(wc.staged, collapsed, 'staged'),
      unstaged: treeRows(wc.unstaged, collapsed, 'unstaged'),
      conflicted: treeRows(wc.conflicted, collapsed, 'conflicted'),
    } as Record<Side, TreeRow[]>;
  }, [view, wc, collapsed]);

  /** Files in the order they're shown (for Shift-click ranges). */
  function order(side: Side): FileChange[] {
    if (trees) return trees[side].flatMap((r) => (r.kind === 'file' ? [r.file] : []));
    return wc?.[side] ?? [];
  }

  const toggleDir = (key: string) =>
    setCollapsed((c) => {
      const n = new Set(c);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const dirRow = (side: Side, r: Extract<TreeRow, { kind: 'dir' }>) => {
    const open = !collapsed.has(r.key);
    const files = r.files;
    return (
      <li key={r.key}>
        <div
          className="file-row wc-row dir-row"
          style={{ paddingLeft: 8 + r.depth * 14 }}
          onClick={() => toggleDir(r.key)}
          onContextMenu={(e) => fileMenu(e, side, files[0], { name: r.name, files })}
          title={`${r.name}/ · ${plural(files.length, 'file')}`}
        >
          <IconChevron size={12} className={'chev' + (open ? ' open' : '')} />
          <IconFolder size={14} className="dir-icon" />
          <span className="fname"><span className="name">{r.name}</span></span>
          <span className="fstat dir-count">{files.length}</span>
          <span className="row-btns" onClick={(e) => e.stopPropagation()}>
            {side === 'unstaged' && (
              <>
                <button className="icon-btn tiny" disabled={busy} title={`Discard ${plural(files.length, 'file')} in ${r.name}…`} onClick={() => discard(files, side)}>
                  <IconTrash size={13} />
                </button>
                <button className="icon-btn tiny" disabled={busy} title={`Stage ${plural(files.length, 'file')} in ${r.name}`} onClick={() => stage(files)}><IconPlus size={14} /></button>
              </>
            )}
            {side === 'staged' && (
              <button className="icon-btn tiny" disabled={busy} title={`Unstage ${plural(files.length, 'file')} in ${r.name}`} onClick={() => unstage(files)}><IconMinus size={14} /></button>
            )}
          </span>
        </div>
      </li>
    );
  };

  const list = (side: Side, files: FileChange[]) => (
    <ul className={'file-list' + (trees ? ' tree' : '')} tabIndex={0} onKeyDown={(e) => listKeys(e, side)} aria-label={`${side} files`}>
      {trees
        ? trees[side].map((r) => (r.kind === 'dir' ? dirRow(side, r) : row(side, r.file, r.depth)))
        : files.map((f) => row(side, f))}
    </ul>
  );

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
        try {
          // A merge with no message typed keeps git's prepared one; co-authors go under it.
          const text = coAuthors.length && !message && merging ? state?.message?.trim() ?? '' : message;
          return await ops.commit(withCoAuthors(text, coAuthors), amend);
        } catch (e: any) {
          const m = String(e?.message || e);
          if (/gpg failed to sign|error: (ssh-keygen|gpg)|signing failed|Couldn't load public key|No such file or directory.*\.pub/i.test(m)) {
            throw new Error(`${m}\n\nSigning failed. Check the signing key in commit settings (click your name under the message), or turn signing off for this repo.`);
          }
          throw e;
        }
      },
      { ok: amend ? 'Commit amended' : merging ? 'Merge committed' : 'Committed' },
    );
    if (ok) {
      setSummary('');
      setBody('');
      setCoAuthors([]);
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

  const me = config ? config.email.local || config.email.inherited : '';
  const meName = config ? config.name.local || config.name.inherited : '';
  const signing = signingOf(config);
  const localIdentity = !!config && !!(config.name.local || config.email.local);

  const empty = wc && !staged.length && !unstaged.length && !conflicted.length;
  const totalFiles = useMemo(() => new Set([...staged, ...unstaged, ...conflicted].map((f) => f.path)).size, [staged, unstaged, conflicted]);

  return (
    <aside className="detail wc-panel">
      <div className="wc-top">
        <h2 className="wc-heading">
          Changes
          {wc && <span className="count">{totalFiles}</span>}
        </h2>
        <button
          className="icon-btn small-icon"
          onClick={() => setPrefs({ changesView: view === 'tree' ? 'list' : 'tree' })}
          title={view === 'tree' ? 'Show as a flat list' : 'Show as a folder tree'}
          aria-label="Toggle tree view"
        >
          {view === 'tree' ? <IconList size={15} /> : <IconTree size={15} />}
        </button>
        <button className="btn small" disabled={busy || !totalFiles || !!state} onClick={() => stashFiles()} title="Put all changes aside (git stash --include-untracked)">
          <IconStash size={14} /> <span className="btn-label">Stash</span>
        </button>
        <button className="btn small danger-ghost" disabled={busy || !(staged.length + unstaged.length) || !!state} onClick={discardAll} title="Throw away every change and delete new files">
          <IconTrash size={13} /> <span className="btn-label">Discard all</span>
        </button>
      </div>
      {error && <div className="error-box">{error}</div>}
      {state && wc && <OpBanner state={state} conflicts={conflicted.length} run={run} ops={ops} onCommitMerge={commit} />}
      {loading && !wc ? (
        <div className="wc-lists"><div className="skeleton tall" /></div>
      ) : (
        wc && (
          <div className="wc-lists">
            {conflicted.length > 0 && (
              <Section title="Conflicts" count={conflicted.length} tone="warn">
                {list('conflicted', conflicted)}
              </Section>
            )}
            <Section
              title="Unstaged"
              count={unstaged.length}
              actions={
                <button className="head-btn" disabled={busy || !unstaged.length} onClick={() => stage(unstaged)} title="Stage every unstaged file">
                  <IconPlus size={13} /> Stage all
                </button>
              }
            >
              {unstaged.length ? list('unstaged', unstaged) : <div className="wc-none">No unstaged changes.</div>}
            </Section>
            <Section
              title="Staged"
              count={staged.length}
              actions={
                <button className="head-btn" disabled={busy || !staged.length} onClick={() => unstage(staged)} title="Move every staged file back to unstaged">
                  <IconMinus size={13} /> Unstage all
                </button>
              }
            >
              {staged.length ? (
                list('staged', staged)
              ) : (
                <div className="wc-none">{empty ? 'Working folder is clean.' : 'Stage files, or single lines from the diff, to choose what goes into the commit.'}</div>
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
        <CoAuthorChips people={coAuthors} onRemove={(p) => setCoAuthors(coAuthors.filter((x) => x.email !== p.email))} />
        <div className="commit-meta">
          <button
            type="button"
            className={'commit-who' + (config && !me ? ' warn' : '')}
            onClick={() => config && setSettingsOpen(true)}
            disabled={!config}
            title={config ? `Committing as ${meName || '(no name)'} <${me || 'no email'}>${localIdentity ? ' (set for this repo)' : ' (global git settings)'}${signing.on ? `, signed with ${signing.format}` : ''}. Click to change for this repo.` : ''}
          >
            {signing.on && <IconKey size={12} className="commit-signed" />}
            <span className="commit-who-name">{config ? (me ? meName || me : 'Set your name and email') : '…'}</span>
            {localIdentity && <span className="commit-who-tag">repo</span>}
          </button>
          <CoAuthorPicker ops={ops} selected={coAuthors} onChange={setCoAuthors} me={me} />
        </div>
        <div className="commit-row-actions">
          <label className="check" title="Replace the last commit with this one (adds what's staged and lets you reword it)">
            <input type="checkbox" checked={amend} disabled={merging} onChange={(e) => toggleAmend(e.target.checked)} />
            <span>Amend</span>
          </label>
          {onUndoCommit && (
            <button
              className="btn small ghost undo-commit"
              disabled={busy || !!state}
              onClick={onUndoCommit}
              title="Take the last commit back: its changes go back to Staged and its message into this box (git reset --soft HEAD~1)"
            >
              <IconUndo size={13} /> <span className="btn-label">Undo last commit</span>
            </button>
          )}
          <button className="btn primary commit-btn" disabled={!canCommit} onClick={commit} title={`${commitLabel} (Ctrl+Enter)`}>
            <span className="btn-label">{commitLabel}</span>
          </button>
        </div>
      </div>
      {settingsOpen && config && <CommitSettingsDialog ops={ops} config={config} onClose={() => setSettingsOpen(false)} onSaved={setConfig} />}
    </aside>
  );
}
