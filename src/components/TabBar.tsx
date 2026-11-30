import { useState } from 'react';
import type { TabInfo } from '../lib/tabs';
import { IconClose, IconFolder, IconHub, IconLab } from './icons';

const KIND_ICON = { local: IconFolder, github: IconHub, gitlab: IconLab };

export function TabBar({ tabs, active, onSelect, onClose, onHome, onMove, desktop }: {
  tabs: TabInfo[];
  active: string;
  onSelect: (route: string) => void;
  onClose: (route: string) => void;
  onHome: () => void;
  onMove: (from: number, to: number) => void;
  desktop: boolean;
}) {
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const onHomeScreen = !tabs.some((t) => t.route === active);

  return (
    <div className={'tabbar' + (desktop ? ' desktop' + (/Mac/.test(navigator.userAgent) ? ' mac' : '') : '')} role="tablist">
      <button className={'tab-home' + (onHomeScreen ? ' active' : '')} onClick={onHome} title="Start screen">
        <svg width="18" height="18" viewBox="0 0 32 32" aria-hidden>
          <path d="M11 8v16M11 13c0 4 10 2 10 8" stroke="#8b6cff" strokeWidth="3" fill="none" strokeLinecap="round" />
          <circle cx="11" cy="8" r="3.4" fill="#8b6cff" />
          <circle cx="11" cy="24" r="3.4" fill="#2ec4b6" />
          <circle cx="21" cy="21" r="3.4" fill="#ff7a90" />
        </svg>
      </button>
      <div className="tabs-scroll">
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
    </div>
  );
}
