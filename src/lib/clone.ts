// Clone a GitHub / GitLab / Gitea repo onto this computer (desktop app only).
import type { CloneSource } from '../types';
import { call } from '../providers/local';
import { desktop } from './desktop';
import { isCancelled } from './progress';

const LAST_PARENT = 'gj.clone.parent';
const PROTOCOL = 'gj.clone.protocol';

/**
 * https: signed in with the repo's connection (and later fetch / pull / push
 * use that connection too). ssh: the computer's SSH keys, no token involved.
 */
export type CloneProtocol = 'https' | 'ssh';

export function getCloneProtocol(): CloneProtocol {
  try {
    return localStorage.getItem(PROTOCOL) === 'ssh' ? 'ssh' : 'https';
  } catch {
    return 'https';
  }
}

export function setCloneProtocol(p: CloneProtocol) {
  try {
    localStorage.setItem(PROTOCOL, p);
  } catch {
    /* ignore */
  }
}

/** An Authorization header value git can send for a token. */
export const basicAuth = (user: string, pass: string) => 'Basic ' + btoa(`${user}:${pass}`);

/** True where cloning is offered: the desktop app, which can pick a folder. */
export const canClone = !!desktop;

/**
 * Asks where to put it, clones into `<folder>/<name>` with the connection's
 * sign-in or token, and returns the new repo's path (null if cancelled). An
 * earlier clone of the same repo in that spot is reused.
 */
export async function cloneRepo(
  src: CloneSource,
  protocol: CloneProtocol = getCloneProtocol(),
  /** Runs the clone once a folder is picked, e.g. with live progress (see lib/progress.ts). */
  wrap: <T>(run: (opId?: string) => Promise<T>) => Promise<T> = (run) => run(),
): Promise<{ path: string; existed: boolean } | null> {
  const ssh = protocol === 'ssh' && !!src.sshUrl;
  if (!desktop) throw new Error('Cloning needs the desktop app.');
  let last: string | undefined;
  try {
    last = localStorage.getItem(LAST_PARENT) || undefined;
  } catch {
    /* ignore */
  }
  const parent = await desktop.pickFolder(`Clone ${src.name} into…`, last);
  if (!parent) return null;
  try {
    localStorage.setItem(LAST_PARENT, parent);
  } catch {
    /* ignore */
  }
  try {
    return await wrap((opId) => call<{ path: string; existed: boolean }>('clone', ssh
      ? { url: src.sshUrl, parent, name: src.name, auth: '', opId }
      : { url: src.url, parent, name: src.name, auth: src.auth, opId }));
  } catch (e: any) {
    const msg: string = e.message || String(e);
    if (isCancelled(e)) throw e;
    if (ssh) {
      if (/Host key verification failed/i.test(msg)) {
        throw new Error(`${msg}\n\nThis computer hasn't trusted the server's SSH key yet. Run \`ssh -T ${src.sshUrl!.split(':')[0]}\` once in a terminal and accept it, then clone again.`);
      }
      if (/Permission denied \(publickey|Could not read from remote repository/i.test(msg)) {
        throw new Error(`${msg}\n\nThe server didn't accept this computer's SSH key. Add your public key to your account on the server, or clone over HTTPS instead.`);
      }
      throw new Error(msg);
    }
    if (/could not read Username|Authentication failed|terminal prompts disabled|Repository not found|403/i.test(msg)) {
      throw new Error(
        src.auth
          ? `The server didn't accept this connection's sign-in for cloning ${src.name}. Check it on the start screen.`
          : `${src.name} needs a sign-in to clone. Add an account for it on the start screen.`,
      );
    }
    if (/Could not run git/i.test(msg)) throw new Error('Cloning needs git installed on this computer.');
    throw new Error(msg);
  }
}
