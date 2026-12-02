import { useCallback, useEffect, useState } from 'react';
import { getRecents, removeRecent, type Recent } from '../lib/store';
import { localAvailable } from '../providers/local';
import { connectionName, getConnections, KIND_NAME, onConnectionsChange, signInNotice, type ConnKind, type Connection } from '../lib/connections';
import { openTarget } from '../lib/openTarget';
import { timeAgo } from '../lib/format';
import { IconClose, IconFolder, IconHub, IconLab, IconLaptop, IconPlus, IconTea } from './icons';
import { LocalRepos } from './LocalRepos';
import { AddConnectionModal, AddForm, KIND_BLURB, KIND_ICON } from './AddConnection';
import { ConnIcon, ConnectionPanel } from './ConnectionPanel';
import { routeFor } from './routes';
import { desktop as desktopApi } from '../lib/desktop';

const SOURCE = 'gj.home.source';
const LOCAL = 'local';

function readSource(): string {
  // Set by a sign-in or "own tab" that just happened; then remembered for next time.
  const just = sessionStorage.getItem(SOURCE);
  sessionStorage.removeItem(SOURCE);
  if (just) {
    try { localStorage.setItem(SOURCE, just); } catch { /* ignore */ }
    return just;
  }
  return localStorage.getItem(SOURCE) || '';
}

/** One field for everything: a repo link, owner/repo, or a folder path. */
function OpenBar({ hasLocal }: { hasLocal: boolean | null }) {
  const [input, setInput] = useState('');
  const [err, setErr] = useState('');
  const [ask, setAsk] = useState<{ host: string; gitlab: string | null; gitea: string | null } | null>(null);
  const desktop = !!desktopApi;

  function open(e: React.FormEvent) {
    e.preventDefault();
    setAsk(null);
    const t = openTarget(input, !!hasLocal);
    if ('route' in t) location.hash = t.route;
    else if ('ask' in t) setAsk(t.ask);
    else setErr(t.error);
  }

  async function browse() {
    const p = await desktopApi?.pickFolder();
    if (p) location.hash = routeFor.local(p);
  }

  return (
    <div className="open-bar">
      <form onSubmit={open}>
        <input
          placeholder={hasLocal ? 'Paste a repo link, owner/repo, or a folder path' : 'Paste a repo link or owner/repo'}
          value={input}
          onChange={(e) => { setInput(e.target.value); setErr(''); setAsk(null); }}
        />
        <button className="btn primary" disabled={!input.trim()}>Open</button>
        {desktop && hasLocal && <button type="button" className="btn" onClick={browse}><IconFolder size={14} /> Choose folder…</button>}
      </form>
      {err && <p className="field-err">{err}</p>}
      {ask && (
        <p className="ask-line small">
          Which kind of server is {ask.host}?
          {ask.gitlab && <button className="btn small" onClick={() => (location.hash = ask.gitlab!)}><IconLab size={13} /> GitLab</button>}
          {ask.gitea && <button className="btn small" onClick={() => (location.hash = ask.gitea!)}><IconTea size={13} /> Gitea / Forgejo</button>}
        </p>
      )}
    </div>
  );
}

