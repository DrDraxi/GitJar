import { useEffect, useMemo, useState } from 'react';
import { workspaceApi, type RepoSummary, type Workspace } from '../providers/local';
import { timeAgo } from '../lib/format';
import { IconBranch, IconClose, IconFolder, IconPlus, IconRefresh, IconSearch } from './icons';
import { InitRepoDialog } from './InitRepoDialog';
import { routeFor } from './routes';
import { desktop as desktopApi } from '../lib/desktop';

const DAY = 24 * 3600 * 1000;

function RepoTile({ r }: { r: RepoSummary }) {
  return (
    <a className="repo-tile" href={routeFor.local(r.path)} title={r.path}>
      <span className="t-name">{r.name}</span>
      <span className="t-meta">
        {r.branch && (
          <span className="t-branch" title={r.branch}><IconBranch size={12} /><span className="t-branch-text">{r.branch}</span></span>
        )}
        {r.lastActive > 0 && <span className="t-time">{timeAgo(r.lastActive)}</span>}
      </span>
    </a>
  );
}

/** Groups repos by the folder that contains them, relative to home. */
function groupByParent(repos: RepoSummary[], home: string) {
  const groups = new Map<string, RepoSummary[]>();
  for (const r of repos) {
    const sep = r.path.includes('\\') ? '\\' : '/';
    const parent = r.path.slice(0, r.path.lastIndexOf(sep)) || r.path;
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent)!.push(r);
  }
  const short = (p: string) => (p.toLowerCase().startsWith(home.toLowerCase()) ? '~' + p.slice(home.length) : p);
  return [...groups.entries()]
    .map(([p, list]) => ({ path: p, label: short(p), repos: list }))
    .sort((a, b) => b.repos.length - a.repos.length || a.label.localeCompare(b.label));
}

export function LocalRepos() {
  const [ws, setWs] = useState<Workspace | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [initing, setIniting] = useState(false);
  const [filter, setFilter] = useState('');
  const [adding, setAdding] = useState(false);
  const [newPath, setNewPath] = useState('');

  async function discover() {
    setScanning(true);
    try {
      setWs(await workspaceApi.discover());
    } catch (e: any) {
      setError(e.message);
    } finally {
      setScanning(false);
    }
  }

  useEffect(() => {
    workspaceApi
      .get()
      .then((w) => {
        setWs(w);
        // Auto-discovery: on first run and then at most once a day.
        if (!w.scannedAt || Date.now() - w.scannedAt > DAY) discover();
      })
      .catch((e) => setError(e.message));
  }, []);

  async function add(p: string | null | undefined) {
    if (!p?.trim()) return;
    setError(null);
    try {
      setWs(await workspaceApi.addFolder(p.trim()));
      setAdding(false);
      setNewPath('');
    } catch (e: any) {
      setError(e.message);
    }
  }

  async function addClicked() {
    if (desktopApi) add(await desktopApi.pickFolder());
    else setAdding(true);
  }

  const f = filter.trim().toLowerCase();
  const match = (r: RepoSummary) => !f || r.name.toLowerCase().includes(f) || r.path.toLowerCase().includes(f);

  const discoveredGroups = useMemo(() => (ws ? groupByParent(ws.discovered.filter(match), ws.home) : []), [ws, f]);
  const total = ws ? ws.folders.reduce((n, g) => n + g.repos.length, 0) + ws.discovered.length : 0;

  return (
    <section className="local-repos">
      <div className="lr-head">
        <h3>On this computer {ws && <span className="count">{total}</span>}</h3>
        <label className="lr-filter">
          <IconSearch size={14} />
          <input placeholder="Filter repositories" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </label>
        <button className="btn small" onClick={() => setIniting(true)} title="Turn a folder into a git repository (git init)"><IconPlus size={14} /> New repository</button>
        <button className="btn small" onClick={addClicked}><IconFolder size={14} /> Add folder</button>
        <button className="btn small" onClick={discover} disabled={scanning} title="Look for repositories in your home folder">
          <IconRefresh size={14} className={scanning ? 'spin' : ''} /> {scanning ? 'Scanning…' : 'Rescan'}
        </button>
      </div>

      {initing && <InitRepoDialog onClose={() => setIniting(false)} />}
      {adding && (
        <form className="lr-add" onSubmit={(e) => { e.preventDefault(); add(newPath); }}>
          <input autoFocus placeholder="Full path of a folder with projects, e.g. C:\Users\you\code" value={newPath} onChange={(e) => setNewPath(e.target.value)} />
          <button className="btn small primary" disabled={!newPath.trim()}>Add</button>
          <button type="button" className="btn small" onClick={() => setAdding(false)}>Cancel</button>
        </form>
      )}
      {error && <div className="error-box">{error}</div>}

      {!ws ? (
        <div className="skeleton tall" />
      ) : (
        <>
          {ws.folders.map((g) => {
            const repos = g.repos.filter(match);
            if (f && !repos.length) return null;
            return (
              <div key={g.path} className="lr-group">
                <div className="lr-group-head">
                  <IconFolder size={14} />
                  <span className="lr-path" title={g.path}>{g.path}</span>
                  <span className="count">{g.repos.length}</span>
                  <button className="icon-btn tiny" title="Remove this folder" onClick={async () => setWs(await workspaceApi.removeFolder(g.path))}>
                    <IconClose size={13} />
                  </button>
                </div>
                {repos.length ? (
                  <div className="repo-grid">{repos.map((r) => <RepoTile key={r.path} r={r} />)}</div>
                ) : (
                  <p className="muted small">No git repositories in this folder.</p>
                )}
              </div>
            );
          })}

          {discoveredGroups.length > 0 && (
            <div className="lr-group">
              <div className="lr-group-head discovered">
                <span>Found automatically</span>
                {ws.scannedAt && <span className="muted small">scanned {timeAgo(ws.scannedAt)}</span>}
              </div>
              {discoveredGroups.map((g) => (
                <div key={g.path} className="lr-sub">
                  <div className="lr-sub-head" title={g.path}>{g.label}</div>
                  <div className="repo-grid">{g.repos.map((r) => <RepoTile key={r.path} r={r} />)}</div>
                </div>
              ))}
            </div>
          )}

          {total === 0 && !scanning && (
            <p className="muted small">
              No repositories found yet. Add a folder that holds your projects; repos in folders outside your home folder aren't found automatically.
            </p>
          )}
          {scanning && total === 0 && <p className="muted small">Looking for repositories in your home folder…</p>}
        </>
      )}
    </section>
  );
}
