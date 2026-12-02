import { useEffect, useState } from 'react';
import { getCliToken, getRecents, getToken, removeRecent, setToken, type Recent } from '../lib/store';
import { localAvailable } from '../providers/local';
import { parseGithubInput } from '../providers/github';
import { DEFAULT_GITLAB_HOST, parseGitlabInput } from '../providers/gitlab';
import { DEFAULT_GITEA_HOST, parseGiteaInput } from '../providers/gitea';
import { timeAgo } from '../lib/format';
import { IconClose, IconFolder, IconHub, IconKey, IconLab, IconTea } from './icons';
import { LocalRepos } from './LocalRepos';
import { GithubSignIn } from './GithubSignIn';
import { GithubRepos } from './GithubRepos';
import { routeFor } from './routes';
import { desktop as desktopApi } from '../lib/desktop';

function TokenField({ value, onSave, placeholder, help, cli }: {
  value: string; onSave: (v: string) => void; placeholder: string; help: React.ReactNode; cli?: string | null;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  if (!editing) {
    return (
      <div className="token-line">
        <IconKey size={14} className={!value && cli ? 'ok-icon' : undefined} />
        {value ? (
          <span>Token saved on this device</span>
        ) : cli ? (
          <span title={`Borrowed from the signed-in ${cli} CLI each time the app starts; never stored.`}>Using your <code>{cli}</code> login</span>
        ) : (
          <span className="muted">No token · public repos only</span>
        )}
        <button className="link-btn" onClick={() => { setDraft(''); setEditing(true); }}>{value ? 'Replace' : cli ? 'Use a token instead' : 'Add token'}</button>
        {value && <button className="link-btn danger" onClick={() => onSave('')}>Remove</button>}
      </div>
    );
  }
  return (
    <div className="token-edit">
      <input type="password" autoFocus placeholder={placeholder} value={draft} onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && (onSave(draft), setEditing(false))} />
      <div className="row-gap">
        <button className="btn small primary" disabled={!draft.trim()} onClick={() => { onSave(draft); setEditing(false); }}>Save</button>
        <button className="btn small" onClick={() => setEditing(false)}>Cancel</button>
      </div>
      <p className="muted small">{help}</p>
    </div>
  );
}

