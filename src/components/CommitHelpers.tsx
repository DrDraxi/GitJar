// Commit box helpers: co-authors picked from the repo's history, and the
// repo's own commit identity and signing (git config --local).
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CommitConfig, LocalOps, Person } from '../types';
import { IconCheck, IconClose, IconKey, IconPlus } from './icons';

const val = (v: { local: string; inherited: string }) => v.local || v.inherited;

/** Is git going to sign commits here, and how? */
export function signingOf(c: CommitConfig | null): { on: boolean; format: string } {
  if (!c) return { on: false, format: '' };
  const on = val(c.sign).toLowerCase() === 'true';
  const f = val(c.format) || 'openpgp';
  return { on, format: f === 'ssh' ? 'SSH' : f === 'x509' ? 'X.509' : 'GPG' };
}

export function CoAuthorPicker({ ops, selected, onChange, me }: {
  ops: LocalOps;
  selected: Person[];
  onChange: (p: Person[]) => void;
  /** The committer, left out of the list. */
  me?: string;
}) {
  const [open, setOpen] = useState(false);
  const [people, setPeople] = useState<Person[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [hi, setHi] = useState(0);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    if (!people) ops.people().then(setPeople, (e) => setError(e.message || String(e)));
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener('mousedown', down, true);
    return () => window.removeEventListener('mousedown', down, true);
  }, [open, ops, people]);

  // Typed "Name <email>" adds someone not in the history.
  const typed = /^\s*([^<>]+?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(q);
  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    const chosen = new Set(selected.map((p) => p.email.toLowerCase()));
    return (people ?? [])
      .filter((p) => p.email.toLowerCase() !== me?.toLowerCase())
      .filter((p) => !s || p.name.toLowerCase().includes(s) || p.email.toLowerCase().includes(s))
      .slice(0, 50)
      .map((p) => ({ p, on: chosen.has(p.email.toLowerCase()) }));
  }, [people, q, selected, me]);

  const toggle = (p: Person) => {
    const has = selected.some((x) => x.email.toLowerCase() === p.email.toLowerCase());
    onChange(has ? selected.filter((x) => x.email.toLowerCase() !== p.email.toLowerCase()) : [...selected, p]);
  };

  return (
    <div className="coauthor-wrap" ref={ref}>
      <button type="button" className={'link-btn coauthor-btn' + (selected.length ? ' on' : '')} onClick={() => setOpen(!open)} title="Credit people who worked on this commit with you (Co-authored-by)">
        <IconPlus size={12} /> Co-author{selected.length ? `s (${selected.length})` : ''}
      </button>
      {open && (
        <div className="coauthor-pop" role="dialog" aria-label="Co-authors">
          <input
            autoFocus
            value={q}
            placeholder="Search, or type Name <email>"
            onChange={(e) => {
              setQ(e.target.value);
              setHi(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setOpen(false);
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHi((h) => Math.min(h + 1, list.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHi((h) => Math.max(h - 1, 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                if (typed) {
                  toggle({ name: typed[1], email: typed[2], commits: 0 });
                  setQ('');
                } else if (list[hi]) toggle(list[hi].p);
              }
            }}
          />
          <div className="coauthor-list">
            {error && <div className="error-box">{error}</div>}
            {!people && !error && <div className="muted small coauthor-none">Loading…</div>}
            {typed && (
              <button type="button" className="coauthor-row" onClick={() => (toggle({ name: typed[1], email: typed[2], commits: 0 }), setQ(''))}>
                <IconPlus size={13} /> <span className="name">Add {typed[1]}</span> <span className="muted">{typed[2]}</span>
              </button>
            )}
            {people && !list.length && !typed && <div className="muted small coauthor-none">Nobody matches. Type Name &lt;email&gt; to add someone new.</div>}
            {list.map(({ p, on }, i) => (
              <button type="button" key={p.email} className={'coauthor-row' + (on ? ' on' : '') + (i === hi ? ' hi' : '')} onMouseEnter={() => setHi(i)} onClick={() => toggle(p)}>
                <span className="coauthor-check">{on && <IconCheck size={13} />}</span>
                <span className="name">{p.name}</span>
                <span className="muted email">{p.email}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function CoAuthorChips({ people, onRemove }: { people: Person[]; onRemove: (p: Person) => void }) {
  if (!people.length) return null;
  return (
    <div className="coauthor-chips">
      {people.map((p) => (
        <span key={p.email} className="chip" title={`Co-authored-by: ${p.name} <${p.email}>`}>
          {p.name}
          <button type="button" className="chip-x" onClick={() => onRemove(p)} aria-label={`Remove ${p.name}`}><IconClose size={11} /></button>
        </span>
      ))}
    </div>
  );
}

type SignChoice = '' | 'true' | 'false';

/** Name, email and signing for this repo only (.git/config). */
export function CommitSettingsDialog({ ops, config, onClose, onSaved }: {
  ops: LocalOps;
  config: CommitConfig;
  onClose: () => void;
  onSaved: (c: CommitConfig) => void;
}) {
  const [name, setName] = useState(config.name.local);
  const [email, setEmail] = useState(config.email.local);
  const [sign, setSign] = useState<SignChoice>((['true', 'false'].includes(config.sign.local.toLowerCase()) ? config.sign.local.toLowerCase() : '') as SignChoice);
  const [format, setFormat] = useState(config.format.local);
  const [key, setKey] = useState(config.key.local);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inheritedSign = config.sign.inherited.toLowerCase() === 'true';
  const willSign = sign === '' ? inheritedSign : sign === 'true';
  const effFormat = format || config.format.inherited || 'openpgp';
  const emailErr = email.trim() && !/^[^\s<>@]+@[^\s<>]+$/.test(email.trim()) ? "That doesn't look like an email address" : null;
  const keyHint =
    effFormat === 'ssh'
      ? 'Path to your public key (e.g. ~/.ssh/id_ed25519.pub) or the key itself (ssh-ed25519 AAAA…). Add it on GitHub as a Signing key.'
      : effFormat === 'x509'
        ? 'Certificate id for gpgsm / smimesign.'
        : 'GPG key id (gpg --list-secret-keys --keyid-format=long). Empty: picked from your email.';

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const c = await ops.setCommitConfig({ name, email, sign, format, key });
      onSaved(c);
      onClose();
    } catch (e: any) {
      setError(e.message || String(e));
    } finally {
      setSaving(false);
    }
  }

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
        className="modal dialog commit-settings"
        role="dialog"
        aria-modal="true"
        aria-label="Commit settings"
        onSubmit={(e) => {
          e.preventDefault();
          if (!emailErr && !saving) save();
        }}
      >
        <div className="modal-head"><h2><IconKey size={16} /> Commit settings for this repo</h2></div>
        <div className="dialog-body">Saved in this repository only (.git/config). Leave a field empty to use your global git settings.</div>
        <label className="dialog-field">
          <span>Name</span>
          <input autoFocus value={name} placeholder={config.name.inherited || 'Your Name'} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="dialog-field">
          <span>Email</span>
          <input value={email} placeholder={config.email.inherited || 'you@example.com'} onChange={(e) => setEmail(e.target.value)} spellCheck={false} />
          <span className="dialog-error">{emailErr}</span>
        </label>
        <div className="dialog-field">
          <span>Sign commits</span>
          <div className="seg">
            <button type="button" className={sign === '' ? 'on' : ''} onClick={() => setSign('')}>Global ({inheritedSign ? 'on' : 'off'})</button>
            <button type="button" className={sign === 'true' ? 'on' : ''} onClick={() => setSign('true')}>On</button>
            <button type="button" className={sign === 'false' ? 'on' : ''} onClick={() => setSign('false')}>Off</button>
          </div>
        </div>
        {willSign && (
          <>
            <label className="dialog-field">
              <span>Signing with</span>
              <select className="pr-select" value={format} onChange={(e) => setFormat(e.target.value)}>
                <option value="">Global ({config.format.inherited === 'ssh' ? 'SSH' : config.format.inherited === 'x509' ? 'X.509' : 'GPG'})</option>
                <option value="openpgp">GPG</option>
                <option value="ssh">SSH key</option>
                <option value="x509">X.509 (S/MIME)</option>
              </select>
            </label>
            <label className="dialog-field">
              <span>Signing key</span>
              <input value={key} placeholder={config.key.inherited || (effFormat === 'ssh' ? '~/.ssh/id_ed25519.pub' : 'Key id')} onChange={(e) => setKey(e.target.value)} spellCheck={false} />
              <span className="small muted">{keyHint}</span>
            </label>
          </>
        )}
        {error && <div className="error-box">{error}</div>}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!!emailErr || saving}>{saving ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </div>
  );
}
