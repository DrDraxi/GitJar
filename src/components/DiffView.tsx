import { Fragment, useEffect, useMemo, useState } from 'react';
import type { FileChange, Provider, SubmoduleLog } from '../types';
import { parsePatch, type DiffLine } from '../lib/diff';
import type { DiffSide, DraftComment, ReviewThread } from '../lib/pulls';
import { ReviewThreadBox, LineComposer, DraftBox } from './ReviewComments';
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

/** Pull request line comments for the file shown. */
export interface LineReview {
  threads: ReviewThread[];
  drafts: DraftComment[];
  busy: boolean;
  /** Can't comment (merged / closed, or the server has no reviews). */
  readOnly?: boolean;
  addDraft: (c: DraftComment) => void;
  removeDraft: (c: DraftComment) => void;
  /** Post one comment right away instead of with the review. */
  sendNow: (c: DraftComment) => Promise<boolean>;
  reply: (t: ReviewThread, body: string) => Promise<boolean>;
}

/** Where a comment on this diff line goes: deleted lines on the old side, the rest on the new one. */
export function lineSpot(l: DiffLine): { side: DiffSide; line: number } | null {
  if (l.type === 'del' && l.oldNo != null) return { side: 'LEFT', line: l.oldNo };
  if ((l.type === 'add' || l.type === 'ctx') && l.newNo != null) return { side: 'RIGHT', line: l.newNo };
  return null;
}

export function DiffView({ file, onClose, context, provider, active = true, staging, onInspect, review }: {
  file: FileChange; onClose: () => void; context: string; provider?: Provider; active?: boolean; staging?: Staging;
  /** Local repos: open blame / history for this file. */
  onInspect?: (tab: 'blame' | 'history') => void;
  review?: LineReview;
}) {
  const lines = useMemo(() => (file.patch ? parsePatch(file.patch) : []), [file]);
  const [limit, setLimit] = useState(PAGE);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [anchor, setAnchor] = useState<number | null>(null);
  /** Line the comment box is open under. */
  const [composing, setComposing] = useState<number | null>(null);

  useEffect(() => {
    setLimit(PAGE);
    setComposing(null);
  }, [file.path]);

  // Threads and drafts by "side:line"; outdated threads (no line in this diff) go on top.
  const { byLine, outdated } = useMemo(() => {
    const byLine = new Map<string, { threads: ReviewThread[]; drafts: DraftComment[] }>();
    const outdated: ReviewThread[] = [];
    if (!review) return { byLine, outdated };
    const spots = new Set(lines.map((l) => lineSpot(l)).filter(Boolean).map((s) => `${s!.side}:${s!.line}`));
    const at = (k: string) => byLine.get(k) ?? (byLine.set(k, { threads: [], drafts: [] }), byLine.get(k)!);
    for (const t of review.threads) {
      if (t.path !== file.path) continue;
      const k = `${t.side}:${t.line}`;
      if (t.line == null || !spots.has(k)) outdated.push(t);
      else at(k).threads.push(t);
    }
    for (const d of review.drafts) if (d.path === file.path) at(`${d.side}:${d.line}`).drafts.push(d);
    return { byLine, outdated };
  }, [review, lines, file.path]);
  const canComment = !!review && !review.readOnly && !staging;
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
        <div className="diff-title" title={file.oldPath ? `${file.path} (renamed from ${file.oldPath})` : file.path}>
          <span className="dir"><bdi dir="ltr">{dir}</bdi></span>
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
              {outdated.length > 0 && (
                <tr className="line-note outdated-notes">
                  <td colSpan={3}>
                    <div className="muted small">Comments on code that has changed since</div>
                    {outdated.map((t) => <ReviewThreadBox key={t.id} thread={t} review={review!} outdated />)}
                  </td>
                </tr>
              )}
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
                ) : (() => {
                  const spot = review ? lineSpot(l) : null;
                  const here = spot ? byLine.get(`${spot.side}:${spot.line}`) : undefined;
                  return (
                    <Fragment key={i}>
                      <tr className={l.type + (picked.has(i) ? ' picked' : '') + (canComment && spot ? ' commentable' : '')} onMouseDown={(e) => e.shiftKey && e.preventDefault()} onClick={(e) => pickLine(e, i)}>
                        <td className="ln">{l.oldNo ?? ''}</td>
                        <td className="ln">
                          {canComment && spot && (
                            <button className="line-add" title="Comment on this line" onClick={(e) => { e.stopPropagation(); setComposing(i); }}>
                              <IconPlus size={11} />
                            </button>
                          )}
                          {l.newNo ?? ''}
                        </td>
                        <td className="code"><span className="mark">{l.type === 'add' ? '+' : l.type === 'del' ? '−' : ' '}</span>{l.text}</td>
                      </tr>
                      {here?.threads.map((t) => (
                        <tr key={'t' + t.id} className="line-note"><td colSpan={3}><ReviewThreadBox thread={t} review={review!} /></td></tr>
                      ))}
                      {here?.drafts.map((d, k) => (
                        <tr key={'d' + k} className="line-note"><td colSpan={3}><DraftBox draft={d} review={review!} /></td></tr>
                      ))}
                      {composing === i && spot && review && (
                        <tr className="line-note">
                          <td colSpan={3}>
                            <LineComposer
                              review={review}
                              where={`${spot.side === 'LEFT' ? 'old ' : ''}line ${spot.line}`}
                              onCancel={() => setComposing(null)}
                              onDraft={(body) => { review.addDraft({ path: file.path, ...spot, body }); setComposing(null); }}
                              onNow={async (body) => { if (await review.sendNow({ path: file.path, ...spot, body })) setComposing(null); }}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })(),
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
