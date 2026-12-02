import type { ProviderKind } from '../types';

export interface TabInfo {
  route: string;
  kind: ProviderKind;
  label: string;
  title: string;
}

const TABS_KEY = 'gj.tabs';
const ACTIVE_KEY = 'gj.activeTab';

/** Turn a repo route into what a tab shows; null for the start screen or junk. */
export function tabFor(route: string): TabInfo | null {
  const [kind, ...rest] = route.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (kind === 'local' && rest.length) {
    const path = decodeURIComponent(rest.join('/'));
    return { route, kind, label: path.split(/[\\/]/).filter(Boolean).pop() || path, title: path };
  }
  if (kind === 'github' && rest.length === 2) {
    return { route, kind, label: rest[1], title: `${rest[0]}/${rest[1]} · GitHub` };
  }
  if (kind === 'gitlab' && rest.length >= 3) {
    return { route, kind, label: rest[rest.length - 1], title: `${rest.slice(1).join('/')} · ${rest[0]}` };
  }
  if (kind === 'gitea' && rest.length === 3) {
    return { route, kind, label: rest[2], title: `${rest[1]}/${rest[2]} · ${rest[0]}` };
  }
  return null;
}

export function loadTabs(): TabInfo[] {
  try {
    const routes: string[] = JSON.parse(localStorage.getItem(TABS_KEY) || '[]');
    return routes.map(tabFor).filter((t): t is TabInfo => !!t);
  } catch {
    return [];
  }
}

export function saveTabs(tabs: TabInfo[], active: string) {
  localStorage.setItem(TABS_KEY, JSON.stringify(tabs.map((t) => t.route)));
  localStorage.setItem(ACTIVE_KEY, active);
}

export const lastActiveTab = () => localStorage.getItem(ACTIVE_KEY) || '';
