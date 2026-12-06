// The gear in the tab bar: theme, density, background fetch, changes view.
import { useEffect, useRef, useState } from 'react';
import { setPrefs, usePrefs, type Prefs } from '../lib/prefs';
import { IconGear } from './icons';
import { launchTools, localAvailable, type LaunchTools } from '../providers/local';

/** Which program "Open in editor" / "Open terminal" starts: found on this computer, or your own command. */
function LaunchPick({ label, title, value, command, options, onChange, placeholder }: {
  label: string;
  title: string;
  value: string;
  command: string;
  options: { id: string; name: string }[] | null;
  onChange: (v: string, command: string) => void;
  placeholder: string;
}) {
  const known = !options || value === 'auto' || value === 'custom' || options.some((o) => o.id === value);
  return (
    <div className="set-row set-launch">
      <span title={title}>{label}</span>
      <div className="set-launch-fields">
        <select className="pr-select" value={value} onChange={(e) => onChange(e.target.value, command)}>
          <option value="auto">Automatic{options?.[0] ? ` (${options[0].name})` : ''}</option>
          {options?.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          {!known && <option value={value}>{value} (not found)</option>}
          <option value="custom">Custom command…</option>
        </select>
        {value === 'custom' && (
          <input
            className="set-command"
            defaultValue={command}
            placeholder={placeholder}
            spellCheck={false}
            title="{path} is replaced by the repository folder; without it the folder goes last"
            onBlur={(e) => onChange('custom', e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
        )}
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
  const [local, setLocal] = useState(false);
  const [tools, setTools] = useState<LaunchTools | null>(null);

  useEffect(() => {
    if (!open) return;
    localAvailable().then((ok) => {
      setLocal(ok);
      if (ok) launchTools().then(setTools).catch(() => {});
    });
  }, [open]);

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
          {local && (
            <>
              <LaunchPick
                label="Code editor"
                title="What “Open in editor” starts"
                value={prefs.editor}
                command={prefs.editorCommand}
                options={tools?.editors ?? null}
                onChange={(editor, editorCommand) => set({ editor, editorCommand })}
                placeholder="e.g. code -n {path}"
              />
              <LaunchPick
                label="Terminal"
                title="What “Open terminal” starts, in the repository folder"
                value={prefs.terminal}
                command={prefs.terminalCommand}
                options={tools?.terminals ?? null}
                onChange={(terminal, terminalCommand) => set({ terminal, terminalCommand })}
                placeholder="e.g. wt -d {path}"
              />
            </>
          )}
          <div className="set-foot">Ctrl+K opens the command palette in a repo.</div>
        </div>
      )}
    </div>
  );
}
