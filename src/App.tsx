import { useCallback, useEffect, useRef, useState } from 'react';
import type { Provider, RepoData } from './types';
import { Home } from './components/Home';
import { RepoView } from './components/RepoView';
import { TabBar } from './components/TabBar';
import { localProvider } from './providers/local';
import { githubProvider } from './providers/github';
import { gitlabProvider } from './providers/gitlab';
import { giteaProvider } from './providers/gitea';
import { addRecent } from './lib/store';
import { lastActiveTab, loadTabs, saveTabs, tabFor, type TabInfo } from './lib/tabs';
import { desktop } from './lib/desktop';

const HOME = '#/';

function providerFor(route: string): Provider | null {
  const [kind, ...rest] = route.replace(/^#\/?/, '').split('/').filter(Boolean);
  try {
    if (kind === 'local' && rest.length) return localProvider(decodeURIComponent(rest.join('/')));
    if (kind === 'github' && rest.length === 2) return githubProvider(rest[0], rest[1]);
    if (kind === 'gitlab' && rest.length >= 3) return gitlabProvider(rest[0], rest.slice(1).join('/'));
    if (kind === 'gitea' && rest.length === 3) return giteaProvider(rest[0], rest[1], rest[2]);
  } catch {
    return null;
  }
  return null;
}

const go = (route: string) => {
  if (location.hash !== route) location.hash = route;
};

/** On launch: the route we were opened with, else the tab that was active last time. */
function initialRoute(tabs: TabInfo[]): string {
  // Desktop window opened by `gjar <repo>`.
  const asked = desktop?.initialRoute;
  if (asked && asked !== HOME && !sessionStorage.getItem('gj.routed')) {
    sessionStorage.setItem('gj.routed', '1'); // not again on reload
    history.replaceState(null, '', asked);
    return asked;
  }
  if (location.hash && location.hash !== '#' && location.hash !== HOME) return location.hash;
  const last = lastActiveTab();
  if (!location.hash && tabs.some((t) => t.route === last)) {
    history.replaceState(null, '', last);
    return last;
  }
  return HOME;
}

export function App() {
  const [tabs, setTabs] = useState<TabInfo[]>(loadTabs);
  const [active, setActive] = useState(() => initialRoute(tabs));
  // Tabs are mounted the first time they're shown and then kept alive, so
  // switching back is instant and keeps selection and scroll position.
  const [mounted, setMounted] = useState<Set<string>>(() => new Set([active]));
  const providers = useRef(new Map<string, Provider>());

  // Any repo route that's shown becomes a tab (next to the current one).
  const show = useCallback((route: string) => {
    setActive(route);
    const info = tabFor(route);
    if (!info) return;
    setMounted((m) => (m.has(route) ? m : new Set(m).add(route)));
    setTabs((ts) => (ts.some((t) => t.route === route) ? ts : [...ts, info]));
  }, []);

  useEffect(() => {
    show(active);
    const on = () => show(location.hash || HOME);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // `gjar` in another terminal while the app is open: open it as a tab here.
  useEffect(() => desktop?.onOpenRoute((route) => go(route)), []);

  useEffect(() => saveTabs(tabs, active), [tabs, active]);

  useEffect(() => {
    const t = tabs.find((x) => x.route === active);
    document.title = t ? `${t.label} · GitJar` : 'GitJar';
    desktop?.win.setTitle(document.title).catch(() => {}); // taskbar / Alt+Tab name
  }, [tabs, active]);

  const close = useCallback(
    (route: string) => {
      const i = tabs.findIndex((t) => t.route === route);
      if (i === -1) return;
      const next = tabs.filter((t) => t.route !== route);
      setTabs(next);
      if (route === active) go(next[i]?.route ?? next[i - 1]?.route ?? HOME);
      setMounted((m) => {
        const n = new Set(m);
        n.delete(route);
        return n;
      });
      providers.current.delete(route);
    },
    [tabs, active],
  );

  const move = useCallback((from: number, to: number) => {
    setTabs((ts) => {
      const next = [...ts];
      const [t] = next.splice(from, 1);
      next.splice(to, 0, t);
      return next;
    });
  }, []);

  // Keyboard: Ctrl+W close, Ctrl+T start screen, Ctrl+Tab / Ctrl+Shift+Tab
  // cycle, Ctrl+1..9 jump. (Browsers keep some of these for themselves;
  // they all work in the desktop app.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      const idx = tabs.findIndex((t) => t.route === active);
      if (k === 'w' && idx !== -1) {
        e.preventDefault();
        close(active);
      } else if (k === 't') {
        e.preventDefault();
        go(HOME);
      } else if (e.key === 'Tab' && tabs.length) {
        e.preventDefault();
        const n = tabs.length;
        const next = idx === -1 ? (e.shiftKey ? n - 1 : 0) : (idx + (e.shiftKey ? -1 : 1) + n) % n;
        go(tabs[next].route);
      } else if (/^[1-9]$/.test(e.key) && !e.shiftKey && !e.altKey) {
        const t = e.key === '9' ? tabs[tabs.length - 1] : tabs[Number(e.key) - 1];
        if (t) {
          e.preventDefault();
          go(t.route);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tabs, active, close]);

  const onLoaded = useCallback((route: string, d: RepoData) => {
    const sub = d.repo.kind === 'local' ? d.repo.fullName : d.repo.kind === 'github' ? 'GitHub' : route.replace(/^#\/?/, '').split('/')[1];
    addRecent({ kind: d.repo.kind, route, label: d.repo.kind === 'local' ? d.repo.name : d.repo.fullName, sub });
  }, []);

  const providerOf = (route: string) => {
    let p = providers.current.get(route);
    if (!p) {
      p = providerFor(route) ?? undefined;
      if (p) providers.current.set(route, p);
    }
    return p;
  };

  const activeIsTab = tabs.some((t) => t.route === active);

  return (
    <div className="app">
      <TabBar tabs={tabs} active={active} onSelect={go} onClose={close} onHome={() => go(HOME)} onMove={move} />
      <div className="app-body">
        {!activeIsTab && <Home />}
        {tabs
          .filter((t) => mounted.has(t.route))
          .map((t) => {
            const provider = providerOf(t.route);
            if (!provider) return null;
            return (
              <div key={t.route} className="tab-page" hidden={t.route !== active}>
                <RepoView provider={provider} active={t.route === active} onLoaded={(d) => onLoaded(t.route, d)} />
              </div>
            );
          })}
      </div>
    </div>
  );
}
