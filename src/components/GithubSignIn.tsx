import { useEffect, useRef, useState } from 'react';
import { authMode, githubAuth, type DeviceCode, type GithubAuthStatus } from '../lib/githubAuth';
import { IconHub } from './icons';

/**
 * "Sign in with GitHub": adds a GitHub account. Renders nothing when this build
 * has no GitHub App configured (or there's no backend to run the flow).
 * `another`: there's already an account, so say how to pick a different one.
 */
export function GithubSignIn({ onSignedIn, another, label }: {
  onSignedIn: (s: GithubAuthStatus) => void; another?: boolean; label?: string;
}) {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [code, setCode] = useState<DeviceCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState(false);
  const [mode, setMode] = useState<'device' | 'redirect' | null>(null);
  const done = useRef(onSignedIn);
  done.current = onSignedIn;

  useEffect(() => {
    authMode().then(setMode);
    githubAuth.status().then((s) => setConfigured(s.configured));
    setErr(githubAuth.takeWebError());
  }, []);

  // While a code is showing, ask GitHub every `interval` seconds whether it was approved.
  useEffect(() => {
    if (!code) return;
    let live = true;
    let interval = code.interval;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + code.expiresIn * 1000;
    const tick = async () => {
      if (!live) return;
      if (Date.now() > deadline) {
        setCode(null);
        setErr('The code expired. Try again.');
        return;
      }
      try {
        const r = await githubAuth.poll(code.deviceCode);
        if (!live) return;
        if (r.status === 'done') {
          setCode(null);
          done.current({ configured: true, signedIn: true, login: r.login, avatarUrl: r.avatarUrl, installUrl: r.installUrl });
          return;
        }
        if (r.status === 'expired') {
          setCode(null);
          setErr('The code expired. Try again.');
          return;
        }
        if (r.status === 'denied') {
          setCode(null);
          setErr('Sign-in was cancelled on GitHub.');
          return;
        }
        if (r.status === 'slow_down') interval = r.interval ?? interval + 5;
      } catch (e) {
        // A network hiccup: keep waiting, but say why nothing happens.
        if (live) setErr((e as Error).message);
      }
      timer = setTimeout(tick, interval * 1000);
    };
    timer = setTimeout(tick, interval * 1000);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [code]);

  if (!configured) return null;

  async function start() {
    setErr('');
    setBusy(true);
    try {
      if (mode === 'redirect') return await githubAuth.startRedirect(!!another); // leaves the page
      const c = await githubAuth.start();
      setCode(c);
      copyAndOpen(c);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function copyAndOpen(c: DeviceCode) {
    navigator.clipboard?.writeText(c.userCode).then(() => setCopied(true), () => setCopied(false));
    // In the desktop app, links are opened in the system browser (see lib/desktop.ts).
    const a = document.createElement('a');
    a.href = c.verificationUri;
    a.target = '_blank';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  if (code) {
    return (
      <div className="signin device">
        <p className="small">Enter this code on GitHub:</p>
        <div className="device-code" title="Copied to the clipboard">{code.userCode}</div>
        <div className="row-gap">
          <button className="btn small primary" onClick={() => copyAndOpen(code)}>{copied ? 'Open GitHub again' : 'Copy code & open GitHub'}</button>
          <button className="btn small" onClick={() => { setCode(null); setErr(''); }}>Cancel</button>
        </div>
        <p className="muted small">
          {copied ? 'The code is on your clipboard. ' : ''}Waiting for you to approve it at {code.verificationUri.replace(/^https?:\/\//, '')}…
          {another && <> Make sure the browser is signed in to the GitHub account you want to add.</>}
        </p>
        {err && <p className="field-err">{err}</p>}
      </div>
    );
  }

  return (
    <div className="signin">
      <button className="btn primary wide github-signin" disabled={busy} onClick={start}>
        <IconHub size={15} /> {busy ? 'Contacting GitHub…' : label || 'Sign in with GitHub'}
      </button>
      {another && mode === 'device' && (
        <p className="muted small">GitHub adds whichever account your browser is signed in to. To add another one, switch accounts on github.com first.</p>
      )}
      {err && <p className="field-err">{err}</p>}
    </div>
  );
}
