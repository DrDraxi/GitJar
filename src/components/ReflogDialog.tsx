// The reflog: every place HEAD has been, so a commit lost to a reset, a
// rebase or a deleted branch can be found and brought back.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { LocalOps, ReflogEntry } from '../types';
import { fullDate, timeAgo } from '../lib/format';
import { IconBranch, IconCherry, IconClock, IconCopy, IconReset, IconSearch } from './icons';

export type ReflogAction = 'branch' | 'reset' | 'checkout' | 'cherry-pick' | 'show';

/** "checkout: moving from a to b" → ["checkout", "moving from a to b"] */
function splitAction(a: string): [string, string] {
  const i = a.indexOf(': ');
  return i > 0 ? [a.slice(0, i), a.slice(i + 2)] : [a, ''];
}

export function ReflogDialog({ ops, headName, headSha, isLoaded, onClose, onAction }: {
  ops: LocalOps;
  headName: string;
  headSha?: string;
  /** The commit is in the loaded history (so "Show" can jump to it). */
  isLoaded: (sha: string) => boolean;
  onClose: () => void;
  onAction: (what: ReflogAction, e: ReflogEntry) => void;
}) {
  const [list, setList] = useState<ReflogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [onlyLost, setOnlyLost] = useState(false);
  const [sel, setSel] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    ops.reflog(500).then(setList, (e) => setError(e.message || String(e)));
    searchRef.current?.focus();
  }, [ops]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (list ?? []).filter(
      (e) => (!onlyLost || e.lost) && (!q || e.sha.startsWith(q) || e.subject.toLowerCase().includes(q) || e.action.toLowerCase().includes(q)),
    );
  }, [list, query, onlyLost]);
  const cur = shown[Math.min(sel, shown.length - 1)];
  const lostCount = useMemo(() => new Set((list ?? []).filter((e) => e.lost).map((e) => e.sha)).size, [list]);

  useEffect(() => setSel(0), [query, onlyLost]);
  useEffect(() => {
    listRef.current?.querySelector('.rl-row.on')?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  function keys(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setSel((s) => Math.max(0, Math.min(shown.length - 1, s + (e.key === 'ArrowDown' ? 1 : -1))));
    } else if (e.key === 'Enter' && cur) {
      e.preventDefault();
      onAction(isLoaded(cur.sha) ? 'show' : 'branch', cur);
    }
  }

  const isHead = cur?.sha === headSha;
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="modal reflog" role="dialog" aria-modal="true" aria-label="Reflog" onKeyDown={keys}>
        <div className="modal-head">
          <h2><IconClock size={16} /> Reflog</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close" title="Close">×</button>
        </div>
        <div className="dialog-body">
          Every commit you've been on, newest first, including ones no branch points to any more after a reset, rebase, amend or deleted branch.
          Git keeps them for about 90 days.
        </div>
        <div className="rl-filter">
          <label className="search">
            <IconSearch size={14} />
            <input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter by message, action or id…" />
          </label>
          <label className="check" title="Commits no branch or tag reaches">
            <input type="checkbox" checked={onlyLost} onChange={(e) => setOnlyLost(e.target.checked)} />
            <span>Only lost commits{list ? ` (${lostCount})` : ''}</span>
          </label>
        </div>
        {error ? (
          <div className="error-box">{error}</div>
        ) : !list ? (
          <div className="center-msg small"><div className="loader" /></div>
        ) : !shown.length ? (
          <div className="wc-none">{list.length ? 'Nothing matches.' : 'The reflog is empty.'}</div>
        ) : (
          <ul className="rl-list" ref={listRef} role="listbox" aria-label="Reflog entries">
            {shown.map((e, i) => {
              const [kind, what] = splitAction(e.action);
              return (
                <li
                  key={e.selector}
                  role="option"
                  aria-selected={cur === e}
                  className={'rl-row' + (cur === e ? ' on' : '') + (e.lost ? ' lost' : '')}
                  onClick={() => setSel(i)}
                  onDoubleClick={() => onAction(isLoaded(e.sha) ? 'show' : 'branch', e)}
                >
                  <span className="rl-kind" title={e.action}>{kind}</span>
                  <code className="rl-sha">{e.sha.slice(0, 7)}</code>
                  <span className="rl-subject" title={`${e.subject}\n\n${e.action}`}>
                    {e.subject}
                    {what && what !== e.subject && kind !== 'commit' && <span className="rl-what"> · {what}</span>}
                  </span>
                  {e.lost && <span className="badge warn" title="No branch or tag points here: only the reflog remembers it">lost</span>}
                  {e.sha === headSha && <span className="badge">HEAD</span>}
                  <span className="rl-time" title={fullDate(e.date * 1000)}>{timeAgo(e.date * 1000)}</span>
                </li>
              );
            })}
          </ul>
        )}
        {cur && (
          <div className="rl-actions">
            <button className="btn small primary" onClick={() => onAction('branch', cur)} title="A new branch at this commit brings it back for good">
              <IconBranch size={13} /> Create branch here…
            </button>
            <button className="btn small" disabled={isHead} onClick={() => onAction('reset', cur)} title={`Move ${headName} here; uncommitted changes are kept (git reset --keep)`}>
              <IconReset size={13} /> Reset {headName} here
            </button>
            <button className="btn small" disabled={isHead} onClick={() => onAction('cherry-pick', cur)} title={`Copy this commit's changes onto ${headName}`}>
              <IconCherry size={13} /> Cherry-pick
            </button>
            <button className="btn small" disabled={isHead} onClick={() => onAction('checkout', cur)} title="Check out this commit without a branch">
              Check out
            </button>
            {isLoaded(cur.sha) && (
              <button className="btn small" onClick={() => onAction('show', cur)}>Show in history</button>
            )}
            <button className="icon-btn" onClick={() => navigator.clipboard?.writeText(cur.sha)} title="Copy commit id" aria-label="Copy commit id">
              <IconCopy size={14} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
