// Compare two branches, tags or commits: the commits one has that the other
// doesn't (center) and the files that differ (right), like a pull request
// that doesn't exist yet.
import { useEffect, useMemo, useState } from 'react';
import type { Comparison, FileChange, Provider, Ref } from '../types';
import { fullDate, timeAgo } from '../lib/format';
import { Avatar } from './Avatar';
import { DiffView } from './DiffView';
import { FileList } from './FileList';
import { IconCompare, IconExternal, IconPull, IconRefresh, IconSwap } from './icons';

export interface CompareSel {
  base: string;
  head: string;
  direct: boolean;
}

/** One side of the comparison: type a name or commit id, or pick from the list. */
function RevInput({ label, value, onChange, listId, known }: { label: string; value: string; onChange: (v: string) => void; listId: string; known: Set<string> }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = (v: string) => {
    const t = v.trim();
    if (t && t !== value) onChange(t);
    else setDraft(value);
  };
  return (
    <label className="cmp-rev" title={`${label}: a branch, tag or commit id`}>
      <span className="cmp-rev-label">{label}</span>
      <input
        list={listId}
        value={draft}
        spellCheck={false}
        placeholder="branch, tag or commit"
        onChange={(e) => {
          setDraft(e.target.value);
          // Picked from the list (or typed a full name): go right away.
          if (known.has(e.target.value)) onChange(e.target.value);
        }}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit((e.target as HTMLInputElement).value);
          if (e.key === 'Escape') setDraft(value);
        }}
      />
    </label>
  );
}

