// "Can I pull and push here?" for a local repo: one row per remote, with what
// works, what doesn't, and fixes that fit the server.
import { useCallback, useEffect, useState } from 'react';
import type { AccessReport, Fix } from '../lib/remoteAccess';
import { IconCheck, IconClose, IconCopy, IconKey } from './icons';

export function AccessDialog({ check, onClose, onChanged, reason }: {
  check: () => Promise<AccessReport[]>;
  onClose: () => void;
  /** A fix changed the repo (e.g. a remote's address). */
  onChanged: () => void;
  /** Why it opened by itself (a push that just failed). */
  reason?: string;
}) {
  const [reports, setReports] = useState<AccessReport[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');

  const run = useCallback(() => {
    setReports(null);
    setErr('');
    check().then(setReports, (e) => setErr(e.message || String(e)));
  }, [check]);
  useEffect(run, [run]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function doFix(f: Fix) {
    if (!f.action) return;
    setBusy(f.action.label);
    try {
      await f.action.run();
      onChanged();
      run();
    } catch (e: any) {
      setErr(e.message || String(e));
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal access" role="dialog" aria-modal="true" aria-label="Pull and push access">
        <div className="modal-head">
          <h2><IconKey size={18} /> Pull and push access</h2>
          <button className="icon-btn tiny" title="Close" onClick={onClose}><IconClose size={14} /></button>
        </div>
        {reason && <div className="error-box">{reason}</div>}
        {err && <div className="error-box">{err}</div>}
        {!reports && !err && (
          <p className="muted small"><span className="loader tiny" /> Asking each server what GitJar’s sign-ins and this computer’s git login may do…</p>
        )}
        {reports?.length === 0 && <p className="muted small">This repository has no remotes, so there’s nothing to pull from or push to.</p>}
        {reports?.map((r) => (
          <section key={r.name} className="access-remote">
            <div className="access-title">
              <b>{r.name}</b>
              <span className="muted small" title={r.url}>{r.server} · {r.transport === 'ssh' ? 'SSH' : r.transport === 'https' ? 'HTTPS' : 'other'}</span>
            </div>
            <div className="access-rows">
              <Row label="Pull" ok={r.read.ok} via={r.read.via} error={r.read.error} />
              <Row label="Push" ok={r.write.ok} via={r.write.via} error={r.write.error} />
            </div>
            <p className="small">{r.summary}</p>
            {r.fixes.length > 0 && (
              <ul className="access-fixes">
                {r.fixes.map((f, i) => (
                  <li key={i}>
                    <span>{f.text}</span>
                    {f.command && <Command text={f.command} />}
                    <span className="row-gap">
                      {f.link && <a className="btn small" href={f.link.href} target="_blank" rel="noopener">{f.link.label}</a>}
                      {f.action && (
                        <button className="btn small primary" disabled={!!busy} onClick={() => doFix(f)}>
                          {busy === f.action.label ? 'Working…' : f.action.label}
                        </button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
        <div className="row-gap">
          <button className="btn" disabled={!reports && !err} onClick={run}>Check again</button>
          <span className="muted small">Nothing is pushed: push access is tested with a dry run.</span>
        </div>
      </div>
    </div>
  );
}

function Row({ label, ok, via, error }: { label: string; ok: boolean; via?: string; error?: string }) {
  return (
    <div className={'access-row ' + (ok ? 'ok' : 'bad')}>
      <span className="access-mark">{ok ? <IconCheck size={13} /> : <IconClose size={13} />}</span>
      <span className="access-label">{label}</span>
      <span className="muted small access-detail" title={error}>{ok ? `using ${via}` : error || 'refused'}</span>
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
