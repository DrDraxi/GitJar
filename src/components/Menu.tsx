// Right-click menus and the small confirm / prompt dialogs that go with them.
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

export type MenuItem =
  | { label: string; onClick: () => void; danger?: boolean; disabled?: boolean; hint?: string; icon?: React.ReactNode }
  | { separator: true }
  | { heading: string };

export interface MenuState {
  x: number;
  y: number;
  items: MenuItem[];
}

export function ContextMenu({ menu, onClose }: { menu: MenuState; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: menu.x, top: menu.y });

  // Keep it on screen.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      left: Math.max(4, Math.min(menu.x, window.innerWidth - r.width - 6)),
      top: Math.max(4, menu.y + r.height > window.innerHeight - 6 ? menu.y - r.height : menu.y),
    });
  }, [menu]);

  useEffect(() => {
    const close = (e: Event) => {
      if (e instanceof MouseEvent && ref.current?.contains(e.target as Node)) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('mousedown', close, true);
    window.addEventListener('blur', onClose);
    window.addEventListener('resize', onClose);
    window.addEventListener('wheel', close, true);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('mousedown', close, true);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('wheel', close, true);
      window.removeEventListener('keydown', key);
    };
  }, [onClose]);

  return (
    <div className="ctx-menu" ref={ref} style={pos} role="menu" onContextMenu={(e) => e.preventDefault()}>
      {menu.items.map((it, i) =>
        'separator' in it ? (
          <div key={i} className="ctx-sep" />
        ) : 'heading' in it ? (
          <div key={i} className="ctx-heading" title={it.heading}>{it.heading}</div>
        ) : (
          <button
            key={i}
            role="menuitem"
            className={'ctx-item' + (it.danger ? ' danger' : '')}
            disabled={it.disabled}
            title={it.hint}
            onClick={() => {
              onClose();
              it.onClick();
            }}
          >
            <span className="ctx-icon">{it.icon}</span>
            <span className="ctx-label">{it.label}</span>
          </button>
        ),
      )}
    </div>
  );
}

// ---------- dialogs ----------

export interface ConfirmOpts {
  title: string;
  body?: React.ReactNode;
  confirm?: string;
  danger?: boolean;
  /** An optional checkbox; its value comes back as `checked`. */
  checkbox?: { label: string; initial?: boolean; hint?: string };
  /** More checkboxes, shown above `checkbox`; their values come back as `checks`, in order. */
  checkboxes?: { label: React.ReactNode; initial?: boolean; hint?: string }[];
  /** OK is greyed out while none of `checkboxes` is ticked. */
  needsCheck?: boolean;
  /** A second way to go ahead, left of the main button; picking it returns `alt: true`. */
  alt?: { label: string; danger?: boolean; title?: string };
}
export interface ConfirmResult {
  checked: boolean;
  checks: boolean[];
  alt?: boolean;
}
export interface PromptOpts extends ConfirmOpts {
  label?: string;
  initial?: string;
  placeholder?: string;
  validate?: (v: string) => string | null;
  /** An empty answer is fine. */
  optional?: boolean;
}

type Pending =
  | { kind: 'confirm'; opts: ConfirmOpts; resolve: (r: ConfirmResult | null) => void }
  | { kind: 'prompt'; opts: PromptOpts; resolve: (r: { value: string; checked: boolean } | null) => void };

const DialogCtx = createContext<{
  confirm: (o: ConfirmOpts) => Promise<ConfirmResult | null>;
  prompt: (o: PromptOpts) => Promise<{ value: string; checked: boolean } | null>;
} | null>(null);

export function useDialogs() {
  const c = useContext(DialogCtx);
  if (!c) throw new Error('useDialogs outside DialogHost');
  return c;
}

export function DialogHost({ children }: { children: React.ReactNode }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const confirm = useCallback(
    (opts: ConfirmOpts) => new Promise<ConfirmResult | null>((resolve) => setPending({ kind: 'confirm', opts, resolve })),
    [],
  );
  const prompt = useCallback(
    (opts: PromptOpts) => new Promise<{ value: string; checked: boolean } | null>((resolve) => setPending({ kind: 'prompt', opts, resolve })),
    [],
  );
  const [api] = useState(() => ({ confirm, prompt }));
  return (
    <DialogCtx.Provider value={api}>
      {children}
      {pending && <Dialog pending={pending} done={() => setPending(null)} />}
    </DialogCtx.Provider>
  );
}

function Dialog({ pending, done }: { pending: Pending; done: () => void }) {
  const o = pending.opts;
  const [value, setValue] = useState(pending.kind === 'prompt' ? pending.opts.initial ?? '' : '');
  const [checked, setChecked] = useState(!!o.checkbox?.initial);
  const [checks, setChecks] = useState(() => (o.checkboxes ?? []).map((c) => !!c.initial));
  const inputRef = useRef<HTMLInputElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  const error = pending.kind === 'prompt' && value ? pending.opts.validate?.(value) ?? null : null;
  const canOk = pending.kind === 'confirm' ? !o.needsCheck || checks.some(Boolean) : ((!!value.trim() || !!pending.opts.optional) && !error);

  useEffect(() => {
    if (pending.kind === 'prompt') {
      inputRef.current?.focus();
      inputRef.current?.select();
    } else okRef.current?.focus();
  }, [pending]);

  const cancel = () => {
    pending.resolve(null);
    done();
  };
  const alt = () => {
    if (pending.kind === 'confirm') pending.resolve({ checked, checks, alt: true });
    done();
  };
  const ok = () => {
    if (!canOk) return;
    if (pending.kind === 'prompt') pending.resolve({ value: value.trim(), checked });
    else pending.resolve({ checked, checks });
    done();
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && cancel()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          cancel();
        }
      }}
    >
      <form
        className="modal dialog"
        onSubmit={(e) => {
          e.preventDefault();
          ok();
        }}
      >
        <div className="modal-head"><h2>{o.title}</h2></div>
        {o.body && <div className="dialog-body">{o.body}</div>}
        {pending.kind === 'prompt' && (
          <label className="dialog-field">
            {pending.opts.label && <span>{pending.opts.label}</span>}
            <input ref={inputRef} value={value} placeholder={pending.opts.placeholder} onChange={(e) => setValue(e.target.value)} />
            {pending.opts.validate && <span className="dialog-error">{error}</span>}
          </label>
        )}
        {o.checkboxes?.map((c, i) => (
          <label key={i} className="check" title={c.hint}>
            <input type="checkbox" checked={checks[i]} onChange={(e) => setChecks((xs) => xs.map((x, j) => (j === i ? e.target.checked : x)))} />
            <span>{c.label}</span>
          </label>
        ))}
        {o.checkbox && (
          <label className="check" title={o.checkbox.hint}>
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
            <span>{o.checkbox.label}</span>
          </label>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={cancel}>Cancel</button>
          {o.alt && pending.kind === 'confirm' && (
            <button type="button" className={'btn' + (o.alt.danger ? ' danger' : '')} title={o.alt.title} onClick={alt}>{o.alt.label}</button>
          )}
          <button ref={okRef} type="submit" className={'btn ' + (o.danger ? 'danger' : 'primary')} disabled={!canOk}>
            {o.confirm ?? 'OK'}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Rough check for a new branch / tag name; git has the final say. */
export function refNameProblem(v: string): string | null {
  if (/\s/.test(v)) return 'No spaces';
  if (/\.\.|[~^:?*[\\]|@\{/.test(v) || v.startsWith('-') || v.startsWith('/') || v.endsWith('/') || v.endsWith('.') || v.endsWith('.lock')) {
    return "That isn't a valid name";
  }
  return null;
}
