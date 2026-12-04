import { useEffect, useRef, useState } from 'react';
import { IconCloud } from './icons';
import { refNameProblem } from './Menu';

/** Rough check for a remote's name; git has the final say. */
export function remoteNameProblem(v: string, taken: string[], current?: string): string | null {
  if (v.includes('/')) return 'No slashes';
  const p = refNameProblem(v);
  if (p) return p;
  if (v !== current && taken.includes(v)) return `There's already a remote called ${v}`;
  return null;
}

/** Rough check for a remote's address: https://…, git@host:path, ssh://, or a folder. */
export function remoteUrlProblem(v: string): string | null {
  if (/\s/.test(v)) return 'No spaces';
  if (v.startsWith('-') || /^[a-z0-9+.-]+::/i.test(v)) return "That isn't a repository address";
  const looksOk =
    /^(https?|ssh|git|file):\/\/./i.test(v) || // URL
    /^[^@/:\s]+@[^:/\s]+:./.test(v) || // git@host:path
    /^([./\\]|[a-z]:[\\/])/i.test(v); // folder
  return looksOk ? null : 'Use an https:// address, git@host:owner/repo.git, or a folder path';
}

/** Name + address for `git remote add`, with an optional fetch right after. */
export function AddRemoteDialog({ taken, onClose, onAdd }: {
  taken: string[];
  onClose: () => void;
  onAdd: (name: string, url: string, fetch: boolean) => void;
}) {
  const [name, setName] = useState(() => (!taken.includes('origin') ? 'origin' : !taken.includes('upstream') ? 'upstream' : ''));
  const [url, setUrl] = useState('');
  const [fetch, setFetch] = useState(true);
  const urlRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => (name ? urlRef : nameRef).current?.focus(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const n = name.trim();
  const u = url.trim();
  const nameErr = n ? remoteNameProblem(n, taken) : null;
  const urlErr = u ? remoteUrlProblem(u) : null;
  const ok = !!n && !!u && !nameErr && !urlErr;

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
        className="modal dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Add remote"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) onAdd(n, u, fetch);
        }}
      >
        <div className="modal-head"><h2><IconCloud size={16} /> Add remote</h2></div>
        <div className="dialog-body">Another server copy of this repository that you can fetch from and push to, like a fork or a mirror.</div>
        <label className="dialog-field">
          <span>Name</span>
          <input ref={nameRef} value={name} placeholder="upstream" onChange={(e) => setName(e.target.value)} />
          <span className="dialog-error">{nameErr}</span>
        </label>
        <label className="dialog-field">
          <span>Address</span>
          <input ref={urlRef} value={url} placeholder="https://github.com/owner/repo.git" onChange={(e) => setUrl(e.target.value)} spellCheck={false} />
          <span className="dialog-error">{urlErr}</span>
        </label>
        <label className="check" title="Fetches every remote, so the new one's branches show up right away">
          <input type="checkbox" checked={fetch} onChange={(e) => setFetch(e.target.checked)} />
          <span>Fetch now</span>
        </label>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!ok}>Add remote</button>
        </div>
      </form>
    </div>
  );
}
