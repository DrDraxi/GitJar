// Pull / push access for a local repo. GitJar checks quietly in the
// background (when the repo opens, and again when the window comes back after
// a while); the toolbar shows a small status light, and the popover only says
// more when something is wrong.
import { useEffect, useRef, useState } from 'react';
import type { AccessReport, Fix } from '../lib/remoteAccess';
import { shortStatus } from '../lib/remoteAccess';
import { timeAgo } from '../lib/format';
import { IconCheck, IconChevron, IconClose, IconCopy, IconRefresh } from './icons';

export interface AccessState {
  reports: AccessReport[] | null;
  checking: boolean;
  error?: string;
  at?: number;
}

export function AccessPopover({ state, reason, onRecheck, onClose, onChanged }: {
  state: AccessState;
  /** Why it opened by itself (a push that just failed). */
  reason?: string;
  onRecheck: () => void;
  onClose: () => void;
  /** A fix changed the repo (e.g. a remote's address). */
  onChanged: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');

  useEffect(() => {
    const down = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (ref.current?.contains(t) || t.closest?.('.access-light')) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('mousedown', down, true);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('mousedown', down, true);
      window.removeEventListener('keydown', key);
    };
  }, [onClose]);

  async function doFix(f: Fix) {
    if (!f.action) return;
    setBusy(f.action.label);
    setErr('');
    try {
      await f.action.run();
      onChanged();
    } catch (e: any) {
      setErr(e.message || String(e));
    } finally {
      setBusy('');
    }
  }

  const { reports, checking } = state;
  return (
    <div className="access-pop" ref={ref} role="dialog" aria-label="Pull and push access">
      <div className="access-pop-head">
        <span className="access-pop-title">Pull and push access</span>
        <button className="icon-btn tiny" disabled={checking} onClick={onRecheck} title="Check again (push is tested with a dry run, nothing is sent)">
          <IconRefresh size={13} className={checking ? 'spin' : ''} />
        </button>
        <button className="icon-btn tiny" onClick={onClose} title="Close"><IconClose size={13} /></button>
      </div>
      {reason && <div className="access-reason">{reason}</div>}
      {(state.error || err) && <div className="access-reason">{err || state.error}</div>}
      {!reports && checking && <div className="access-wait"><span className="loader tiny" /> Checking…</div>}
      {reports?.length === 0 && <div className="access-wait">No remotes, so nothing to pull from or push to.</div>}
      {reports?.map((r) => <RemoteBlock key={r.name} r={r} busy={busy} onFix={doFix} />)}
      {state.at && (
        <div className="access-foot">{checking ? 'Checking again…' : `Checked ${timeAgo(state.at)}`}</div>
      )}
    </div>
  );
}

function RemoteBlock({ r, busy, onFix }: { r: AccessReport; busy: string; onFix: (f: Fix) => void }) {
  const [more, setMore] = useState(false);
  // When it all works, optional tips stay folded away.
  const fixes = r.level === 'ok' ? [] : r.fixes;
  const shown = more ? fixes : fixes.slice(0, 1);
  return (
    <section className={'access-remote ' + r.level}>
      <div className="access-title">
        <b>{r.name}</b>
        <span className="muted small" title={r.url}>{r.server}{r.transport !== 'other' ? ` · ${r.transport === 'ssh' ? 'SSH' : 'HTTPS'}` : ''}</span>
      </div>
      <div className="access-rows">
        <Row label="Pull" ok={r.read.ok} via={r.read.via} error={r.read.error} />
        <Row label="Push" ok={r.write.ok || r.level === 'ok'} via={r.write.via} error={r.write.ok ? undefined : r.level === 'ok' ? 'can’t check until there’s a commit' : r.write.error} />
      </div>
      {r.level !== 'ok' && <p className="access-summary">{r.summary}</p>}
      {shown.map((f, i) => <FixLine key={i} f={f} busy={busy} onFix={onFix} />)}
      {fixes.length > 1 && (
        <button className="link-btn access-more" onClick={() => setMore(!more)}>
          <IconChevron size={11} className={'chev' + (more ? ' open' : '')} />
          {more ? 'Fewer options' : `${fixes.length - 1} more option${fixes.length - 1 === 1 ? '' : 's'}`}
        </button>
      )}
    </section>
  );
}

function FixLine({ f, busy, onFix }: { f: Fix; busy: string; onFix: (f: Fix) => void }) {
  return (
    <div className="access-fix">
      <span>{f.text}</span>
      {(f.command || f.link || f.action) && (
        <span className="access-fix-actions">
          {f.command && <Command text={f.command} />}
          {f.link && <a className="btn tiny" href={f.link.href} target="_blank" rel="noopener">{f.link.label}</a>}
          {f.action && (
            <button className="btn tiny primary" disabled={!!busy} onClick={() => onFix(f)}>
              {busy === f.action.label ? 'Working…' : f.action.label}
            </button>
          )}
        </span>
      )}
    </div>
  );
}

function Row({ label, ok, via, error }: { label: string; ok: boolean; via?: string; error?: string }) {
  return (
    <div className={'access-row ' + (ok ? 'ok' : 'bad')}>
      <span className="access-mark">{ok ? <IconCheck size={13} /> : <IconClose size={13} />}</span>
      <span className="access-label">{label}</span>
      <span className="muted small access-detail" title={error ?? via}>{ok ? (error ?? via) : error || 'refused'}</span>
    </div>
  );
}

function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="access-cmd">
      <code>{text}</code>
      <button className="icon-btn tiny" title="Copy" onClick={() => navigator.clipboard?.writeText(text).then(() => setCopied(true))}>
        {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
      </button>
    </span>
  );
}

/** Toolbar light: grey while checking, green / amber / red after. */
export function AccessLight({ state, main, onClick, open }: {
  state: AccessState; main?: AccessReport; onClick: () => void; open: boolean;
}) {
  const level = main?.level;
  const title = state.checking && !main
    ? 'Checking pull and push access…'
    : main
      ? `${main.name}: ${shortStatus(main)}\nClick for details`
      : state.error
        ? `Couldn’t check access: ${state.error}`
        : 'Check pull and push access';
  return (
    <button className={'icon-btn access-light' + (open ? ' on' : '')} onClick={onClick} title={title} aria-label="Pull and push access">
      <span className={'light ' + (level ?? 'unknown') + (state.checking ? ' checking' : '')} />
    </button>
  );
}
