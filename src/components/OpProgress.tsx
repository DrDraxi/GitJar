// What a running fetch / pull / push / clone is doing: a live pill in place
// of the button you clicked (with a step list under it), and a details
// panel at the bottom with every step and git's own output.
import { useEffect, useLayoutEffect, useRef } from 'react';
import { activePhase, fmtSecs, indeterminate, phaseNumbers, shortLabel, startingText, type OpPhase, type OpState } from '../lib/progress';
import { IconCheck, IconChevron, IconClose } from './icons';

function PhaseIcon({ p, running }: { p: OpPhase; running: boolean }) {
  if (p.failed) return <span className="op-ic fail">!</span>;
  if (p.done || !running) return <span className="op-ic ok"><IconCheck size={12} /></span>;
  return <span className="op-spin" />;
}

function Bar({ p, thin }: { p: OpPhase | null; thin?: boolean }) {
  const ind = indeterminate(p);
  return (
    <div className={'op-bar' + (ind ? ' ind' : '') + (p ? ' ' + p.kind : '') + (thin ? ' thin' : '')}>
      <i style={ind ? undefined : { width: `${Math.min(100, p!.percent ?? 0)}%` }} />
    </div>
  );
}

/** Every step seen so far, the running one with its own bar. */
export function OpSteps({ op }: { op: OpState }) {
  const s = op.snap;
  const running = !op.result;
  if (!s || !s.phases.length) {
    return (
      <div className="op-steps">
        <div className="op-step cur">
          {running ? <span className="op-spin" /> : <span className="op-ic ok"><IconCheck size={12} /></span>}
          <span className="op-step-name"><span className="op-step-text">{running ? startingText(op.kind) : 'Nothing to transfer'}</span></span>
        </div>
      </div>
    );
  }
  return (
    <div className="op-steps">
      {s.phases.map((p, i) => {
        const cur = running && !p.done;
        return (
          <div key={i} className="op-step-wrap">
            <div className={'op-step' + (cur ? ' cur' : '')}>
              <PhaseIcon p={p} running={running} />
              <span className="op-step-name">
                <span className="op-step-text">{p.label}</span>
                {p.remote && <span className="op-chip net" title="Reported by the server">server</span>}
                {p.kind === 'lfs' && <span className="op-chip lfs">LFS</span>}
                {p.kind === 'hook' && <span className="op-chip hook">hook</span>}
              </span>
              <span className="op-step-val">{phaseNumbers(p, !cur)}</span>
            </div>
            {cur && <Bar p={p} thin />}
            {cur && p.kind === 'lfs' && p.file && (
              <div className="op-step file">
                <span className="op-step-name mono" title={p.file}><span className="op-step-text">↓ {p.file}</span></span>
                <span className="op-step-val">{Math.round(p.filePercent ?? 0)}%</span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Stands in for the Fetch / Pull / Push / Clone button while it runs:
 * step, numbers and a fill for the running step; a segment per step below.
 */
export function OpPill({ op, menuOpen, onToggleMenu, onCancel, onDetails }: {
  op: OpState;
  menuOpen: boolean;
  onToggleMenu: () => void;
  onCancel: () => void;
  onDetails: () => void;
}) {
  const s = op.snap;
  const p = activePhase(s);
  const pct = p && p.percent != null ? Math.min(100, p.percent) : null;
  const canCancel = !!s?.cancellable && !s.cancelled;
  const label = s?.cancelled ? 'Cancelling…' : p ? shortLabel(p) : s?.phases.length ? 'Working…' : startingText(op.kind);
  const nums = p ? phaseNumbers(p, true) : '';
  const wrap = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) onToggleMenu();
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onToggleMenu();
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [menuOpen, onToggleMenu]);

  return (
    <span className="op-pill-wrap" ref={wrap}>
      <span className={'op-pill' + (p ? ' ' + p.kind : '')} role="button" tabIndex={0} onClick={onToggleMenu}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onToggleMenu())}
        title={`${op.title}${p ? `\n${p.label}${nums ? ' · ' + nums : ''}` : ''}\nClick for the steps`}>
        <span className={'op-pill-fill' + (pct == null ? ' ind' : '')} style={pct == null ? undefined : { width: `${pct}%` }} />
        <span className="op-spin" />
        <span className="op-pill-label">{label}</span>
        {pct != null && <span className="op-pill-pct">{Math.round(pct)}%</span>}
        {nums && <span className="op-pill-nums">{nums}</span>}
        {canCancel && (
          <button className="op-x" title="Cancel" aria-label="Cancel" onClick={(e) => (e.stopPropagation(), onCancel())}>
            <IconClose size={11} />
          </button>
        )}
        <span className="op-segs">
          {(s?.phases.length ? s.phases : [null]).map((x, i) => (
            <b key={i} className={x?.done ? 'd' : 'a'} />
          ))}
        </span>
      </span>
      {menuOpen && (
        <div className="op-pop">
          <div className="op-pop-head">
            <span className="op-pop-title">{op.title}</span>
            <span className="muted small">{fmtSecs(s?.elapsedMs ?? 0)}</span>
          </div>
          <OpSteps op={op} />
          <div className="op-pop-foot">
            <button className="link-btn" onClick={onDetails}>Show details and log</button>
            {canCancel ? (
              <button className="btn small" onClick={onCancel}>Cancel</button>
            ) : (
              s && !s.done && !s.cancelled && <span className="muted small" title="Git is updating your files or the server now; stopping would leave things half done.">Can’t cancel now</span>
            )}
          </div>
        </div>
      )}
    </span>
  );
}

const URL_RE = /(https?:\/\/[^\s'"<>]+)/g;

function LogLine({ text }: { text: string }) {
  const cls = /^remote: /.test(text) ? 'r' : /^(error|fatal):/i.test(text) ? 'e' : /^(Downloaded|Uploaded) /.test(text) || /LFS/.test(text) ? 'l' : /^(hint|warning):/.test(text) ? 'w' : '';
  const parts = text.split(URL_RE);
  return (
    <div className={'op-log-line ' + cls}>
      {parts.map((x, i) => (i % 2 ? <a key={i} href={x} target="_blank" rel="noreferrer">{x}</a> : x))}
    </div>
  );
}

/** Bottom panel: every step with its numbers, and git's output as it comes. */
export function OpPanel({ op, collapsed, onToggle, onCancel, onClose }: {
  op: OpState;
  collapsed: boolean;
  onToggle: () => void;
  onCancel: () => void;
  onClose: () => void;
}) {
  const s = op.snap;
  const p = activePhase(s);
  const running = !op.result;
  const failed = op.result && !op.result.ok && !op.result.cancelled;
  const logRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lines = s?.log ?? [];

  useLayoutEffect(() => {
    const el = logRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines.length, lines[lines.length - 1], collapsed]);

  const status = running
    ? s?.cancelled ? 'Cancelling…' : p ? `${p.label}${p.percent != null ? ` · ${Math.round(p.percent)}%` : ''}` : startingText(op.kind)
    : op.result!.cancelled ? 'Cancelled' : op.result!.ok ? 'Done' : 'Failed';

  return (
    <section className={'op-panel' + (collapsed ? ' collapsed' : '') + (failed ? ' failed' : '')}>
      <div className="op-panel-head" onDoubleClick={onToggle}>
        {running ? <span className="op-spin" /> : failed ? <span className="op-ic fail">!</span> : <span className="op-ic ok"><IconCheck size={12} /></span>}
        <b className="op-panel-title">{op.title}</b>
        <span className="muted small">{status} · {fmtSecs(s?.elapsedMs ?? 0)}</span>
        <span className="grow" />
        {running && <div className="op-panel-bar"><Bar p={p} /></div>}
        {running && s?.cancellable && !s.cancelled && <button className="btn small" onClick={onCancel}>Cancel</button>}
        <button className="icon-btn small" onClick={onToggle} title={collapsed ? 'Expand' : 'Collapse'} aria-label={collapsed ? 'Expand' : 'Collapse'}>
          <IconChevron size={13} style={{ transform: collapsed ? 'rotate(-90deg)' : 'rotate(90deg)' }} />
        </button>
        {!running && (
          <button className="icon-btn small" onClick={onClose} title="Close" aria-label="Close">
            <IconClose size={13} />
          </button>
        )}
      </div>
      {!collapsed && (
        <div className="op-panel-body">
          <div className="op-panel-steps"><OpSteps op={op} /></div>
          <div className="op-log mono" ref={logRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            }}>
            {lines.length ? lines.map((l, i) => <LogLine key={i} text={l} />) : <div className="op-log-line muted">Waiting for git…</div>}
            {op.result?.message && !op.result.ok && !op.result.cancelled && !lines.some((l) => op.result!.message!.includes(l)) && (
              <div className="op-log-line e">{op.result.message}</div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
