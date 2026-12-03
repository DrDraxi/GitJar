// "New repository": create one on a connected account, then clone it or push a
// local repo to it.
import { useEffect, useMemo, useState } from 'react';
import { connectionName, KIND_NAME, onConnectionsChange, type Connection } from '../lib/connections';
import {
  AppLimitError, cloneAuth, createRepo, creatableConnections, findRepo, listOwners, listTemplates, publishLocal, validRepoName,
  type CreatedRepo, type NewRepo, type RepoOwner, type Template,
} from '../lib/createRepo';
import { canClone, cloneRepo } from '../lib/clone';
import { desktop } from '../lib/desktop';
import { call, localAvailable } from '../providers/local';
import { routeFor } from './routes';
import { ConnIcon } from './ConnectionPanel';
import { IconClose, IconExternal, IconFolder, IconPlus } from './icons';

type After = 'none' | 'clone' | 'publish';

const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
/** Folder names can hold spaces and the like; repo names can't. */
const toRepoName = (s: string) => s.trim().replace(/\s+/g, '-').replace(/[^A-Za-z0-9_.-]/g, '').replace(/\.git$/i, '');

export interface NewRepoProps {
  onClose: () => void;
  /** Connection to start with. */
  connId?: string;
  /** Publish this local repo (opened from a local repo's tab). */
  publishPath?: string;
  /** Its name and remotes, when known. */
  localName?: string;
  localRemotes?: { name: string; url: string }[];
  /** A repo was created (so lists can reload). */
  onCreated?: () => void;
  /** The local repo in `publishPath` was pushed (so its tab can reload). */
  onPublished?: () => void;
}

