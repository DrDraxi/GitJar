import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Commit, CommitDetail, FileChange, Provider, PullMode, RebasePlan, RebaseStep, Ref, RepoData, ResetMode, Stash, WorkingCopy } from '../types';
import { layoutGraph } from '../lib/graph';
import { timeAgo } from '../lib/format';
import { AccessLight, AccessPopover, type AccessState } from './AccessDialog';
import { mainReport } from '../lib/remoteAccess';
import { canClone, cloneRepo, getCloneProtocol, setCloneProtocol, type CloneProtocol } from '../lib/clone';
import { routeFor } from './routes';
import { CommitList, WIP_SHA } from './CommitList';
import { DetailPanel } from './DetailPanel';
import { DiffView, type Staging } from './DiffView';
import { MergeView } from './MergeView';
import { ContextMenu, DialogHost, refNameProblem, useDialogs, type MenuItem, type MenuState } from './Menu';
import { WorkingCopyPanel, opTitle, setCommitDraft, type Run, type Side } from './WorkingCopyPanel';
import { RebaseEditor } from './RebaseEditor';
import { ReflogDialog, type ReflogAction } from './ReflogDialog';
import type { ReflogEntry } from '../types';
import { Sidebar } from './Sidebar';
import { NewRepoDialog } from './NewRepoDialog';
import { InitRepoDialog } from './InitRepoDialog';
import { AddRemoteDialog, remoteNameProblem, remoteUrlProblem } from './RemoteDialog';
import { CommandPalette, type Command } from './CommandPalette';
import { OpPanel, OpPill } from './OpProgress';
import { cancelOp, isCancelled, newOpId, readOp, watchOp, type OpKind, type OpState } from '../lib/progress';
import { FileInspector, type InspectTab } from './FileInspector';
import { getPrefs, resolvedTheme, setPrefs, usePrefs } from '../lib/prefs';
import { pullHostFor, type PullRequest } from '../lib/pulls';
import { PullsView, type PullFilter } from './PullsView';
import { PullCreateDialog } from './PullCreateDialog';
import { issueHostFor } from '../lib/issues';
import { IssuesView, useOpenIssues, type IssueFilter } from './IssuesView';
import { IssueCreateDialog } from './IssueCreateDialog';
import { actionsHostFor, type WorkflowRun } from '../lib/actions';
import { ActionsView, RunStateIcon, type ActionsSection } from './ActionsView';
import {
  IconBranch, IconCheck, IconCherry, IconChevron, IconCopy, IconDown, IconExternal, IconFetch, IconFolder, IconHub, IconLab, IconMerge, IconPencil, IconPlus,
  IconRebase, IconRefresh, IconReset, IconStash, IconTag, IconTea, IconSearch, IconTrash, IconUndo, IconUp, IconFile, IconKey, IconCloud, IconLaptop, IconHome,
  IconPull, IconIssue, IconActions, IconPlay, IconClock, IconCompare, IconCode, IconTerminal,
} from './icons';
import { CompareView, type CompareSel } from './CompareView';

type Undo = { label?: string; run: () => Promise<unknown> };
type NetAction = 'fetch' | 'pull' | 'push';
type NetExtra = { mode?: PullMode; force?: boolean; expect?: string };
const NET: readonly string[] = ['fetch', 'pull', 'push', 'clone'];
type Toast = { id: number; kind: 'ok' | 'err'; text: string; undo?: Undo };

/** Access check results per repo, so switching tabs doesn't re-ask the servers. */
const accessCache = new Map<string, AccessState & { remotes: string }>();
/** How long a background access check counts as fresh. */
const ACCESS_FRESH_MS = 10 * 60_000;

type Props = {
  provider: Provider;
  /** False while this repo's tab is in the background. */
  active: boolean;
  onLoaded: (data: RepoData) => void;
};

export function RepoView(props: Props) {
  return (
    <DialogHost>
      <RepoViewInner {...props} />
    </DialogHost>
  );
}

// Sidebar and right panel widths: drag the borders, double-click to reset.
const LAYOUT_KEY = 'gj.layout';
const DEFAULT_LAYOUT = { side: 250, detail: 360 };
const LIMITS = { side: [180, 440], detail: [280, 680] } as const;
/** The middle column (history, pull requests…) never gets narrower than this. */
const MIN_CENTER = 420;

/**
 * The saved widths, shrunk to fit the window: on a small window both side
 * panes give up room (down to their minimum) so the middle keeps MIN_CENTER.
 */
function fitLayout(l: typeof DEFAULT_LAYOUT, total: number): typeof DEFAULT_LAYOUT {
  const over = l.side + l.detail - (total - MIN_CENTER);
  if (over <= 0) return l;
  const sSlack = Math.max(0, l.side - LIMITS.side[0]);
  const dSlack = Math.max(0, l.detail - LIMITS.detail[0]);
  const slack = sSlack + dSlack;
  if (!slack) return l;
  const cut = Math.min(over, slack);
  return { side: Math.round(l.side - (cut * sSlack) / slack), detail: Math.round(l.detail - (cut * dSlack) / slack) };
}

function useWindowWidth() {
  const [w, setW] = useState(() => window.innerWidth);
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return w;
}
function readLayout(): typeof DEFAULT_LAYOUT {
  try {
    return { ...DEFAULT_LAYOUT, ...JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}') };
  } catch {
    return DEFAULT_LAYOUT;
  }
}

function useLayout() {
  const [saved, setLayout] = useState(readLayout);
  const width = useWindowWidth();
  const layout = fitLayout(saved, width);
  // Other tabs share the setting.
  useEffect(() => {
    const on = (e: StorageEvent) => e.key === LAYOUT_KEY && setLayout(readLayout());
    const local = () => setLayout(readLayout());
    window.addEventListener('storage', on);
    window.addEventListener('gj-layout', local);
    return () => {
      window.removeEventListener('storage', on);
      window.removeEventListener('gj-layout', local);
    };
  }, []);
  const save = (next: typeof DEFAULT_LAYOUT) => {
    setLayout(next);
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(next));
    } catch {
      /* fine, just not remembered */
    }
    window.dispatchEvent(new Event('gj-layout'));
  };
  const drag = (edge: 'side' | 'detail') => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const start = layout[edge];
    const other = edge === 'side' ? layout.detail : layout.side;
    const [lo, max] = LIMITS[edge];
    const hi = Math.max(lo, Math.min(max, window.innerWidth - MIN_CENTER - other));
    let next = layout;
    document.body.classList.add('resizing');
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const w = Math.round(Math.min(hi, Math.max(lo, edge === 'side' ? start + dx : start - dx)));
      next = { ...layout, [edge]: w };
      setLayout(next);
    };
    const up = () => {
      document.body.classList.remove('resizing');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      save(next);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const reset = (edge: 'side' | 'detail') => () => save({ ...layout, [edge]: DEFAULT_LAYOUT[edge] });
  return { layout, drag, reset };
}

const shortName = (r: Ref) => (r.kind === 'remote' ? r.name.split('/').slice(1).join('/') : r.name);

