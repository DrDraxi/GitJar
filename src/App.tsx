import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Provider, RepoData } from './types';
import { Home } from './components/Home';
import { RepoView } from './components/RepoView';
import { localProvider } from './providers/local';
import { githubProvider } from './providers/github';
import { gitlabProvider } from './providers/gitlab';
import { addRecent } from './lib/store';

function useHash() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash;
}

function providerFor(hash: string): Provider | null {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const [kind, ...rest] = parts;
  try {
    if (kind === 'local' && rest.length) return localProvider(decodeURIComponent(rest.join('/')));
    if (kind === 'github' && rest.length === 2) return githubProvider(rest[0], rest[1]);
    if (kind === 'gitlab' && rest.length >= 3) return gitlabProvider(rest[0], rest.slice(1).join('/'));
  } catch {
    return null;
  }
  return null;
}

export function App() {
  const hash = useHash();
  // A new provider (and so a fresh load) only when the route changes.
  const provider = useMemo(() => providerFor(hash), [hash]);

  useEffect(() => {
    document.title = provider ? `${provider.key.split(/[\\/]/).pop()} · git-jares` : 'git-jares';
  }, [provider]);

  const onLoaded = useCallback(
    (d: RepoData) => {
      const sub = d.repo.kind === 'local' ? d.repo.fullName : d.repo.kind === 'github' ? 'GitHub' : new URL(d.repo.webUrl || 'https://gitlab.com').host;
      addRecent({ kind: d.repo.kind, route: location.hash, label: d.repo.kind === 'local' ? d.repo.name : d.repo.fullName, sub });
    },
    [],
  );

  if (!provider) return <Home />;
  return <RepoView key={hash} provider={provider} onHome={() => (location.hash = '#/')} onLoaded={onLoaded} />;
}