export function NewRepoDialog({ onClose, connId, publishPath, localName, localRemotes, onCreated, onPublished }: NewRepoProps) {
  const [conns, setConns] = useState<Connection[]>(creatableConnections);
  const [cid, setCid] = useState(() => (conns.find((c) => c.id === connId) ?? conns[0])?.id ?? '');
  const conn = conns.find((c) => c.id === cid);
  const [owners, setOwners] = useState<RepoOwner[] | null>(null);
  const [ownerName, setOwnerName] = useState('');
  const [templates, setTemplates] = useState<{ gitignore: string[]; licenses: Template[] }>({ gitignore: [], licenses: [] });
  const [name, setName] = useState(toRepoName(localName || (publishPath ? baseName(publishPath) : '')));
  const [description, setDescription] = useState('');
  const [priv, setPriv] = useState(true);
  const [readme, setReadme] = useState(true);
  const [gitignore, setGitignore] = useState('');
  const [license, setLicense] = useState('');
  const [hasLocal, setHasLocal] = useState<boolean>(!!desktop);
  const [after, setAfter] = useState<After>(publishPath ? 'publish' : canClone ? 'clone' : 'none');
  const [folder, setFolder] = useState(publishPath || '');
  const [remotes, setRemotes] = useState(localRemotes ?? []);
  const [remoteName, setRemoteName] = useState('origin');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [appLimit, setAppLimit] = useState<AppLimitError | null>(null);
  const [created, setCreated] = useState<CreatedRepo | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => onConnectionsChange(() => setConns(creatableConnections())), []);
  useEffect(() => void localAvailable().then(setHasLocal), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, busy]);

  // Owners and templates for the picked connection.
  useEffect(() => {
    if (!conn) return;
    let live = true;
    setOwners(null);
    setGitignore('');
    setLicense('');
    listOwners(conn)
      .then((o) => {
        if (!live) return;
        setOwners(o);
        setOwnerName(o[0]?.name ?? '');
      })
      .catch(() => live && setOwners([]));
    listTemplates(conn).then((t) => live && setTemplates(t)).catch(() => {});
    return () => { live = false; };
  }, [conn?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // The local repo's remotes decide the default remote name.
  useEffect(() => {
    if (remotes.some((r) => r.name === 'origin')) setRemoteName(conn?.kind === 'github' ? 'github' : conn?.kind === 'gitlab' ? 'gitlab' : 'gitea');
    else setRemoteName('origin');
  }, [remotes, conn?.kind]);

  const owner = owners?.find((o) => o.name === ownerName);
  const publishing = after === 'publish';
  const nameOk = validRepoName(name);
  const remoteTaken = publishing && remotes.some((r) => r.name === remoteName.trim());
  const ready = !!conn && !!owner && nameOk && (!publishing || (!!folder && !!remoteName.trim() && !remoteTaken));
  const locked = !!created;

  const spec = (): NewRepo => ({
    owner: owner!,
    name,
    description: description.trim(),
    private: priv,
    // An empty repo, so the local history can be pushed as it is.
    readme: publishing ? false : readme,
    gitignore: publishing ? '' : gitignore,
    license: publishing ? '' : license,
  });

  async function pickLocal() {
    const p = await desktop?.pickFolder('Pick the local repository to publish');
    if (!p) return;
    setError('');
    try {
      const r = await call<{ root: string; name: string; remotes: { name: string; url: string }[] }>('repo', { path: p });
      setFolder(r.root);
      setRemotes(r.remotes ?? []);
      if (!name) setName(toRepoName(r.name));
    } catch (e: any) {
      setError(e.message || 'That folder is not a git repository.');
    }
  }

  async function next(repo: CreatedRepo) {
    if (after === 'clone') {
      setBusy('Cloning…');
      const r = await cloneRepo({ url: repo.url, sshUrl: repo.sshUrl, name: repo.name, auth: await cloneAuth(repo) });
      if (!r) return setBusy(null); // folder picker cancelled; the repo stays created
      location.hash = routeFor.local(r.path);
      return onClose();
    }
    if (after === 'publish') {
      setBusy('Pushing…');
      const r = await publishLocal(folder, repo, remoteName.trim());
      if (publishPath) onPublished?.();
      else location.hash = routeFor.local(folder);
      setDone(`Pushed to ${repo.fullName} (remote “${r.remote}”)${r.via ? ` using ${r.via}` : ''}.`);
      return;
    }
    setDone(`Created ${repo.fullName}.`);
  }

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    if (!conn || (!created && !ready) || busy) return;
    setError('');
    setAppLimit(null);
    try {
      let repo = created;
      if (!repo) {
        setBusy('Creating…');
        repo = await createRepo(conn, spec());
        setCreated(repo);
        onCreated?.();
      }
      await next(repo);
    } catch (e: any) {
      if (e instanceof AppLimitError) setAppLimit(e);
      else setError(e.message || String(e));
    } finally {
      setBusy(null);
    }
  }

  /** Made on the website after the app was turned away: pick it up and carry on. */
  async function continueAfterWeb() {
    if (!conn || !owner) return;
    setBusy('Looking for it…');
    setError('');
    try {
      const repo = await findRepo(conn, spec());
      if (!repo) {
        setError(`${owner.name}/${name} isn't there yet (or this connection can't see it). Create it on the website, then try again.`);
        return;
      }
      if (publishing && !repo.empty) {
        setError(`${repo.fullName} already has commits, so the local history can't simply be pushed to it. Create it without a README, .gitignore or license.`);
        return;
      }
      setAppLimit(null);
      setCreated(repo);
      onCreated?.();
      await next(repo);
    } catch (e: any) {
      setError(e.message || String(e));
    } finally {
      setBusy(null);
    }
  }

  const where = conn ? (conn.kind === 'github' ? 'GitHub' : conn.host) : '';
  const afterOptions = useMemo(() => {
    const o: { k: After; label: string }[] = [{ k: 'none', label: 'Just create it' }];
    if (canClone && !publishPath) o.push({ k: 'clone', label: 'Clone it here' });
    if (hasLocal && (publishPath || desktop)) o.push({ k: 'publish', label: 'Push a local repo to it' });
    return o;
  }, [hasLocal, publishPath]);

  const close = () => !busy && onClose();
  const submitLabel = created
    ? after === 'clone' ? 'Clone it' : after === 'publish' ? 'Push again' : 'Done'
    : after === 'clone' ? 'Create and clone' : after === 'publish' ? 'Create and push' : 'Create repository';

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <form className="modal new-repo" role="dialog" aria-modal="true" aria-label="New repository" onSubmit={submit}>
        <div className="modal-head">
          <h2><IconPlus size={18} /> {publishPath ? 'Publish this repository' : 'New repository'}</h2>
          <button type="button" className="icon-btn tiny" title="Close" onClick={close}><IconClose size={14} /></button>
        </div>

        {!conns.length ? (
          <p className="muted small">
            Creating a repository needs a GitHub, GitLab or Gitea / Forgejo account added with a sign-in or token. Add one on the start screen first.
          </p>
        ) : done ? (
          <>
            <div className="notice"><span>{done}</span></div>
            {created && (
              <div className="row-gap">
                {!created.empty && after === 'none' && (
                  <a className="btn primary" href={created.route} onClick={onClose}>Open in GitJar</a>
                )}
                <a className="btn" href={created.webUrl} target="_blank" rel="noopener"><IconExternal size={14} /> Open on {where}</a>
                {after === 'none' && canClone && (
                  <button type="button" className="btn" onClick={() => { setDone(null); setAfter('clone'); next(created).catch((e) => setError(e.message)); }}>Clone it here</button>
                )}
                <span className="spacer" />
                <button type="button" className="btn" onClick={onClose}>Close</button>
              </div>
            )}
            {created?.empty && after === 'none' && (
              <p className="muted small">It's empty for now, so there's nothing to browse until something is pushed to it.</p>
            )}
          </>
        ) : (
          <>
            <div className="nr-grid">
              <label className="nr-label">Account</label>
              <div className="nr-account">
                <span className="nr-icon">{conn && <ConnIcon c={conn} size={18} />}</span>
                <select value={cid} disabled={locked || !!busy} onChange={(e) => setCid(e.target.value)}>
                  {conns.map((c) => (
                    <option key={c.id} value={c.id}>{connectionName(c)} · {c.kind === 'github' ? 'GitHub' : `${KIND_NAME[c.kind]} (${c.host})`}</option>
                  ))}
                </select>
              </div>

              <label className="nr-label">Owner</label>
              <select value={ownerName} disabled={locked || !!busy || !owners?.length} onChange={(e) => setOwnerName(e.target.value)}>
                {!owners && <option>Loading…</option>}
                {owners?.length === 0 && <option>Couldn't read the account</option>}
                {owners?.map((o) => (
                  <option key={o.name} value={o.name}>{o.name}{o.personal ? ' (you)' : ''}</option>
                ))}
              </select>

              <label className="nr-label" htmlFor="nr-name">Name</label>
              <div>
                <input id="nr-name" autoFocus value={name} disabled={locked || !!busy} placeholder="my-project" spellCheck={false}
                  onChange={(e) => setName(e.target.value.replace(/\s/g, '-'))} />
                {name && !nameOk && <p className="field-err nr-err">Letters, digits, “-”, “_” and “.” only.</p>}
              </div>

              <label className="nr-label" htmlFor="nr-desc">Description</label>
              <input id="nr-desc" value={description} disabled={locked || !!busy} placeholder="Optional" onChange={(e) => setDescription(e.target.value)} />

              <label className="nr-label">Visibility</label>
              <div className="seg small nr-seg">
                <button type="button" disabled={locked} className={priv ? 'on' : ''} onClick={() => setPriv(true)}>Private</button>
                <button type="button" disabled={locked} className={!priv ? 'on' : ''} onClick={() => setPriv(false)}>Public</button>
              </div>
            </div>

            {afterOptions.length > 1 && !publishPath && (
              <div className="nr-section">
                <span className="nr-label">Then</span>
                <div className="seg small nr-seg">
                  {afterOptions.map((o) => (
                    <button type="button" key={o.k} disabled={!!busy || (locked && o.k !== after && after !== 'none')} className={after === o.k ? 'on' : ''}
                      onClick={() => setAfter(o.k)}>{o.label}</button>
                  ))}
                </div>
              </div>
            )}

            {publishing ? (
              <div className="nr-section col">
                <div className="nr-local">
                  <IconFolder size={15} />
                  <span className="nr-path" title={folder}>{folder || 'No folder picked yet'}</span>
                  {!publishPath && <button type="button" className="btn small" disabled={locked || !!busy} onClick={pickLocal}>Choose…</button>}
                </div>
                <div className="host-row">
                  <span className="muted small">Add it as remote</span>
                  <input className="host nr-remote" value={remoteName} disabled={locked || !!busy} onChange={(e) => setRemoteName(e.target.value.trim())} />
                  {remoteTaken && <span className="field-err">already used</span>}
                </div>
                <p className="muted small">
                  The new repository is created empty, then the current branch is pushed to it and set to track it.
                  {remotes.length > 0 && <> This repo already has {remotes.map((r) => r.name).join(', ')}; those stay as they are.</>}
                </p>
              </div>
            ) : (
              <div className="nr-section col">
                <span className="nr-label">Start with</span>
                <div className="nr-init">
                  <label className="check"><input type="checkbox" checked={readme} disabled={locked} onChange={(e) => setReadme(e.target.checked)} /> README</label>
                  {templates.gitignore.length > 0 && (
                    <select value={gitignore} disabled={locked} onChange={(e) => setGitignore(e.target.value)} title=".gitignore template">
                      <option value="">No .gitignore</option>
                      {templates.gitignore.map((g) => <option key={g} value={g}>{g}.gitignore</option>)}
                    </select>
                  )}
                  {templates.licenses.length > 0 && (
                    <select value={license} disabled={locked} onChange={(e) => setLicense(e.target.value)} title="License">
                      <option value="">No license</option>
                      {templates.licenses.map((l) => <option key={l.key} value={l.key}>{l.name}</option>)}
                    </select>
                  )}
                </div>
              </div>
            )}

            {appLimit && (
              <div className="problem">
                <p>{appLimit.message}</p>
                <div className="row-gap">
                  <a className="btn small primary" href={appLimit.newUrl} target="_blank" rel="noopener"><IconExternal size={13} /> Create it on github.com</a>
                  <button type="button" className="btn small" disabled={!!busy} onClick={continueAfterWeb}>
                    {after === 'none' ? "It's created" : after === 'clone' ? "It's created, clone it" : "It's created, push to it"}
                  </button>
                </div>
                {publishing && <p className="muted small">Leave README, .gitignore and license unticked there, so the local history can be pushed.</p>}
              </div>
            )}
            {created && error && <p className="muted small">{created.fullName} was created. Fix the problem below and try again.</p>}
            {error && <div className="error-box">{error}</div>}

            <div className="row-gap nr-foot">
              <span className="muted small nr-where">
                {owner && nameOk ? <>{where}/{owner.name}/<b>{name}</b></> : null}
              </span>
              <button type="button" className="btn" disabled={!!busy} onClick={onClose}>Cancel</button>
              <button className="btn primary" disabled={!!busy || (!created && !ready)}>
                {busy ? <><span className="loader tiny" /> {busy}</> : submitLabel}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
