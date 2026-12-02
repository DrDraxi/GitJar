import { useEffect, useMemo, useState } from 'react';
import {
  GITHUB_HOST, KIND_NAME, addConnection, addSignedIn, connectionName, connectionToken, getConnections, onConnectionsChange,
  type ConnKind, type Connection,
} from '../lib/connections';
import { getCliToken } from '../lib/store';
import { githubAuth } from '../lib/githubAuth';
import { AuthError, fetchProfile, fetchRepos } from '../lib/remoteRepos';
import { DEFAULT_GITLAB_HOST } from '../providers/gitlab';
import { DEFAULT_GITEA_HOST } from '../providers/gitea';
import { IconChevron, IconClose, IconHub, IconLab, IconTea } from './icons';
import { GithubSignIn } from './GithubSignIn';

export const KIND_ICON = { github: IconHub, gitlab: IconLab, gitea: IconTea };
const BLURB: Record<ConnKind, string> = {
  github: 'Your account, an organization, or a token.',
  gitlab: 'gitlab.com or your own GitLab server.',
  gitea: 'Codeberg, or your own Gitea / Forgejo server.',
};

type Added = (c: Connection, note?: string) => void;

function useConnections() {
  const [list, setList] = useState(getConnections);
  useEffect(() => onConnectionsChange(() => setList(getConnections())), []);
  return list;
}

const cleanHost = (h: string) => h.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();

/** Checks a token against the server, then saves it as a connection. */
async function addWithToken(kind: ConnKind, host: string, token: string, onAdded: Added) {
  const t = token.trim();
  let profile;
  try {
    profile = await fetchProfile(kind, host, t);
  } catch (e) {
    throw new Error(e instanceof AuthError ? `${kind === 'github' ? 'GitHub' : host} didn't accept that token.` : (e as Error).message);
  }
  const { conn, existed } = addConnection({ kind, host, auth: 'token', login: profile.login, avatarUrl: profile.avatarUrl }, t);
  onAdded(conn, existed ? 'That token was already added.' : undefined);
}

function TokenAdder({ kind, host, onAdded, help, placeholder }: {
  kind: ConnKind; host: string; onAdded: Added; help: React.ReactNode; placeholder: string;
}) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  async function go() {
    setBusy(true);
    setErr('');
    try {
      await addWithToken(kind, host, token, onAdded);
      setToken('');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="add-token" onSubmit={(e) => { e.preventDefault(); if (token.trim()) go(); }}>
      <div className="row-gap">
        <input type="password" placeholder={placeholder} value={token} onChange={(e) => { setToken(e.target.value); setErr(''); }} />
        <button className="btn primary" disabled={!token.trim() || busy}>{busy ? 'Checking…' : 'Add'}</button>
      </div>
      {err && <p className="field-err">{err}</p>}
      <p className="muted small">{help}</p>
    </form>
  );
}

/** "Use your gh / glab login", when that CLI is signed in on this computer. */
function CliAdder({ kind, host, onAdded }: { kind: 'github' | 'gitlab'; host: string; onAdded: Added }) {
  const [cli, setCli] = useState<string | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => getCliToken(kind, kind === 'github' ? '' : host).then((r) => live && setCli(r.token ? r.source : null)), 250);
    return () => { live = false; clearTimeout(t); };
  }, [kind, host]);
  if (!cli) return null;
  async function go() {
    setErr('');
    const t = await getCliToken(kind, kind === 'github' ? '' : host);
    try {
      const p = await fetchProfile(kind, host, t.token);
      const { conn, existed } = addConnection({ kind, host, auth: 'cli', login: p.login, avatarUrl: p.avatarUrl });
      onAdded(conn, existed ? `Your ${cli} login was already added.` : undefined);
    } catch (e) {
      setErr(e instanceof AuthError ? `Your ${cli} login was rejected. Run \`${cli} auth login\` again.` : (e as Error).message);
    }
  }
  return (
    <div className="cli-add">
      <button className="btn wide" onClick={go}>Use your <code>{cli}</code> login</button>
      {err && <p className="field-err">{err}</p>}
    </div>
  );
}

