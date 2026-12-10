import { useEffect, useMemo, useState } from 'react';
import {
  GITHUB_HOST, addConnection, addSignedIn, authOf, connectionAccess, connectionDetail, connectionName, connectionToken, removeConnection,
  setConnectionToken, updateConnection, type Connection,
} from '../lib/connections';
import { githubAuth, onAuthChange } from '../lib/githubAuth';
import { AuthError, fetchProfile, fetchRepos, type RemoteRepo } from '../lib/remoteRepos';
import { parseGitlabInput } from '../providers/gitlab';
import { parseGiteaInput } from '../providers/gitea';
import { parseGithubInput } from '../providers/github';
import { timeAgo } from '../lib/format';
import { Avatar } from './Avatar';
import { GithubSignIn } from './GithubSignIn';
import { KIND_ICON } from './AddConnection';
import { IconBranch, IconKey, IconPencil, IconPlus, IconRefresh, IconSearch, IconTrash } from './icons';
import { routeFor } from './routes';
import { NewRepoDialog } from './NewRepoDialog';

const SHOWN = 24;
const cache = new Map<string, { token: string; repos: RemoteRepo[] }>();

/** Icon or avatar for a connection. */
export function ConnIcon({ c, size = 18 }: { c: Connection; size?: number }) {
  const a = authOf(c);
  if (c.owner && c.kind === 'github') return <Avatar name={c.owner} url={`https://github.com/${encodeURIComponent(c.owner)}.png?size=${size * 2}`} size={size} />;
  if (a.avatarUrl && !c.owner) return <Avatar name={connectionName(c)} url={a.avatarUrl} size={size} />;
  const I = KIND_ICON[c.kind];
  return <I size={size} />;
}

