// "New pull request": pick the branch with the changes and the one they go
// into, write a title and description. In a local clone a branch that isn't
// on the server yet (or has unpushed commits) is pushed first.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Commit, LocalOps, RepoInfo } from '../types';
import type { PullHost, PullRequest } from '../lib/pulls';
import { IconExternal, IconPull } from './icons';

interface HeadOption {
  name: string;
  sha: string;
  /** Local branch that has to be pushed first (new, or with unpushed commits). */
  push?: { ahead?: number; isNew: boolean };
  date?: number;
}

/** Branches on the server (for a clone: its remote-tracking branches) and local ones that could be pushed. */
function branchOptions(repo: RepoInfo, host: PullHost): { heads: HeadOption[]; bases: string[] } {
  const onServer = new Map<string, HeadOption>();
  if (repo.kind === 'local') {
    const prefix = `${host.remote}/`;
    for (const r of repo.refs) {
      if (r.kind !== 'remote' || !r.name.startsWith(prefix)) continue;
      const name = r.name.slice(prefix.length);
      if (name === 'HEAD') continue;
      onServer.set(name, { name, sha: r.sha, date: r.date });
    }
  } else {
    for (const r of repo.refs) if (r.kind === 'local') onServer.set(r.name, { name: r.name, sha: r.sha, date: r.date });
  }
  const bases = [...onServer.keys()];
  const heads = new Map(onServer);
  if (repo.kind === 'local') {
    for (const r of repo.refs) {
      if (r.kind !== 'local') continue;
      const tracked = r.upstream === `${host.remote}/${r.name}`;
      const there = onServer.get(r.name);
      // Already on the server as it is here.
      if (there && (there.sha === r.sha || (tracked && !r.ahead))) continue;
      heads.set(r.name, { name: r.name, sha: r.sha, date: r.date, push: { ahead: tracked ? r.ahead : undefined, isNew: !onServer.has(r.name) } });
    }
  }
  return { heads: [...heads.values()].sort((a, b) => (b.date ?? 0) - (a.date ?? 0) || a.name.localeCompare(b.name)), bases };
}

