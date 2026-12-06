// Conflict markers in a file, split into plain text and conflicts that can
// each be settled (ours, theirs, both, base or typed by hand).

export type Take = 'ours' | 'theirs' | 'base';

export interface TextSeg {
  kind: 'text';
  lines: string[];
}

export interface ConflictSeg {
  kind: 'conflict';
  ours: string[];
  /** Only when the markers carry the base section (diff3 / zdiff3 style). */
  base: string[] | null;
  theirs: string[];
  oursLabel: string;
  theirsLabel: string;
  /** What goes into the result, in this order. Empty: not settled yet. */
  take: Take[];
  /** Typed by hand; wins over `take`. */
  custom?: string;
}

export type Seg = TextSeg | ConflictSeg;

const marker = (line: string, ch: string) => line.startsWith(ch.repeat(7)) && (line.length === 7 || line[7] === ' ' || line[7] === '\r');
const label = (line: string) => line.slice(8).replace(/\r$/, '').trim();

/** Lines without their "\n" (a "\r" of CRLF files stays on the line). */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function parseConflicts(text: string): Seg[] {
  const out: Seg[] = [];
  let plain: string[] = [];
  const lines = splitLines(text);
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!marker(l, '<')) {
      plain.push(l);
      i++;
      continue;
    }
    // Find the whole block; a stray "<<<<<<<" without the rest is plain text.
    let j = i + 1;
    const ours: string[] = [];
    let base: string[] | null = null;
    const theirs: string[] = [];
    let part: 'ours' | 'base' | 'theirs' = 'ours';
    let end = -1;
    let theirsLabel = '';
    for (; j < lines.length; j++) {
      const m = lines[j];
      if (part === 'ours' && marker(m, '|')) { part = 'base'; base = []; continue; }
      if (part !== 'theirs' && marker(m, '=')) { part = 'theirs'; continue; }
      if (part === 'theirs' && marker(m, '>')) { end = j; theirsLabel = label(m); break; }
      if (marker(m, '<')) break;
      (part === 'ours' ? ours : part === 'base' ? base! : theirs).push(m);
    }
    if (end < 0) {
      plain.push(l);
      i++;
      continue;
    }
    if (plain.length) out.push({ kind: 'text', lines: plain });
    plain = [];
    out.push({ kind: 'conflict', ours, base, theirs, oursLabel: label(l), theirsLabel, take: [] });
    i = end + 1;
  }
  if (plain.length) out.push({ kind: 'text', lines: plain });
  return out;
}

export const isSettled = (c: ConflictSeg) => c.custom !== undefined || c.take.length > 0;

/** What a settled conflict puts in the file. */
export function chosenLines(c: ConflictSeg): string[] {
  if (c.custom !== undefined) return splitLines(c.custom.endsWith('\n') || !c.custom ? c.custom : c.custom + '\n');
  return c.take.flatMap((t) => (t === 'base' ? c.base ?? [] : c[t]));
}

/** The file text: settled conflicts resolved, the rest keep their markers. */
export function joinSegs(segs: Seg[], eol = '\n', finalNewline = true): string {
  const lines: string[] = [];
  for (const s of segs) {
    if (s.kind === 'text') lines.push(...s.lines);
    else if (isSettled(s)) lines.push(...chosenLines(s));
    else {
      const cr = eol === '\r\n' ? '\r' : '';
      lines.push(`<<<<<<< ${s.oursLabel}`.trimEnd() + cr, ...s.ours);
      if (s.base) lines.push('|||||||' + cr, ...s.base);
      lines.push('=======' + cr, ...s.theirs, `>>>>>>> ${s.theirsLabel}`.trimEnd() + cr);
    }
  }
  return lines.length ? lines.join('\n') + (finalNewline ? '\n' : '') : '';
}

export const hasMarkers = (text: string) => parseConflicts(text).some((s) => s.kind === 'conflict');

/**
 * Which lines of `other` are not in `base` (changed or added), by longest
 * common subsequence. Very large differences are all marked changed.
 */
export function changedLines(base: string[], other: string[]): Set<number> {
  const changed = new Set<number>();
  let start = 0;
  while (start < base.length && start < other.length && base[start] === other[start]) start++;
  let eb = base.length;
  let eo = other.length;
  while (eb > start && eo > start && base[eb - 1] === other[eo - 1]) {
    eb--;
    eo--;
  }
  const n = eb - start;
  const m = eo - start;
  if (m === 0) return changed;
  if (n === 0 || n * m > 4_000_000) {
    for (let k = start; k < eo; k++) changed.add(k);
    return changed;
  }
  // LCS lengths, row by row (Uint32 rows keep memory at n*m*4 bytes max ~16 MB).
  const dp: Uint32Array[] = [];
  for (let a = 0; a <= n; a++) dp.push(new Uint32Array(m + 1));
  for (let a = n - 1; a >= 0; a--) {
    for (let b = m - 1; b >= 0; b--) {
      dp[a][b] = base[start + a] === other[start + b] ? dp[a + 1][b + 1] + 1 : Math.max(dp[a + 1][b], dp[a][b + 1]);
    }
  }
  let a = 0;
  let b = 0;
  while (b < m) {
    if (a < n && base[start + a] === other[start + b]) {
      a++;
      b++;
    } else if (a < n && dp[a + 1][b] >= dp[a][b + 1]) {
      a++;
    } else {
      changed.add(start + b);
      b++;
    }
  }
  return changed;
}

/** "Co-authored-by:" trailers appended to a commit message body. */
export function withCoAuthors(message: string, people: { name: string; email: string }[]): string {
  if (!people.length || !message.trim()) return message;
  const have = new Set([...message.matchAll(/^Co-authored-by:.*<([^>]+)>\s*$/gim)].map((m) => m[1].toLowerCase()));
  const add = people.filter((p) => !have.has(p.email.toLowerCase())).map((p) => `Co-authored-by: ${p.name} <${p.email}>`);
  if (!add.length) return message;
  // Trailers go in the last paragraph; keep existing trailers together.
  const lastPara = message.split(/\n\s*\n/).pop() ?? '';
  const endsWithTrailers = message.includes('\n') && /^[A-Za-z-]+: .+$/m.test(lastPara) && lastPara.split('\n').every((l) => /^[A-Za-z-]+: .+$/.test(l));
  return message.trimEnd() + (endsWithTrailers ? '\n' : '\n\n') + add.join('\n');
}
