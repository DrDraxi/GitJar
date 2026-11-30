import { useEffect, useMemo, useState } from 'react';
import type { FileChange } from '../types';
import { parsePatch } from '../lib/diff';
import { IconClose } from './icons';
import { FileStatus } from './FileList';

const PAGE = 3000;

export function DiffView({ file, onClose, context, active = true }: { file: FileChange; onClose: () => void; context: string; active?: boolean }) {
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
        <span className="stat add">+{file.additions}</span>
        <span className="stat del">−{file.deletions}</span>
        <span className="diff-ctx">{context}</span>
        <button className="icon-btn" onClick={onClose} title="Close (Esc)"><IconClose /></button>
      </div>
      <div className="diff-body">
        {file.binary ? (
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
