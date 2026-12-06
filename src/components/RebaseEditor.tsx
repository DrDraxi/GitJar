// Interactive rebase: reorder (drag or Alt+↑/↓), squash, fixup, reword and
// drop commits from one commit up to HEAD. Shown newest first, like the
// history; git's todo list is oldest first, so the order flips on the way out.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { RebaseAction, RebasePlan, RebaseStep } from '../types';
import { timeAgo } from '../lib/format';
import { IconRebase } from './icons';

const ACTIONS: { id: RebaseAction; label: string; key: string; hint: string }[] = [
  { id: 'pick', label: 'Pick', key: 'p', hint: 'Keep the commit as it is' },
  { id: 'reword', label: 'Reword', key: 'r', hint: 'Keep the changes, write a new message' },
  { id: 'squash', label: 'Squash', key: 's', hint: 'Fold into the older commit below it, combining both messages' },
  { id: 'fixup', label: 'Fixup', key: 'f', hint: 'Fold into the older commit below it, keeping only that commit’s message' },
  { id: 'drop', label: 'Drop', key: 'd', hint: 'Remove the commit and its changes' },
];

interface Row {
  sha: string;
  subject: string;
  author: string;
  date: number;
  pushed: boolean;
  action: RebaseAction;
  /** Full message; edited when rewording. */
  message: string;
  original: string;
}

/** Oldest-first steps for the rows (shown newest first). */
export function toSteps(rows: Pick<Row, 'sha' | 'action' | 'message'>[]): RebaseStep[] {
  return [...rows].reverse().map((r) => (r.action === 'reword' ? { action: r.action, sha: r.sha, message: r.message.trim() } : { action: r.action, sha: r.sha }));
}

/** What's wrong with the plan, if anything (git would refuse it). */
export function stepsProblem(steps: RebaseStep[]): string | null {
  const kept = steps.filter((s) => s.action !== 'drop');
  if (!kept.length) return 'Keep at least one commit. To remove them all, reset the branch instead.';
  const first = kept[0];
  if (first.action === 'squash' || first.action === 'fixup') {
    return `The oldest commit you keep (${first.sha.slice(0, 7)}) can’t be a ${first.action}: there’s no older commit here to fold it into. Pick it instead.`;
  }
  const empty = steps.find((s) => s.action === 'reword' && !s.message);
  if (empty) return `Write a message for ${empty.sha.slice(0, 7)}.`;
  return null;
}

