import { SettingsButton } from './Settings';
import { UpdateButton } from './UpdateButton';
import { useEffect, useState } from 'react';
import type { TabInfo } from '../lib/tabs';
import { desktop, isMac } from '../lib/desktop';
import { IconClose, IconFolder, IconHub, IconLab, IconTea } from './icons';

const KIND_ICON = { local: IconFolder, github: IconHub, gitlab: IconLab, gitea: IconTea };

/** Minimise / maximise / close, drawn by us because the window has no frame. */
function WindowControls() {
  const win = desktop!.win;
  const [maxed, setMaxed] = useState(false);
  useEffect(() => {
    win.isMaximized().then(setMaxed);
    const un = win.onResized(() => win.isMaximized().then(setMaxed));
    return () => void un.then((f) => f());
  }, [win]);
  return (
    <div className="win-controls">
      <button onClick={() => win.minimize()} title="Minimise" aria-label="Minimise">
        <svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 5h10" stroke="currentColor" /></svg>
      </button>
      <button onClick={() => win.toggleMaximize()} title={maxed ? 'Restore' : 'Maximise'} aria-label={maxed ? 'Restore' : 'Maximise'}>
        {maxed ? (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor"><path d="M2.5 2.5V.5h7v7h-2" /><rect x=".5" y="2.5" width="7" height="7" /></svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor"><rect x=".5" y=".5" width="9" height="9" /></svg>
        )}
      </button>
      <button className="close" onClick={() => win.close()} title="Close" aria-label="Close">
        <svg width="10" height="10" viewBox="0 0 10 10" stroke="currentColor"><path d="M0 0l10 10M10 0 0 10" /></svg>
      </button>
    </div>
  );
}

export function TabBar({ tabs, active, onSelect, onClose, onHome, onMove }: {
  tabs: TabInfo[];
  active: string;
  onSelect: (route: string) => void;
  onClose: (route: string) => void;
  onHome: () => void;
  onMove: (from: number, to: number) => void;
}) {
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const onHomeScreen = !tabs.some((t) => t.route === active);
  // In the desktop app the tab bar is the title bar: empty space drags the
  // window and double-clicking it maximises.
  const drag = desktop ? { 'data-tauri-drag-region': true } : {};

  return (
    <div className={'tabbar' + (desktop ? ' desktop' + (isMac ? ' mac' : '') : '')} role="tablist" {...drag}>
      <button className={'tab-home' + (onHomeScreen ? ' active' : '')} onClick={onHome} title="Start screen">
        <svg width="18" height="18" viewBox="0 0 32 32" aria-hidden>
          <path d="M11 8v16M11 13c0 4 10 2 10 8" stroke="#8b6cff" strokeWidth="3" fill="none" strokeLinecap="round" />
          <circle cx="11" cy="8" r="3.4" fill="#8b6cff" />
          <circle cx="11" cy="24" r="3.4" fill="#2ec4b6" />
          <circle cx="21" cy="21" r="3.4" fill="#ff7a90" />
        </svg>
      </button>
      <div className="tabs-scroll" {...drag}>
        {tabs.map((t, i) => {
          const Icon = KIND_ICON[t.kind];
          const isActive = t.route === active;
          return (
            <div
              key={t.route}
              role="tab"
              aria-selected={isActive}
              className={'tab' + (isActive ? ' active' : '') + (dragIdx === i ? ' dragging' : '') + (overIdx === i && dragIdx !== i ? ' drop' : '')}
              title={t.title}
              draggable
              onClick={() => onSelect(t.route)}
              onAuxClick={(e) => e.button === 1 && (e.preventDefault(), onClose(t.route))}
              onMouseDown={(e) => e.button === 1 && e.preventDefault() /* no autoscroll */}
              onDragStart={(e) => {
                setDragIdx(i);
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(e) => {
                if (dragIdx === null) return;
                e.preventDefault();
                setOverIdx(i);
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (dragIdx !== null && dragIdx !== i) onMove(dragIdx, i);
                setDragIdx(null);
                setOverIdx(null);
              }}
              onDragEnd={() => {
                setDragIdx(null);
                setOverIdx(null);
              }}
            >
              <Icon size={14} className="tab-icon" />
              <span className="tab-label">{t.label}</span>
              <button
                className="tab-close"
                title="Close tab (Ctrl+W)"
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(t.route);
                }}
              >
                <IconClose size={12} />
              </button>
            </div>
          );
        })}
        <button className={'tab-new' + (onHomeScreen && tabs.length ? ' active' : '')} onClick={onHome} title="Open another repository (Ctrl+T)">
          +
        </button>
      </div>
      {desktop && <UpdateButton />}
      <SettingsButton />
      {desktop && !isMac && <WindowControls />}
    </div>
  );
}
