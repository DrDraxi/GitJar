// Clone a GitHub / GitLab / Gitea repo onto this computer (desktop app only).
import type { CloneSource } from '../types';
import { call } from '../providers/local';
import { desktop } from './desktop';

const LAST_PARENT = 'gj.clone.parent';

/** An Authorization header value git can send for a token. */
export const basicAuth = (user: string, pass: string) => 'Basic ' + btoa(`${user}:${pass}`);

/** True where cloning is offered: the desktop app, which can pick a folder. */
export const canClone = !!desktop;

/**
 * Asks where to put it, clones into `<folder>/<name>` with the connection's
 * sign-in or token, and returns the new repo's path (null if cancelled). An
 * earlier clone of the same repo in that spot is reused.
 */
export async function cloneRepo(src: CloneSource): Promise<{ path: string; existed: boolean } | null> {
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
    return await call<{ path: string; existed: boolean }>('clone', { url: src.url, parent, name: src.name, auth: src.auth });
  } catch (e: any) {
    const msg: string = e.message || String(e);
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
