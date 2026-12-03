// "New issue": title, description, labels and assignees.
import { useEffect, useRef, useState } from 'react';
import type { Issue, IssueHost, IssueLabel, IssueUser } from '../lib/issues';
import { Avatar } from './Avatar';
import { LabelChip, Picker } from './IssuesView';
import { IconExternal, IconGear, IconIssue } from './icons';

export function IssueCreateDialog({ host, initialTitle, onDone, onCancel }: {
  host: IssueHost;
  initialTitle?: string;
  onDone: (issue: Issue) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(initialTitle ?? '');
  const [body, setBody] = useState('');
  const [labels, setLabels] = useState<IssueLabel[]>([]);
  const [assignees, setAssignees] = useState<IssueUser[]>([]);
  const [picker, setPicker] = useState<{ kind: 'labels' | 'assignees'; anchor: DOMRect } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  useEffect(() => titleRef.current?.focus(), []);

  async function submit() {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      onDone(await host.create({ title: title.trim(), body: body.trim(), labels, assignees: assignees.map((a) => a.login) }));
    } catch (e: any) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && !busy && !picker && onCancel()}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy && !picker) {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <form
        className="modal pr-create"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="modal-head">
          <h2><IconIssue size={17} /> New issue</h2>
          <span className="muted small">{host.owner}/{host.repo} · {host.label}</span>
        </div>
        <label className="dialog-field">
          <span>Title</span>
          <input ref={titleRef} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="What’s wrong, or what’s wanted" />
        </label>
        <label className="dialog-field">
          <span>Description</span>
          <textarea rows={7} value={body} placeholder="Steps, context, screenshots links… (optional, Markdown)" onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                submit();
              }
            }} />
        </label>
        <div className="issue-create-fields">
          <div className="issue-field">
            <button type="button" className="issue-field-head" onClick={(e) => setPicker({ kind: 'labels', anchor: e.currentTarget.getBoundingClientRect() })}>
              <span>Labels</span><IconGear size={13} />
            </button>
            <div className="pr-labels">{labels.length ? labels.map((l) => <LabelChip key={l.name} label={l} />) : <span className="muted small">None</span>}</div>
          </div>
          <div className="issue-field">
            <button type="button" className="issue-field-head" onClick={(e) => setPicker({ kind: 'assignees', anchor: e.currentTarget.getBoundingClientRect() })}>
              <span>Assignees</span><IconGear size={13} />
            </button>
            <div className="issue-people">
              {assignees.length ? assignees.map((a) => <span key={a.login} className="issue-person"><Avatar name={a.login} url={a.avatarUrl} size={16} /> {a.login}</span>) : <span className="muted small">Nobody</span>}
            </div>
          </div>
        </div>
        {error && <div className="error-box">{error}</div>}
        <div className="dialog-actions">
          <a className="btn ghost pr-web" href={host.newUrl()} target="_blank" rel="noreferrer" title={`Open the form on ${host.label}`}>
            <IconExternal size={13} /> On {host.label}
          </a>
          <button type="button" className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!title.trim() || busy} title={title.trim() ? 'Ctrl+Enter' : 'Write a title.'}>
            {busy ? <><span className="loader tiny" /> Opening…</> : 'Open issue'}
          </button>
        </div>
      </form>
      {picker?.kind === 'labels' && (
        <Picker
          anchor={picker.anchor}
          title="Labels"
          load={() => host.labels()}
          keyOf={(l) => l.name}
          initial={labels}
          render={(l) => <><span className="issue-swatch" style={{ background: l.color || 'var(--muted)' }} /><span className="issue-pick-name">{l.name}</span>{l.description && <span className="issue-pick-desc">{l.description}</span>}</>}
          empty={`No labels in ${host.owner}/${host.repo} yet.`}
          onDone={(next) => {
            setPicker(null);
            setLabels(next);
          }}
        />
      )}
      {picker?.kind === 'assignees' && (
        <Picker
          anchor={picker.anchor}
          title="Assignees"
          load={() => host.assignable()}
          keyOf={(u) => u.login}
          initial={assignees}
          render={(u) => <><Avatar name={u.login} url={u.avatarUrl} size={16} /><span className="issue-pick-name">{u.login}</span></>}
          empty="Nobody can be assigned."
          max={host.kind === 'github' ? 10 : undefined}
          onDone={(next) => {
            setPicker(null);
            setAssignees(next);
          }}
        />
      )}
    </div>
  );
}