export function RebaseEditor({ plan, headName, onClose, onStart }: {
  plan: RebasePlan;
  headName: string;
  onClose: () => void;
  onStart: (steps: RebaseStep[]) => void;
}) {
  const initial = useMemo(
    () =>
      [...plan.commits].reverse().map((c): Row => {
        const message = c.body ? `${c.subject}\n\n${c.body}` : c.subject;
        return { sha: c.sha, subject: c.subject, author: c.author, date: c.date, pushed: c.pushed, action: 'pick', message, original: message };
      }),
    [plan],
  );
  const [rows, setRows] = useState<Row[]>(initial);
  const [focus, setFocus] = useState(0);
  const [drag, setDrag] = useState<number | null>(null);
  const rowRefs = useRef<(HTMLLIElement | null)[]>([]);

  useEffect(() => rowRefs.current[0]?.focus(), []);

  const steps = toSteps(rows);
  const problem = stepsProblem(steps);
  const changed = rows.some((r, i) => r.action !== 'pick' || r.sha !== initial[i].sha);
  const kept = rows.filter((r) => r.action !== 'drop' && r.action !== 'squash' && r.action !== 'fixup').length;
  const pushed = rows.filter((r) => r.pushed).length;

  const set = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const move = (from: number, to: number) => {
    if (to < 0 || to >= rows.length || from === to) return;
    setRows((rs) => {
      const next = [...rs];
      const [r] = next.splice(from, 1);
      next.splice(to, 0, r);
      return next;
    });
    setFocus(to);
    requestAnimationFrame(() => rowRefs.current[to]?.focus());
  };

  /** The commit a squash / fixup at display index i folds into: the next kept one below. */
  const target = (i: number) => {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[j].action;
      if (a === 'pick' || a === 'reword') return rows[j];
    }
    return null;
  };
  /** Rows folded into row i. */
  const foldedInto = (i: number) => {
    const out: Row[] = [];
    for (let j = i - 1; j >= 0; j--) {
      const a = rows[j].action;
      if (a === 'drop') continue;
      if (a === 'squash' || a === 'fixup') out.push(rows[j]);
      else break;
    }
    return out;
  };

  function rowKeys(e: React.KeyboardEvent, i: number) {
    if ((e.target as HTMLElement).closest('textarea, select')) return;
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      move(i, i + (e.key === 'ArrowUp' ? -1 : 1));
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const to = Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowUp' ? -1 : 1)));
      setFocus(to);
      rowRefs.current[to]?.focus();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const a = ACTIONS.find((x) => x.key === e.key.toLowerCase());
    if (a) {
      e.preventDefault();
      set(i, { action: a.id });
    }
  }

  // Drag by the handle: the row follows the pointer across its neighbours' midpoints.
  function startDrag(e: React.PointerEvent, i: number) {
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDrag(i);
  }
  function dragMove(e: React.PointerEvent) {
    if (drag === null) return;
    const y = e.clientY;
    let to = drag;
    rowRefs.current.forEach((el, j) => {
      if (!el || j === drag) return;
      const r = el.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      if (j < drag && y < mid) to = Math.min(to, j);
      if (j > drag && y > mid) to = Math.max(to, j);
    });
    if (to !== drag) {
      move(drag, to);
      setDrag(to);
    }
  }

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
      <form
        className="modal rebase-editor"
        role="dialog"
        aria-modal="true"
        aria-label="Interactive rebase"
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem && changed) onStart(steps);
        }}
      >
        <div className="modal-head">
          <h2><IconRebase size={16} /> Edit {rows.length} commit{rows.length === 1 ? '' : 's'} on {plan.branch ?? headName}</h2>
        </div>
        <div className="dialog-body">
          Newest at the top. Drag to reorder, and choose what happens to each commit. Squash and fixup fold a commit into the one below it.
          <span className="muted"> Keys: P R S F D, Alt+↑/↓ to move.</span>
        </div>
        <ol className="rb-list" onPointerMove={dragMove} onPointerUp={() => setDrag(null)} onPointerCancel={() => setDrag(null)}>
          {rows.map((r, i) => {
            const into = r.action === 'squash' || r.action === 'fixup' ? target(i) : null;
            const folded = r.action === 'pick' || r.action === 'reword' ? foldedInto(i) : [];
            const moved = r.sha !== initial[i].sha;
            return (
              <li
                key={r.sha}
                ref={(el) => {
                  rowRefs.current[i] = el;
                }}
                tabIndex={0}
                className={'rb-row act-' + r.action + (drag === i ? ' dragging' : '') + (focus === i ? ' focus' : '')}
                onFocus={() => setFocus(i)}
                onKeyDown={(e) => rowKeys(e, i)}
              >
                <div className="rb-line">
                  <span className="rb-grip" onPointerDown={(e) => startDrag(e, i)} title="Drag to move (or Alt+↑/↓)" aria-hidden>
                    <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor"><circle cx="3" cy="3" r="1.3" /><circle cx="7" cy="3" r="1.3" /><circle cx="3" cy="8" r="1.3" /><circle cx="7" cy="8" r="1.3" /><circle cx="3" cy="13" r="1.3" /><circle cx="7" cy="13" r="1.3" /></svg>
                  </span>
                  <select
                    className="rb-action"
                    value={r.action}
                    onChange={(e) => set(i, { action: e.target.value as RebaseAction })}
                    title={ACTIONS.find((a) => a.id === r.action)?.hint}
                    aria-label={`Action for ${r.sha.slice(0, 7)}`}
                  >
                    {ACTIONS.map((a) => <option key={a.id} value={a.id} title={a.hint}>{a.label}</option>)}
                  </select>
                  <code className="rb-sha">{r.sha.slice(0, 7)}</code>
                  <span className="rb-subject" title={r.message}>
                    {r.action === 'reword' ? r.message.split('\n')[0] || <i className="muted">no message</i> : r.subject}
                  </span>
                  {moved && <span className="badge" title="Moved from its original place">moved</span>}
                  {r.pushed && <span className="badge warn" title="Already on a remote branch: rewriting it means you'll have to force-push">pushed</span>}
                  <span className="rb-meta" title={r.author}>{timeAgo(r.date * 1000)}</span>
                </div>
                {into && <div className="rb-note">↓ folds into <code>{into.sha.slice(0, 7)}</code> {into.subject}{r.action === 'fixup' ? ' (this message is dropped)' : ''}</div>}
                {r.action === 'reword' && (
                  <textarea
                    className="rb-message"
                    value={r.message}
                    rows={Math.min(8, Math.max(2, r.message.split('\n').length))}
                    onChange={(e) => set(i, { message: e.target.value })}
                    onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), rowRefs.current[i]?.focus())}
                    placeholder="Commit message"
                    aria-label={`New message for ${r.sha.slice(0, 7)}`}
                  />
                )}
                {folded.length > 0 && (
                  <div className="rb-note">
                    {r.action === 'reword'
                      ? `This message replaces the ${folded.length + 1} folded commits’ messages.`
                      : folded.some((f) => f.action === 'squash')
                        ? 'The squashed messages are added to this one. Choose Reword to write a single message.'
                        : null}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
        {problem && changed && <div className="error-box">{problem}</div>}
        {pushed > 0 && (
          <div className="warn-box">
            {pushed === rows.length ? 'These commits are' : `${pushed} of these commits are`} already pushed. Rewriting them means force-pushing {plan.branch ?? headName}, which
            can upset anyone else working on it.
          </div>
        )}
        <div className="dialog-actions">
          <span className="rb-summary muted">{changed ? `${rows.length} commit${rows.length === 1 ? '' : 's'} → ${kept}` : 'No changes yet'}</span>
          <button type="button" className="btn" onClick={() => setRows(initial)} disabled={!changed}>Reset</button>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!changed || !!problem}>Rewrite history</button>
        </div>
      </form>
    </div>
  );
}
