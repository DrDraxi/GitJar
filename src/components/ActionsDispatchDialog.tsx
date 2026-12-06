// "Run workflow": pick a workflow and a branch, fill in its inputs, start it.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ActionsHost, DispatchInfo, Environment, Workflow } from '../lib/actions';
import { IconExternal, IconPlay } from './icons';

export function ActionsDispatchDialog({ host, workflows, initial, branches, defaultBranch, onCancel, onDone }: {
  host: ActionsHost;
  workflows: Workflow[];
  initial?: Workflow;
  branches: string[];
  defaultBranch?: string;
  onCancel: () => void;
  onDone: (w: Workflow, ref: string) => void;
}) {
  const usable = workflows.filter((w) => w.state === 'active' && !w.path.startsWith('dynamic/'));
  const [wid, setWid] = useState(String((initial && usable.find((w) => w.id === initial.id))?.id ?? usable[0]?.id ?? ''));
  const refs = useMemo(() => {
    const l = [...new Set(branches)];
    if (defaultBranch && !l.includes(defaultBranch)) l.unshift(defaultBranch);
    return l.sort((a, b) => Number(b === defaultBranch) - Number(a === defaultBranch));
  }, [branches, defaultBranch]);
  const [ref, setRef] = useState(defaultBranch || refs[0] || '');
  const [info, setInfo] = useState<DispatchInfo | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [envs, setEnvs] = useState<Environment[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = useRef<HTMLSelectElement>(null);

  const w = usable.find((x) => String(x.id) === wid);

  // The trigger and inputs as written in the file on that branch.
  useEffect(() => {
    if (!w || !ref) return;
    let cancelled = false;
    setInfo(null);
    setInfoError(null);
    host
      .dispatchInfo(w, ref)
      .then((i) => {
        if (cancelled) return;
        setInfo(i);
        setValues(Object.fromEntries(i.inputs.map((x) => [x.name, x.default ?? (x.type === 'boolean' ? 'false' : x.type === 'choice' ? x.options?.[0] ?? '' : '')])));
      })
      .catch((e) => !cancelled && setInfoError(e.message || String(e)));
    return () => {
      cancelled = true;
    };
  }, [host, w, ref]);

  useEffect(() => {
    if (!info?.inputs.some((i) => i.type === 'environment')) return;
    host
      .environments()
      .then((list) => {
        setEnvs(list);
        // A required environment with no default starts on the first one, as the picker shows.
        const pick = Object.fromEntries(info.inputs.filter((i) => i.type === 'environment' && i.required && !i.default && list.length).map((i) => [i.name, list[0].name]));
        setValues((v) => ({ ...pick, ...Object.fromEntries(Object.entries(v).filter(([, x]) => x)) }));
      })
      .catch(() => {});
  }, [host, info]);

  useEffect(() => first.current?.focus(), []);

  const missing = info?.inputs.find((i) => i.required && i.type !== 'boolean' && !values[i.name]?.trim());
  const problem = !w ? 'Pick a workflow' : !ref ? 'Pick a branch' : !info ? 'Reading the workflow…' : !info.manual ? 'This workflow can’t be started by hand' : missing ? `Fill in ${missing.name}` : null;

  async function submit() {
    if (problem || !w) return;
    setBusy(true);
    setError(null);
    try {
      await host.dispatch(w, ref, values);
      onDone(w, ref);
    } catch (e: any) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) {
          e.stopPropagation();
          onCancel();
        }
      }}>
      <form className="modal pr-create" onSubmit={(e) => (e.preventDefault(), submit())}>
        <div className="modal-head">
          <h2><IconPlay size={16} /> {host.kind === 'gitlab' ? 'Run pipeline' : 'Run workflow'}</h2>
          <span className="muted small">{host.owner}/{host.repo} · {host.label}</span>
        </div>
        {!usable.length ? (
          <div className="pr-note">There are no active workflows to run.</div>
        ) : (
          <div className="pr-create-branches">
            <label className="dialog-field">
              <span>Workflow</span>
              <select ref={first} className="pr-select" value={wid} onChange={(e) => setWid(e.target.value)}>
                {usable.map((x) => <option key={String(x.id)} value={String(x.id)}>{x.name}</option>)}
              </select>
            </label>
            <span className="pr-create-into">on</span>
            <label className="dialog-field">
              <span>Branch</span>
              <select className="pr-select" value={ref} onChange={(e) => setRef(e.target.value)}>
                {!refs.length && <option value="">No branches</option>}
                {refs.map((b) => <option key={b} value={b}>{b}{b === defaultBranch ? ' (default)' : ''}</option>)}
              </select>
            </label>
          </div>
        )}
        {w && <div className="muted small mono">{w.path}</div>}
        {infoError ? (
          <div className="error-box">{infoError}</div>
        ) : w && !info ? (
          <div className="muted small"><span className="loader tiny" /> Reading the workflow on {ref}…</div>
        ) : info && !info.manual ? (
          <div className="pr-note">
            <b>{w?.name}</b> has no <code>workflow_dispatch</code> trigger on <b>{ref}</b>, so it can only run on its own triggers. Add <code>workflow_dispatch:</code> under <code>on:</code> to start it by hand.
          </div>
        ) : info && info.inputs.length > 0 ? (
          <div className="dispatch-inputs">
            {info.inputs.map((i) => (
              i.type === 'boolean' ? (
                <label key={i.name} className="check" title={i.description}>
                  <input type="checkbox" checked={values[i.name] === 'true'} onChange={(e) => setValues((v) => ({ ...v, [i.name]: String(e.target.checked) }))} />
                  <span>{i.description || i.name}</span>
                </label>
              ) : (
                <label key={i.name} className="dialog-field">
                  <span>{i.description || i.name}{i.required && <span className="req"> *</span>}{i.description && <span className="muted mono small"> {i.name}</span>}</span>
                  {i.type === 'choice' ? (
                    <select className="pr-select" value={values[i.name] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [i.name]: e.target.value }))}>
                      {(i.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
                    </select>
                  ) : i.type === 'environment' && envs.length ? (
                    <select className="pr-select" value={values[i.name] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [i.name]: e.target.value }))}>
                      {!i.required && <option value="">None</option>}
                      {envs.map((e) => <option key={e.id} value={e.name}>{e.name}</option>)}
                    </select>
                  ) : (
                    <input type={i.type === 'number' ? 'number' : 'text'} value={values[i.name] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [i.name]: e.target.value }))} />
                  )}
                </label>
              )
            ))}
          </div>
        ) : info ? (
          <div className="muted small">No inputs.</div>
        ) : null}
        {error && <div className="error-box">{error}</div>}
        <div className="dialog-actions">
          {w?.webUrl && <a className="btn ghost pr-web" href={w.webUrl} target="_blank" rel="noreferrer"><IconExternal size={13} /> On {host.label}</a>}
          <button type="button" className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!!problem || busy} title={problem ?? ''}>
            {busy ? <><span className="loader tiny" /> Starting…</> : <><IconPlay size={12} /> Run</>}
          </button>
        </div>
      </form>
    </div>
  );
}