/** "feature/add-login_page" → "Add login page" */
function titleFromBranch(name: string): string {
  const last = name.split('/').pop() || name;
  const words = last.replace(/[-_]+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : name;
}

export function PullCreateDialog({
  host, repo, commits, ops, initialHead, initialBase, openPulls, onDone, onCancel, onOpenExisting,
}: {
  host: PullHost;
  repo: RepoInfo;
  commits: Commit[];
  ops?: LocalOps;
  initialHead?: string;
  initialBase?: string;
  openPulls: PullRequest[] | null;
  /** pr is null when only the push went through. */
  onDone: (pr: PullRequest | null, pushed: boolean) => void;
  onCancel: () => void;
  onOpenExisting: (n: number) => void;
}) {
  const { heads, bases } = useMemo(() => branchOptions(repo, host), [repo, host]);
  const current = repo.kind === 'local' ? repo.head?.branch ?? undefined : undefined;
  const [defaultBranch, setDefaultBranch] = useState<string | undefined>(repo.defaultBranch);
  const [head, setHead] = useState(() => {
    const want = initialHead ?? current;
    return heads.find((h) => h.name === want)?.name ?? heads.find((h) => h.name !== (repo.defaultBranch ?? 'main') && h.name !== 'master')?.name ?? heads[0]?.name ?? '';
  });
  const [base, setBase] = useState(() => initialBase && bases.includes(initialBase) ? initialBase : repo.defaultBranch && bases.includes(repo.defaultBranch) ? repo.defaultBranch : bases.find((b) => b === 'main' || b === 'master') ?? bases[0] ?? '');
  const subjectOf = (h: string) => {
    const opt = heads.find((x) => x.name === h);
    const c = opt && commits.find((x) => x.sha === opt.sha);
    return c && !/^Merge /.test(c.subject) ? c.subject : titleFromBranch(h);
  };
  const [title, setTitle] = useState(() => (head ? subjectOf(head) : ''));
  const titleTouched = useRef(false);
  const [body, setBody] = useState('');
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  // A clone doesn't know the server's default branch: ask once.
  useEffect(() => {
    let cancelled = false;
    host.settings().then((s) => {
      if (cancelled || !s.defaultBranch) return;
      setDefaultBranch(s.defaultBranch);
      if (bases.includes(s.defaultBranch)) setBase((b) => (repo.defaultBranch ? b : s.defaultBranch!));
    });
    return () => {
      cancelled = true;
    };
  }, [host, bases, repo.defaultBranch]);

  useEffect(() => {
    titleRef.current?.focus();
    titleRef.current?.select();
  }, []);

  const opt = heads.find((h) => h.name === head);
  const existing = openPulls?.find((p) => p.head === head && p.base === base && !p.headRepo);
  const sortedBases = useMemo(() => [...bases].sort((a, b) => Number(b === defaultBranch) - Number(a === defaultBranch) || a.localeCompare(b)), [bases, defaultBranch]);
  const problem = !head ? 'Pick the branch with your changes.' : !base ? 'Pick the branch to merge into.' : head === base ? 'Pick two different branches.' : !title.trim() ? 'Write a title.' : null;
  const canPush = !opt?.push || (!!ops && !!host.remote);

  async function submit() {
    if (problem || busy || !canPush) return;
    setError(null);
    let pushed = false;
    try {
      if (opt?.push && ops && host.remote) {
        setBusy(`Pushing ${head}…`);
        await ops.pushBranch(host.remote, head);
        pushed = true;
      }
      setBusy('Opening the pull request…');
      const pr = await host.create({ title: title.trim(), body: body.trim(), head, base, draft });
      onDone(pr, pushed);
    } catch (e: any) {
      setError(e.message || String(e));
      // The push went through even if opening failed: let the repo refresh.
      if (pushed) onDone(null, true);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <form
        className="modal pr-create"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="modal-head">
          <h2><IconPull size={17} /> New pull request</h2>
          <span className="muted small">{host.owner}/{host.repo} · {host.label}</span>
        </div>
        <div className="pr-create-branches">
          <label className="dialog-field">
            <span>Changes from</span>
            <select className="pr-select" value={head} onChange={(e) => {
              setHead(e.target.value);
              if (!titleTouched.current) setTitle(subjectOf(e.target.value));
            }}>
              {!heads.length && <option value="">No branches</option>}
              {heads.map((h) => (
                <option key={h.name} value={h.name}>
                  {h.name}{h.name === current ? ' (checked out)' : ''}{h.push ? (h.push.isNew ? ' · not pushed yet' : h.push.ahead ? ` · ${h.push.ahead} to push` : ' · differs from the server') : ''}
                </option>
              ))}
            </select>
          </label>
          <span className="pr-create-into">into</span>
          <label className="dialog-field">
            <span>Merge into</span>
            <select className="pr-select" value={base} onChange={(e) => setBase(e.target.value)}>
              {!bases.length && <option value="">No branches on the server</option>}
              {sortedBases.map((b) => <option key={b} value={b}>{b}{b === defaultBranch ? ' (default)' : ''}</option>)}
            </select>
          </label>
        </div>
        {opt?.push && (
          <div className="pr-note">
            {canPush
              ? <><b>{head}</b> {opt.push.isNew ? 'isn’t on the server yet' : opt.push.ahead ? `has ${opt.push.ahead} commit${opt.push.ahead === 1 ? '' : 's'} that aren’t on the server` : 'differs from its copy on the server'}. It’s pushed to <b>{host.remote}</b> first.</>
              : <><b>{head}</b> isn’t on the server. Push it first.</>}
          </div>
        )}
        {existing && (
          <div className="pr-note">
            There’s already an open pull request from <b>{head}</b> into <b>{base}</b>:{' '}
            <button type="button" className="link-btn" onClick={() => onOpenExisting(existing.number)}>#{existing.number} {existing.title}</button>
          </div>
        )}
        <label className="dialog-field">
          <span>Title</span>
          <input ref={titleRef} value={title} onChange={(e) => {
            titleTouched.current = true;
            setTitle(e.target.value);
          }} />
        </label>
        <label className="dialog-field">
          <span>Description</span>
          <textarea rows={6} value={body} placeholder="What changes, and why (optional)" onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                submit();
              }
            }} />
        </label>
        <label className="check" title={host.kind === 'gitea' ? 'Gitea marks drafts with "WIP:" in the title' : 'A draft can’t be merged until it’s marked ready'}>
          <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />
          <span>Open as a draft</span>
        </label>
        {error && <div className="error-box">{error}</div>}
        <div className="dialog-actions">
          {head && base && head !== base && (
            <a className="btn ghost pr-web" href={host.newUrl(head, base)} target="_blank" rel="noreferrer" title={`Compare on ${host.label}`}>
              <IconExternal size={13} /> On {host.label}
            </a>
          )}
          <button type="button" className="btn" disabled={!!busy} onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!!problem || !!busy || !canPush} title={problem ?? ''}>
            {busy ? <><span className="loader tiny" /> {busy}</> : opt?.push ? 'Push and open' : 'Open pull request'}
          </button>
        </div>
      </form>
    </div>
  );
}
