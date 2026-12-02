import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Commit, CommitDetail, FileChange, Provider, Ref, RepoData } from '../types';
import { layoutGraph } from '../lib/graph';
import { canClone, cloneRepo } from '../lib/clone';
import { routeFor } from './routes';
import { CommitList, WIP_SHA } from './CommitList';
import { DetailPanel, WipPanel } from './DetailPanel';
import { DiffView } from './DiffView';
import { Sidebar } from './Sidebar';
import {
  IconBranch, IconDown, IconExternal, IconFetch, IconFolder, IconHub, IconLab, IconRefresh, IconTea, IconSearch, IconUp,
} from './icons';

type Toast = { id: number; kind: 'ok' | 'err'; text: string };

export function RepoView({ provider, active, onLoaded }: {
  provider: Provider;
  /** False while this repo's tab is in the background. */
  active: boolean;
  onLoaded: (data: RepoData) => void;
}) {
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const [data, setData] = useState<RepoData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [wipFiles, setWipFiles] = useState<FileChange[] | null>(null);
  const [openFile, setOpenFile] = useState<FileChange | null>(null);
  const [query, setQuery] = useState('');
  const [branchFilter, setBranchFilter] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [scrollTo, setScrollTo] = useState<{ sha: string; n: number } | null>(null);
  const cache = useRef(new Map<string, CommitDetail>());
  const searchRef = useRef<HTMLInputElement>(null);

  const toast = useCallback((kind: Toast['kind'], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'err' ? 7000 : 3500);
  }, []);

  const load = useCallback(
    async (keepSelection = false) => {
      setLoading(true);
      setError(null);
      try {
        const d = await provider.load();
        setData(d);
        onLoadedRef.current(d);
        if (!keepSelection) setSelected(d.repo.changes ? WIP_SHA : d.repo.head?.sha ?? d.commits[0]?.sha ?? null);
      } catch (e: any) {
        setError(e.message || String(e));
      } finally {
        setLoading(false);
      }
    },
    [provider],
  );

  useEffect(() => {
    cache.current.clear();
    setData(null);
    setDetail(null);
    setOpenFile(null);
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
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);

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

  // Load details for the selected commit.
  useEffect(() => {
    if (!selected) return;
    setOpenFile(null);
    setDetailError(null);
    if (selected === WIP_SHA) {
      setDetail(null);
      setDetailLoading(true);
      provider
        .getWorkingChanges?.()
        .then(setWipFiles)
        .catch((e) => setDetailError(e.message))
        .finally(() => setDetailLoading(false));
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

  async function runAction(name: 'fetch' | 'pull' | 'push' | 'submodule-update') {
    if (!provider.action) return;
    setBusy(name);
    try {
      const out = await provider.action(name);
      const done = name === 'submodule-update' ? 'Submodules updated' : `${name[0].toUpperCase() + name.slice(1)} complete`;
      toast('ok', out.trim().split('\n').slice(-1)[0] || done);
      await load(true);
    } catch (e: any) {
      toast('err', e.message);
    } finally {
      setBusy(null);
    }
  }

  async function checkout(ref: Ref) {
    if (!provider.checkout) return;
    setBusy('checkout');
    try {
      await provider.checkout(ref);
      toast('ok', `Checked out ${ref.kind === 'remote' ? ref.name.split('/').slice(1).join('/') : ref.name}`);
      await load(true);
    } catch (e: any) {
      toast('err', e.message);
    } finally {
      setBusy(null);
    }
  }

  async function clone() {
    if (!provider.cloneSource) return;
    setBusy('clone');
    try {
      const done = await cloneRepo(await provider.cloneSource());
      if (!done) return;
      toast('ok', done.existed ? `Already cloned at ${done.path}` : `Cloned to ${done.path}`);
      location.hash = routeFor.local(done.path);
    } catch (e: any) {
      toast('err', e.message);
    } finally {
      setBusy(null);
    }
  }

  const repo = data?.repo;
  const KindIcon = { local: IconFolder, github: IconHub, gitlab: IconLab, gitea: IconTea }[provider.kind];
  const headLabel = repo?.head?.branch ?? (repo?.head?.sha ? `detached @ ${repo.head.sha.slice(0, 7)}` : '');
  const sel = selected && selected !== WIP_SHA ? commits[layout.index.get(selected) ?? -1] : undefined;

  return (
    <div className="repo-view">
      <header className="topbar">
        <div className="repo-title">
          <KindIcon size={16} className="kind-icon" />
          <span className="repo-name" title={repo?.fullName}>{repo?.fullName ?? provider.key}</span>
          {headLabel && (
            <span className="head-chip" title={provider.kind === 'local' ? 'Checked out' : 'Default branch'}>
              <IconBranch size={13} />
              {headLabel}
            </span>
          )}
        </div>
        <label className="search">
          <IconSearch size={14} />
          <input ref={searchRef} placeholder="Search commits, authors, ids…" value={query} onChange={(e) => setQuery(e.target.value)} />
          {query && <button className="clear" onClick={() => setQuery('')}>×</button>}
        </label>
        <div className="actions">
          {provider.action && (
            <>
              <button className="btn" disabled={!!busy} onClick={() => runAction('fetch')} title="git fetch --all --prune">
                <IconFetch size={15} className={busy === 'fetch' ? 'spin-soft' : ''} /> Fetch
              </button>
              <button className="btn" disabled={!!busy} onClick={() => runAction('pull')} title="git pull --ff-only">
                <IconDown size={15} /> Pull
              </button>
              <button className="btn" disabled={!!busy} onClick={() => runAction('push')} title="git push">
                <IconUp size={15} /> Push
              </button>
            </>
          )}
          {canClone && provider.cloneSource && (
            <button className="btn" disabled={!!busy || !data} onClick={clone} title="Clone it to a folder on this computer and open it">
              {busy === 'clone' ? <><span className="loader tiny" /> Cloning…</> : <><IconDown size={15} /> Clone</>}
            </button>
          )}
          <button className="icon-btn" disabled={loading} onClick={() => load(true)} title="Reload">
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
          <div className="row-gap">
            <button className="btn primary" onClick={() => load()}>Try again</button>
            <button className="btn" onClick={() => (location.hash = '#/')}>Start screen</button>
          </div>
        </div>
      ) : !data ? (
        <div className="center-msg"><div className="loader" /><span className="muted">Reading history…</span></div>
      ) : (
        <div className="workspace">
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
          />
          <main className="center">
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
              />
            ) : (
              <div className="center-msg muted">No commits yet.</div>
            )}
            {openFile && (
              <DiffView
                file={openFile}
                provider={provider}
                active={active}
                onClose={() => setOpenFile(null)}
                context={selected === WIP_SHA ? 'working copy' : sel ? sel.sha.slice(0, 7) : ''}
              />
            )}
          </main>
          {selected === WIP_SHA ? (
            <WipPanel files={wipFiles} loading={detailLoading} error={detailError} activeFile={openFile?.path} onOpenFile={setOpenFile} />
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
        </div>
      )}

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={'toast ' + t.kind}>{t.text}</div>
        ))}
      </div>
    </div>
  );
}
