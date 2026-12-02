// Parses `git blame --porcelain` and `git log` output for the diff view's
// Blame and History tabs.
import type { Commit } from '../types';

export interface BlameLine {
  sha: string;
  author: string;
  time: number;
  summary: string;
  text: string;
  /** First line of a run of lines from the same commit. */
  first: boolean;
}

const ZERO = /^0+$/;

export function parseBlame(out: string): BlameLine[] {
  const info = new Map<string, { author: string; time: number; summary: string }>();
  const lines: BlameLine[] = [];
  let sha = '';
  let cur: { author: string; time: number; summary: string } | null = null;
  for (const l of out.split('\n')) {
    if (l.startsWith('\t')) {
      const meta = info.get(sha) ?? { author: '', time: 0, summary: '' };
      const prev = lines[lines.length - 1];
      lines.push({ sha, ...meta, text: l.slice(1), first: !prev || prev.sha !== sha });
      continue;
    }
    const head = /^([0-9a-f]{40}) \d+ \d+/.exec(l);
    if (head) {
      sha = head[1];
      cur = info.get(sha) ?? null;
      if (!cur) {
        cur = { author: '', time: 0, summary: '' };
        info.set(sha, cur);
      }
      continue;
    }
    if (!cur) continue;
    if (l.startsWith('author ')) cur.author = ZERO.test(sha) ? 'You' : l.slice(7);
    else if (l.startsWith('author-time ')) cur.time = Number(l.slice(12)) * 1000;
    else if (l.startsWith('summary ')) cur.summary = ZERO.test(sha) ? 'Not committed yet' : l.slice(8);
  }
  return lines;
}

export const isUncommitted = (sha: string) => ZERO.test(sha);

export function parseHistory(out: string): Commit[] {
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [sha, author, email, time, subject] = l.split('\x1f');
      return { sha, author, email, date: Number(time) * 1000, subject: subject ?? '', parents: [] };
    });
}