function Recents({ hasLocal }: { hasLocal: boolean | null }) {
  const [recents, setRecents] = useState<Recent[]>(getRecents());
  if (!recents.length) return null;
  return (
    <section className="recents">
      <h3>Recent</h3>
      <ul>
        {recents.map((r) => {
          const Icon = { local: IconFolder, github: IconHub, gitlab: IconLab, gitea: IconTea }[r.kind];
          const off = r.kind === 'local' && hasLocal === false;
          return (
            <li key={r.route}>
              <a className={'recent' + (off ? ' off' : '')} href={off ? undefined : r.route}>
                <Icon size={16} />
                <span className="r-label">{r.label}</span>
                <span className="r-sub">{r.sub}</span>
                <span className="r-time">{timeAgo(r.at)}</span>
              </a>
              <button className="icon-btn tiny" title="Remove from list" onClick={() => { removeRecent(r.route); setRecents(getRecents()); }}>
                <IconClose size={13} />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function Home() {
  const [hasLocal, setHasLocal] = useState<boolean | null>(null);
  const [conns, setConns] = useState<Connection[]>(getConnections);
  const [source, setSource] = useState(readSource);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState(signInNotice);

  useEffect(() => void localAvailable().then(setHasLocal), []);
  useEffect(() => onConnectionsChange(() => setConns(getConnections())), []);
  useEffect(() => {
    const on = () => setSource(readSource());
    window.addEventListener('gj-select-source', on);
    return () => window.removeEventListener('gj-select-source', on);
  }, []);

  const select = useCallback((id: string) => {
    setSource(id);
    try { localStorage.setItem(SOURCE, id); } catch { /* ignore */ }
  }, []);

  const onAdded = useCallback((c: Connection, note?: string) => {
    setAdding(false);
    setNotice(note || '');
    select(c.id);
  }, [select]);

  // The selected source, or the first one there is.
  const current = conns.find((c) => c.id === source);
  const shown = current ? current.id : hasLocal ? LOCAL : conns[0]?.id;
  const shownConn = conns.find((c) => c.id === shown);

  const brand = (
    <header className="brand">
      <svg width="40" height="40" viewBox="0 0 32 32" aria-hidden>
        <path d="M11 8v16M11 13c0 4 10 2 10 8" stroke="#8b6cff" strokeWidth="2.5" fill="none" strokeLinecap="round" />
        <circle cx="11" cy="8" r="3" fill="#8b6cff" />
        <circle cx="11" cy="24" r="3" fill="#2ec4b6" />
        <circle cx="21" cy="21" r="3" fill="#ff7a90" />
      </svg>
      <div>
        <h1>GitJar</h1>
        <p className="muted">See every branch at a glance — on your machine, GitHub, GitLab or Gitea.</p>
      </div>
    </header>
  );

  const footer = (
    <footer className="home-foot muted small">
      Tokens, connections and recent repos stay in this browser's storage. GitHub sign-ins are kept in your system's credential store in the desktop app, and in this browser's storage on the web.
      A gh / glab login is only borrowed while the app runs and never stored. Tokens are sent only to the GitHub, GitLab or Gitea server they belong to.
    </footer>
  );

  const noticeBox = notice && (
    <div className="notice">
      <span>{notice}</span>
      <button className="icon-btn tiny" title="Dismiss" onClick={() => setNotice('')}><IconClose size={13} /></button>
    </div>
  );

  // Nothing set up yet: one big panel per provider.
  if (!conns.length) {
    return (
      <div className="home">
        <div className="home-inner">
          {brand}
          <OpenBar hasLocal={hasLocal} />
          {noticeBox}
          <h3 className="section-title">Connect an account or server</h3>
          <div className="cards">
            {(['github', 'gitlab', 'gitea'] as ConnKind[]).map((k) => {
              const I = KIND_ICON[k];
              return (
                <section key={k} className="card">
                  <div className="card-title"><I size={18} /> {KIND_NAME[k]}</div>
                  <p className="muted small card-blurb">{KIND_BLURB[k]}</p>
                  <AddForm kind={k} onAdded={onAdded} />
                </section>
              );
            })}
          </div>
          <p className="muted small add-more-hint">You can add as many as you like (several accounts, organizations or servers) once the first one is set up.</p>
          <Recents hasLocal={hasLocal} />
          {hasLocal && <LocalRepos />}
          {hasLocal === false && (
            <p className="muted small local-off">
              Local repos need the desktop app (or <code>gitjar --serve</code>). On the web you can still peek at GitHub, GitLab and Gitea.
            </p>
          )}
          {footer}
        </div>
      </div>
    );
  }

  return (
    <div className="home">
      <div className="home-inner">
        {brand}
        <OpenBar hasLocal={hasLocal} />
        <Recents hasLocal={hasLocal} />
        {noticeBox}

        <nav className="sources" aria-label="Where your repositories are">
          {hasLocal && (
            <button className={'source' + (shown === LOCAL ? ' on' : '')} onClick={() => select(LOCAL)}>
              <span className="s-icon"><IconLaptop size={18} /></span>
              <span className="s-text"><span className="s-name">This computer</span><span className="s-sub">Local folders</span></span>
            </button>
          )}
          {conns.map((c) => (
            <button key={c.id} className={'source' + (shown === c.id ? ' on' : '')} onClick={() => select(c.id)} title={connectionName(c)}>
              <span className="s-icon"><ConnIcon c={c} size={22} /></span>
              <span className="s-text">
                <span className="s-name">{connectionName(c)}</span>
                <span className="s-sub">{c.kind === 'github' ? (c.owner ? 'GitHub organization' : c.auth === 'none' ? 'GitHub · public repos' : 'GitHub account') : connectionName(c) === c.host ? KIND_NAME[c.kind] : c.host}</span>
              </span>
            </button>
          ))}
          <button className="source add" onClick={() => setAdding(true)} title="Add an account, organization or server">
            <IconPlus size={18} /> <span>Add</span>
          </button>
        </nav>

        {shown === LOCAL && hasLocal ? <LocalRepos /> : shownConn ? <ConnectionPanel key={shownConn.id} conn={shownConn} /> : null}

        {footer}
      </div>
      {adding && <AddConnectionModal onClose={() => setAdding(false)} onAdded={onAdded} />}
    </div>
  );
}