export function Home() {
  const [hasLocal, setHasLocal] = useState<boolean | null>(null);
  const [localPath, setLocalPath] = useState('');
  const [ghInput, setGhInput] = useState('');
  const [glInput, setGlInput] = useState('');
  const [glHost, setGlHost] = useState(DEFAULT_GITLAB_HOST);
  const [gtInput, setGtInput] = useState('');
  const [gtHost, setGtHost] = useState(DEFAULT_GITEA_HOST);
  const [gtToken, setGtTokenState] = useState(getToken('gitea', DEFAULT_GITEA_HOST));
  const [ghToken, setGhTokenState] = useState(getToken('github'));
  const [glToken, setGlTokenState] = useState(getToken('gitlab', DEFAULT_GITLAB_HOST));
  const [recents, setRecents] = useState<Recent[]>(getRecents());
  const [err, setErr] = useState<{ card: string; msg: string } | null>(null);
  const desktop = !!desktopApi;

  const [ghCli, setGhCli] = useState<string | null>(null);
  const [ghSignedIn, setGhSignedIn] = useState(false);
  const [glCli, setGlCli] = useState<string | null>(null);

  useEffect(() => {
    localAvailable().then(setHasLocal);
    getCliToken('github').then((t) => setGhCli(t.token ? t.source : null));
  }, []);
  useEffect(() => {
    const h = glHost.trim();
    setGlTokenState(getToken('gitlab', h));
    let live = true;
    const t = setTimeout(() => getCliToken('gitlab', h).then((r) => live && setGlCli(r.token ? r.source : null)), 300);
    return () => { live = false; clearTimeout(t); };
  }, [glHost]);

  useEffect(() => setGtTokenState(getToken('gitea', gtHost.trim())), [gtHost]);

  const go = (route: string) => (location.hash = route);

  async function browse() {
    const p = await desktopApi?.pickFolder();
    if (p) go(routeFor.local(p));
  }

  function openGithub() {
    const r = parseGithubInput(ghInput);
    if (!r) return setErr({ card: 'gh', msg: 'Use owner/repo or a github.com link.' });
    go(routeFor.github(r.owner, r.repo));
  }

  function openGitlab() {
    const r = parseGitlabInput(glInput, glHost.trim() || DEFAULT_GITLAB_HOST);
    if (!r) return setErr({ card: 'gl', msg: 'Use group/project or a full project link.' });
    go(routeFor.gitlab(r.host, r.path));
  }

  function openGitea() {
    const r = parseGiteaInput(gtInput, gtHost.trim() || DEFAULT_GITEA_HOST);
    if (!r) return setErr({ card: 'gt', msg: 'Use owner/repo or a full repository link.' });
    go(routeFor.gitea(r.host, r.owner, r.repo));
  }

  return (
    <div className="home">
      <div className="home-inner">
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

        <div className="cards">
          <section className={'card' + (hasLocal === false ? ' disabled' : '')}>
            <div className="card-title"><IconFolder size={18} /> Local repository</div>
            {hasLocal === false ? (
              <p className="muted small">
                Local repos need the desktop app (or <code>gitjar --serve</code>). On the web you can still peek at GitHub, GitLab and Gitea.
              </p>
            ) : (
              <>
                {desktop && <button className="btn primary wide" onClick={browse}>Choose folder…</button>}
                <form onSubmit={(e) => { e.preventDefault(); if (localPath.trim()) go(routeFor.local(localPath.trim())); }}>
                  <input placeholder={desktop ? '…or paste a path' : 'C:\\path\\to\\repo'} value={localPath} onChange={(e) => setLocalPath(e.target.value)} />
                  {!desktop && <button className="btn primary wide" disabled={!localPath.trim()}>Open</button>}
                </form>
              </>
            )}
          </section>

          <section className="card">
            <div className="card-title"><IconHub size={18} /> GitHub</div>
            <form onSubmit={(e) => { e.preventDefault(); openGithub(); }}>
              <input placeholder="owner/repo or link" value={ghInput} onChange={(e) => { setGhInput(e.target.value); setErr(null); }} />
              <button className="btn primary wide" disabled={!ghInput.trim()}>Open</button>
            </form>
            {err?.card === 'gh' && <p className="field-err">{err.msg}</p>}
            <GithubSignIn onChange={(s) => setGhSignedIn(s.signedIn)} />
            {(!ghSignedIn || ghToken) && <TokenField
              value={ghToken}
              cli={ghCli}
              placeholder="github_pat_… or ghp_…"
              onSave={(v) => { setToken('github', v); setGhTokenState(getToken('github')); }}
              help={<>A fine-grained token with read-only <b>Contents</b> and <b>Metadata</b> access unlocks private repos and all branches (anonymous use is limited to 60 requests an hour).</>}
            />}
          </section>

          <section className="card">
            <div className="card-title"><IconLab size={18} /> GitLab</div>
            <form onSubmit={(e) => { e.preventDefault(); openGitlab(); }}>
              <input placeholder="group/project or link" value={glInput} onChange={(e) => { setGlInput(e.target.value); setErr(null); }} />
              <div className="host-row">
                <span className="muted small">Host</span>
                <input className="host" value={glHost} onChange={(e) => setGlHost(e.target.value)} />
              </div>
              <button className="btn primary wide" disabled={!glInput.trim()}>Open</button>
            </form>
            {err?.card === 'gl' && <p className="field-err">{err.msg}</p>}
            <TokenField
              value={glToken}
              cli={glCli}
              placeholder="glpat-…"
              onSave={(v) => { setToken('gitlab', v, glHost.trim()); setGlTokenState(getToken('gitlab', glHost.trim())); }}
              help={<>A personal access token with the <b>read_api</b> scope, for private projects on {glHost || 'this host'}.</>}
            />
          </section>

          <section className="card">
            <div className="card-title"><IconTea size={18} /> Gitea / Forgejo</div>
            <form onSubmit={(e) => { e.preventDefault(); openGitea(); }}>
              <input placeholder="owner/repo or link" value={gtInput} onChange={(e) => { setGtInput(e.target.value); setErr(null); }} />
              <div className="host-row">
                <span className="muted small">Host</span>
                <input className="host" value={gtHost} onChange={(e) => setGtHost(e.target.value)} />
              </div>
              <button className="btn primary wide" disabled={!gtInput.trim()}>Open</button>
            </form>
            {err?.card === 'gt' && <p className="field-err">{err.msg}</p>}
            <TokenField
              value={gtToken}
              placeholder="Access token"
              onSave={(v) => { setToken('gitea', v, gtHost.trim()); setGtTokenState(getToken('gitea', gtHost.trim())); }}
              help={<>An access token with <b>read:repository</b> permission (Settings → Applications on {gtHost || 'your server'}), for private repos.</>}
            />
          </section>
        </div>

        {hasLocal && <LocalRepos />}

        <GithubRepos />

        {recents.length > 0 && (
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
        )}

        <footer className="home-foot muted small">
          Saved tokens and recent repos stay in this browser's storage. A GitHub sign-in is kept in your system's credential store in the desktop app, and in this browser's storage on the web.
          A gh / glab login is only borrowed while the app runs and never stored. Tokens are sent only to the GitHub, GitLab or Gitea API they belong to.
        </footer>
      </div>
    </div>
  );
}
