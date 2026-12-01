// "Sign in with GitHub" through the GitJar GitHub App. In the desktop app (and
// `gitjar --serve`) the Rust side runs GitHub's device flow and keeps the tokens
// in the OS credential store; the UI only asks it for the current access token.
import { call, localAvailable } from '../providers/local';

export interface GithubAuthStatus {
  /** False when this build has no GitHub App client ID. */
  configured: boolean;
  signedIn: boolean;
  login?: string;
  avatarUrl?: string;
  /** Where to install the app so private repos show up. */
  installUrl?: string | null;
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
}

export type PollResult =
  | ({ status: 'done' } & GithubAuthStatus)
  | { status: 'pending' }
  | { status: 'slow_down'; interval?: number }
  | { status: 'expired' }
  | { status: 'denied' };

const OFF: GithubAuthStatus = { configured: false, signedIn: false };

const listeners = new Set<() => void>();
/** Re-run whenever someone signs in or out (e.g. to re-resolve tokens). */
export function onAuthChange(cb: () => void) {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}
const changed = () => listeners.forEach((cb) => cb());

export const githubAuth = {
  async status(): Promise<GithubAuthStatus> {
    if (!(await localAvailable())) return OFF;
    try {
      return await call<GithubAuthStatus>('github-auth/status');
    } catch {
      return OFF;
    }
  },

  /** The signed-in user's access token, or '' (refreshed by the backend when needed). */
  async token(): Promise<string> {
    if (!(await localAvailable())) return '';
    try {
      return (await call<{ token: string | null }>('github-auth/token')).token || '';
    } catch {
      return '';
    }
  },

  start: () => call<DeviceCode>('github-auth/start'),

  async poll(deviceCode: string): Promise<PollResult> {
    const r = await call<PollResult>('github-auth/poll', { deviceCode });
    if (r.status === 'done') changed();
    return r;
  },

  async signOut(): Promise<GithubAuthStatus> {
    const r = await call<GithubAuthStatus>('github-auth/sign-out');
    changed();
    return r;
  },
};
