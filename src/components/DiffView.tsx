import { useEffect, useMemo, useState } from 'react';
import type { FileChange, Provider, SubmoduleLog } from '../types';
import { parsePatch } from '../lib/diff';
import { timeAgo } from '../lib/format';
import { IconClose, IconExternal } from './icons';
import { FileStatus } from './FileList';

const PAGE = 3000;

/** A submodule change: which commit it moved from and to, and what that brings in. */
function SubmoduleDiff({ file, provider }: { file: FileChange; provider?: Provider }) {
  const sub = file.submodule!;
  const [log, setLog] = useState<SubmoduleLog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const moved = sub.from !== sub.to;

  useEffect(() => {
    setLog(null);
    setError(null);
    if (!moved || !provider?.submoduleLog) return;
    let cancelled = false;
    provider
      .submoduleLog(file.path, sub.from, sub.to)
      .then((l) => !cancelled && setLog(l))
      .catch((e) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [file, provider, moved, sub.from, sub.to]);

  const route = provider?.submoduleRoute?.(file.path);
  const short = (s?: string) => (s ? s.slice(0, 10) : '');
  const list = (title: string, commits: SubmoduleLog['added'], cls: string) =>
    commits.length > 0 && (
      <div className="sub-log">
        <div className="sub-log-title">{title} <span className="muted">({commits.length >= 200 ? '200+' : commits.length})</span></div>
        <ul>
          {commits.map((c) => (
            <li key={c.sha} className={cls}>
              <span className="sha">{c.sha.slice(0, 7)}</span>
              <span className="subject">{c.subject}</span>
              <span className="muted">{c.author} · {timeAgo(c.date)}</span>
            </li>
          ))}
        </ul>
      </div>
    );

  return (
    <div className="sub-diff">
      <div className="sub-pointer">
        {file.status === 'added' ? (
          <>Submodule added at <code>{short(sub.to)}</code></>
        ) : file.status === 'deleted' ? (
          <>Submodule removed (was at <code>{short(sub.from)}</code>)</>
        ) : moved ? (
          <>Submodule moved <code>{short(sub.from)}</code> → <code>{short(sub.to)}</code></>
        ) : (
          <>Submodule at <code>{short(sub.to)}</code></>
        )}
        {route && (
          <a className="btn small" href={route} title="Open the submodule in a new tab"><IconExternal size={13} /> Open submodule</a>
        )}
      </div>
      {sub.dirty && <div className="muted small">It also has uncommitted changes inside. Open it to see them.</div>}
      {error && <div className="error-box">{error}</div>}
      {log?.missing && <div className="muted small">{log.missing}</div>}
      {log && list('Commits brought in', log.added, 'add')}
      {log && list('Commits taken out', log.removed, 'del')}
      {moved && provider?.submoduleLog && !log && !error && <div className="muted small">Reading the submodule's history…</div>}
    </div>
  );
}

export function DiffView({ file, onClose, context, provider, active = true }: {
  file: FileChange; onClose: () => void; context: string; provider?: Provider; active?: boolean;
}) {
  const lines = useMemo(() => (file.patch ? parsePatch(file.patch) : []), [file]);
  const [limit, setLimit] = useState(PAGE);

  useEffect(() => setLimit(PAGE), [file]);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, onClose]);

  const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/') + 1) : '';
  const name = file.path.slice(dir.length);

  return (
    <div className="diff-view">
      <div className="diff-head">
        <FileStatus status={file.status} />
        <div className="diff-title">
          <span className="dir">{dir}</span>
          <span className="name">{name}</span>
          {file.oldPath && <span className="renamed">← {file.oldPath}</span>}
        </div>
        {file.submodule ? (
          <span className="badge">submodule</span>
        ) : (
          <>
            <span className="stat add">+{file.additions}</span>
            <span className="stat del">−{file.deletions}</span>
          </>
        )}
        <span className="diff-ctx">{context}</span>
        <button className="icon-btn" onClick={onClose} title="Close (Esc)"><IconClose /></button>
      </div>
      <div className="diff-body">
        {file.submodule ? (
          <SubmoduleDiff file={file} provider={provider} />
        ) : file.binary ? (
          <div className="diff-empty">Binary file — no text diff to show.</div>
        ) : !lines.length ? (
          <div className="diff-empty">
            {file.truncated ? 'This diff is too large to show here.' : file.status === 'untracked' ? 'New untracked file.' : 'No content changes.'}
          </div>
        ) : (
          <table className="diff-table">
            <tbody>
              {lines.slice(0, limit).map((l, i) =>
                l.type === 'hunk' ? (
                  <tr key={i} className="hunk"><td colSpan={3}>{l.text}</td></tr>
                ) : (
                  <tr key={i} className={l.type}>
                    <td className="ln">{l.oldNo ?? ''}</td>
                    <td className="ln">{l.newNo ?? ''}</td>
                    <td className="code"><span className="mark">{l.type === 'add' ? '+' : l.type === 'del' ? '−' : ' '}</span>{l.text}</td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
        )}
        {lines.length > limit && (
          <button className="btn ghost more-lines" onClick={() => setLimit((n) => n + PAGE)}>
            Show {Math.min(PAGE, lines.length - limit)} more lines
          </button>
        )}
        {file.truncated && lines.length > 0 && <div className="diff-empty">Diff truncated — it's very large.</div>}
      </div>
    </div>
  );
}
