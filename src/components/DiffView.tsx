import { useEffect, useMemo, useState } from 'react';
import type { FileChange, Provider, SubmoduleLog } from '../types';
import { parsePatch } from '../lib/diff';
import { buildPatch, canPickLines, hunkLines, type PatchMode } from '../lib/patch';
import { timeAgo } from '../lib/format';
import { IconClose, IconExternal, IconMinus, IconPlus, IconTrash } from './icons';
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

/** Staging controls for a working-copy file. */
export interface Staging {
  side: 'staged' | 'unstaged' | 'conflicted';
  busy: boolean;
  /** Apply a partial patch (lines or a hunk). */
  onPatch: (patch: string, mode: PatchMode, what: string) => void;
  /** The whole file. */
  onFile: (action: 'stage' | 'unstage' | 'discard') => void;
}

export function DiffView({ file, onClose, context, provider, active = true, staging, onInspect }: {
  file: FileChange; onClose: () => void; context: string; provider?: Provider; active?: boolean; staging?: Staging;
  /** Local repos: open blame / history for this file. */
  onInspect?: (tab: 'blame' | 'history') => void;
}) {
  const lines = useMemo(() => (file.patch ? parsePatch(file.patch) : []), [file]);
  const [limit, setLimit] = useState(PAGE);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [anchor, setAnchor] = useState<number | null>(null);

  useEffect(() => setLimit(PAGE), [file.path]);
  // A new diff (after staging something) means new line numbers.
  useEffect(() => {
    setPicked(new Set());
    setAnchor(null);
  }, [file.patch, file.path]);

  const side = staging?.side;
  const pickable = !!staging && side !== 'conflicted' && canPickLines(file);
  const isChange = (i: number) => lines[i]?.type === 'add' || lines[i]?.type === 'del';

  function pickLine(e: React.MouseEvent, i: number) {
    if (!pickable || !isChange(i)) return;
    const next = new Set(picked);
    if (e.shiftKey && anchor !== null) {
      const [lo, hi] = anchor < i ? [anchor, i] : [i, anchor];
      for (let k = lo; k <= hi; k++) if (isChange(k)) next.add(k);
    } else if (next.has(i)) next.delete(i);
    else next.add(i);
    setAnchor(i);
    setPicked(next);
  }

  function apply(sel: Set<number>, mode: PatchMode, what: string) {
    if (!staging) return;
    const patch = buildPatch(file, lines, sel, mode);
    if (patch) staging.onPatch(patch, mode, what);
  }

  const n = picked.size;
  const nLines = `${n} line${n === 1 ? '' : 's'}`;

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
        {staging && side !== 'conflicted' && (
          <div className="diff-stage">
            {n > 0 && (
              <>
                {side === 'unstaged' ? (
                  <>
                    <button className="btn small" disabled={staging.busy} onClick={() => apply(picked, 'discard', nLines)} title="Throw these lines away (asks first)">
                      <IconTrash size={13} /> Discard {nLines}
                    </button>
                    <button className="btn small primary" disabled={staging.busy} onClick={() => apply(picked, 'stage', nLines)}>
                      <IconPlus size={13} /> Stage {nLines}
                    </button>
                  </>
                ) : (
                  <button className="btn small primary" disabled={staging.busy} onClick={() => apply(picked, 'unstage', nLines)}>
                    <IconMinus size={13} /> Unstage {nLines}
                  </button>
                )}
                <button className="link-btn" onClick={() => setPicked(new Set())}>Clear</button>
              </>
            )}
            {n === 0 &&
              (side === 'unstaged' ? (
                <>
                  <button className="btn small" disabled={staging.busy} onClick={() => staging.onFile('discard')} title="Throw away the changes to this file (asks first)">
                    <IconTrash size={13} /> {file.status === 'untracked' ? 'Delete' : 'Discard'}
                  </button>
                  <button className="btn small primary" disabled={staging.busy} onClick={() => staging.onFile('stage')}>
                    <IconPlus size={13} /> Stage file
                  </button>
                </>
              ) : (
                <button className="btn small" disabled={staging.busy} onClick={() => staging.onFile('unstage')}>
                  <IconMinus size={13} /> Unstage file
                </button>
              ))}
          </div>
        )}
        {onInspect && (
          <div className="seg small">
            <button onClick={() => onInspect('blame')} title="Who last changed each line">Blame</button>
            <button onClick={() => onInspect('history')} title="Every commit that changed this file">History</button>
          </div>
        )}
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
          <table className={'diff-table' + (pickable ? ' pickable' : '')}>
            <tbody>
              {pickable && (
                <tr className="pick-hint"><td colSpan={3}>Click lines to pick them (Shift-click for a range), or use the buttons on each hunk.</td></tr>
              )}
              {lines.slice(0, limit).map((l, i) =>
                l.type === 'hunk' ? (
                  <tr key={i} className="hunk">
                    <td colSpan={3}>
                      <div className="hunk-row">
                        <span className="hunk-text">{l.text}</span>
                        {pickable && (
                          <span className="hunk-btns">
                            {side === 'unstaged' ? (
                              <>
                                <button className="btn tiny" disabled={staging!.busy} onClick={() => apply(new Set(hunkLines(lines, i)), 'discard', 'this hunk')}>
                                  Discard hunk
                                </button>
                                <button className="btn tiny" disabled={staging!.busy} onClick={() => apply(new Set(hunkLines(lines, i)), 'stage', 'hunk')}>
                                  Stage hunk
                                </button>
                              </>
                            ) : (
                              <button className="btn tiny" disabled={staging!.busy} onClick={() => apply(new Set(hunkLines(lines, i)), 'unstage', 'hunk')}>
                                Unstage hunk
                              </button>
                            )}
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                ) : (
                  <tr key={i} className={l.type + (picked.has(i) ? ' picked' : '')} onMouseDown={(e) => e.shiftKey && e.preventDefault()} onClick={(e) => pickLine(e, i)}>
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
