// The 3-way view of a conflicted file: base, ours and theirs side by side
// on top, the result below, where each conflict is settled with a click
// (or typed by hand), plus a way out to an external merge tool.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ConflictFile, LocalOps } from '../types';
import { changedLines, chosenLines, hasMarkers, isSettled, joinSegs, parseConflicts, splitLines, type ConflictSeg, type Seg, type Take } from '../lib/merge';
import { setPrefs, usePrefs } from '../lib/prefs';
import { useDialogs } from './Menu';
import type { Run } from './WorkingCopyPanel';
import { IconCheck, IconChevron, IconClose, IconExternal, IconPencil, IconUndo } from './icons';

/** Merge tools offered; '' uses git's merge.tool. vscode is set up by GitJar. */
export const MERGE_TOOLS: [string, string][] = [
  ['', 'Git setting (merge.tool)'],
  ['vscode', 'VS Code'],
  ['meld', 'Meld'],
  ['kdiff3', 'KDiff3'],
  ['bc', 'Beyond Compare'],
  ['p4merge', 'P4Merge'],
  ['winmerge', 'WinMerge'],
  ['tortoisemerge', 'TortoiseMerge'],
  ['smerge', 'Sublime Merge'],
];

/** Picks made in a file survive switching to another file and back. */
const kept = new Map<string, { disk: string; segs: Seg[] }>();

function eolOf(text: string) {
  return /\r\n/.test(text) ? '\r\n' : '\n';
}