/**
 * A GitHub organization as its own entry. With a GitHub App sign-in, an
 * organization's repos show up once the app is installed on it; with a token,
 * whatever the token can see; with no account, its public repos.
 */
function OrgAdder({ onAdded }: { onAdded: Added }) {
  const conns = useConnections();
  const accounts = conns.filter((c) => c.kind === 'github' && !c.owner && c.auth !== 'none');
  const [via, setVia] = useState(accounts[0]?.id ?? '');
  const [owner, setOwner] = useState('');
  const [owners, setOwners] = useState<string[] | null>(null);
  const [installUrl, setInstallUrl] = useState<string | null>(null);
  const account = accounts.find((a) => a.id === via);

  useEffect(() => void githubAuth.status().then((s) => setInstallUrl(s.installUrl ?? null)), []);
  useEffect(() => {
    setOwners(null);
    if (!account) return;
    let live = true;
    connectionToken(account)
      .then((t) => fetchRepos(account, t.token))
      .then((repos) => {
        const me = (account.login || '').toLowerCase();
        const set = [...new Set(repos.map((r) => r.owner))].filter((o) => o.toLowerCase() !== me);
        if (live) setOwners(set.sort((a, b) => a.localeCompare(b)));
      })
      .catch(() => live && setOwners([]));
    return () => { live = false; };
  }, [account?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const taken = new Set(conns.filter((c) => c.kind === 'github' && c.owner && (c.via || '') === via).map((c) => c.owner!.toLowerCase()));
  const name = owner.trim().replace(/^@/, '').replace(/^https?:\/\/github\.com\//i, '').replace(/\/.*$/, '');

  function add(o = name) {
    if (!o) return;
    // Signs in through `via`, so it has no token of its own.
    const { conn, existed } = addConnection({ kind: 'github', host: GITHUB_HOST, auth: account?.auth ?? 'none', owner: o, via: account?.id });
    onAdded(conn, existed ? `${o} is already on the list.` : undefined);
  }

  return (
    <div className="org-add">
      <div className="host-row">
        <span className="muted small">See it with</span>
        <select value={via} onChange={(e) => setVia(e.target.value)}>
          {accounts.map((a) => <option key={a.id} value={a.id}>{connectionName(a)}</option>)}
          <option value="">No account (public repos only)</option>
        </select>
      </div>
      {owners && owners.filter((o) => !taken.has(o.toLowerCase())).length > 0 && (
        <div className="chips">
          {owners.filter((o) => !taken.has(o.toLowerCase())).map((o) => (
            <button key={o} className="chip" onClick={() => add(o)}>{o}</button>
          ))}
        </div>
      )}
      <form className="row-gap" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <input placeholder="Organization name, e.g. my-company" value={owner} onChange={(e) => setOwner(e.target.value)} />
        <button className="btn primary" disabled={!name}>Add</button>
      </form>
      <p className="muted small">
        {account?.auth === 'app' ? (
          <>An organization's private repos show up once GitJar is installed on it{installUrl && <> · <a href={installUrl} target="_blank" rel="noopener">Install GitJar on an organization</a></>}.</>
        ) : account ? (
          <>Shows the organization's repos that {connectionName(account)} can see.</>
        ) : (
          <>Lists the organization's public repositories (GitHub allows 60 requests an hour without an account).</>
        )}
      </p>
    </div>
  );
}

/** Everything needed to add one kind of connection. Used by the big start panels and the "+" dialog. */
export function AddForm({ kind, onAdded }: { kind: ConnKind; onAdded: Added }) {
  const conns = useConnections();
  const [host, setHost] = useState(kind === 'gitlab' ? DEFAULT_GITLAB_HOST : DEFAULT_GITEA_HOST);
  const [showToken, setShowToken] = useState(false);
  const [mode, setMode] = useState<'account' | 'org'>('account');
  const h = cleanHost(host) || (kind === 'gitlab' ? DEFAULT_GITLAB_HOST : DEFAULT_GITEA_HOST);

  if (kind === 'github') {
    const hasAccount = conns.some((c) => c.kind === 'github' && !c.owner);
    return (
      <div className="add-form">
        {hasAccount && (
          <div className="seg">
            <button className={mode === 'account' ? 'on' : ''} onClick={() => setMode('account')}>Another account</button>
            <button className={mode === 'org' ? 'on' : ''} onClick={() => setMode('org')}>An organization</button>
          </div>
        )}
        {mode === 'org' && hasAccount ? (
          <OrgAdder onAdded={onAdded} />
        ) : (
          <>
            <GithubSignIn
              another={hasAccount}
              label={hasAccount ? 'Sign in with another GitHub account' : undefined}
              onSignedIn={(s) => {
                const r = addSignedIn(s);
                if (r) onAdded(r.conn, r.existed ? `${s.login} was already added. To add a different account, switch accounts on github.com first.` : undefined);
              }}
            />
            <CliAdder kind="github" host={GITHUB_HOST} onAdded={onAdded} />
            {showToken ? (
              <TokenAdder kind="github" host={GITHUB_HOST} onAdded={onAdded} placeholder="github_pat_… or ghp_…"
                help={<>A fine-grained token with <b>Metadata</b> and <b>Contents</b> access. Read-only is enough to browse, clone, fetch and pull; pick <b>Read and write</b> for Contents to also push from GitJar. Make one per account or organization.</>} />
            ) : (
              <button className="link-btn" onClick={() => setShowToken(true)}>Use a personal access token instead</button>
            )}
            {!hasAccount && (
              <p className="muted small">Just looking? Paste any public repo above; no account needed.</p>
            )}
          </>
        )}
      </div>
    );
  }

  const isLab = kind === 'gitlab';
  return (
    <div className="add-form">
      <div className="host-row">
        <span className="muted small">Server</span>
        <input className="host" value={host} onChange={(e) => setHost(e.target.value)} placeholder={isLab ? DEFAULT_GITLAB_HOST : DEFAULT_GITEA_HOST} />
      </div>
      {isLab && <CliAdder kind="gitlab" host={h} onAdded={onAdded} />}
      <TokenAdder kind={kind} host={h} onAdded={onAdded} placeholder={isLab ? 'glpat-…' : 'Access token'}
        help={isLab
          ? <>A personal access token with <b>read_api</b> and <b>read_repository</b> to browse, clone and pull. Add <b>write_repository</b> to also push from GitJar (User settings → Access tokens on {h}).</>
          : <>An access token with <b>user: Read</b> and <b>repository: Read</b> to browse, clone and pull. Pick <b>repository: Read and write</b> to also push from GitJar (Settings → Applications on {h}).</>} />
      <button className="link-btn" onClick={() => {
        const { conn, existed } = addConnection({ kind, host: h, auth: 'none' });
        onAdded(conn, existed ? `${h} is already on the list.` : undefined);
      }}>Add {h} without a token (public repos only)</button>
    </div>
  );
}

/** The "+" dialog: pick a provider, then add it. */
export function AddConnectionModal({ onClose, onAdded, start }: { onClose: () => void; onAdded: Added; start?: ConnKind }) {
  const [kind, setKind] = useState<ConnKind | null>(start ?? null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const kinds = useMemo(() => ['github', 'gitlab', 'gitea'] as ConnKind[], []);
  const Icon = kind ? KIND_ICON[kind] : null;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Add a connection">
        <div className="modal-head">
          {kind && !start && (
            <button className="icon-btn tiny back" title="Back" onClick={() => setKind(null)}><IconChevron size={14} /></button>
          )}
          <h2>{kind && Icon ? <><Icon size={18} /> Add {KIND_NAME[kind]}</> : 'Add a connection'}</h2>
          <button className="icon-btn tiny" title="Close" onClick={onClose}><IconClose size={14} /></button>
        </div>
        {!kind ? (
          <div className="provider-pick">
            {kinds.map((k) => {
              const I = KIND_ICON[k];
              return (
                <button key={k} className="provider-btn" onClick={() => setKind(k)}>
                  <I size={22} />
                  <span className="p-name">{KIND_NAME[k]}</span>
                  <span className="p-blurb">{BLURB[k]}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <AddForm kind={kind} onAdded={onAdded} />
        )}
      </div>
    </div>
  );
}

export { BLURB as KIND_BLURB };
