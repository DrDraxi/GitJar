// Bridge to the desktop app (Tauri). `desktop` is null in a normal browser.
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open } from '@tauri-apps/plugin-dialog';
import { openUrl } from '@tauri-apps/plugin-opener';

const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export const isMac = /Mac/.test(navigator.userAgent);

export const desktop = inTauri
  ? {
      api: async <T>(route: string, args: Record<string, unknown>): Promise<T> => {
        try {
          return await invoke<T>('api', { route, args });
        } catch (e) {
          throw new Error(typeof e === 'string' ? e : (e as Error)?.message ?? String(e));
        }
      },
      pickFolder: async (title = 'Choose a folder', defaultPath?: string): Promise<string | null> => {
        const r = await open({ directory: true, title, defaultPath });
        return typeof r === 'string' ? r : null;
      },
      /** `gjar` was run while this window is open. Returns an unsubscribe. */
      onOpenRoute: (cb: (route: string) => void) => {
        const un = listen<string>('open-route', (e) => cb(e.payload));
        return () => void un.then((f) => f());
      },
      /** The route this window was opened with (`gjar` / file association). */
      initialRoute: (window as unknown as { __GJ_ROUTE__?: string }).__GJ_ROUTE__,
      win: getCurrentWindow(),
    }
  : null;

// Links to GitHub/GitLab open in the system browser, not inside the app.
if (inTauri) {
  document.addEventListener(
    'click',
    (e) => {
      const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (a && /^https?:/i.test(a.href) && !a.href.startsWith(location.origin)) {
        e.preventDefault();
        openUrl(a.href);
      }
    },
    true,
  );
}
