// The gear in the tab bar: theme, density, background fetch, changes view.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { setPrefs, usePrefs, type Prefs } from '../lib/prefs';
import { IconGear } from './icons';
import { desktop } from '../lib/desktop';
import { checkForUpdate, currentVersion, installUpdate, useUpdate } from '../lib/updater';

/** Version and "Check for updates" (desktop app only). */
function UpdateRow() {
  const s = useUpdate();
  const v = currentVersion();
  let status: ReactNode;
  switch (s.kind) {
    case 'checking':
      status = 'Checking…';
      break;
    case 'current':
      status = 'Up to date';
      break;
    case 'available':
      status = <button className="link-btn" onClick={() => void installUpdate()}>Install {s.version}</button>;
      break;
    case 'downloading':
    case 'installing':
      status = `Updating to ${s.version}…`;
      break;
    case 'error':
      status = <span className="set-err" title={s.message}>Couldn't check</span>;
      break;
    default:
      status = null;
  }
  const busy = s.kind === 'checking' || s.kind === 'downloading' || s.kind === 'installing';
  return (
    <div className="set-row">
      <span>Version{v ? ` ${v}` : ''}</span>
      <div className="set-update">
        <button className="btn small" disabled={busy} onClick={() => void checkForUpdate()}>Check for updates</button>
        {status && <span className="muted">{status}</span>}
      </div>
    </div>
  );
}

function Seg<T extends string | number>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="seg">
      {options.map(([v, label]) => (
        <button key={String(v)} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>{label}</button>
      ))}
    </div>
  );
}

export function SettingsButton() {
  const [open, setOpen] = useState(false);
  const prefs = usePrefs();
  const ref = useRef<HTMLDivElement>(null);
  const set = (p: Partial<Prefs>) => setPrefs(p);

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', down, true);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('mousedown', down, true);
      window.removeEventListener('keydown', key);
    };
  }, [open]);

  return (
    <div className="settings-wrap" ref={ref}>
      <button className={'tab-new settings-btn' + (open ? ' active' : '')} onClick={() => setOpen(!open)} title="Settings" aria-label="Settings">
        <IconGear size={15} />
      </button>
      {open && (
        <div className="settings-pop" role="dialog" aria-label="Settings">
          <div className="set-row">
            <span>Theme</span>
            <Seg value={prefs.theme} onChange={(theme) => set({ theme })} options={[['system', 'System'], ['dark', 'Dark'], ['light', 'Light']]} />
          </div>
          <div className="set-row">
            <span>Layout</span>
            <Seg value={prefs.density} onChange={(density) => set({ density })} options={[['comfortable', 'Comfortable'], ['compact', 'Compact']]} />
          </div>
          <div className="set-row">
            <span>Changed files</span>
            <Seg value={prefs.changesView} onChange={(changesView) => set({ changesView })} options={[['list', 'List'], ['tree', 'Tree']]} />
          </div>
          <div className="set-row">
            <span title="Local repos fetch quietly in the background, so Pull counts and remote branches stay current">Background fetch</span>
            <Seg value={prefs.autoFetch} onChange={(autoFetch) => set({ autoFetch })} options={[[0, 'Off'], [5, '5 min'], [15, '15 min']]} />
          </div>
          {desktop && <UpdateRow />}
          <div className="set-foot">Ctrl+K opens the command palette in a repo.</div>
        </div>
      )}
    </div>
  );
}