export function CompareView({
  provider, refs, sel, setSel, active, query, onShowCommit, onNewPull,
}: {
  provider: Provider;
  refs: Ref[];
  sel: CompareSel;
  setSel: (s: CompareSel) => void;
  active: boolean;
  query: string;
  /** Show a commit in the history; false if it isn't loaded there. */
  onShowCommit: (sha: string) => boolean;
  /** Open "New pull request" for these branches (hosted repos / repos with a host). */
  onNewPull?: (base: string, head: string) => void;
}) {
  const [cmp, setCmp] = useState<Comparison | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const [openFile, setOpenFile] = useState<FileChange | null>(null);
  const { base, head, direct } = sel;

  const names = useMemo(() => {
    const order = { local: 0, remote: 1, tag: 2 } as const;
    return [...refs].sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name)).map((r) => r.name);
  }, [refs]);
  const known = useMemo(() => new Set(names), [names]);

  useEffect(() => {
    setOpenFile(null);
    if (!base || !head || !provider.compare) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    provider
      .compare(base, head, { direct })
      .then((c) => !cancelled && setCmp(c))
      .catch((e) => {
        if (cancelled) return;
        setCmp(null);
        setError(e.message || String(e));
      })
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [provider, base, head, direct, tick]);

  const q = query.trim().toLowerCase();
  const commits = useMemo(
    () => (cmp?.commits ?? []).filter((c) => !q || c.subject.toLowerCase().includes(q) || c.author.toLowerCase().includes(q) || c.sha.startsWith(q)),
    [cmp, q],
  );
  const files = useMemo(() => (cmp?.files ?? []).filter((f) => !q || f.path.toLowerCase().includes(q)), [cmp, q]);
  const adds = files.reduce((n, f) => n + f.additions, 0);
  const dels = files.reduce((n, f) => n + f.deletions, 0);
  const same = !!cmp && cmp.ahead === 0 && !cmp.behind && cmp.files.length === 0;
  const listId = `cmp-refs-${provider.key}`;
  const branchLike = (r: string) => refs.some((x) => x.name === r && x.kind !== 'tag');

  return (
    <>
      <main className="center">
        <div className="pr-toolbar cmp-toolbar">
          <IconCompare size={15} className="muted" />
          <RevInput label="Base" value={base} onChange={(v) => setSel({ ...sel, base: v })} listId={listId} known={known} />
          <button className="icon-btn" title="Swap base and compare" onClick={() => setSel({ ...sel, base: head, head: base })}>
            <IconSwap size={15} />
          </button>
          <RevInput label="Compare" value={head} onChange={(v) => setSel({ ...sel, head: v })} listId={listId} known={known} />
          <datalist id={listId}>
            {names.map((n) => <option key={n} value={n} />)}
          </datalist>
          {provider.compareDirect && (
            <div className="seg small" title="What to diff">
              <button className={!direct ? 'on' : ''} onClick={() => setSel({ ...sel, direct: false })}
                title={'Changes made on the compare side since the two split (three dots, base...compare).\nWhat a pull request would show.'}>
                Since split
              </button>
              <button className={direct ? 'on' : ''} onClick={() => setSel({ ...sel, direct: true })}
                title={'Every difference between the two as they are now (two dots, base..compare).'}>
                Direct
              </button>
            </div>
          )}
          <span className="cmp-spacer" />
          <button className="icon-btn" title="Compare again" onClick={() => setTick((t) => t + 1)}>
            <IconRefresh size={15} className={loading ? 'spin' : ''} />
          </button>
          {cmp?.webUrl && (
            <a className="icon-btn" href={cmp.webUrl} target="_blank" rel="noreferrer" title="Open this comparison on the web"><IconExternal size={15} /></a>
          )}
          {onNewPull && branchLike(base) && branchLike(head) && base !== head && cmp && cmp.ahead > 0 && (
            <button className="btn small primary" onClick={() => onNewPull(base, head)} title={`Open a pull request to merge ${head} into ${base}`}>
              <IconPull size={14} /> New pull request
            </button>
          )}
        </div>
        <div className="cmp-stage">
        {!provider.compare ? (
          <div className="center-msg muted">This repository can’t be compared here.</div>
        ) : !base || !head ? (
          <div className="center-msg muted"><IconCompare size={28} /><span>Pick two branches, tags or commits to compare.</span></div>
        ) : error ? (
          <div className="center-msg">
            <div className="error-box big">{error}</div>
            <button className="btn" onClick={() => setTick((t) => t + 1)}>Try again</button>
          </div>
        ) : !cmp ? (
          <div className="center-msg"><div className="loader" /><span className="muted">Comparing…</span></div>
        ) : (
          <div className={'cmp-body' + (loading ? ' stale' : '')}>
            <div className="cmp-summary">
              {same ? (
                <span><b>{base}</b> and <b>{head}</b> are the same.</span>
              ) : (
                <>
                  <span title={`Commits on ${head} that ${base} doesn't have`}>
                    <b>{cmp.ahead}</b> commit{cmp.ahead === 1 ? '' : 's'} on <b>{head}</b> not on <b>{base}</b>
                  </span>
                  {cmp.behind != null && (
                    <span className="muted" title={`Commits on ${base} that ${head} doesn't have`}>
                      · {cmp.behind ? <><b>{cmp.behind}</b> on {base} not on {head}</> : <>{head} has everything from {base}</>}
                    </span>
                  )}
                  {cmp.mergeBase && !direct && cmp.behind ? (
                    <button className="link-btn small" onClick={() => onShowCommit(cmp.mergeBase!)} title="Show the commit where they split in the history">
                      split at {cmp.mergeBase.slice(0, 7)}
                    </button>
                  ) : null}
                </>
              )}
            </div>
            {commits.length > 0 ? (
              <ul className="pr-commits cmp-commits">
                {commits.map((c) => (
                  <li key={c.sha}>
                    <button
                      className="pr-commit"
                      title={`${c.sha}\n${fullDate(c.date)}\nShow it in the history`}
                      onClick={() => {
                        if (!onShowCommit(c.sha)) {
                          const url = provider.commitUrl?.(c.sha);
                          if (url) window.open(url, '_blank');
                        }
                      }}
                    >
                      <Avatar name={c.author} url={c.avatarUrl} size={18} />
                      <span className="pr-commit-subject">{c.subject}</span>
                      <span className="muted small cmp-when">{c.author} · {timeAgo(c.date)}</span>
                      <span className="sha">{c.sha.slice(0, 7)}</span>
                    </button>
                  </li>
                ))}
                {cmp.commits.length < cmp.ahead && !q && (
                  <li className="muted small pad-x">…and {cmp.ahead - cmp.commits.length} older commits not listed.</li>
                )}
              </ul>
            ) : (
              !same && <div className="muted small pad-x cmp-none">{q ? 'No commits match the search.' : `No commits on ${head} that ${base} doesn't have.`}</div>
            )}
          </div>
        )}
        {openFile && (
          <DiffView file={openFile} provider={provider} active={active} onClose={() => setOpenFile(null)} context={`${base}…${head}`} />
        )}
        </div>
      </main>
      <aside className="detail">
        {cmp && !error ? (
          <>
            <div className="files-head">
              <span>{files.length} file{files.length === 1 ? '' : 's'} changed</span>
              {!cmp.namesOnly && <span className="fstat"><span className="add">+{adds}</span><span className="del">−{dels}</span></span>}
            </div>
            {cmp.namesOnly && <div className="muted small pad-x">This server only lists which files changed. Open the comparison on the web for the line-by-line changes.</div>}
            {cmp.truncated && <div className="muted small pad-x">Too big to list everything here.{cmp.webUrl ? ' See the rest on the web.' : ''}</div>}
            {files.length ? <FileList files={files} active={openFile?.path} onOpen={setOpenFile} /> : <div className="muted small pad-x">No file differences.</div>}
          </>
        ) : (
          <div className="empty-detail"><p>The files that differ show here.</p></div>
        )}
      </aside>
    </>
  );
}
