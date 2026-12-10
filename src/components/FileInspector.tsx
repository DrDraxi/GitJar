// Blame and history for one file (local repos), shown over the commit list
// like the diff view. Opened from the diff view's header or the command palette.
import { useEffect, useMemo, useState } from 'react';
import type { Commit, LocalOps } from '../types';
import type { BlameLine } from '../lib/blame';
import { isUncommitted } from '../lib/blame';
import { fullDate, hashHue, timeAgo } from '../lib/format';
import { Avatar } from './Avatar';
import { IconClose } from './icons';

export type InspectTab = 'blame' | 'history';

const MAX_LINES = 8000;

export function FileInspector({ ops, path, rev, tab, setTab, onClose, onOpenCommit, active }: {
  ops: LocalOps;
  path: string;
  /** Blame at this commit; none = the file as it is on disk. */
  rev?: string;
  tab: InspectTab;
  setTab: (t: InspectTab) => void;
  onClose: () => void;
  /** Show a commit, with this file's diff open. */
  onOpenCommit: (sha: string) => void;
  active: boolean;
}) {
  const [blame, setBlame] = useState<BlameLine[] | null>(null);
  const [history, setHistory] = useState<Commit[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let off = false;
    setError('');
    if (tab === 'blame') {
      setBlame(null);
      ops.blame(path, rev).then((b) => !off && setBlame(b), (e) => !off && setError(e.message || String(e)));
    } else {
      setHistory(null);
      ops.fileHistory(path).then((h) => !off && setHistory(h), (e) => !off && setError(e.message || String(e)));
    }
    return () => {
      off = true;
    };
  }, [ops, path, rev, tab]);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, onClose]);

  const slash = path.lastIndexOf('/');
  return (
    <div className="diff-view inspector">
      <div className="diff-head">
        <div className="diff-title" title={path}>
          <span className="dir">{path.slice(0, slash + 1)}</span>
          <span className="name">{path.slice(slash + 1)}</span>
        </div>
        {rev && tab === 'blame' && <span className="diff-ctx">at {rev.slice(0, 7)}</span>}
        <div className="seg small">
          <button className={tab === 'blame' ? 'on' : ''} onClick={() => setTab('blame')}>Blame</button>
          <button className={tab === 'history' ? 'on' : ''} onClick={() => setTab('history')}>History</button>
        </div>
        <button className="icon-btn" onClick={onClose} title="Close (Esc)"><IconClose /></button>
      </div>
      <div className="diff-body">
        {error ? (
          <div className="diff-empty">{error}</div>
        ) : tab === 'blame' ? (
          blame ? <BlameTable lines={blame} onOpenCommit={onOpenCommit} /> : <div className="diff-empty"><span className="loader tiny" /> Reading blame…</div>
        ) : history ? (
          <HistoryList commits={history} onOpenCommit={onOpenCommit} />
        ) : (
          <div className="diff-empty"><span className="loader tiny" /> Reading history…</div>
        )}
      </div>
    </div>
  );
}

function BlameTable({ lines, onOpenCommit }: { lines: BlameLine[]; onOpenCommit: (sha: string) => void }) {
  // Older changes fade; the newest are brightest.
  const [oldest, newest] = useMemo(() => {
    const t = lines.map((l) => l.time).filter(Boolean);
    return [Math.min(...t), Math.max(...t)];
  }, [lines]);
  if (!lines.length) return <div className="diff-empty">Empty file.</div>;
  const shown = lines.slice(0, MAX_LINES);
  return (
    <>
      <table className="diff-table blame-table">
        <tbody>
          {shown.map((l, i) => {
            const age = newest > oldest ? (l.time - oldest) / (newest - oldest) : 1;
            const wip = isUncommitted(l.sha);
            return (
              <tr key={i} className={l.first ? 'blame-first' : ''}>
                <td
                  className={'blame-who' + (wip ? ' wip' : '')}
                  style={{ ['--age' as any]: age.toFixed(2), ['--hue' as any]: hashHue(l.sha) }}
                  title={wip ? 'Not committed yet' : `${l.sha.slice(0, 10)} · ${l.author} · ${fullDate(l.time)}\n${l.summary}\nClick to show this commit`}
                  onClick={() => !wip && onOpenCommit(l.sha)}
                >
                  {l.first && (
                    <span className="blame-info">
                      <span className="blame-sum">{l.summary}</span>
                      <span className="blame-meta">{l.author} · {timeAgo(l.time)}</span>
                    </span>
                  )}
                </td>
                <td className="ln">{i + 1}</td>
                <td className="code">{l.text}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {lines.length > MAX_LINES && <div className="diff-empty">Showing the first {MAX_LINES} lines.</div>}
    </>
  );
}

function HistoryList({ commits, onOpenCommit }: { commits: Commit[]; onOpenCommit: (sha: string) => void }) {
  if (!commits.length) return <div className="diff-empty">No commits touch this file yet.</div>;
  return (
    <ul className="history-list">
      {commits.map((c) => (
        <li key={c.sha}>
          <button className="history-row" onClick={() => onOpenCommit(c.sha)} title={`${fullDate(c.date)}\nClick to show this commit with the file's changes`}>
            <Avatar name={c.author} size={20} />
            <span className="history-subject">{c.subject}</span>
            <span className="history-author">{c.author}</span>
            <span className="history-date">{timeAgo(c.date)}</span>
            <span className="sha">{c.sha.slice(0, 7)}</span>
          </button>
        </li>
      ))}
      {commits.length >= 300 && <li className="diff-empty">Showing the newest 300 commits.</li>}
    </ul>
  );
}