function RepoViewInner({ provider, active, onLoaded }: Props) {
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const [data, setData] = useState<RepoData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [wc, setWc] = useState<WorkingCopy | null>(null);
  const [wcError, setWcError] = useState<string | null>(null);
  const [stashes, setStashes] = useState<Stash[]>([]);
  const [openFile, setOpenFile] = useState<FileChange | null>(null);
  /** A working-copy file shown in the diff view (follows the latest status). */
  const [openWip, setOpenWip] = useState<{ side: Side; path: string } | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const { confirm, prompt } = useDialogs();
  const ops = provider.local;
  const [query, setQuery] = useState('');
  const [branchFilter, setBranchFilter] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [scrollTo, setScrollTo] = useState<{ sha: string; n: number } | null>(null);
  const cache = useRef(new Map<string, CommitDetail>());
  const searchRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  /** The running (or last) fetch / pull / push / clone, with live progress. */
  const [op, setOp] = useState<OpState | null>(null);
  const [opMenu, setOpMenu] = useState(false);
  const [opPanel, setOpPanel] = useState<'open' | 'collapsed' | null>(null);
  /** Fetch / pull / push clicked while another one runs: they go next, in order. */
  const [queued, setQueued] = useState<NetAction[]>([]);
  const queueRef = useRef<NetAction[]>([]);
  /** Options of a queued pull / push (merge / rebase, force). */
  const queueExtra = useRef(new Map<NetAction, NetExtra>());
  /** The fetch / pull / push running now (a ref: the queue reads it between renders). */
  const netRunning = useRef<NetAction | null>(null);
  const prefs = usePrefs();
  const [palette, setPalette] = useState(false);
  const [inspect, setInspect] = useState<{ path: string; rev?: string; tab: InspectTab } | null>(null);
  /** Open this file's diff once the selected commit's details arrive. */
  const pendingFile = useRef<string | null>(null);
  const [lastFetch, setLastFetch] = useState(0);
  const panes = useLayout();
  /** History (commit graph), the repo's pull requests or issues, or its CI (Actions). */
  const [view, setView] = useState<'history' | 'pulls' | 'issues' | 'actions' | 'compare'>('history');
  const [cmpSel, setCmpSel] = useState<CompareSel>({ base: '', head: '', direct: false });
  const [actionsSection, setActionsSection] = useState<ActionsSection>('runs');
  const [dispatchTick, setDispatchTick] = useState(0);
  const [latestRuns, setLatestRuns] = useState<WorkflowRun[] | null>(null);
  const [pullFilter, setPullFilter] = useState<PullFilter>('open');
  const [pullSel, setPullSel] = useState<number | null>(null);
  const [openPulls, setOpenPulls] = useState<PullRequest[] | null>(null);
  const [pullsError, setPullsError] = useState<string | null>(null);
  const [pullsTick, setPullsTick] = useState(0);
  const [createPull, setCreatePull] = useState<{ head?: string; base?: string } | null>(null);
  const [issueFilter, setIssueFilter] = useState<IssueFilter>('open');
  const [issueSel, setIssueSel] = useState<number | null>(null);
  const [createIssue, setCreateIssue] = useState(false);
  const [rebaseEdit, setRebaseEdit] = useState<{ from: string; plan: RebasePlan } | null>(null);
  const [reflogOpen, setReflogOpen] = useState(false);

  /** The newest undoable step, for the toast's Undo button and Ctrl+Z. */
  const lastUndo = useRef<{ id: number; undo: Undo } | null>(null);
  const toast = useCallback((kind: Toast['kind'], text: string, undo?: Undo) => {
    const id = Date.now() + Math.random();
    // Keep at most three on screen.
    setToasts((t) => [...t.slice(-2), { id, kind, text, undo }]);
    if (undo) lastUndo.current = { id, undo };
    setTimeout(() => {
      setToasts((t) => t.filter((x) => x.id !== id));
      if (lastUndo.current?.id === id) lastUndo.current = null;
    }, kind === 'err' ? 7000 : undo ? 6000 : 3500);
  }, []);

  const load = useCallback(
    async (keepSelection = false) => {
      setLoading(true);
      setError(null);
      try {
        const local = provider.local;
        const [d, w, st] = await Promise.all([
          provider.load(),
          local?.workingCopy().then(
            (x) => (setWcError(null), x),
            (e) => (setWcError(e.message), null),
          ),
          local?.stashes().catch(() => [] as Stash[]),
        ]);
        setData(d);
        if (local) {
          setWc(w ?? null);
          setStashes(st ?? []);
        }
        onLoadedRef.current(d);
        const fallback = d.repo.head?.sha ?? d.commits[0]?.sha ?? null;
        if (!keepSelection) setSelected(d.repo.changes ? WIP_SHA : fallback);
        // The uncommitted row went away (committed, stashed, discarded).
        else if (!d.repo.changes) setSelected((s) => (s === WIP_SHA ? fallback : s));
        return w ?? null;
      } catch (e: any) {
        setError(e.message || String(e));
      } finally {
        setLoading(false);
      }
      return null;
    },
    [provider],
  );

  useEffect(() => {
    cache.current.clear();
    setData(null);
    setDetail(null);
    setOpenFile(null);
    setOpenWip(null);
    setWc(null);
    load();
  }, [load]);

  // Local repos change behind our back (terminal, editor): refresh quietly
  // when the tab comes back to the front or the window regains focus.
  const loadedOnce = useRef(false);
  useEffect(() => {
    if (provider.kind !== 'local' || !active) return;
    if (loadedOnce.current) load(true);
    loadedOnce.current = true;
    let last = Date.now();
    const onFocus = () => {
      if (Date.now() - last < 2000) return;
      last = Date.now();
      load(true);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [active, provider, load]);

  // Ctrl/Cmd+F focuses commit search.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'f') {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (k === 'k' || (k === 'p' && e.shiftKey)) {
        e.preventDefault();
        setPalette((p) => !p);
      } else if (k === 'z' && !e.shiftKey && lastUndo.current) {
        // Not while typing: there Ctrl+Z belongs to the text field.
        const t = e.target as HTMLElement;
        if (t.closest('input, textarea, [contenteditable]')) return;
        e.preventDefault();
        runUndo(lastUndo.current);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]); // eslint-disable-line react-hooks/exhaustive-deps

  const hasWip = !!data?.repo.changes && provider.kind === 'local';

  // The uncommitted-changes row sits on top of HEAD as a pseudo commit.
  const commits: Commit[] = useMemo(() => {
    if (!data) return [];
    if (!hasWip) return data.commits;
    const head = data.repo.head?.sha;
    const wip: Commit = { sha: WIP_SHA, parents: head ? [head] : [], author: '', date: Date.now(), subject: '' };
    return [wip, ...data.commits];
  }, [data, hasWip]);

  const layout = useMemo(() => layoutGraph(commits), [commits]);

  const refsBySha = useMemo(() => {
    const m = new Map<string, Ref[]>();
    for (const r of data?.repo.refs ?? []) {
      if (!m.has(r.sha)) m.set(r.sha, []);
      m.get(r.sha)!.push(r);
    }
    return m;
  }, [data]);

  // A commit opened from blame / history: show that file's diff in it.
  useEffect(() => {
    const want = pendingFile.current;
    if (!want || !detail || detail.sha !== selected) return;
    pendingFile.current = null;
    const f = detail.files.find((x) => x.path === want || x.oldPath === want);
    if (f) setOpenFile(f);
  }, [detail, selected]);

  // Load details for the selected commit.
  useEffect(() => {
    if (!selected) return;
    setOpenFile(null);
    setInspect(null);
    setOpenWip(null);
    setDetailError(null);
    if (selected === WIP_SHA) {
      setDetail(null);
      setDetailLoading(false);
      return;
    }
    const hit = cache.current.get(selected);
    if (hit) {
      setDetail(hit);
      setDetailLoading(false);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    const t = setTimeout(() => {
      provider
        .getCommit(selected)
        .then((d) => {
          cache.current.set(selected, d);
          if (!cancelled) setDetail(d);
        })
        .catch((e) => !cancelled && setDetailError(e.message))
        .finally(() => !cancelled && setDetailLoading(false));
    }, 120); // small debounce so arrow-key scrolling doesn't spam the API
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [selected, provider]);

  const jump = useCallback(
    (sha: string) => {
      if (!layout.index.has(sha)) {
        toast('err', 'That commit is older than what is loaded.');
        return;
      }
      setSelected(sha);
      setScrollTo({ sha, n: Date.now() });
    },
    [layout, toast],
  );

  /** Run a local git operation: busy state, a toast, and a reload. */
  const run: Run = useCallback(
    async (what, fn, opts = {}) => {
      setBusy(what);
      busyRef.current = true;
      try {
        // Stage / unstage: remember the index so Undo puts it back exactly.
        const tree = opts.undoIndex && provider.local ? await provider.local.indexSnapshot().catch(() => null) : null;
        const out = await fn();
        const okText = typeof opts.ok === 'function' ? opts.ok(out) : opts.ok;
        const local = provider.local;
        const undo: Undo | undefined = tree && local
          ? { run: () => local.indexRestore(tree) }
          : opts.undo;
        if (okText) toast('ok', okText, undo);
        if (opts.reload !== false) await load(true);
        return true;
      } catch (e: any) {
        const after = opts.reload !== false ? await load(true) : null;
        if (after?.state && after.conflicted.length) {
          // merge / rebase / cherry-pick stopped on conflicts: show where to fix them.
          toast('err', `${opTitle(after.state)} stopped with conflicts in ${after.conflicted.length} file${after.conflicted.length === 1 ? '' : 's'}. Resolve them under Uncommitted changes, then continue.`);
          setSelected(WIP_SHA);
        } else toast('err', e.message || String(e));
        return false;
      } finally {
        setBusy(null);
        busyRef.current = false;
      }
    },
    [load, toast, provider],
  );

  async function runUndo(t: { id: number; undo: Undo }) {
    setToasts((ts) => ts.filter((x) => x.id !== t.id));
    if (lastUndo.current?.id === t.id) lastUndo.current = null;
    setBusy('undo');
    try {
      await t.undo.run();
      toast('ok', 'Undone');
    } catch (e: any) {
      toast('err', `Couldn’t undo: ${e.message || e}`);
    } finally {
      setBusy(null);
      await load(true);
    }
  }

  const openMenu = useCallback((e: React.MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, items });
  }, []);

  const headName = data?.repo.head?.branch ?? 'HEAD';

  /** The branch most things get merged into: the default branch as this repo knows it. */
  function mainBranch(): string {
    const refs = data?.repo.refs ?? [];
    const def = data?.repo.defaultBranch ?? refs.find((r) => r.isDefault)?.name;
    if (def && refs.some((r) => r.name === def)) return def;
    for (const n of ['main', 'master', 'origin/main', 'origin/master', 'develop']) if (refs.some((r) => r.name === n)) return n;
    return refs.find((r) => r.kind !== 'tag')?.name ?? '';
  }

  /** Open the Compare view. No head: what's checked out (local) or keep what was there. */
  function openCompare(head?: string, base?: string) {
    const cur = provider.kind === 'local' ? data?.repo.head?.branch ?? data?.repo.head?.sha ?? '' : '';
    const main = mainBranch();
    let h = head ?? (cmpSel.head || cur);
    const b = base ?? (cmpSel.base || main);
    if (head === undefined && !cmpSel.head && (!h || h === b)) {
      // On the main branch: compare the branch worked on most recently instead.
      const other = [...(data?.repo.refs ?? [])]
        .filter((r) => r.kind !== 'tag' && r.name !== b && !r.name.endsWith('/HEAD') && r.sha !== data?.repo.refs.find((x) => x.name === b)?.sha)
        .sort((x, y) => (x.kind === 'local' ? 0 : 1) - (y.kind === 'local' ? 0 : 1) || (y.date ?? 0) - (x.date ?? 0))[0];
      if (other) h = other.name;
    }
    setCmpSel({ ...cmpSel, base: b === h ? '' : b, head: h });
    setView('compare');
  }

  const editorHint = prefs.editor === 'custom' ? `\n${prefs.editorCommand || 'Custom command (set it in Settings)'}` : prefs.editor && prefs.editor !== 'auto' ? '' : '\nVS Code or another editor found on this computer (change it in Settings)';
  function openEditor(file?: string) {
    ops?.openInEditor(file).catch((e) => toast('err', e.message || String(e)));
  }
  function openTerminal() {
    ops?.openTerminal().catch((e) => toast('err', e.message || String(e)));
  }
  /** Undo for a detached checkout: back to the branch (or commit) we were on. */
  const backToHead = (): Undo | undefined => {
    const h = data?.repo.head;
    if (!ops || !h) return undefined;
    if (h.branch && provider.checkout) return { run: () => provider.checkout!({ kind: 'local', name: h.branch!, sha: h.sha ?? '' }) };
    return h.sha ? { run: () => ops.checkoutCommit(h.sha!) } : undefined;
  };
  const opBusy = !!wc?.state;

  async function newBranch(at: string, atLabel: string) {
    if (!ops) return;
    const r = await prompt({
      title: 'Create branch',
      body: <>New branch at <code>{atLabel}</code></>,
      label: 'Name',
      placeholder: 'feature/my-change',
      validate: refNameProblem,
      checkbox: { label: 'Check it out', initial: true },
      confirm: 'Create branch',
    });
    if (!r) return;
    run('Branch', () => ops.createBranch(r.value, at, r.checked), { ok: r.checked ? `Switched to new branch ${r.value}` : `Created ${r.value}` });
  }

  /** The remote tags go to by default: the checked-out branch's, else origin, else the first. */
  function tagRemote(): string | undefined {
    const names = (data?.repo.remotes ?? []).map((r) => r.name);
    const up = headRef?.upstream ? names.filter((n) => headRef.upstream!.startsWith(n + '/')).sort((a, b) => b.length - a.length)[0] : undefined;
    return up ?? (names.includes('origin') ? 'origin' : names[0]);
  }

  async function newTag(at: string, atLabel: string) {
    if (!ops) return;
    const remote = tagRemote();
    const r = await prompt({
      title: 'Create tag',
      body: <>New tag at <code>{atLabel}</code></>,
      label: 'Name',
      placeholder: 'v1.2.0',
      validate: refNameProblem,
      checkbox: remote ? { label: `Push it to ${remote}`, hint: `git push ${remote} refs/tags/<name>` } : undefined,
      confirm: 'Create tag',
    });
    if (!r) return;
    const ok = await run('Tag', () => ops.createTag(r.value, at), { ok: `Tagged ${r.value}` });
    if (ok && r.checked && remote) pushTag(remote, r.value);
  }

  /**
   * A tag push / delete on a remote: shown with live progress like a push,
   * one at a time with fetch / pull / push.
   */
  async function tagNet(title: string, fn: (opId: string) => Promise<{ output: string; via?: string }>, okMsg: string): Promise<boolean> {
    if (netRunning.current || busyRef.current) {
      toast('err', 'Wait for the running operation to finish, then try again.');
      return false;
    }
    setBusy('push');
    netRunning.current = 'push';
    try {
      const { via } = await withProgress('push', title, fn);
      toast('ok', via ? `${okMsg} · using ${via}` : okMsg);
      return true;
    } catch (e: any) {
      if (isCancelled(e)) {
        toast('ok', 'Cancelled');
        setOpPanel(null);
      } else toast('err', e.message || String(e));
      return false;
    } finally {
      setBusy(null);
      netRunning.current = null;
      await load(true);
    }
  }

  function pushTag(remote: string, name: string) {
    if (!ops) return;
    if (!name) return void tagNet(`Pushing all tags to ${remote}`, (opId) => ops.pushTag(remote, '', opId), `Pushed all tags to ${remote}`);
    tagNet(`Pushing tag ${name} to ${remote}`, (opId) => ops.pushTag(remote, name, opId), `Pushed ${name} to ${remote}`);
  }

  async function deleteTagOnServer(remote: string, name: string) {
    if (!ops) return;
    const v = await confirm({
      title: `Delete tag ${name} on ${remote}?`,
      body: <>The tag is removed from the server for everyone. Your local tag {name} is kept. Releases on the server that use it may break.</>,
      confirm: 'Delete on server',
      danger: true,
    });
    if (v) tagNet(`Deleting tag ${name} on ${remote}`, (opId) => ops.deleteRemoteTag(remote, name, opId), `Deleted ${name} on ${remote}`);
  }

  async function deleteTag(r: Ref) {
    if (!ops) return;
    const remote = tagRemote();
    const v = await confirm({
      title: `Delete tag ${r.name}?`,
      body: remote ? <>Only the tag on this computer is deleted unless you tick the box.</> : undefined,
      checkbox: remote ? { label: `Also delete it on ${remote}`, hint: `git push ${remote} --delete refs/tags/${r.name}` } : undefined,
      confirm: 'Delete',
      danger: true,
    });
    if (!v) return;
    // Server first: the local tag is what says which commit it was.
    if (v.checked && remote && !(await tagNet(`Deleting tag ${r.name} on ${remote}`, (opId) => ops.deleteRemoteTag(remote, r.name, opId), `Deleted ${r.name} on ${remote}`))) return;
    run('Delete', () => ops.deleteTag(r.name), { ok: `Deleted tag ${r.name}`, undo: { run: () => ops.createTag(r.name, r.sha) } });
  }

  function merge(rev: string, label: string) {
    if (!ops) return;
    run('Merge', () => ops.merge(rev), { ok: (o) => (/Already up to date/i.test(String(o)) ? 'Already up to date' : `Merged ${label} into ${headName}`) });
  }

  async function rebase(onto: string, label: string) {
    if (!ops) return;
    const ok = await confirm({
      title: `Rebase ${headName} onto ${label}?`,
      body: (
        <>
          Your commits on <b>{headName}</b> that aren't in <b>{label}</b> are replayed on top of it, one by one. This rewrites them, so
          if <b>{headName}</b> is already pushed you'll need to force-push. If a commit conflicts, you can fix it, skip it or abort.
        </>
      ),
      confirm: 'Rebase',
    });
    if (ok) run('Rebase', () => ops.rebase(onto), { ok: `Rebased ${headName} onto ${label}` });
  }

  async function reset(c: Commit, mode: ResetMode) {
    if (!ops) return;
    const short = c.sha.slice(0, 7);
    if (mode === 'hard') {
      const ok = await confirm({
        title: `Hard reset ${headName} to ${short}?`,
        body: `${headName} moves to "${c.subject}", and every uncommitted change is thrown away. Commits after it are no longer on the branch. This can’t be undone from here.`,
        confirm: 'Reset and discard',
        danger: true,
      });
      if (!ok) return;
    }
    run('Reset', () => ops.reset(c.sha, mode), { ok: `${headName} reset to ${short}` });
  }

  /** Open the interactive rebase editor for the commits from `c` up to HEAD. */
  async function editHistory(c: Commit) {
    if (!ops) return;
    try {
      setRebaseEdit({ from: c.sha, plan: await ops.rebasePlan(c.sha) });
    } catch (e: any) {
      toast('err', e.message || String(e));
    }
  }

  function rewriteHistory(from: string, steps: RebaseStep[]) {
    if (!ops) return;
    const before = data?.repo.head?.sha;
    const kept = steps.filter((s) => s.action === 'pick' || s.action === 'reword').length;
    setRebaseEdit(null);
    run('Rebase', () => ops.rebaseInteractive(from, steps), {
      ok: `Rewrote ${headName}: ${steps.length} commit${steps.length === 1 ? '' : 's'} → ${kept}`,
      // Back to where the branch was; uncommitted changes stay (reset --keep).
      undo: before ? { run: () => ops.reset(before, 'keep') } : undefined,
    });
  }

  /** Take back the last commit: changes stay staged, its message goes back in the commit box. */
  async function undoLastCommit() {
    if (!ops) return;
    let info;
    try {
      info = await ops.headInfo();
    } catch (e: any) {
      toast('err', e.message || String(e));
      return;
    }
    if (info.merge) {
      toast('err', 'The last commit is a merge. To take it back, reset to one of its parents from the history’s right-click menu.');
      return;
    }
    const subject = info.message.split('\n')[0];
    const ok = await confirm({
      title: 'Undo last commit?',
      body: (
        <>
          “{subject}” is taken off <b>{headName}</b>. Its changes go back to Staged and its message into the commit box, so you can change
          them and commit again.
          {info.pushed && <><br /><br /><b>It’s already pushed.</b> Committing again and pushing will need a force-push.</>}
          {info.root && <><br /><br />It’s the first commit, so {headName} will have no commits until you commit again.</>}
        </>
      ),
      confirm: 'Undo commit',
    });
    if (!ok) return;
    const sha = info.sha;
    let message = '';
    const done = await run('Undo commit', async () => (message = await ops.undoCommit(sha)), {
      ok: 'Commit undone; its changes are staged',
      undo: { run: () => ops.reset(sha, 'soft') },
    });
    if (done) {
      setCommitDraft(provider.key, message);
      setSelected(WIP_SHA);
    }
  }

  function reflogAction(what: ReflogAction, e: ReflogEntry) {
    if (!ops) return;
    const short = e.sha.slice(0, 7);
    setReflogOpen(false);
    if (what === 'show') return jump(e.sha);
    if (what === 'branch') return newBranch(e.sha, `${short} ${e.subject}`);
    if (what === 'cherry-pick') return run('Cherry-pick', () => ops.cherryPick(e.sha), { ok: `Cherry-picked ${short} onto ${headName}` });
    if (what === 'checkout') return run('Checkout', () => ops.checkoutCommit(e.sha), { ok: `Checked out ${short}`, undo: backToHead() });
    const before = data?.repo.head?.sha;
    run('Reset', () => ops.reset(e.sha, 'keep'), {
      ok: `${headName} reset to ${short}`,
      undo: before ? { run: () => ops.reset(before, 'keep') } : undefined,
    });
  }

  const hostOf = (url?: string) => {
    try {
      return url ? new URL(url).host : '';
    } catch {
      return '';
    }
  };

  /** Which remote a remote ref like "origin/feature" lives on, and how to name it. */
  function serverTarget(name: string) {
    const remote = ops ? (data?.repo.remotes ?? []).filter((x) => name.startsWith(x.name + '/')).sort((a, b) => b.name.length - a.name.length)[0] : undefined;
    const branch = remote ? name.slice(remote.name.length + 1) : name;
    const where = remote ? remote.name : provider.kind === 'github' ? 'GitHub' : hostOf(data?.repo.webUrl) || 'the server';
    const closesPulls = provider.kind === 'github' || /github\.com/i.test(remote?.url ?? '');
    return { remote, branch, where, closesPulls };
  }

  /** Delete a local branch and its copy on the server in one go. */
  async function deleteLocalAndServer(local: Ref) {
    const del = provider.deleteRemoteBranch;
    const up = local.upstream;
    if (!ops || !del || !up || local.isHead) return;
    const { branch, where, closesPulls } = serverTarget(up);
    const v = await confirm({
      title: `Delete ${local.name} here and on ${where}?`,
      body: (
        <>
          The branch is removed from your computer and from the server for everyone who uses it{closesPulls ? ', and open pull requests from it are closed' : ''}. This can’t be undone from GitJar.
        </>
      ),
      checkboxes: [
        { label: <>Delete local branch <b>{local.name}</b></>, initial: true, hint: 'git branch -d' },
        { label: <>Delete <b>{up}</b> on {where}</>, initial: true, hint: 'git push --delete' },
      ],
      needsCheck: true,
      checkbox: { label: 'Delete even if it has commits not merged anywhere', hint: 'git branch -D' },
      confirm: 'Delete',
      danger: true,
    });
    if (!v) return;
    const [here, there] = v.checks;
    const done = here && there ? (branch === local.name ? `Deleted ${branch} here and on ${where}` : `Deleted ${local.name} here and ${branch} on ${where}`) : here ? `Deleted ${local.name}` : `Deleted ${branch} on ${where}`;
    run(
      'Delete',
      async () => {
        // Local first: if git refuses (unmerged commits), the server copy is still there.
        if (here) await ops.deleteBranch(local.name, v.checked);
        return there ? del(up) : undefined;
      },
      {
        ok: (o) => {
          const via = (o as { via?: string } | undefined)?.via;
          return via ? `${done} · using ${via}` : done;
        },
      },
    );
  }

  /** Delete a branch on the server, after saying what that means. */
  async function deleteOnServer(name: string) {
    const del = provider.deleteRemoteBranch;
    if (!del || !data) return;
    const isLocalRepo = !!ops;
    const { remote, branch, where } = serverTarget(name);
    const tracking = isLocalRepo ? data.repo.refs.filter((x) => x.kind === 'local' && x.upstream === name).map((x) => x.name) : [];
    const ok = await confirm({
      title: `Delete ${branch} on ${where}?`,
      body: (
        <>
          The branch is removed from the server for everyone who uses it{provider.kind === 'github' || /github\.com/i.test(remote?.url ?? '') ? ', and open pull requests from it are closed' : ''}.
          {tracking.length ? <> Your local branch <b>{tracking.join(', ')}</b> is kept.</> : null} This can’t be undone from GitJar.
        </>
      ),
      confirm: 'Delete on server',
      danger: true,
    });
    if (!ok) return;
    run('Delete', () => del(name), {
      ok: (o) => {
        const via = (o as { via?: string } | undefined)?.via;
        return via ? `Deleted ${branch} on ${where} · using ${via}` : `Deleted ${branch} on ${where}`;
      },
    });
  }

  function refMenu(e: React.MouseEvent, r: Ref) {
    const items = refMenuItems(r);
    if (items) openMenu(e, items);
  }

  /** The right-click menu of a branch or tag, wherever it's clicked: sidebar, graph pill, or the HEAD commit. */
  function refMenuItems(r: Ref): MenuItem[] | undefined {
    if (!data) return;
    const name = r.name;
    if (!ops) {
      // Hosted repo: only what its API can do.
      const items: MenuItem[] = [{ heading: name }];
      if (pullHost) {
        const pr = pullFor(r);
        if (pr) items.push({ label: `Show pull request #${pr.number}`, icon: <IconPull size={14} />, onClick: () => showPull(pr.number) });
        else if (r.kind !== 'tag' && !r.isDefault) items.push({ label: 'New pull request…', icon: <IconPull size={14} />, onClick: () => setCreatePull({ head: r.name }) });
        if (items.length > 1) items.push({ separator: true });
      }
      if (r.kind !== 'tag' && provider.deleteRemoteBranch) {
        items.push({
          label: 'Delete branch on server…',
          icon: <IconTrash size={14} />,
          danger: true,
          disabled: !!busy || !!r.isDefault,
          hint: r.isDefault ? 'The default branch can’t be deleted' : undefined,
          onClick: () => deleteOnServer(name),
        });
        items.push({ separator: true });
      }
      if (provider.compare) {
        const main = mainBranch();
        items.push({ label: name === main ? 'Compare…' : `Compare with ${main}`, icon: <IconCompare size={14} />, onClick: () => openCompare(name, name === main ? '' : main) });
      }
      items.push({ label: 'Copy name', icon: <IconCopy size={14} />, onClick: () => navigator.clipboard?.writeText(name) });
      return items;
    }
    const isHead = !!r.isHead;
    const items: MenuItem[] = [{ heading: name }];
    if (!isHead && r.kind !== 'tag') items.push({ label: `Check out ${shortName(r)}`, icon: <IconBranch size={14} />, onClick: () => checkout(r), disabled: !!busy });
    if (r.kind === 'tag') items.push({ label: 'Check out (detached)', icon: <IconBranch size={14} />, onClick: () => run('Checkout', () => ops.checkoutCommit(r.sha), { ok: `Checked out ${name}`, undo: backToHead() }) });
    if (r.kind === 'tag') {
      const remotes = (data.repo.remotes ?? []).map((x) => x.name);
      if (remotes.length) items.push({ separator: true });
      for (const rm of remotes) items.push({ label: `Push to ${rm}`, icon: <IconUp size={14} />, disabled: !!busy, hint: `git push ${rm} tag`, onClick: () => pushTag(rm, name) });
      for (const rm of remotes) items.push({ label: `Delete on ${rm}…`, icon: <IconTrash size={14} />, danger: true, disabled: !!busy, hint: 'git push --delete', onClick: () => deleteTagOnServer(rm, name) });
      items.push({ label: 'Delete…', icon: <IconTrash size={14} />, danger: true, disabled: !!busy, onClick: () => deleteTag(r) });
    }
    if (!isHead) {
      items.push({ separator: true });
      items.push({ label: `Merge ${name} into ${headName}`, icon: <IconMerge size={14} />, onClick: () => merge(name, name), disabled: opBusy });
      items.push({ label: `Rebase ${headName} onto ${name}…`, icon: <IconRebase size={14} />, onClick: () => rebase(name, name), disabled: opBusy || !data.repo.head?.branch });
    }
    items.push({ separator: true });
    items.push({ label: 'Create branch here…', icon: <IconPlus size={14} />, onClick: () => newBranch(r.sha, name) });
    if (r.kind === 'local') {
      items.push({
        label: 'Rename…',
        icon: <IconPencil size={14} />,
        onClick: async () => {
          const v = await prompt({ title: `Rename ${name}`, label: 'New name', initial: name, validate: refNameProblem, confirm: 'Rename' });
          if (v && v.value !== name) run('Rename', () => ops.renameBranch(name, v.value), { ok: `Renamed to ${v.value}` });
        },
      });
      if (!isHead) {
        items.push({
          label: 'Delete…',
          icon: <IconTrash size={14} />,
          danger: true,
          onClick: async () => {
            const v = await confirm({
              title: `Delete branch ${name}?`,
              body: r.upstream ? `Only the local branch is deleted; ${r.upstream} stays on the remote.` : 'This branch has no remote copy.',
              checkbox: { label: 'Delete even if it has commits not merged anywhere', hint: 'git branch -D' },
              confirm: 'Delete',
              danger: true,
            });
            if (v) run('Delete', () => ops.deleteBranch(name, v.checked), { ok: `Deleted ${name}` });
          },
        });
        if (r.upstream && !r.gone && provider.deleteRemoteBranch) {
          items.push({
            label: `Delete here and on ${serverTarget(r.upstream).where}…`,
            icon: <IconTrash size={14} />,
            danger: true,
            disabled: !!busy,
            hint: `Deletes ${name} and ${r.upstream} together`,
            onClick: () => deleteLocalAndServer(r),
          });
        }
      }
      if (isHead && r.upstream && !r.gone && provider.action) {
        items.push({ label: `Force push to ${r.upstream}…`, icon: <IconUp size={14} />, danger: true, disabled: !!busy, hint: 'git push --force-with-lease', onClick: () => forcePush() });
      }
      if (r.upstream && !r.gone && provider.deleteRemoteBranch) {
        const up = r.upstream;
        items.push({ label: `Delete ${up} on server…`, icon: <IconTrash size={14} />, danger: true, disabled: !!busy, onClick: () => deleteOnServer(up) });
      }
    }
    if (r.kind === 'remote' && provider.deleteRemoteBranch && !/\/HEAD$/.test(name)) {
      items.push({ separator: true });
      items.push({ label: 'Delete on server…', icon: <IconTrash size={14} />, danger: true, disabled: !!busy, hint: 'git push --delete', onClick: () => deleteOnServer(name) });
      const local = data.repo.refs.find((x) => x.kind === 'local' && x.upstream === name && !x.isHead);
      if (local) {
        items.push({ label: `Delete on server and local ${local.name}…`, icon: <IconTrash size={14} />, danger: true, disabled: !!busy, onClick: () => deleteLocalAndServer(local) });
      }
    }
    const pr = pullFor(r);
    const branch = pullHost ? serverBranch(r) : undefined;
    if (pr || branch) items.push({ separator: true });
    if (pr) items.push({ label: `Show pull request #${pr.number}`, icon: <IconPull size={14} />, onClick: () => showPull(pr.number) });
    else if (branch) items.push({ label: 'New pull request…', icon: <IconPull size={14} />, onClick: () => setCreatePull({ head: branch }) });
    items.push({ separator: true });
    if (isHead) {
      const main = mainBranch();
      items.push({ label: main && main !== name ? `Compare with ${main}` : 'Compare…', icon: <IconCompare size={14} />, onClick: () => openCompare(name, main !== name ? main : '') });
    } else {
      items.push({ label: `Compare with ${headName}`, icon: <IconCompare size={14} />, hint: `What ${name} has that ${headName} doesn’t`, onClick: () => openCompare(name, data.repo.head?.branch ?? data.repo.head?.sha ?? 'HEAD') });
    }
    items.push({ label: 'Copy name', icon: <IconCopy size={14} />, onClick: () => navigator.clipboard?.writeText(name) });
    return items;
  }

  /** Right-click on a remote's heading in the sidebar. */
  function remoteMenu(e: React.MouseEvent, name: string) {
    if (!ops || !data) return;
    const remotes = data.repo.remotes ?? [];
    const url = remotes.find((x) => x.name === name)?.url ?? '';
    const taken = remotes.map((x) => x.name);
    const tracking = data.repo.refs.filter((x) => x.kind === 'local' && x.upstream?.startsWith(name + '/')).map((x) => x.name);
    const items: MenuItem[] = [{ heading: url ? `${name} · ${url}` : name }];
    items.push({
      label: 'Change address…',
      icon: <IconPencil size={14} />,
      disabled: !!busy,
      hint: 'git remote set-url',
      onClick: async () => {
        const v = await prompt({
          title: `Change the address of ${name}`,
          body: 'Use this when the repository moved, or to switch between HTTPS and SSH. Branches and tracking stay as they are.',
          label: 'Address',
          initial: url,
          placeholder: 'https://github.com/owner/repo.git',
          validate: remoteUrlProblem,
          confirm: 'Save',
        });
        if (v && v.value !== url) {
          run('Remote', () => ops.setRemoteUrl(name, v.value), { ok: `${name} now points at ${v.value}`, undo: url ? { run: () => ops.setRemoteUrl(name, url) } : undefined });
        }
      },
    });
    items.push({
      label: 'Rename…',
      icon: <IconPencil size={14} />,
      disabled: !!busy,
      hint: 'git remote rename',
      onClick: async () => {
        const v = await prompt({
          title: `Rename remote ${name}`,
          body: tracking.length ? <>Its branches and the branches that track it (<b>{tracking.join(', ')}</b>) follow the new name.</> : undefined,
          label: 'New name',
          initial: name,
          validate: (x) => remoteNameProblem(x, taken, name),
          confirm: 'Rename',
        });
        if (v && v.value !== name) {
          run('Remote', () => ops.renameRemote(name, v.value), { ok: `Renamed ${name} to ${v.value}`, undo: { run: () => ops.renameRemote(v.value, name) } });
        }
      },
    });
    items.push({ label: 'Copy address', icon: <IconCopy size={14} />, disabled: !url, onClick: () => navigator.clipboard?.writeText(url) });
    items.push({ separator: true });
    items.push({ label: 'Add remote…', icon: <IconPlus size={14} />, disabled: !!busy, onClick: () => setAddingRemote(true) });
    items.push({ separator: true });
    items.push({
      label: 'Remove…',
      icon: <IconTrash size={14} />,
      danger: true,
      disabled: !!busy,
      hint: 'git remote remove',
      onClick: async () => {
        const ok = await confirm({
          title: `Remove remote ${name}?`,
          body: (
            <>
              GitJar stops fetching from and pushing to <b>{name}</b>{url ? <> (<code>{url}</code>)</> : null}, and its branches leave the sidebar.
              {tracking.length ? <> <b>{tracking.join(', ')}</b> will no longer track it.</> : null} Nothing on the server is deleted, and your local branches are kept.
            </>
          ),
          confirm: 'Remove remote',
          danger: true,
        });
        if (ok) run('Remote', () => ops.removeRemote(name), { ok: `Removed ${name}`, undo: url ? { label: 'Add it back', run: () => ops.addRemote(name, url) } : undefined });
      },
    });
    openMenu(e, items);
  }

  async function addRemote(name: string, url: string, fetch: boolean) {
    if (!ops) return;
    setAddingRemote(false);
    const added = await run('Remote', () => ops.addRemote(name, url), { ok: fetch ? undefined : `Added ${name}`, undo: { run: () => ops.removeRemote(name) } });
    if (added && fetch) await runAction('fetch');
  }

  function commitMenu(e: React.MouseEvent, c: Commit) {
    if (!ops || !data) return;
    if (c.sha === WIP_SHA) {
      openMenu(e, [
        { heading: 'Uncommitted changes' },
        {
          label: 'Stash all changes…',
          icon: <IconStash size={14} />,
          disabled: opBusy,
          onClick: async () => {
            const r = await prompt({ title: 'Stash all changes', label: 'Message (optional)', optional: true, confirm: 'Stash' });
            if (r) run('Stash', () => ops.stashPush({ message: r.value }), { ok: 'Changes stashed' });
          },
        },
        { label: 'Stage all', icon: <IconPlus size={14} />, onClick: () => run('Stage', () => ops.stage(), { ok: 'Staged everything', undoIndex: true }) },
        {
          label: 'Discard all changes…',
          icon: <IconTrash size={14} />,
          danger: true,
          onClick: async () => {
            const ok = await confirm({
              title: 'Discard all uncommitted changes?',
              body: 'Every change, staged or not, is thrown away and new files are deleted. Your folder goes back to the last commit. This can’t be undone. (Stash instead if you might want them later.)',
              confirm: 'Discard everything',
              danger: true,
            });
            const all = [...(wc?.staged ?? []), ...(wc?.unstaged ?? [])].flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]));
            if (ok && all.length) run('Discard', () => ops.discard([...new Set(all)], false), { ok: 'All changes discarded' });
          },
        },
      ]);
      return;
    }
    const short = c.sha.slice(0, 7);
    const isHead = c.sha === data.repo.head?.sha;
    const isMerge = c.parents.length > 1;
    const onBranch = !!data.repo.head?.branch;
    const headUpstream = data.repo.refs.find((r) => r.isHead)?.upstream;
    // The current branch's own upstream on the same commit isn't something to check out or merge.
    const branches = (refsBySha.get(c.sha) ?? []).filter((r) => r.kind !== 'tag' && !r.isHead && !(isHead && r.name === headUpstream));
    const items: MenuItem[] = [{ heading: `${short} ${c.subject}` }];
    const target = branches.find((r) => r.kind === 'local') ?? branches[0];
    if (target) {
      items.push({ label: `Check out ${shortName(target)}`, icon: <IconBranch size={14} />, onClick: () => checkout(target) });
      items.push({ label: `Merge ${target.name} into ${headName}`, icon: <IconMerge size={14} />, onClick: () => merge(target.name, target.name), disabled: opBusy });
      items.push({ label: `Rebase ${headName} onto ${target.name}…`, icon: <IconRebase size={14} />, onClick: () => rebase(target.name, target.name), disabled: opBusy || !onBranch });
      items.push({ separator: true });
    }
    if (!isHead) {
      items.push({
        label: `Cherry-pick onto ${headName}`,
        icon: <IconCherry size={14} />,
        disabled: isMerge || opBusy,
        hint: isMerge ? 'Merge commits can’t be cherry-picked here' : 'Copy this commit’s changes onto the current branch as a new commit',
        onClick: () => run('Cherry-pick', () => ops.cherryPick(c.sha), { ok: `Cherry-picked ${short} onto ${headName}` }),
      });
      if (!target) {
        items.push({ label: `Merge ${short} into ${headName}`, icon: <IconMerge size={14} />, onClick: () => merge(c.sha, short), disabled: opBusy });
        items.push({ label: `Rebase ${headName} onto ${short}…`, icon: <IconRebase size={14} />, onClick: () => rebase(c.sha, short), disabled: opBusy || !onBranch });
      }
    }
    items.push({
      label: 'Revert commit',
      icon: <IconUndo size={14} />,
      disabled: isMerge || opBusy,
      hint: 'Add a new commit that undoes this one',
      onClick: () => run('Revert', () => ops.revert(c.sha), { ok: `Reverted ${short}` }),
    });
    items.push({
      label: isHead ? 'Edit recent commits… (interactive rebase)' : `Edit commits from here to ${headName}… (interactive rebase)`,
      icon: <IconRebase size={14} />,
      disabled: isMerge || opBusy,
      hint: isMerge ? 'Start after the merge commit' : 'Reorder, squash, fixup, reword or drop this commit and the newer ones',
      onClick: () => editHistory(c),
    });
    if (isHead) {
      items.push({
        label: 'Undo this commit, keep its changes',
        icon: <IconUndo size={14} />,
        disabled: isMerge || opBusy,
        hint: 'git reset --soft HEAD~1: the changes go back to Staged and the message to the commit box',
        onClick: () => undoLastCommit(),
      });
    }
    if (!isHead) {
      items.push({ separator: true });
      items.push({ label: `Reset ${headName} here, keep changes staged`, icon: <IconReset size={14} />, onClick: () => reset(c, 'soft'), disabled: opBusy, hint: 'git reset --soft' });
      items.push({ label: `Reset ${headName} here, keep changes unstaged`, icon: <IconReset size={14} />, onClick: () => reset(c, 'mixed'), disabled: opBusy, hint: 'git reset --mixed' });
      items.push({ label: `Reset ${headName} here, discard changes…`, icon: <IconReset size={14} />, danger: true, onClick: () => reset(c, 'hard'), disabled: opBusy, hint: 'git reset --hard' });
    }
    items.push({ separator: true });
    items.push({ label: 'Create branch here…', icon: <IconPlus size={14} />, onClick: () => newBranch(c.sha, short) });
    items.push({ label: 'Create tag here…', icon: <IconTag size={14} />, onClick: () => newTag(c.sha, short) });
    if (!isHead) items.push({ label: 'Check out this commit (detached)', icon: <IconBranch size={14} />, onClick: () => run('Checkout', () => ops.checkoutCommit(c.sha), { ok: `Checked out ${short}`, undo: backToHead() }) });
    if (!isHead) items.push({ label: `Compare with ${headName}`, icon: <IconCompare size={14} />, onClick: () => openCompare(c.sha, data.repo.head?.branch ?? data.repo.head?.sha ?? 'HEAD') });
    items.push({ label: 'Copy commit id', icon: <IconCopy size={14} />, onClick: () => navigator.clipboard?.writeText(c.sha) });
    // On the HEAD commit, the current branch's own options follow, so they're
    // one right-click away without finding the branch in the sidebar.
    const headRef = isHead && onBranch ? data.repo.refs.find((r) => r.kind === 'local' && r.isHead) : undefined;
    const branchItems = headRef ? refMenuItems(headRef) : undefined;
    if (branchItems) {
      items.push({ separator: true });
      // Its "Create branch here" would repeat the commit's own.
      items.push(...branchItems.filter((it) => !('label' in it && it.label === 'Create branch here…')).filter((it, i, all) => !('separator' in it && 'separator' in (all[i - 1] ?? { separator: true }))));
    }
    openMenu(e, items);
  }

  function stashMenu(e: React.MouseEvent, st: Stash) {
    if (!ops) return;
    const label = st.message.replace(/^On [^:]+: /, '');
    openMenu(e, [
      { heading: `${st.name} ${label}` },
      { label: 'Pop (apply and remove)', icon: <IconDown size={14} />, onClick: () => run('Pop', () => ops.stashPop(st.name), { ok: 'Stash applied and removed' }) },
      { label: 'Apply (keep the stash)', icon: <IconDown size={14} />, onClick: () => run('Apply', () => ops.stashApply(st.name), { ok: 'Stash applied' }) },
      { separator: true },
      { label: 'Create branch from it…', icon: <IconPlus size={14} />, onClick: () => newBranch(st.sha, st.name), hint: 'A branch at the stash commit' },
      {
        label: 'Drop…',
        icon: <IconTrash size={14} />,
        danger: true,
        onClick: async () => {
          const ok = await confirm({ title: 'Drop this stash?', body: <>“{label}” is deleted. This can’t be undone from here.</>, confirm: 'Drop', danger: true });
          if (ok) run('Drop', () => ops.stashDrop(st.name), { ok: 'Stash dropped' });
        },
      },
    ]);
  }

  // The working-copy file in the diff view tracks the newest status. When it
  // moves to the other list (staged it all), follow it; when it's gone, close.
  const wipFile = useMemo(() => {
    if (!openWip || !wc) return null;
    const find = (side: Side) => wc[side].find((f) => f.path === openWip.path);
    const here = find(openWip.side);
    if (here) return { side: openWip.side, file: here };
    for (const side of ['unstaged', 'staged', 'conflicted'] as Side[]) {
      const f = find(side);
      if (f) return { side, file: f };
    }
    return null;
  }, [openWip, wc]);

  const staging: Staging | undefined =
    ops && wipFile
      ? {
          side: wipFile.side,
          busy: !!busy,
          onPatch: async (patch, mode, what) => {
            if (mode === 'discard') {
              const ok = await confirm({ title: `Discard ${what}?`, body: 'Those changes are thrown away. This can’t be undone.', confirm: 'Discard', danger: true });
              if (!ok) return;
            }
            run(mode, () => ops.applyPatch(patch, { cached: mode !== 'discard', reverse: mode !== 'stage' }), mode === 'discard' ? {} : { ok: `${mode === 'stage' ? 'Staged' : 'Unstaged'} ${what}`, undoIndex: true });
          },
          onFile: async (action) => {
            const f = wipFile.file;
            const paths = f.oldPath ? [f.path, f.oldPath] : [f.path];
            const name = f.path.split('/').pop();
            if (action === 'stage') run('Stage', () => ops.stage(paths), { ok: `Staged ${name}`, undoIndex: true });
            else if (action === 'unstage') run('Unstage', () => ops.unstage(paths), { ok: `Unstaged ${name}`, undoIndex: true });
            else {
              const untracked = f.status === 'untracked';
              const ok = await confirm({
                title: untracked ? `Delete ${f.path}?` : `Discard changes to ${f.path}?`,
                body: untracked ? 'It’s a new file, so it is deleted from disk. This can’t be undone.' : 'Your unstaged edits are thrown away. This can’t be undone.',
                confirm: untracked ? 'Delete' : 'Discard',
                danger: true,
              });
              if (ok) run('Discard', () => ops.discard(paths, true), { ok: untracked ? `Deleted ${f.path}` : `Discarded changes to ${f.path}` });
            }
          },
        }
      : undefined;

  // Pull / push access: checked quietly in the background, shown as a light
  // next to Push. The popover opens on click, or by itself after a sign-in failure.
  const [access, setAccess] = useState<{ reason?: string } | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [initing, setIniting] = useState(false);
  const [addingRemote, setAddingRemote] = useState(false);
  const remotesKey = (data?.repo.remotes ?? []).map((r) => `${r.name} ${r.url}`).join('|');
  const [accessState, setAccessState] = useState<AccessState>(() => accessCache.get(provider.key) ?? { reports: null, checking: false });
  const accessRun = useRef(0);
  const accessBusy = useRef(false);
  const recheckAccess = useCallback(
    (quiet: boolean) => {
      if (!provider.checkAccess) return;
      const id = ++accessRun.current;
      accessBusy.current = true;
      setAccessState((s) => ({ ...s, checking: true, error: undefined }));
      provider.checkAccess({ quiet }).finally(() => id === accessRun.current && (accessBusy.current = false)).then(
        (reports) => {
          if (id !== accessRun.current) return;
          const st = { reports, checking: false, at: Date.now() };
          accessCache.set(provider.key, { ...st, remotes: remotesKey });
          setAccessState(st);
        },
        (e) => id === accessRun.current && setAccessState((s) => ({ ...s, checking: false, error: e.message || String(e), at: Date.now() })),
      );
    },
    [provider, remotesKey],
  );
  useEffect(() => {
    if (!provider.checkAccess || !remotesKey || !active) return;
    const stale = () => {
      const c = accessCache.get(provider.key);
      return !c || c.remotes !== remotesKey || Date.now() - (c.at ?? 0) > ACCESS_FRESH_MS;
    };
    // Let the repo finish loading first.
    const t = stale() ? setTimeout(() => recheckAccess(true), 1500) : undefined;
    const onFocus = () => stale() && !accessBusy.current && recheckAccess(true);
    window.addEventListener('focus', onFocus);
    return () => {
      clearTimeout(t);
      window.removeEventListener('focus', onFocus);
    };
  }, [provider, remotesKey, active, recheckAccess]);
  useEffect(() => {
    busyRef.current = !!busy;
  }, [busy]);

  // Background fetch: keeps ahead / behind counts and remote branches current
  // without a click. Quiet (no login prompts), skipped while something runs.
  const lastFetchRef = useRef(0);
  useEffect(() => {
    if (!ops || !remotesKey || !active || !prefs.autoFetch) return;
    const every = prefs.autoFetch * 60_000;
    const tick = async () => {
      if (busyRef.current || document.hidden || Date.now() - lastFetchRef.current < every) return;
      lastFetchRef.current = Date.now();
      try {
        await ops.fetchQuiet();
        setLastFetch(Date.now());
        if (!busyRef.current) await load(true);
      } catch {
        /* the access light tells sign-in problems; nothing to shout about here */
      }
    };
    // First one shortly after opening, then on a timer and when the window comes back.
    if (!lastFetchRef.current) lastFetchRef.current = Date.now() - every + 8000;
    const id = setInterval(tick, 15_000);
    const t = setTimeout(tick, 8500);
    window.addEventListener('focus', tick);
    return () => {
      clearInterval(id);
      clearTimeout(t);
      window.removeEventListener('focus', tick);
    };
  }, [ops, remotesKey, active, prefs.autoFetch, load]);

  // Pull requests: where they live (the server, or the server a clone's
  // remote points at), and the open ones for the count and the sidebar.
  const pullHost = useMemo(
    () => (data ? pullHostFor(provider.kind, provider.key, data.repo) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [provider, !!data, remotesKey],
  );
  const pullHostKey = pullHost ? `${pullHost.kind}:${pullHost.host}/${pullHost.owner}/${pullHost.repo}` : '';
  const reloadPulls = useCallback(() => setPullsTick((t) => t + 1), []);
  useEffect(() => {
    setOpenPulls(null);
    setPullsError(null);
  }, [pullHostKey]);
  useEffect(() => {
    if (!pullHost || !active) return;
    let cancelled = false;
    pullHost
      .list('open')
      .then((l) => {
        if (cancelled) return;
        setOpenPulls(l);
        setPullsError(null);
      })
      .catch((e) => !cancelled && setPullsError(e.message || String(e)));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pullHostKey, active, pullsTick]);
  useEffect(() => {
    if (!pullHost && (view === 'pulls' || view === 'issues')) setView('history');
  }, [pullHost, view]);
  // Issues live next to the pull requests.
  const issueHost = useMemo(() => issueHostFor(pullHost), [pullHost]);
  const issues = useOpenIssues(issueHost, active);

  // CI (GitHub Actions, Gitea / Forgejo Actions) lives where pull requests do.
  const actionsHost = useMemo(
    () => (data ? actionsHostFor(provider.kind, provider.key, data.repo) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [provider, !!data, remotesKey],
  );
  useEffect(() => {
    if (!actionsHost && view === 'actions') setView('history');
  }, [actionsHost, view]);
  // The newest runs, for the light on the Actions switch; the view keeps it fresh once open.
  useEffect(() => {
    setLatestRuns(null);
    if (!actionsHost || !active) return;
    let cancelled = false;
    actionsHost.runs({}, 1).then((r) => !cancelled && setLatestRuns(r.runs)).catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actionsHost, active, pullsTick]);
  /** Branch names on the server, for the Actions filters and "Run workflow". */
  const serverBranches = useMemo(() => {
    const refs = data?.repo.refs ?? [];
    if (provider.kind !== 'local') return refs.filter((r) => r.kind !== 'tag').map((r) => r.name);
    const pre = actionsHost?.remote ? actionsHost.remote + '/' : null;
    return pre ? refs.filter((r) => r.kind === 'remote' && r.name.startsWith(pre) && r.name !== pre + 'HEAD').map((r) => r.name.slice(pre.length)) : [];
  }, [data, provider.kind, actionsHost]);
  /** The run that says how the checked-out (or default) branch is doing. */
  const branchRun = useMemo(() => {
    const head = data?.repo.head?.branch || data?.repo.defaultBranch;
    return latestRuns?.find((r) => r.branch === head) ?? latestRuns?.[0];
  }, [latestRuns, data]);

  /** The open pull request whose branch this is. */
  const pullByRef = useMemo(() => {
    const m = new Map<string, PullRequest>();
    if (!pullHost || !openPulls) return m;
    for (const p of openPulls) {
      if (p.headRepo) continue;
      if (provider.kind === 'local') m.set(`remote:${pullHost.remote}/${p.head}`, p);
      else m.set(`local:${p.head}`, p);
    }
    if (provider.kind === 'local') {
      for (const r of data?.repo.refs ?? []) {
        const p = r.kind === 'local' && r.upstream ? m.get(`remote:${r.upstream}`) : undefined;
        if (p) m.set(`local:${r.name}`, p);
      }
    }
    return m;
  }, [pullHost, openPulls, provider.kind, data]);
  const pullFor = useCallback((r: Ref) => pullByRef.get(`${r.kind}:${r.name}`), [pullByRef]);

  function showPull(n: number) {
    setPullFilter((f) => (openPulls?.some((p) => p.number === n) ? 'open' : f === 'open' ? 'all' : f));
    setPullSel(n);
    setView('pulls');
  }

  /** The branch name on the server for a ref, for "New pull request" from a branch. */
  function serverBranch(r: Ref): string | undefined {
    if (r.kind === 'tag') return;
    if (provider.kind !== 'local') return r.name;
    if (r.kind === 'remote') return pullHost?.remote && r.name.startsWith(pullHost.remote + '/') ? r.name.slice(pullHost.remote.length + 1) : undefined;
    return r.name;
  }

  async function checkoutPull(pr: PullRequest) {
    if (!pullHost?.remote) return;
    const name = `${pullHost.remote}/${pr.head}`;
    const local = data?.repo.refs.find((r) => r.kind === 'local' && r.upstream === name);
    const remote = data?.repo.refs.find((r) => r.kind === 'remote' && r.name === name);
    if (local?.isHead) return toast('ok', `${local.name} is already checked out`);
    if (!local && !remote) return toast('err', `${name} isn't here yet. Fetch first, then try again.`);
    await checkout(local ?? remote!);
  }

  const headRef = data?.repo.refs.find((r) => r.kind === 'local' && r.isHead);
  const mainAccess = accessState.reports ? mainReport(accessState.reports, headRef?.upstream) : undefined;

  /**
   * Run a long git command with live progress: `fn` gets the op id to pass
   * along, the pill and details panel follow it. Returns the result, or
   * throws (a cancel throws an error whose message is "Cancelled").
   */
  async function withProgress<T>(kind: OpKind, title: string, fn: (opId: string) => Promise<T>): Promise<T> {
    const id = newOpId();
    setOp({ id, kind, title, snap: null });
    setOpMenu(false);
    setOpPanel((p) => (p === 'open' ? 'open' : p === 'collapsed' ? 'collapsed' : null));
    const stop = watchOp(id, (snap) => setOp((o) => (o && o.id === id ? { ...o, snap } : o)));
    let result: OpState['result'];
    try {
      const r = await fn(id);
      result = { ok: true, cancelled: false };
      return r;
    } catch (e: any) {
      result = { ok: false, cancelled: isCancelled(e), message: e?.message || String(e) };
      throw e;
    } finally {
      stop();
      // The last lines arrive with the end of the request: read them once more.
      const snap = await readOp(id);
      setOp((o) => (o && o.id === id ? { ...o, snap: snap ?? o.snap, result } : o));
      setOpMenu(false);
      // Something went wrong: show what git said, step by step.
      if (result && !result.ok && !result.cancelled) setOpPanel('open');
    }
  }

  function opTitleFor(name: NetAction, extra: NetExtra = {}): string {
    const up = headRef?.upstream;
    const remotes = data?.repo.remotes?.map((r) => r.name) ?? [];
    if (name === 'fetch') return remotes.length > 1 ? `Fetching ${remotes.length} remotes` : `Fetching ${remotes[0] ?? ''}`.trim();
    if (name === 'pull') return (up ? `Pulling ${up}` : 'Pulling') + (extra.mode ? ` (${extra.mode})` : '');
    if (extra.force) return up ? `Force pushing to ${up}` : 'Force pushing';
    return up ? `Pushing to ${up}` : headRef ? `Pushing ${headRef.name}` : 'Pushing';
  }

  /** The branch and its upstream have each got commits the other lacks. */
  const diverged = () => !!headRef?.ahead && !!headRef?.behind;

  /**
   * Pull when a fast-forward isn't possible: ask how to join the two
   * histories. Returns false when the person cancelled.
   */
  async function pullDiverged(): Promise<boolean> {
    const up = headRef?.upstream ?? 'the remote branch';
    const v = await confirm({
      title: `${headName} and ${up} have diverged`,
      body: (
        <>
          {headRef?.ahead && headRef?.behind
            ? <>You have <b>{headRef.ahead}</b> commit{headRef.ahead === 1 ? '' : 's'} that {up} doesn’t, and it has <b>{headRef.behind}</b> you don’t. </>
            : <>Both your branch and {up} have new commits. </>}
          Merge creates a merge commit joining the two. Rebase replays your commits on top of {up}, giving a straight history (rewrites your unpushed commits).
          {wc && (wc.staged.length + wc.unstaged.length) > 0 ? <> Your uncommitted changes are stashed and put back afterwards.</> : null}
        </>
      ),
      alt: { label: 'Pull with rebase', title: 'git pull --rebase --autostash' },
      confirm: 'Pull with merge',
    });
    if (!v) return false;
    runAction('pull', { mode: v.alt ? 'rebase' : 'merge' });
    return true;
  }

  /** Push was (or would be) refused because the server has commits we lack. */
  async function pushRejected() {
    const up = headRef?.upstream ?? 'the remote branch';
    const v = await confirm({
      title: `${up} has commits you don’t have`,
      body: (
        <>
          The server only accepts a push that builds on what it already has. Pull first to bring in those commits, then push again.
          Force push replaces the server’s branch with yours instead, dropping the commits you don’t have.
        </>
      ),
      alt: { label: 'Force push…', danger: true },
      confirm: 'Pull first',
    });
    if (!v) return;
    if (v.alt) forcePush();
    else if (diverged()) pullDiverged();
    else runAction('pull');
  }

  /** git push --force-with-lease, after saying what it replaces. */
  async function forcePush() {
    if (!headRef?.upstream) return toast('err', `${headName} isn't tracking a remote branch yet. Push it normally first.`);
    const up = headRef.upstream;
    const remote = data?.repo.refs.find((r) => r.kind === 'remote' && r.name === up);
    const lost = headRef.behind ?? 0;
    const v = await confirm({
      title: `Force push ${headName} to ${up}?`,
      body: (
        <>
          {up} on the server is replaced with your {headName}.
          {lost ? <> <b>{lost}</b> commit{lost === 1 ? '' : 's'} on {up} that {lost === 1 ? 'isn’t' : 'aren’t'} in your branch will be gone from it, for everyone who uses it.</> : null}
          {' '}If someone pushed after GitJar last fetched, nothing is replaced and you’re told instead (git push --force-with-lease).
        </>
      ),
      confirm: 'Force push',
      danger: true,
    });
    if (v) runAction('push', { force: true, expect: remote?.sha });
  }

  async function runAction(name: 'fetch' | 'pull' | 'push' | 'submodule-update', extra: NetExtra = {}) {
    if (!provider.action) return;
    if (name !== 'submodule-update' && netRunning.current) {
      // Another fetch / pull / push is running: do this one right after it.
      if (netRunning.current !== name && !queueRef.current.includes(name)) {
        queueRef.current = [...queueRef.current, name];
        queueExtra.current.set(name, extra);
        setQueued(queueRef.current);
      }
      return;
    }
    // Plain pull / push of a branch that has diverged: ask first instead of
    // letting git fail.
    if (name === 'pull' && !extra.mode && diverged()) return void pullDiverged();
    if (name === 'push' && !extra.force && diverged()) return void pushRejected();
    setBusy(name);
    if (name !== 'submodule-update') netRunning.current = name;
    const label = name === 'submodule-update' ? '' : extra.force ? 'Force push' : name[0].toUpperCase() + name.slice(1);
    try {
      const { output, via } = name === 'submodule-update'
        ? await provider.action(name)
        : await withProgress(name, opTitleFor(name, extra), (opId) => provider.action!(name, { opId, ...extra }));
      if (name !== 'submodule-update') {
        lastFetchRef.current = Date.now();
        setLastFetch(Date.now());
      }
      const done = name === 'submodule-update' ? 'Submodules updated' : `${label} complete`;
      // eslint-disable-next-line no-control-regex
      const last = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim().split('\n').slice(-1)[0] || done;
      toast('ok', via ? `${last} · using ${via}` : last);
      await load(true);
      // It worked, so an earlier warning may be out of date.
      if (name !== 'submodule-update' && mainAccess && mainAccess.level !== 'ok') recheckAccess(true);
    } catch (e: any) {
      const msg: string = e.message || String(e);
      const authish = /permission|denied|403|401|authentication|could not read username|not found|host key|publickey|forbidden|login/i.test(msg);
      if (isCancelled(e)) {
        toast('ok', `${label} cancelled`);
        setOpPanel(null);
        queueRef.current = [];
        setQueued([]);
        await load(true);
      } else if (name === 'pull' && !extra.mode && /Not possible to fast-forward|Diverging branches/i.test(msg)) {
        // Diverged after all (GitJar hadn't fetched the new commits yet).
        setOpPanel(null);
        await load(true);
        // Ask with the counts from the reload (this closure's are older).
        setTimeout(() => dialogsRef.current?.pullDiverged(), 0);
      } else if (name === 'push' && !extra.force && /\[rejected\][^\n]*\((non-fast-forward|fetch first)\)|Updates were rejected because/i.test(msg)) {
        setOpPanel(null);
        // Bring in what's on the server, so the dialog (and a force push's
        // lease) knows exactly which commits would be replaced.
        await ops?.fetchQuiet().catch(() => {});
        await load(true);
        setTimeout(() => dialogsRef.current?.pushRejected(), 0);
      } else if (name === 'pull' && extra.mode) {
        // Stopped on conflicts (or put the stash back with conflicts): show the state to finish it.
        toast('err', msg);
        await load(true);
      } else if (name !== 'submodule-update' && provider.checkAccess && authish) {
        // A sign-in problem: show what does work and how to fix the rest.
        setOpPanel(null);
        setAccess({ reason: `${label} failed: ${msg.split('\n')[0]}` });
        recheckAccess(true);
      } else toast('err', msg);
    } finally {
      setBusy(null);
      netRunning.current = null;
      const next = queueRef.current[0];
      if (next) {
        queueRef.current = queueRef.current.slice(1);
        setQueued(queueRef.current);
        const nextExtra = queueExtra.current.get(next);
        queueExtra.current.delete(next);
        // After React has let go of this run's busy state.
        setTimeout(() => runActionRef.current?.(next, nextExtra), 0);
      }
    }
  }
  const runActionRef = useRef<typeof runAction>(undefined);
  runActionRef.current = runAction;
  const dialogsRef = useRef<{ pullDiverged: typeof pullDiverged; pushRejected: typeof pushRejected }>(undefined);
  dialogsRef.current = { pullDiverged, pushRejected };

  async function cancelRunning() {
    if (!op || op.result) return;
    if (!(await cancelOp(op.id))) toast('err', 'It can’t be stopped any more: git is already updating your files or the server.');
  }

  async function checkout(ref: Ref) {
    if (!provider.checkout) return;
    setBusy('checkout');
    // Where we were, to go back with Undo.
    const before = data?.repo.head;
    const back: Undo | undefined = !ops || !before
      ? undefined
      : before.branch
        ? { run: () => provider.checkout!({ kind: 'local', name: before.branch!, sha: before.sha ?? '' }) }
        : before.sha
          ? { run: () => ops.checkoutCommit(before.sha!) }
          : undefined;
    try {
      await provider.checkout(ref);
      toast('ok', `Checked out ${ref.kind === 'remote' ? ref.name.split('/').slice(1).join('/') : ref.name}`, back);
      await load(true);
    } catch (e: any) {
      toast('err', e.message);
    } finally {
      setBusy(null);
    }
  }

  const [cloneProtocol, setProtocol] = useState<CloneProtocol>(getCloneProtocol);

  function cloneOptions(e: React.MouseEvent) {
    const pick = (p: CloneProtocol) => () => {
      setCloneProtocol(p);
      setProtocol(p);
      clone(p);
    };
    openMenu(e, [
      { heading: 'Clone with' },
      {
        label: 'HTTPS, with this connection',
        icon: cloneProtocol === 'https' ? <IconCheck size={13} /> : undefined,
        hint: 'Signs in with the connection you browsed it with. Fetch, pull and push in the clone use it too.',
        onClick: pick('https'),
      },
      {
        label: 'SSH, with your SSH keys',
        icon: cloneProtocol === 'ssh' ? <IconCheck size={13} /> : undefined,
        hint: 'Uses the SSH keys set up on this computer, for clone and everything after. No token involved.',
        onClick: pick('ssh'),
      },
    ]);
  }

  async function clone(protocol: CloneProtocol = cloneProtocol) {
    if (!provider.cloneSource) return;
    setBusy('clone');
    try {
      const src = await provider.cloneSource();
      // Progress starts once a folder is picked.
      const done = await cloneRepo(src, protocol, (run) => withProgress('clone', `Cloning ${src.name}`, run));
      if (!done) return;
      toast('ok', done.existed ? `Already cloned at ${done.path}` : `Cloned to ${done.path}`);
      location.hash = routeFor.local(done.path);
    } catch (e: any) {
      toast(isCancelled(e) ? 'ok' : 'err', isCancelled(e) ? 'Clone cancelled' : e.message);
    } finally {
      setBusy(null);
    }
  }

  // ---------- command palette ----------
  function stashAll() {
    if (!ops) return;
    prompt({ title: 'Stash all changes', label: 'Message (optional)', optional: true, confirm: 'Stash' }).then(
      (r) => r && run('Stash', () => ops.stashPush({ message: r.value }), { ok: 'Changes stashed' }),
    );
  }

  const commands = useMemo((): Command[] => {
    if (!data) return [];
    const list: Command[] = [];
    const add = (group: string, id: string, label: string, run: () => void, extra: Partial<Command> = {}) =>
      list.push({ group, id: group + id, label, run, ...extra });
    const A = 'Actions';
    if (provider.action) {
      add(A, 'fetch', 'Fetch', () => runAction('fetch'), { icon: <IconFetch size={14} />, keywords: 'git fetch remote update' });
      add(A, 'pull', 'Pull', () => runAction('pull'), { icon: <IconDown size={14} />, hint: headRef?.behind ? `${headRef.behind} new` : undefined });
      add(A, 'push', 'Push', () => runAction('push'), { icon: <IconUp size={14} />, hint: headRef?.ahead ? `${headRef.ahead} to push` : undefined });
      if (ops) {
        add(A, 'pullmerge', 'Pull with merge', () => runAction('pull', { mode: 'merge' }), { icon: <IconDown size={14} />, keywords: 'diverged no-rebase', hint: 'git pull --no-rebase' });
        add(A, 'pullrebase', 'Pull with rebase', () => runAction('pull', { mode: 'rebase' }), { icon: <IconDown size={14} />, keywords: 'diverged', hint: 'git pull --rebase' });
        if (headRef?.upstream) add(A, 'forcepush', 'Force push…', () => forcePush(), { icon: <IconUp size={14} />, keywords: 'force with lease overwrite', hint: 'git push --force-with-lease' });
        const tr = tagRemote();
        if (tr && data.repo.refs.some((r) => r.kind === 'tag')) add(A, 'pushtags', `Push all tags to ${tr}`, () => pushTag(tr, ''), { icon: <IconTag size={14} />, keywords: 'git push --tags release' });
      }
    }
    if (ops && data.repo.changes) {
      add(A, 'wip', 'Show uncommitted changes', () => setSelected(WIP_SHA), { icon: <IconPencil size={14} />, keywords: 'commit stage working' });
      add(A, 'stage', 'Stage all changes', () => run('Stage', () => ops.stage(), { ok: 'Staged everything', undoIndex: true }), { icon: <IconPlus size={14} /> });
      add(A, 'stash', 'Stash all changes…', stashAll, { icon: <IconStash size={14} /> });
    }
    if (ops && data.repo.head?.sha) {
      add(A, 'undocommit', 'Undo last commit', () => undoLastCommit(), { icon: <IconUndo size={14} />, keywords: 'reset soft uncommit take back' });
      add(A, 'reflog', 'Show reflog (recover lost commits)…', () => setReflogOpen(true), { icon: <IconClock size={14} />, keywords: 'reflog lost recover undo reset history' });
      const headCommit = commits[layout.index.get(data.repo.head.sha) ?? -1];
      if (headCommit && headCommit.parents.length <= 1) {
        add(A, 'rebase-i', 'Edit recent commits… (interactive rebase)', () => {
          // Start at the oldest commit not pushed yet, else the last ten.
          const ahead = headRef?.ahead ?? 0;
          let c = headCommit;
          const steps = ahead > 0 ? ahead - 1 : 9;
          for (let i = 0; i < steps; i++) {
            const p = commits[layout.index.get(c.parents[0]) ?? -1];
            if (!p || p.parents.length !== 1) break;
            c = p;
          }
          editHistory(c);
        }, { icon: <IconRebase size={14} />, keywords: 'rebase interactive squash fixup reword reorder drop' });
      }
    }
    if (ops) {
      add(A, 'branch', 'Create branch…', () => newBranch(data.repo.head?.sha ?? 'HEAD', headName), { icon: <IconBranch size={14} />, keywords: 'new' });
    }
    if (ops) {
      add(A, 'publish', remotesKey ? 'Publish to a new repository…' : 'Publish…', () => setPublishing(true), {
        icon: <IconUp size={14} />, keywords: 'create new repository remote github gitlab gitea upload', hint: 'Create it on a connected account and push',
      });
    }
    if (ops) add(A, 'addremote', 'Add remote…', () => setAddingRemote(true), { icon: <IconCloud size={14} />, keywords: 'git remote add upstream fork mirror origin' });
    if (provider.checkAccess && remotesKey) add(A, 'access', 'Check pull and push access', () => setAccess({}), { icon: <IconKey size={14} /> });
    if (pullHost) {
      add(A, 'pulls', view === 'pulls' ? 'Show history' : pullHost.kind === 'gitlab' ? 'Show merge requests' : 'Show pull requests', () => setView(view === 'pulls' ? 'history' : 'pulls'), { icon: <IconPull size={14} />, keywords: 'pr pull request merge request', hint: openPulls?.length ? `${openPulls.length} open` : undefined });
      add(A, 'newpull', pullHost.kind === 'gitlab' ? 'New merge request…' : 'New pull request…', () => setCreatePull({}), { icon: <IconPlus size={14} />, keywords: 'pr create open pull request' });
    }
    if (issueHost) {
      add(A, 'issues', view === 'issues' ? 'Show history' : 'Show issues', () => setView(view === 'issues' ? 'history' : 'issues'), { icon: <IconIssue size={14} />, keywords: 'issue bug ticket', hint: issues.list?.length ? `${issues.list.length} open` : undefined });
      add(A, 'newissue', 'New issue…', () => setCreateIssue(true), { icon: <IconPlus size={14} />, keywords: 'issue bug report create open' });
    }
    if (actionsHost) {
      add(A, 'actions', view === 'actions' ? 'Show history' : actionsHost.kind === 'gitlab' ? 'Show pipelines' : 'Show Actions (workflow runs)', () => setView(view === 'actions' ? 'history' : 'actions'), { icon: <IconActions size={14} />, keywords: 'ci actions workflow runs builds jobs logs' });
      add(A, 'dispatch', actionsHost.kind === 'gitlab' ? 'Run pipeline…' : 'Run workflow…', () => (setView('actions'), setDispatchTick((t) => t + 1)), { icon: <IconPlay size={14} />, keywords: 'ci actions workflow_dispatch trigger start pipeline' });
      if (actionsHost.can.deployments) add(A, 'deployments', 'Show deployments', () => (setView('actions'), setActionsSection('deployments')), { icon: <IconActions size={14} />, keywords: 'environments deploy release' });
    }
    if (provider.compare) add(A, 'compare', 'Compare branches…', () => openCompare(), { icon: <IconCompare size={14} />, keywords: 'compare diff branches commits tags ahead behind' });
    if (ops) {
      add(A, 'editor', 'Open in editor', () => openEditor(), { icon: <IconCode size={14} />, keywords: 'vs code vscode cursor ide editor' });
      add(A, 'terminal', 'Open terminal here', () => openTerminal(), { icon: <IconTerminal size={14} />, keywords: 'shell console powershell cmd bash command line' });
    }
    add(A, 'reload', 'Reload', () => load(true), { icon: <IconRefresh size={14} />, keywords: 'refresh' });
    const web = data.repo.webUrl;
    if (web) add(A, 'web', 'Open on the web', () => window.open(web, '_blank'), { icon: <IconExternal size={14} /> });
    add(A, 'home', 'Start screen', () => (location.hash = '#/'), { icon: <IconHome size={14} />, keywords: 'home new tab' });
    const P = 'Settings';
    const light = resolvedTheme() === 'light';
    add(P, 'theme', light ? 'Switch to dark theme' : 'Switch to light theme', () => setPrefs({ theme: light ? 'dark' : 'light' }), { keywords: 'theme colour color appearance' });
    add(P, 'density', getPrefs().density === 'compact' ? 'Use comfortable layout' : 'Use compact layout', () => setPrefs({ density: getPrefs().density === 'compact' ? 'comfortable' : 'compact' }), { keywords: 'density dense rows' });
    if (ops) {
      add(P, 'tree', getPrefs().changesView === 'tree' ? 'Show changes as a flat list' : 'Show changes as a folder tree', () => setPrefs({ changesView: getPrefs().changesView === 'tree' ? 'list' : 'tree' }));
      add(P, 'autofetch', prefs.autoFetch ? 'Turn off background fetch' : 'Turn on background fetch (every 5 min)', () => setPrefs({ autoFetch: prefs.autoFetch ? 0 : 5 }), { keywords: 'auto fetch' });
    }
    // Branches: check out; the current one just scrolls into view.
    const B = 'Branches';
    for (const r of data.repo.refs) {
      if (r.kind === 'tag') continue;
      const name = r.kind === 'remote' ? r.name : r.name;
      if (r.isHead) add(B, r.name, `${r.name}`, () => jump(r.sha), { icon: <IconCheck size={14} />, hint: 'current' });
      else if (provider.checkout) add(B, r.kind + r.name, `Check out ${name}`, () => checkout(r), { icon: r.kind === 'remote' ? <IconCloud size={14} /> : <IconLaptop size={14} />, keywords: name });
      else add(B, r.kind + r.name, name, () => jump(r.sha), { icon: <IconBranch size={14} /> });
    }
    // Changed files open their diff.
    if (wc && ops) {
      const seen = new Set<string>();
      for (const side of ['conflicted', 'unstaged', 'staged'] as Side[]) {
        for (const f of wc[side]) {
          if (seen.has(f.path)) continue;
          seen.add(f.path);
          add('Changed files', f.path, f.path, () => {
            setSelected(WIP_SHA);
            setOpenWip({ side, path: f.path });
          }, { icon: <IconFile size={14} />, hint: side });
        }
      }
    }
    return list;
  }, [data, wc, provider, ops, prefs, remotesKey, headRef, pullHost, view, openPulls, issueHost, issues.list, actionsHost]); // eslint-disable-line react-hooks/exhaustive-deps

  // Every tracked file: opens its blame / history.
  const loadFileCommands = useCallback(async (): Promise<Command[]> => {
    if (!ops) return [];
    const files = await ops.listFiles();
    return files.slice(0, 50_000).map((f) => ({
      group: 'Files',
      id: 'file' + f,
      label: f,
      icon: <IconFile size={14} />,
      hint: 'blame · history',
      run: () => setInspect({ path: f, tab: 'blame' }),
    }));
  }, [ops]);

  const repo = data?.repo;
  const KindIcon = { local: IconFolder, github: IconHub, gitlab: IconLab, gitea: IconTea }[provider.kind];
  const headLabel = repo?.head?.branch ?? (repo?.head?.sha ? `detached @ ${repo.head.sha.slice(0, 7)}` : '');
  const sel = selected && selected !== WIP_SHA ? commits[layout.index.get(selected) ?? -1] : undefined;

  /** The live progress pill standing in for `kind`'s button while it runs. */
  const pill = (kind: OpKind) =>
    op && op.kind === kind && !op.result && busy === kind ? (
      <OpPill
        op={op}
        menuOpen={opMenu}
        onToggleMenu={() => setOpMenu((m) => !m)}
        onCancel={cancelRunning}
        onDetails={() => (setOpMenu(false), setOpPanel('open'))}
      />
    ) : null;
  /** Fetch / pull / push stay clickable during another one (they queue up). */
  const netDisabled = !!busy && !NET.includes(busy);
  const queuedMark = (n: NetAction) => (queued.includes(n) ? <span className="btn-queued" title="Runs next">next</span> : null);
  const queuedHint = (n: NetAction) => (queued.includes(n) ? '\nQueued: runs when the current one finishes' : busy && NET.includes(busy) ? '\nRuns after the current one finishes' : '');

  return (
    <div className="repo-view">
      <header className="topbar">
        <div className="repo-title">
          <KindIcon size={16} className="kind-icon" />
          {/* bdi: the rtl trick that trims the start would move a leading "/" (Linux, macOS paths) to the end. */}
          <span className="repo-name" title={repo?.fullName}><bdi dir="ltr">{repo?.fullName ?? provider.key}</bdi></span>
          {headLabel && (
            <span className="head-chip" title={provider.kind === 'local' ? 'Checked out' : 'Default branch'}>
              <IconBranch size={13} />
              <span className="head-chip-text" title={headLabel}>{headLabel}</span>
            </span>
          )}
          {wc?.state && (
            <button className="op-chip" onClick={() => setSelected(WIP_SHA)} title="In progress: open Uncommitted changes to continue or abort">
              {opTitle(wc.state)}
            </button>
          )}
          {(pullHost || actionsHost || provider.compare) && (
            <div className="seg small view-seg" role="tablist">
              <button className={view === 'history' ? 'on' : ''} onClick={() => setView('history')} title="Commit history">History</button>
              {provider.compare && (
                <button className={view === 'compare' ? 'on' : ''} onClick={() => openCompare()} title="Compare two branches, tags or commits">
                  <IconCompare size={13} /> <span className="seg-label">Compare</span>
                </button>
              )}
              {pullHost && (
                <button className={view === 'pulls' ? 'on' : ''} onClick={() => setView('pulls')} title={`${pullHost.kind === 'gitlab' ? 'Merge' : 'Pull'} requests on ${pullHost.label}${pullsError ? `\n${pullsError}` : ''}`}>
                  <IconPull size={13} /> <span className="seg-label">{pullHost.kind === 'gitlab' ? 'Merge' : 'Pull'} requests</span>
                  {!!openPulls?.length && <span className="seg-count">{openPulls.length}{openPulls.length >= 100 ? '+' : ''}</span>}
                </button>
              )}
              {issueHost && (
                <button className={view === 'issues' ? 'on' : ''} onClick={() => setView('issues')} title={`Issues on ${issueHost.label}${issues.error ? `\n${issues.error}` : ''}`}>
                  <IconIssue size={13} /> <span className="seg-label">Issues</span>
                  {!!issues.list?.length && <span className="seg-count">{issues.list.length}{issues.list.length >= 300 ? '+' : ''}</span>}
                </button>
              )}
              {actionsHost && (
                <button className={view === 'actions' ? 'on' : ''} onClick={() => setView('actions')}
                  title={`${actionsHost.kind === 'gitlab' ? 'Pipelines' : 'Workflow runs'} on ${actionsHost.label}${branchRun ? `\nLatest on ${branchRun.branch}: ${branchRun.name} #${branchRun.number}, ${branchRun.state}` : ''}`}>
                  <IconActions size={13} /> <span className="seg-label">{actionsHost.kind === 'gitlab' ? 'Pipelines' : 'Actions'}</span>
                  {branchRun && <RunStateIcon state={branchRun.state} size={12} />}
                </button>
              )}
            </div>
          )}
        </div>
        <label className="search">
          <IconSearch size={14} />
          <input ref={searchRef} placeholder={view === 'compare' ? 'Filter commits and files…' : view === 'pulls' ? 'Search pull requests…' : view === 'issues' ? 'Search issues…' : view === 'actions' ? (actionsSection === 'deployments' ? 'Search deployments…' : actionsSection === 'workflows' ? 'Search workflows…' : 'Search runs…') : 'Search commits, authors, ids…'} value={query} onChange={(e) => setQuery(e.target.value)} />
          {query && <button className="clear" onClick={() => setQuery('')}>×</button>}
        </label>
        <div className="actions">
          {ops && data && !data.repo.remotes?.length && (
            <button className="btn primary" disabled={!!busy} onClick={() => setPublishing(true)}
              title="This repository has no remote yet. Create one on GitHub, GitLab or Gitea and push this branch to it.">
              <IconUp size={15} /> <span className="btn-label">Publish</span>
            </button>
          )}
          {provider.action && (
            <>
              {pill('fetch') ?? (
                <button className="btn" disabled={netDisabled} onClick={() => runAction('fetch')}
                  title={'git fetch --all --prune' + (lastFetch ? `\nLast fetched ${timeAgo(lastFetch)}` : '') + (prefs.autoFetch && ops ? `\nFetches by itself every ${prefs.autoFetch} min` : '') + queuedHint('fetch')}>
                  <IconFetch size={15} /> <span className="btn-label">Fetch</span>{queuedMark('fetch')}
                </button>
              )}
              {pill('pull') ?? (
                <button
                  className={'btn' + (mainAccess?.level === 'bad' ? ' warn' : '')}
                  disabled={netDisabled}
                  onClick={() => runAction('pull')}
                  title={'git pull --ff-only' + (diverged() ? `\n${headName} and ${headRef?.upstream} have diverged: pick merge or rebase` : '') + (headRef?.behind ? `\n${headRef.behind} new commit${headRef.behind === 1 ? '' : 's'} on ${headRef.upstream}` : '') + (mainAccess?.level === 'bad' ? `\n${mainAccess.summary}` : '') + queuedHint('pull')}
                >
                  <IconDown size={15} /> <span className="btn-label">Pull</span>{queuedMark('pull')}
                  {!!headRef?.behind && <span className="btn-count">{headRef.behind}</span>}
                </button>
              )}
              {pill('push') ?? (
                <button
                  className={'btn' + (mainAccess && mainAccess.level !== 'ok' ? ' warn' : '')}
                  disabled={netDisabled}
                  onClick={() => runAction('push')}
                  title={'git push' + (diverged() ? `\n${headRef?.upstream} has ${headRef?.behind} commit${headRef?.behind === 1 ? '' : 's'} you don’t: pull first or force push` : '') + (headRef?.ahead ? `\n${headRef.ahead} commit${headRef.ahead === 1 ? '' : 's'} to push` : '') + (mainAccess && mainAccess.level !== 'ok' ? `\n${mainAccess.summary}` : '') + queuedHint('push')}
                >
                  <IconUp size={15} /> <span className="btn-label">Push</span>{queuedMark('push')}
                  {!!headRef?.ahead && <span className="btn-count">{headRef.ahead}</span>}
                </button>
              )}
              {provider.checkAccess && !!remotesKey && (
                <span className="access-wrap">
                  <AccessLight state={accessState} main={mainAccess} open={!!access} onClick={() => setAccess(access ? null : {})} />
                  {access && (
                    <AccessPopover
                      state={accessState}
                      reason={access.reason}
                      onRecheck={() => recheckAccess(false)}
                      onClose={() => setAccess(null)}
                      onChanged={() => load(true)}
                    />
                  )}
                </span>
              )}
            </>
          )}
          {canClone && provider.cloneSource && (
            <span className="btn-split">
              {pill('clone') ?? (
                <button className="btn" disabled={!!busy || !data} onClick={() => clone()}
                  title={cloneProtocol === 'ssh' ? 'Clone over SSH with your SSH keys, and open it' : 'Clone over HTTPS with this connection’s sign-in, and open it'}>
                  {busy === 'clone' ? <><span className="loader tiny" /> Cloning…</> : <><IconDown size={15} /> <span className="btn-label">Clone{cloneProtocol === 'ssh' ? ' (SSH)' : ''}</span></>}
                </button>
              )}
              <button className="btn caret" disabled={!!busy || !data} onClick={cloneOptions} title="Clone over HTTPS or SSH" aria-label="Clone options">
                <IconChevron size={12} />
              </button>
            </span>
          )}
          {ops && (
            <>
              <button className="icon-btn" onClick={() => setReflogOpen(true)} title="Reflog: every commit you've been on, to recover lost ones">
                <IconClock />
              </button>
              <button className="icon-btn" onClick={() => openEditor()} title={'Open in editor' + editorHint}>
                <IconCode />
              </button>
              <button className="icon-btn" onClick={() => openTerminal()} title="Open a terminal in this folder">
                <IconTerminal />
              </button>
            </>
          )}
          <button className="icon-btn" disabled={loading} onClick={() => (load(true), reloadPulls(), issues.reload())} title="Reload">
            <IconRefresh className={loading ? 'spin' : ''} />
          </button>
          {repo?.webUrl && (
            <a className="icon-btn" href={repo.webUrl} target="_blank" rel="noreferrer" title="Open on the web"><IconExternal /></a>
          )}
        </div>
      </header>

      {error && !data ? (
        <div className="center-msg">
          <div className="error-box big">{error}</div>
          {provider.kind === 'local' && /^Not a git repository/.test(error) && (
            <p className="muted small">This folder isn’t under version control yet. You can make it a repository.</p>
          )}
          <div className="row-gap">
            {provider.kind === 'local' && /^Not a git repository/.test(error) && (
              <button className="btn primary" onClick={() => setIniting(true)}><IconPlus size={14} /> Create a repository here</button>
            )}
            <button className={'btn' + (provider.kind === 'local' && /^Not a git repository/.test(error) ? '' : ' primary')} onClick={() => load()}>Try again</button>
            <button className="btn" onClick={() => (location.hash = '#/')}>Start screen</button>
          </div>
        </div>
      ) : !data ? (
        <div className="center-msg"><div className="loader" /><span className="muted">Reading history…</span></div>
      ) : (
        <div className="workspace" style={{ '--side-w': `${panes.layout.side}px`, '--detail-w': `${panes.layout.detail}px` } as React.CSSProperties}>
          <div className="resizer side" onPointerDown={panes.drag('side')} onDoubleClick={panes.reset('side')} title="Drag to resize · double-click to reset" />
          <div className="resizer detail" onPointerDown={panes.drag('detail')} onDoubleClick={panes.reset('detail')} title="Drag to resize · double-click to reset" />
          <Sidebar
            repo={data.repo}
            filter={branchFilter}
            setFilter={setBranchFilter}
            onJump={(r) => jump(r.sha)}
            onCheckout={provider.checkout ? checkout : undefined}
            branchUrl={provider.branchUrl}
            selectedSha={selected}
            submoduleRoute={provider.submoduleRoute}
            onUpdateSubmodules={provider.action ? () => runAction('submodule-update') : undefined}
            busy={!!busy}
            stashes={ops ? stashes : undefined}
            onRefMenu={ops || provider.deleteRemoteBranch || pullHost ? refMenu : undefined}
            pullFor={pullHost ? pullFor : undefined}
            onShowPull={showPull}
            onStashOpen={(st) => setSelected(st.sha)}
            onStashMenu={ops ? stashMenu : undefined}
            onRemoteMenu={ops ? remoteMenu : undefined}
            onAddRemote={ops ? () => setAddingRemote(true) : undefined}
          />
          {view === 'compare' && provider.compare ? (
            <CompareView
              provider={provider}
              refs={data.repo.refs}
              sel={cmpSel}
              setSel={setCmpSel}
              active={active && !palette}
              query={query}
              onShowCommit={(sha) => {
                if (!layout.index.has(sha)) return false;
                setView('history');
                jump(sha);
                return true;
              }}
              onNewPull={pullHost ? (b, h) => {
                const ref = (n: string) => data.repo.refs.find((r) => r.name === n);
                const hb = ref(h) ? serverBranch(ref(h)!) : undefined;
                const bb = ref(b) ? serverBranch(ref(b)!) : undefined;
                setCreatePull({ head: hb ?? h, base: bb ?? b });
              } : undefined}
            />
          ) : view === 'issues' && issueHost ? (
            <IssuesView
              host={issueHost}
              openIssues={issues.list}
              openError={issues.error}
              setOpenIssues={issues.setList}
              filter={issueFilter}
              setFilter={setIssueFilter}
              query={query}
              selected={issueSel}
              setSelected={setIssueSel}
              toast={toast}
              onNew={() => setCreateIssue(true)}
              onChanged={issues.reload}
            />
          ) : view === 'actions' && actionsHost ? (
            <ActionsView
              host={actionsHost}
              active={active && !palette}
              query={query}
              toast={toast}
              branches={serverBranches}
              defaultBranch={data.repo.defaultBranch || data.repo.refs.find((r) => r.isDefault)?.name}
              section={actionsSection}
              setSection={setActionsSection}
              dispatchTick={dispatchTick}
              onShowCommit={(sha) => {
                if (!layout.index.has(sha)) return false;
                setView('history');
                jump(sha);
                return true;
              }}
              onShowPull={pullHost ? showPull : undefined}
              onRunsChanged={setLatestRuns}
            />
          ) : view === 'pulls' && pullHost ? (
            <PullsView
              host={pullHost}
              provider={provider}
              openPulls={openPulls}
              openError={pullsError}
              filter={pullFilter}
              setFilter={setPullFilter}
              query={query}
              selected={pullSel}
              setSelected={setPullSel}
              active={active && !palette}
              toast={toast}
              onNew={() => setCreatePull({})}
              onShowCommit={(sha) => {
                if (!layout.index.has(sha)) return false;
                setView('history');
                jump(sha);
                return true;
              }}
              onCheckout={provider.kind === 'local' && provider.checkout ? checkoutPull : undefined}
              onChanged={(o) => {
                reloadPulls();
                // A merge moved the base branch on the server.
                if (o?.merged) {
                  if (ops) ops.fetchQuiet().catch(() => {}).finally(() => load(true));
                  else load(true);
                }
              }}
            />
          ) : (<>
          <main className="center">
            {inspect && ops && (
              <FileInspector
                ops={ops}
                path={inspect.path}
                rev={inspect.rev}
                tab={inspect.tab}
                setTab={(tab) => setInspect({ ...inspect, tab })}
                onClose={() => setInspect(null)}
                active={active && !palette}
                onOpenCommit={(sha) => {
                  pendingFile.current = inspect.path;
                  jump(sha);
                }}
              />
            )}
            {commits.length ? (
              <CommitList
                commits={commits}
                layout={layout}
                refsBySha={refsBySha}
                selected={selected}
                onSelect={setSelected}
                headSha={data.repo.head?.sha}
                query={query}
                isLocal={provider.kind === 'local'}
                wipCount={data.repo.changes ?? 0}
                scrollTo={scrollTo}
                onRowMenu={ops ? commitMenu : undefined}
                onRefMenu={ops || provider.deleteRemoteBranch || pullHost ? refMenu : undefined}
              />
            ) : (
              <div className="center-msg muted">No commits yet.</div>
            )}
            {selected === WIP_SHA && wipFile && wipFile.side === 'conflicted' && ops ? (
              <MergeView
                key={wipFile.file.path}
                ops={ops}
                path={wipFile.file.path}
                repoKey={provider.key}
                run={run}
                busy={!!busy}
                active={active && !inspect && !palette}
                onClose={() => setOpenWip(null)}
              />
            ) : selected === WIP_SHA && wipFile ? (
              <DiffView
                file={wipFile.file}
                provider={provider}
                active={active && !inspect && !palette}
                onClose={() => setOpenWip(null)}
                context={wipFile.side}
                staging={staging}
                onInspect={ops && wipFile.file.status !== 'untracked' && wipFile.file.status !== 'added' ? (tab) => setInspect({ path: wipFile.file.path, tab }) : undefined}
              />
            ) : (
              openFile && (
                <DiffView
                  file={openFile}
                  provider={provider}
                  active={active && !inspect && !palette}
                  onClose={() => setOpenFile(null)}
                  context={sel ? sel.sha.slice(0, 7) : selected ? selected.slice(0, 7) : ''}
                  onInspect={ops && openFile.status !== 'deleted' && !openFile.submodule && selected ? (tab) => setInspect({ path: openFile.path, rev: selected, tab }) : undefined}
                />
              )
            )}
          </main>
          {selected === WIP_SHA && ops ? (
            <WorkingCopyPanel
              ops={ops}
              repoKey={provider.key}
              wc={wc}
              loading={loading}
              error={wcError}
              active={wipFile ? { side: wipFile.side, path: wipFile.file.path } : undefined}
              onOpen={(side, f) => setOpenWip({ side, path: f.path })}
              run={run}
              openMenu={openMenu}
              busy={!!busy}
              onUndoCommit={data?.repo.head?.sha ? undoLastCommit : undefined}
            />
          ) : (
            <DetailPanel
              detail={detail && detail.sha === selected ? detail : null}
              loading={detailLoading}
              error={detailError}
              activeFile={openFile?.path}
              onOpenFile={setOpenFile}
              onJump={jump}
            />
          )}
          </>)}
        </div>
      )}

      {createPull && pullHost && data && (
        <PullCreateDialog
          host={pullHost}
          repo={data.repo}
          commits={data.commits}
          ops={ops}
          initialHead={createPull.head}
          initialBase={createPull.base}
          openPulls={openPulls}
          onCancel={() => setCreatePull(null)}
          onOpenExisting={(n) => {
            setCreatePull(null);
            showPull(n);
          }}
          onDone={(pr, pushed) => {
            if (pushed) load(true);
            if (!pr) return;
            setCreatePull(null);
            toast('ok', `Opened pull request #${pr.number}`);
            setOpenPulls((l) => (l ? [pr, ...l.filter((x) => x.number !== pr.number)] : l));
            reloadPulls();
            setPullFilter('open');
            setPullSel(pr.number);
            setView('pulls');
          }}
        />
      )}

      {op && opPanel && (
        <OpPanel
          op={op}
          collapsed={opPanel === 'collapsed'}
          onToggle={() => setOpPanel((p) => (p === 'open' ? 'collapsed' : 'open'))}
          onCancel={cancelRunning}
          onClose={() => setOpPanel(null)}
        />
      )}

      {createIssue && issueHost && (
        <IssueCreateDialog
          host={issueHost}
          onCancel={() => setCreateIssue(false)}
          onDone={(i) => {
            setCreateIssue(false);
            toast('ok', `Opened issue #${i.number}`);
            issues.setList((l) => (l ? [i, ...l.filter((x) => x.number !== i.number)] : l));
            setIssueFilter('open');
            setIssueSel(i.number);
            setView('issues');
          }}
        />
      )}

      {publishing && data && (
        <NewRepoDialog
          publishPath={data.repo.fullName}
          localName={data.repo.name}
          localRemotes={data.repo.remotes}
          onClose={() => setPublishing(false)}
          onPublished={() => { toast('ok', 'Published'); load(true); }}
        />
      )}
      {rebaseEdit && (
        <RebaseEditor
          plan={rebaseEdit.plan}
          headName={headName}
          onClose={() => setRebaseEdit(null)}
          onStart={(steps) => rewriteHistory(rebaseEdit.from, steps)}
        />
      )}
      {reflogOpen && ops && (
        <ReflogDialog
          ops={ops}
          headName={headName}
          headSha={data?.repo.head?.sha ?? undefined}
          isLoaded={(sha) => layout.index.has(sha)}
          onClose={() => setReflogOpen(false)}
          onAction={reflogAction}
        />
      )}
      {initing && (
        <InitRepoDialog
          initialFolder={provider.key}
          onClose={() => {
            setIniting(false);
            load();
          }}
        />
      )}
      {addingRemote && data && (
        <AddRemoteDialog taken={(data.repo.remotes ?? []).map((r) => r.name)} onClose={() => setAddingRemote(false)} onAdd={addRemote} />
      )}
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
      {palette && active && <CommandPalette commands={commands} loadMore={ops ? loadFileCommands : undefined} onClose={() => setPalette(false)} />}
      <div className={'toasts' + (op && opPanel === 'open' ? ' above-panel' : '')}>
        {toasts.map((t) => (
          <div key={t.id} className={'toast ' + t.kind}>
            <span>{t.text}</span>
            {t.undo && (
              <button className="toast-undo" disabled={!!busy} onClick={() => runUndo({ id: t.id, undo: t.undo! })} title="Ctrl+Z">
                <IconUndo size={13} /> {t.undo.label ?? 'Undo'}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
