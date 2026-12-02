// Build a patch from some of a file's changed lines, for staging, unstaging
// or discarding just those lines (the way git-gui and lazygit do it).
import type { FileChange } from '../types';
import type { DiffLine } from './diff';

export type PatchMode = 'stage' | 'unstage' | 'discard';

/** Indices of the add/del lines in the hunk that starts at `hunkIndex`. */
export function hunkLines(lines: DiffLine[], hunkIndex: number): number[] {
  const out: number[] = [];
  for (let i = hunkIndex + 1; i < lines.length && lines[i].type !== 'hunk'; i++) {
    if (lines[i].type === 'add' || lines[i].type === 'del') out.push(i);
  }
  return out;
}

/** Whether lines of this file can be picked one by one. */
export function canPickLines(f: FileChange): boolean {
  return !!f.patch && !!f.header && !f.binary && !f.submodule && !f.truncated && f.status !== 'renamed' && f.status !== 'copied';
}

/**
 * A patch that applies only the selected lines.
 *  - stage:    apply to the index (forward). Unpicked "-" lines stay as context, unpicked "+" lines are dropped.
 *  - unstage / discard: applied in reverse to the index / working folder. Unpicked "+" lines stay as context, unpicked "-" lines are dropped.
 * Returns null when nothing selected is a change.
 */
export function buildPatch(file: FileChange, lines: DiffLine[], selected: Set<number>, mode: PatchMode): string | null {
  if (!file.header) return null;
  const reverse = mode !== 'stage';
  const changes = lines.reduce((n, l) => n + (l.type === 'add' || l.type === 'del' ? 1 : 0), 0);
  const picked = [...selected].filter((i) => lines[i]?.type === 'add' || lines[i]?.type === 'del').length;
  if (!picked) return null;
  const whole = picked === changes;

  const hunks: string[] = [];
  let delta = 0; // how much earlier hunks shifted line numbers
  for (let h = 0; h < lines.length; h++) {
    if (lines[h].type !== 'hunk') continue;
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(lines[h].text);
    if (!m) continue;
    const oldStart = Number(m[1]);
    const body: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    let any = false;
    let lastKept = false;
    for (let i = h + 1; i < lines.length && lines[i].type !== 'hunk'; i++) {
      const l = lines[i];
      const sel = selected.has(i);
      let out: string | null = null;
      if (l.type === 'ctx') out = ' ' + l.text;
      else if (l.type === 'add') out = sel ? '+' + l.text : reverse ? ' ' + l.text : null;
      else if (l.type === 'del') out = sel ? '-' + l.text : reverse ? null : ' ' + l.text;
      else if (l.type === 'meta') {
        // "\ No newline at end of file" belongs to the line before it.
        if (lastKept) body.push(l.text);
        continue;
      }
      if (out === null) {
        lastKept = false;
        continue;
      }
      if ((l.type === 'add' || l.type === 'del') && sel) any = true;
      const c = out[0];
      if (c === ' ' || c === '-') oldCount++;
      if (c === ' ' || c === '+') newCount++;
      body.push(out);
      lastKept = true;
    }
    if (!any) continue;
    // In a "new file" hunk (-0,0) the old side starts at 0; keep it that way.
    const start = oldCount === 0 ? Math.max(0, oldStart) : Math.max(1, oldStart);
    const newStart = newCount === 0 ? Math.max(0, start + delta - 1) : Math.max(1, start + delta);
    hunks.push(`@@ -${start},${oldCount} +${newStart},${newCount} @@${m[3]}\n` + body.join('\n') + '\n');
    delta += newCount - oldCount;
  }
  if (!hunks.length) return null;
  return headerFor(file, whole, reverse) + hunks.join('');
}

/**
 * The file header. git won't half-delete a file, so a partial change to a
 * created / deleted file becomes a plain modification, unless the result
 * is a creation (staging some lines of a new file, or restoring some lines
 * of a deleted one): a file can be created with just the picked lines.
 */
function headerFor(file: FileChange, whole: boolean, reverse: boolean): string {
  let h = file.header!.replace(/\n?$/, '\n');
  const isNew = /^new file mode /m.test(h);
  const isDel = /^deleted file mode /m.test(h);
  if (whole || (!isNew && !isDel)) return h;
  if ((isNew && !reverse) || (isDel && reverse)) return h;
  const p = file.path;
  h = h
    .split('\n')
    .filter((l) => !/^(new file mode|deleted file mode|index) /.test(l))
    .map((l) => (l === '--- /dev/null' ? `--- a/${p}` : l === '+++ /dev/null' ? `+++ b/${p}` : l))
    .join('\n');
  return h;
}
