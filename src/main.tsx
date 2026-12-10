import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initConnections } from './lib/connections';
import './styles.css';
import { applyPrefs } from './lib/prefs';
import { installAutoTips } from './lib/autoTips';

applyPrefs();
installAutoTips();

// Turn what older versions saved into connections, and finish a sign-in that
// just came back from github.com, before anything asks for a token.
await initConnections();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
