// Thin wrapper around the git CLI. Every call goes through execFile with an
// argument array (never a shell), so user input can't be used for injection.
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';

const US = '\x1f'; // unit separator between fields
const MAX_BUFFER = 256 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{4,64}$/i;

export class GitError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function run(cwd, args, { allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', '-c', 'color.ui=false', ...args],
      {
        cwd,
        maxBuffer: MAX_BUFFER,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout, stderr) => {
        if (err && !allowFail) {
          const msg = (stderr || err.message || 'git failed').trim();
          reject(new GitError(msg));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

export function assertSha(sha) {
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw new GitError('Invalid commit id');
  return sha;
}

function assertRefName(name) {
  // Reject anything git itself wouldn't accept as a ref and anything that
  // could be mistaken for an option.
  if (typeof name !== 'string' || !name || name.startsWith('-') || /[\s~^:?*[\\]|\.\.|@\{/.test(name)) {
    throw new GitError('Invalid branch name');
  }
  return name;
}

/** Resolve a user-supplied folder to the root of the git repo it is in. */
export async function resolveRepo(input) {
  if (typeof input !== 'string' || !input.trim()) throw new GitError('Missing repository path');
  const p = path.resolve(input.trim());
  let s;
  try {
    s = await stat(p);
  } catch {
    throw new GitError(`Folder not found: ${p}`, 404);
  }
  if (!s.isDirectory()) throw new GitError(`Not a folder: ${p}`);
  const top = (await run(p, ['rev-parse', '--show-toplevel']).catch(() => {
    throw new GitError(`Not a git repository: ${p}`);
  })).trim();
  return path.resolve(top);
}

function parseTrack(track) {
  // "ahead 2, behind 1" | "gone" | ""
  const ahead = /ahead (\d+)/.exec(track);
  const behind = /behind (\d+)/.exec(track);
  return {
    ahead: ahead ? Number(ahead[1]) : 0,
    behind: behind ? Number(behind[1]) : 0,
    gone: track.includes('gone'),
  };
}

export async function getRepo(root) {
  const fmt = ['%(refname)', '%(objectname)', '%(*objectname)', '%(upstream:short)', '%(upstream:track,nobracket)', '%(committerdate:unix)'].join('%1f');
  const [refsOut, headRef, headSha, remotesOut, statusOut] = await Promise.all([
    run(root, ['for-each-ref', `--format=${fmt}`, 'refs/heads', 'refs/remotes', 'refs/tags']),
    run(root, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true }),
    run(root, ['rev-parse', '-q', '--verify', 'HEAD'], { allowFail: true }),
    run(root, ['remote', '-v'], { allowFail: true }),
    run(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { allowFail: true }),
  ]);

  const head = { branch: headRef.trim() || null, sha: headSha.trim() || null };
  const refs = [];
  for (const line of refsOut.split('\n')) {
    if (!line) continue;
    const [refname, obj, peeled, upstream, track, date] = line.split(US);
    const sha = peeled || obj;
    if (refname.startsWith('refs/heads/')) {
      const name = refname.slice('refs/heads/'.length);
      refs.push({
        kind: 'local',
        name,
        sha,
        upstream: upstream || undefined,
        ...parseTrack(track || ''),
        isHead: head.branch === name,
        date: Number(date) * 1000 || undefined,
      });
    } else if (refname.startsWith('refs/remotes/')) {
      const name = refname.slice('refs/remotes/'.length);
      if (name.endsWith('/HEAD')) continue;
      refs.push({ kind: 'remote', name, sha, date: Number(date) * 1000 || undefined });
    } else if (refname.startsWith('refs/tags/')) {
      refs.push({ kind: 'tag', name: refname.slice('refs/tags/'.length), sha });
    }
  }

  const remotes = [];
  for (const line of remotesOut.split('\n')) {
    const m = /^(\S+)\s+(\S+)\s+\(fetch\)/.exec(line);
    if (m) remotes.push({ name: m[1], url: m[2] });
  }

  const changes = statusOut.split('\0').filter(Boolean).length;

  return { root, name: path.basename(root), head, refs, remotes, changes };
}

export async function getLog(root, limit = 1500) {
  const n = Math.max(1, Math.min(Number(limit) || 1500, 20000));
  const out = await run(root, [
    'log',
    '--exclude=refs/stash',
    '--all',
    '--date-order',
    `-n${n}`,
    '-z',
    `--format=%H${US}%P${US}%an${US}%ae${US}%at${US}%s`,
  ], { allowFail: true }); // empty repos have no HEAD
  return out
    .split('\0')
    .filter(Boolean)
    .map((rec) => {
      const [sha, parents, author, email, at, subject] = rec.split(US);
      return {
        sha,
        parents: parents ? parents.split(' ') : [],
        author,
        email,
        date: Number(at) * 1000,
        subject,
      };
    });
}

export async function getCommit(root, sha) {
  assertSha(sha);
  const meta = await run(root, ['show', '-s', `--format=%H${US}%P${US}%an${US}%ae${US}%at${US}%cn${US}%ct${US}%B`, sha]);
  const [full, parents, author, email, at, committer, ct, ...rest] = meta.split(US);
  const parentList = parents ? parents.split(' ') : [];
  const diff = parentList.length
    ? await run(root, ['diff', '-M', '--no-ext-diff', parentList[0], full])
    : await run(root, ['diff-tree', '-p', '-M', '--root', '--no-ext-diff', full]);
  return {
    sha: full,
    parents: parentList,
    author,
    email,
    date: Number(at) * 1000,
    committer,
    committerDate: Number(ct) * 1000,
    message: rest.join(US).trim(),
    diff,
  };
}

/** Uncommitted changes: tracked changes vs HEAD plus untracked files. */
export async function getWorkingChanges(root) {
  const [statusOut, hasHead] = await Promise.all([
    run(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    run(root, ['rev-parse', '-q', '--verify', 'HEAD'], { allowFail: true }),
  ]);
  const files = [];
  const parts = statusOut.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    const x = rec[0];
    const y = rec[1];
    const p = rec.slice(3);
    let oldPath;
    if (x === 'R' || x === 'C') oldPath = parts[++i];
    files.push({ path: p, oldPath, index: x, worktree: y });
  }
  const diff = hasHead.trim()
    ? await run(root, ['diff', '-M', '--no-ext-diff', 'HEAD'])
    : await run(root, ['diff', '-M', '--no-ext-diff', '--cached'], { allowFail: true });
  return { files, diff };
}

export async function checkout(root, ref, kind) {
  assertRefName(ref);
  if (kind === 'remote') {
    // origin/feature -> local "feature" tracking it (or switch if it exists)
    const slash = ref.indexOf('/');
    const local = slash > 0 ? ref.slice(slash + 1) : ref;
    const exists = (await run(root, ['rev-parse', '-q', '--verify', `refs/heads/${local}`], { allowFail: true })).trim();
    if (exists) return run(root, ['switch', local]);
    return run(root, ['switch', '--track', ref]);
  }
  return run(root, ['switch', ref]);
}

export const fetchAll = (root) => run(root, ['fetch', '--all', '--prune']);
export const pull = (root) => run(root, ['pull', '--ff-only']);
export const push = (root) => run(root, ['push']);
