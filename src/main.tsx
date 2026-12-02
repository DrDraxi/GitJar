import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { completeWebSignIn } from './lib/githubAuth';
import './styles.css';

// Coming back from github.com after signing in? Finish that before routing.
await completeWebSignIn();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
