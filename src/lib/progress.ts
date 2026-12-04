// Live progress for long git commands (fetch, pull, push, clone). The
// request carries an `opId`; while it runs we poll `op/progress` for what
// git, Git LFS and hooks are doing (see src-tauri/src/progress.rs).
import { call } from '../providers/local';

export interface OpPhase {
  label: string;
  kind: 'net' | 'lfs' | 'hook' | 'local';
  /** Reported by the server ("remote: Counting objects"). */
  remote: boolean;
  percent: number | null;
  current: number | null;
  total: number | null;
  /** What git printed after the counts: "6.70 MiB | 3.00 MiB/s". */
  detail: string | null;
  /** LFS: the file being transferred and how far along it is. */
  file: string | null;
  filePercent: number | null;
  done: boolean;
  failed: boolean;
}

export interface OpSnapshot {
  phases: OpPhase[];
  log: string[];
  done: boolean;
  ok: boolean;
  cancellable: boolean;
  cancelled: boolean;
  elapsedMs: number;
}

export type OpKind = 'fetch' | 'pull' | 'push' | 'clone';

export interface OpState {
  id: string;
  kind: OpKind;
  /** "Pulling origin/main" while it runs. */
  title: string;
  snap: OpSnapshot | null;
  /** Set once the request returned. */
  result?: { ok: boolean; cancelled: boolean; message?: string };
}

export const newOpId = () => 'op' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export const CANCELLED = 'Cancelled';

export const isCancelled = (e: unknown) => ((e as Error)?.message ?? String(e)).trim() === CANCELLED;

/** Poll an op's progress until the returned function is called. */
export function watchOp(id: string, onSnap: (s: OpSnapshot) => void, every = 250): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    try {
      const s = await call<OpSnapshot | null>('op/progress', { id });
      if (!stopped && s) onSnap(s);
    } catch {
      /* a missed poll is fine */
    }
    if (!stopped) timer = setTimeout(tick, every);
  };
  timer = setTimeout(tick, 120);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

export async function readOp(id: string): Promise<OpSnapshot | null> {
  try {
    return await call<OpSnapshot | null>('op/progress', { id });
  } catch {
    return null;
  }
}

/** Stop the op's git process. False when it's past the point where that's safe. */
export async function cancelOp(id: string): Promise<boolean> {
  try {
    return (await call<{ ok: boolean }>('op/cancel', { id })).ok;
  } catch {
    return false;
  }
}

/**
 * The phase being worked on now: the last one not finished. A hook that's
 * running a transfer (git-lfs's pre-push uploads) shows the transfer.
 */
export function activePhase(s: OpSnapshot | null): OpPhase | null {
  if (!s) return null;
  const open = s.phases.filter((p) => !p.done);
  return [...open].reverse().find((p) => p.kind !== 'hook') ?? open[open.length - 1] ?? null;
}

/** Hooks and the connection step have no percent: show a moving bar. */
export const indeterminate = (p: OpPhase | null) => !p || p.percent == null;

/** "237/650 · 6.70 MiB · 3.00 MiB/s" */
export function phaseNumbers(p: OpPhase, short = false): string {
  const parts: string[] = [];
  if (p.kind === 'lfs') {
    if (p.total != null) parts.push(`${p.current ?? 0}/${p.total} file${p.total === 1 ? '' : 's'}`);
  } else if (p.current != null) parts.push(p.total != null ? `${p.current}/${p.total}` : `${p.current}`);
  if (p.detail) parts.push(...p.detail.split('|').map((x) => x.trim()).filter(Boolean).slice(0, short ? 1 : 2));
  return parts.join(' · ');
}

/** Short pill label: "Receiving", "LFS", "post-merge hook". */
export function shortLabel(p: OpPhase): string {
  if (p.kind === 'hook') return p.label.replace(/^Running /, '');
  if (p.kind === 'lfs') return p.label.replace(/ objects$/, '');
  return p.label;
}

export function startingText(kind: OpKind): string {
  return kind === 'clone' ? 'Connecting…' : kind === 'push' ? 'Preparing…' : 'Connecting…';
}

export const fmtSecs = (ms: number) => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);