/** One connection on the start screen: who it is, and its repositories. */
export function ConnectionPanel({ conn }: { conn: Connection }) {
  const [repos, setRepos] = useState<RemoteRepo[] | null>(cache.get(conn.id)?.repos ?? null);
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<'signed-out' | 'rejected' | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState('');
  const [owner, setOwner] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [newToken, setNewToken] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [installUrl, setInstallUrl] = useState<string | null>(null);
  const [openInput, setOpenInput] = useState('');
  const [creating, setCreating] = useState(false);
  const acct = authOf(conn);
  const name = connectionName(conn);

  async function load(force = false) {
    setError(null);
    setProblem(null);
    const t = await connectionToken(conn);
    if (!t.token && acct.auth !== 'none') {
      setRepos(null);
      setProblem(acct.auth === 'app' ? 'signed-out' : 'rejected');
      return;
    }
    const hit = cache.get(conn.id);
    if (!force && hit?.token === t.token) return setRepos(hit.repos);
    setLoading(true);
    try {
      // Fill in who a token belongs to the first time it's used.
      if (t.token && !acct.login && !conn.owner) {
        fetchProfile(conn.kind, conn.host, t.token).then((p) => updateConnection(acct.id, { login: p.login, avatarUrl: p.avatarUrl })).catch(() => {});
      }
      const list = await fetchRepos(conn, t.token);
      cache.set(conn.id, { token: t.token, repos: list });
      setRepos(list);
    } catch (e) {
      if (e instanceof AuthError && t.token) setProblem('rejected');
      else setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setRepos(cache.get(conn.id)?.repos ?? null);
    setFilter('');
    setOwner('');
    setShowAll(false);
    setReplacing(false);
    setConfirmRemove(false);
    setRenaming(null);
    load();
    if (conn.kind === 'github') githubAuth.status().then((s) => setInstallUrl(s.installUrl ?? null));
    return onAuthChange(() => {
      cache.delete(conn.id);
      load();
    });
  }, [conn.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const owners = useMemo(() => {
    const n = new Map<string, number>();
    for (const r of repos ?? []) n.set(r.owner, (n.get(r.owner) ?? 0) + 1);
    const me = (acct.login || '').toLowerCase();
    return [...n.entries()].sort((a, b) => (a[0].toLowerCase() === me ? -1 : b[0].toLowerCase() === me ? 1 : b[1] - a[1]));
  }, [repos, acct.login]);

  const f = filter.trim().toLowerCase();
  const matches = useMemo(
    () => (repos ?? []).filter((r) => (!owner || r.owner === owner) && (!f || r.fullName.toLowerCase().includes(f) || r.description.toLowerCase().includes(f))),
    [repos, f, owner],
  );
  const visible = f || showAll ? matches : matches.slice(0, SHOWN);

  async function saveToken() {
    try {
      const p = await fetchProfile(conn.kind, conn.host, newToken.trim());
      setConnectionToken(acct.id, newToken);
      updateConnection(acct.id, { login: p.login, avatarUrl: p.avatarUrl });
      cache.delete(conn.id);
      setReplacing(false);
      setNewToken('');
      load(true);
    } catch (e) {
      setError(e instanceof AuthError ? 'That token wasn\'t accepted.' : (e as Error).message);
    }
  }

  function openOn(e: React.FormEvent) {
    e.preventDefault();
    const s = openInput.trim();
    const route =
      conn.kind === 'github'
        ? (() => { const r = parseGithubInput(s.includes('/') ? s : `${conn.owner || acct.login}/${s}`); return r && routeFor.github(r.owner, r.repo); })()
        : conn.kind === 'gitlab'
          ? (() => { const r = parseGitlabInput(s, conn.host); return r && routeFor.gitlab(r.host, r.path); })()
          : (() => { const r = parseGiteaInput(s, conn.host); return r && routeFor.gitea(r.host, r.owner, r.repo); })();
    if (route) location.hash = route;
    else setError('Use owner/repo or a full link.');
  }

  const canList = acct.auth !== 'none' || (conn.kind === 'github' && !!conn.owner);
  const ownerChip = owner && !conn.owner && conn.kind === 'github' && owner.toLowerCase() !== (acct.login || '').toLowerCase();

  return (
    <section className="conn-panel">
      <div className="conn-head">
        <span className="conn-icon"><ConnIcon c={conn} size={28} /></span>
        <div className="conn-title">
          {renaming !== null ? (
            <form onSubmit={(e) => { e.preventDefault(); updateConnection(conn.id, { label: renaming.trim() || undefined }); setRenaming(null); }}>
              <input autoFocus value={renaming} placeholder={conn.owner || acct.login || conn.host} onChange={(e) => setRenaming(e.target.value)}
                onBlur={() => setRenaming(null)} onKeyDown={(e) => e.key === 'Escape' && setRenaming(null)} />
            </form>
          ) : (
            <h3>{name}</h3>
          )}
          <span className="muted small" title={connectionAccess(conn)}>{connectionDetail(conn)}{acct.login && conn.label ? ` · ${acct.login}` : ''}</span>
        </div>
        <div className="conn-actions">
          {canList && (
            <button className="icon-btn" onClick={() => load(true)} disabled={loading} title="Load the list again">
              <IconRefresh size={15} className={loading ? 'spin' : ''} />
            </button>
          )}
          {acct.auth !== 'none' && (
            <button className="btn small" title={`Create a repository on ${conn.kind === 'github' ? 'GitHub' : conn.host}`} onClick={() => setCreating(true)}>
              <IconPlus size={13} /> New repository
            </button>
          )}
          <button className="icon-btn" title="Rename" onClick={() => setRenaming(conn.label || '')}><IconPencil size={15} /></button>
          {acct.auth === 'token' && !conn.via && (
            <button className="icon-btn" title="Replace the token" onClick={() => setReplacing((v) => !v)}><IconKey size={15} /></button>
          )}
          <button className="icon-btn" title={acct.auth === 'app' && !conn.via ? 'Sign out and remove' : 'Remove'} onClick={() => setConfirmRemove(true)}>
            <IconTrash size={15} />
          </button>
        </div>
      </div>

      {confirmRemove && (
        <div className="confirm-line">
          <span>
            Remove <b>{name}</b>?
            {acct.auth === 'app' && !conn.via && ' This signs the account out on this device.'}
            {acct.auth === 'token' && !conn.via && ' Its token is deleted from this device.'}
          </span>
          <button className="btn small danger" onClick={() => removeConnection(conn.id)}>Remove</button>
          <button className="btn small" onClick={() => setConfirmRemove(false)}>Cancel</button>
        </div>
      )}

      {replacing && (
        <form className="confirm-line" onSubmit={(e) => { e.preventDefault(); if (newToken.trim()) saveToken(); }}>
          <input type="password" autoFocus placeholder="New token" value={newToken} onChange={(e) => setNewToken(e.target.value)} />
          <button className="btn small primary" disabled={!newToken.trim()}>Save</button>
          <button type="button" className="btn small" onClick={() => setReplacing(false)}>Cancel</button>
        </form>
      )}

      {problem === 'signed-out' && (
        <div className="problem">
          <p>The GitHub sign-in for <b>{acct.login}</b> has ended on this device. Sign in again to see its repositories.</p>
          <GithubSignIn another label={`Sign in again as ${acct.login}`} onSignedIn={(s) => {
            if (s.login?.toLowerCase() !== acct.login?.toLowerCase()) {
              addSignedIn(s);
              setError(`That signed in ${s.login}, which was added separately. Switch accounts on github.com to sign in as ${acct.login}.`);
            }
            cache.delete(conn.id);
            load(true);
          }} />
        </div>
      )}
      {problem === 'rejected' && !replacing && (
        <div className="problem">
          <p>
            {acct.auth === 'cli'
              ? <>The {conn.kind === 'github' ? 'gh' : 'glab'} login on this computer isn't available any more. Sign it in again, or remove this connection.</>
              : <>{conn.kind === 'github' ? 'GitHub' : conn.host} didn't accept the saved token. It may have expired.</>}
          </p>
          {acct.auth === 'token' && !conn.via && <button className="btn small primary" onClick={() => setReplacing(true)}>Replace the token</button>}
        </div>
      )}
      {error && <div className="error-box">{error}</div>}

      {!canList && (
        <form className="open-on" onSubmit={openOn}>
          <input placeholder={conn.kind === 'gitlab' ? `group/project on ${conn.host}` : `owner/repo on ${conn.host}`} value={openInput}
            onChange={(e) => { setOpenInput(e.target.value); setError(null); }} />
          <button className="btn primary" disabled={!openInput.trim()}>Open</button>
        </form>
      )}
      {!canList && <p className="muted small">Without a token only public repositories can be opened, and there's no list to show.</p>}

      {canList && !problem && (
        <>
          <div className="lr-head">
            <label className="lr-filter wide">
              <IconSearch size={14} />
              <input placeholder={`Search ${repos ? repos.length + ' ' : ''}repositories`} value={filter} onChange={(e) => setFilter(e.target.value)} />
            </label>
          </div>
          {owners.length > 1 && !conn.owner && (
            <div className="chips">
              <button className={'chip' + (!owner ? ' on' : '')} onClick={() => setOwner('')}>All <span className="count">{repos?.length}</span></button>
              {owners.map(([o, n]) => (
                <button key={o} className={'chip' + (owner === o ? ' on' : '')} onClick={() => setOwner(owner === o ? '' : o)}>
                  {o} <span className="count">{n}</span>
                </button>
              ))}
              {ownerChip && (
                <button className="link-btn pin" title="Show this organization as its own entry on the start screen" onClick={() => {
                  const { conn: c } = addConnection({ kind: 'github', host: GITHUB_HOST, auth: acct.auth, owner, via: acct.id });
                  sessionStorage.setItem('gj.home.source', c.id);
                  window.dispatchEvent(new Event('gj-select-source'));
                }}>
                  <IconPlus size={12} /> Give {owner} its own tab
                </button>
              )}
            </div>
          )}
          {!repos ? (
            !error && <div className="skeleton tall" />
          ) : visible.length > 0 ? (
            <div className="repo-grid">
              {visible.map((r) => (
                <a key={r.route} className="repo-tile" href={r.route} title={r.description || r.fullName}>
                  <span className="t-name">
                    {!conn.owner && <span className="t-owner">{r.owner}/</span>}{r.name}
                  </span>
                  <span className="t-meta">
                    {r.defaultBranch && <span className="t-branch" title={r.defaultBranch}><IconBranch size={12} /><span className="t-branch-text">{r.defaultBranch}</span></span>}
                    {r.private && <span className="t-private" title="Private"><IconKey size={11} /> private</span>}
                    {r.pushedAt > 0 && <span className="t-time">{timeAgo(r.pushedAt)}</span>}
                  </span>
                </a>
              ))}
            </div>
          ) : (
            <p className="muted small">
              {f ? <>No repositories match “{filter}”.</>
                : conn.owner && acct.auth === 'app' ? <>Nothing from {conn.owner} yet. GitJar needs to be installed on it{installUrl && <>: <a href={installUrl} target="_blank" rel="noopener">install GitJar</a></>}, then refresh.</>
                : <>No repositories found.</>}
            </p>
          )}
          {!f && !showAll && matches.length > SHOWN && (
            <button className="link-btn" onClick={() => setShowAll(true)}>Show all {matches.length}</button>
          )}
          <p className="muted small">{connectionAccess(conn)}</p>
          {conn.kind === 'github' && acct.auth === 'app' && !conn.owner && installUrl && (
            <p className="muted small">
              Organization missing? <a href={installUrl} target="_blank" rel="noopener">Install GitJar on it</a> and its repos join this list.
            </p>
          )}
        </>
      )}
      {creating && (
        <NewRepoDialog connId={conn.id} onClose={() => setCreating(false)} onCreated={() => { cache.delete(conn.id); load(true); }} />
      )}
    </section>
  );
}
