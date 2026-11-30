import type { FileChange } from '../types';

const MAX_PATCH = 400_000; // characters per file before we stop rendering

/** Split a full `git diff` output into per-file changes. */
export function parseGitDiff(raw: string): FileChange[] {
  const files: FileChange[] = [];
  if (!raw) return files;
  const chunks = raw.split(/^diff --git /m).slice(1);
  for (const chunk of chunks) {
    const nl = chunk.indexOf('\n');
    const header = chunk.slice(0, nl);
    const rest = chunk.slice(nl + 1);
    const hunkStart = rest.search(/^@@/m);
    const meta = hunkStart === -1 ? rest : rest.slice(0, hunkStart);
    const patch = hunkStart === -1 ? '' : rest.slice(hunkStart);

    // header: a/path b/path  (paths may contain spaces; prefer explicit meta lines)
    let oldPath: string | undefined;
    let newPath: string | undefined;
    const m = /^a\/(.*) b\/(.*)$/.exec(header);
    if (m) {
      oldPath = m[1];
      newPath = m[2];
    }
    const minus = /^--- (?:a\/(.*)|\/dev\/null)$/m.exec(meta);
    const plus = /^\+\+\+ (?:b\/(.*)|\/dev\/null)$/m.exec(meta);
    const renameFrom = /^rename from (.*)$/m.exec(meta);
    const renameTo = /^rename to (.*)$/m.exec(meta);
    const copyFrom = /^copy from (.*)$/m.exec(meta);
    const copyTo = /^copy to (.*)$/m.exec(meta);
    if (minus?.[1]) oldPath = minus[1];
    if (plus?.[1]) newPath = plus[1];
    if (renameFrom) oldPath = renameFrom[1];
    if (renameTo) newPath = renameTo[1];
    if (copyFrom) oldPath = copyFrom[1];
    if (copyTo) newPath = copyTo[1];

    let status: FileChange['status'] = 'modified';
    if (/^new file mode/m.test(meta)) status = 'added';
    else if (/^deleted file mode/m.test(meta)) status = 'deleted';
    else if (renameTo) status = 'renamed';
    else if (copyTo) status = 'copied';

    const path = (status === 'deleted' ? oldPath : newPath) ?? oldPath ?? header;
    const { additions, deletions } = countLines(patch);
    files.push({
      path,
      oldPath: status === 'renamed' || status === 'copied' ? oldPath : undefined,
      status,
      additions,
      deletions,
      binary: /^Binary files /m.test(meta) || /^GIT binary patch/m.test(meta),
      ...clip(patch),
    });
  }
  return files;
}

export function countLines(patch: string) {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions++;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
  }
  return { additions, deletions };
}

export function clip(patch: string | undefined): { patch?: string; truncated?: boolean } {
  if (!patch) return { patch };
  if (patch.length <= MAX_PATCH) return { patch };
  const cut = patch.lastIndexOf('\n', MAX_PATCH);
  return { patch: patch.slice(0, cut > 0 ? cut : MAX_PATCH), truncated: true };
}

export interface DiffLine {
  type: 'hunk' | 'add' | 'del' | 'ctx' | 'meta';
  text: string;
  oldNo?: number;
  newNo?: number;
}

export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let o = 0;
  let n = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) {
        o = Number(m[1]);
        n = Number(m[2]);
      }
      out.push({ type: 'hunk', text: line });
    } else if (line.startsWith('+')) {
      out.push({ type: 'add', text: line.slice(1), newNo: n++ });
    } else if (line.startsWith('-')) {
      out.push({ type: 'del', text: line.slice(1), oldNo: o++ });
    } else if (line.startsWith('\\')) {
      out.push({ type: 'meta', text: line });
    } else if (line.length || out.length) {
      out.push({ type: 'ctx', text: line.slice(1), oldNo: o++, newNo: n++ });
    }
  }
  // drop the trailing empty context line produced by the final newline
  while (out.length && out[out.length - 1].type === 'ctx' && out[out.length - 1].text === '') out.pop();
  return out;
}