/** One full version (base / ours / theirs), changed lines marked. */
function VersionPane({ title, sub, text, changed, tone, missing, binary }: {
  title: string; sub?: string; text: string[]; changed?: Set<number>; tone: 'base' | 'ours' | 'theirs'; missing?: string; binary?: boolean;
}) {
  return (
    <div className={'mv-pane ' + tone}>
      <div className="mv-pane-head">
        <span className="mv-pane-title">{title}</span>
        {sub && <span className="mv-pane-sub" title={sub}>{sub}</span>}
        {changed && changed.size > 0 && <span className="mv-pane-count">{changed.size} changed</span>}
      </div>
      <div className="mv-pane-body">
        {missing ? (
          <div className="diff-empty">{missing}</div>
        ) : binary ? (
          <div className="diff-empty">Binary file</div>
        ) : (
          <table className="diff-table">
            <tbody>
              {text.map((l, i) => (
                <tr key={i} className={changed?.has(i) ? 'mv-changed' : undefined}>
                  <td className="ln">{i + 1}</td>
                  <td className="code">{l.replace(/\r$/, '')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

function Lines({ lines, from, cls }: { lines: string[]; from?: number; cls?: string }) {
  return (
    <table className={'diff-table' + (cls ? ' ' + cls : '')}>
      <tbody>
        {lines.map((l, i) => (
          <tr key={i}>
            <td className="ln">{from !== undefined ? from + i : ''}</td>
            <td className="code">{l.replace(/\r$/, '') || ' '}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Plain text between conflicts; long runs fold to their ends. */
function TextBlock({ lines, first }: { lines: string[]; first: number }) {
  const [open, setOpen] = useState(false);
  const EDGE = 3;
  if (open || lines.length <= EDGE * 2 + 2) return <Lines lines={lines} from={first} cls="mv-text" />;
  return (
    <>
      <Lines lines={lines.slice(0, EDGE)} from={first} cls="mv-text" />
      <button className="mv-fold" onClick={() => setOpen(true)}>
        <IconChevron size={12} /> {lines.length - EDGE * 2} unchanged lines
      </button>
      <Lines lines={lines.slice(-EDGE)} from={first + lines.length - EDGE} cls="mv-text" />
    </>
  );
}

function ConflictBlock({ c, index, total, onChange, focus }: {
  c: ConflictSeg; index: number; total: number; onChange: (c: ConflictSeg) => void; focus: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const settled = isSettled(c);
  useEffect(() => {
    if (focus) ref.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [focus]);

  const toggle = (t: Take) => {
    const take = c.take.includes(t) ? c.take.filter((x) => x !== t) : [...c.take, t];
    onChange({ ...c, take, custom: undefined });
  };
  const only = (t: Take[]) => onChange({ ...c, take: t, custom: undefined });
  const order = c.take.length > 1 ? c.take.map((t) => (t === 'ours' ? 'ours' : t === 'theirs' ? 'theirs' : 'base')).join(' + ') : '';

  return (
    <div ref={ref} className={'mv-conflict' + (settled ? ' settled' : '') + (focus ? ' focus' : '')}>
      <div className="mv-conflict-head">
        <span className="mv-conflict-title">
          {settled ? <IconCheck size={13} /> : <span className="mv-dot" />}
          Conflict {index + 1} of {total}
          {order && <span className="muted"> · {order}</span>}
          {c.custom !== undefined && <span className="muted"> · edited by hand</span>}
        </span>
        <span className="mv-takes">
          <button className={'btn tiny' + (c.take.includes('ours') && c.custom === undefined ? ' on ours' : '')} onClick={() => toggle('ours')} title={`Keep ours (${c.oursLabel || 'HEAD'}). Click both sides to keep both, in the order you click.`}>
            Ours
          </button>
          <button className={'btn tiny' + (c.take.includes('theirs') && c.custom === undefined ? ' on theirs' : '')} onClick={() => toggle('theirs')} title={`Keep theirs (${c.theirsLabel || 'incoming'})`}>
            Theirs
          </button>
          <button className="btn tiny" onClick={() => only(['ours', 'theirs'])} title="Ours, then theirs">Both</button>
          {c.base && (
            <button className={'btn tiny' + (c.take.includes('base') && c.custom === undefined ? ' on' : '')} onClick={() => toggle('base')} title="Keep the common ancestor (neither change)">
              Base
            </button>
          )}
          <button className={'icon-btn tiny' + (editing ? ' on' : '')} onClick={() => {
            if (!editing && c.custom === undefined) onChange({ ...c, custom: chosenLines(settled ? c : { ...c, take: ['ours', 'theirs'] }).join('\n') });
            setEditing(!editing);
          }} title="Edit this part by hand">
            <IconPencil size={13} />
          </button>
          {settled && (
            <button className="icon-btn tiny" onClick={() => { setEditing(false); onChange({ ...c, take: [], custom: undefined }); }} title="Undo the choice">
              <IconUndo size={13} />
            </button>
          )}
        </span>
      </div>
      {editing && c.custom !== undefined ? (
        <textarea
          className="mv-edit"
          value={c.custom}
          spellCheck={false}
          rows={Math.min(20, Math.max(3, c.custom.split('\n').length + 1))}
          onChange={(e) => onChange({ ...c, custom: e.target.value, take: [] })}
        />
      ) : settled ? (
        <Lines lines={chosenLines(c)} cls="mv-result" />
      ) : (
        <div className="mv-sides">
          <div className="mv-side ours">
            <div className="mv-side-label">Ours · {c.oursLabel || 'HEAD'}</div>
            {c.ours.length ? <Lines lines={c.ours} /> : <div className="mv-empty">(nothing)</div>}
          </div>
          {c.base && (
            <div className="mv-side base">
              <div className="mv-side-label">Base</div>
              {c.base.length ? <Lines lines={c.base} /> : <div className="mv-empty">(nothing)</div>}
            </div>
          )}
          <div className="mv-side theirs">
            <div className="mv-side-label">Theirs · {c.theirsLabel || 'incoming'}</div>
            {c.theirs.length ? <Lines lines={c.theirs} /> : <div className="mv-empty">(nothing)</div>}
          </div>
        </div>
      )}
    </div>
  );
}

export function MergeView({ ops, path, repoKey, run, busy, active, onClose }: {
  ops: LocalOps; path: string; repoKey: string; run: Run; busy: boolean; active: boolean; onClose: () => void;
}) {
  const { confirm } = useDialogs();
  const prefs = usePrefs();
  const [data, setData] = useState<ConflictFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [segs, setSegs] = useState<Seg[]>([]);
  const [byHand, setByHand] = useState<string | null>(null);
  const [showVersions, setShowVersions] = useState(true);
  const [focus, setFocus] = useState(-1);
  const [tick, setTick] = useState(0);
  const key = repoKey + '\0' + path;

  useEffect(() => {
    let gone = false;
    setError(null);
    setByHand(null);
    setFocus(-1);
    ops
      .conflictVersions(path)
      .then((d) => {
        if (gone) return;
        setData(d);
        const disk = d.merged.text ?? '';
        const prev = kept.get(key);
        setSegs(prev && prev.disk === disk ? prev.segs : parseConflicts(disk));
      })
      .catch((e) => !gone && setError(e.message || String(e)));
    return () => {
      gone = true;
    };
  }, [ops, path, key, tick]);

  useEffect(() => {
    if (data) kept.set(key, { disk: data.merged.text ?? '', segs });
  }, [segs, data, key]);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target instanceof HTMLTextAreaElement)) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, onClose]);

  const versions = useMemo(() => {
    if (!data) return null;
    const base = splitLines(data.base.text ?? '');
    const ours = splitLines(data.ours.text ?? '');
    const theirs = splitLines(data.theirs.text ?? '');
    return { base, ours, theirs, oursChanged: changedLines(base, ours), theirsChanged: changedLines(base, theirs) };
  }, [data]);

  const conflicts = segs.filter((s): s is ConflictSeg => s.kind === 'conflict');
  const left = conflicts.filter((c) => !isSettled(c)).length;
  const disk = data?.merged.text ?? '';
  const eol = eolOf(disk);
  const finalNewline = !disk || disk.endsWith('\n');
  const result = byHand ?? joinSegs(segs, eol, finalNewline);
  const markersLeft = byHand !== null ? hasMarkers(byHand) : left > 0;
  const textual = !!data && !data.ours.binary && !data.theirs.binary && !data.merged.binary && data.ours.text !== undefined && data.theirs.text !== undefined;
  const oursLabel = conflicts[0]?.oursLabel || 'HEAD';
  const theirsLabel = conflicts[0]?.theirsLabel || 'incoming';

  const update = (i: number, c: ConflictSeg) => setSegs((all) => all.map((s, k) => (k === i ? c : s)));
  const takeAll = (t: Take[]) => setSegs((all) => all.map((s) => (s.kind === 'conflict' ? { ...s, take: t, custom: undefined } : s)));

  async function save(mark: boolean) {
    if (mark && markersLeft) {
      const ok = await confirm({
        title: 'Conflict markers are still in the file',
        body: `${left > 0 && byHand === null ? `${left} conflict${left === 1 ? ' is' : 's are'} not settled yet. ` : ''}Mark it resolved anyway? The <<<<<<< ======= >>>>>>> lines are committed as they are.`,
        confirm: 'Mark resolved',
        danger: true,
      });
      if (!ok) return;
    }
    const done = await run(mark ? 'Resolve' : 'Save', () => ops.saveResolution(path, result, mark), {
      ok: mark ? `Resolved ${path.split('/').pop()}` : 'Saved',
      reload: true,
    });
    if (done) {
      kept.delete(key);
      if (!mark) setTick((t) => t + 1);
    }
  }

  async function restart() {
    const ok = await confirm({
      title: 'Start this file over?',
      body: 'The conflict markers go back to how git first wrote them, with the base section shown. Edits you saved to this file are lost.',
      confirm: 'Start over',
      danger: true,
    });
    if (!ok) return;
    kept.delete(key);
    if (await run('Start over', () => ops.restartConflict(path), { ok: 'Conflict markers restored' })) setTick((t) => t + 1);
  }

  async function external() {
    const tool = prefs.mergeTool;
    const name = MERGE_TOOLS.find(([t]) => t === tool)?.[1] ?? tool;
    const ok = await run(
      'Merge tool',
      async () => {
        const r = await ops.mergeTool(path, tool);
        return r.resolved;
      },
      {
        ok: (resolved) => (resolved ? `Resolved in ${tool ? name : 'the merge tool'}` : `${tool ? name : 'The merge tool'} closed; the file still has a conflict`),
        reload: true,
      },
    );
    if (ok) {
      kept.delete(key);
      setTick((t) => t + 1);
    }
  }

  const slash = path.lastIndexOf('/');
  let lineNo = 1;

  const pick = (side: 'ours' | 'theirs') =>
    run('Resolve', () => ops.resolve([path], side), { ok: side === 'ours' ? 'Kept your version' : 'Took their version' });

  return (
    <div className="diff-view merge-view">
      <div className="diff-head">
        <span className="fstatus conflict" title="Conflict">!</span>
        <div className="diff-title" title={path}>
          {slash > 0 && <span className="dir"><bdi dir="ltr">{path.slice(0, slash + 1)}</bdi></span>}
          <span className="name">{path.slice(slash + 1)}</span>
        </div>
        {textual && conflicts.length > 0 && byHand === null && (
          <span className={'mv-left' + (left ? '' : ' done')}>
            {left ? `${left} of ${conflicts.length} left` : 'All settled'}
          </span>
        )}
        {textual && conflicts.length > 0 && (
          <button className="btn small ghost" disabled={!left} onClick={() => {
            const i = conflicts.findIndex((c) => !isSettled(c));
            setFocus(segs.indexOf(conflicts[i]));
          }} title="Scroll to the next conflict that isn't settled">
            Next
          </button>
        )}
        <div className="mv-tool">
          <select value={prefs.mergeTool} onChange={(e) => setPrefs({ mergeTool: e.target.value })} title="External merge tool">
            {MERGE_TOOLS.map(([v, l]) => (
              <option key={v} value={v}>{v === '' && data?.configuredTool ? `Git setting (${data.configuredTool})` : l}</option>
            ))}
          </select>
          <button className="btn small" disabled={busy} onClick={external} title="Open this file in the merge tool. GitJar waits until you close it.">
            <IconExternal size={13} /> Open in tool
          </button>
        </div>
        <button className="icon-btn" onClick={onClose} title="Close (Esc)"><IconClose /></button>
      </div>

      {error ? (
        <div className="diff-body"><div className="error-box" style={{ margin: 16 }}>{error}</div></div>
      ) : !data || !versions ? (
        <div className="diff-body"><div className="skeleton tall" style={{ margin: 16 }} /></div>
      ) : !textual ? (
        <div className="diff-body mv-simple">
          <p>
            {data.ours.text === undefined
              ? `Your side (${oursLabel}) deleted this file and theirs changed it.`
              : data.theirs.text === undefined
                ? 'Their side deleted this file and yours changed it.'
                : 'This is a binary file, so there are no lines to merge.'}{' '}
            Pick the version to keep, or open it in a merge tool.
          </p>
          <div className="mv-simple-btns">
            <button className="btn" disabled={busy} onClick={() => pick('ours')}>{data.ours.text === undefined ? 'Delete it (ours)' : 'Keep ours'}</button>
            <button className="btn" disabled={busy} onClick={() => pick('theirs')}>{data.theirs.text === undefined ? 'Delete it (theirs)' : 'Take theirs'}</button>
          </div>
        </div>
      ) : (
        <div className="mv-body">
          <button className="mv-section-toggle" onClick={() => setShowVersions(!showVersions)}>
            <IconChevron size={12} className={'chev' + (showVersions ? ' open' : '')} /> Versions
            <span className="muted"> · base, ours and theirs in full; lines changed since base are marked</span>
          </button>
          {showVersions && (
            <div className="mv-versions">
              <VersionPane title="Base" sub="common ancestor" tone="base" text={versions.base} missing={data.base.text === undefined ? 'Not in the common ancestor (added on both sides).' : undefined} binary={data.base.binary} />
              <VersionPane title="Ours" sub={oursLabel} tone="ours" text={versions.ours} changed={versions.oursChanged} />
              <VersionPane title="Theirs" sub={theirsLabel} tone="theirs" text={versions.theirs} changed={versions.theirsChanged} />
            </div>
          )}
          <div className="mv-result-head">
            <span className="mv-pane-title">Result</span>
            {byHand === null ? (
              <>
                {conflicts.length > 0 && (
                  <>
                    <button className="btn tiny" onClick={() => takeAll(['ours'])}>All ours</button>
                    <button className="btn tiny" onClick={() => takeAll(['theirs'])}>All theirs</button>
                  </>
                )}
                <button className="btn tiny" onClick={() => setByHand(result)} title="Edit the whole result as text">
                  <IconPencil size={12} /> Edit whole file
                </button>
              </>
            ) : (
              <button className="btn tiny" onClick={async () => {
                if (byHand !== joinSegs(segs, eol, finalNewline) && !(await confirm({ title: 'Drop your text edits?', body: 'Back to settling conflict by conflict. What you typed in the whole-file editor is lost.', confirm: 'Drop edits', danger: true }))) return;
                setByHand(null);
              }}>
                Back to conflicts
              </button>
            )}
            <span className="spacer" />
            <button className="btn tiny ghost" disabled={busy} onClick={restart} title="Put git's conflict markers back (with the base section)">Start over</button>
          </div>
          <div className="mv-result">
            {byHand !== null ? (
              <textarea className="mv-edit whole" value={byHand} spellCheck={false} onChange={(e) => setByHand(e.target.value)} />
            ) : conflicts.length === 0 ? (
              <>
                <div className="mv-note">No conflict markers left in the file. Check it, then mark it resolved.</div>
                <Lines lines={splitLines(disk)} from={1} cls="mv-text" />
              </>
            ) : (
              segs.map((s, i) => {
                if (s.kind === 'text') {
                  const first = lineNo;
                  lineNo += s.lines.length;
                  return <TextBlock key={i} lines={s.lines} first={first} />;
                }
                lineNo += isSettled(s) ? chosenLines(s).length : 0;
                return <ConflictBlock key={i} c={s} index={conflicts.indexOf(s)} total={conflicts.length} focus={focus === i} onChange={(c) => update(i, c)} />;
              })
            )}
          </div>
          <div className="mv-foot">
            <span className="muted small">Saved to {path.split('/').pop()} on disk; marking resolved stages it.</span>
            <span className="spacer" />
            <button className="btn small" disabled={busy || result === disk} onClick={() => save(false)} title="Write the result to the file, keep it in Conflicts">Save</button>
            <button className="btn small primary" disabled={busy} onClick={() => save(true)} title="Write the result and stage it">
              <IconCheck size={13} /> Save and mark resolved
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
