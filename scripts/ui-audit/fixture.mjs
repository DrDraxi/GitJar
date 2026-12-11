// Builds a throwaway git repo full of edge cases for the UI audit:
// very long branch / tag / remote / author names, long and unbroken commit
// subjects, deep file paths, non-Latin text, a stash, conflicting-looking
// working copy changes (staged, unstaged, untracked, deleted, renamed).
//
//   node scripts/ui-audit/fixture.mjs <dir>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const LONG = {
  author: 'Maximilian Alexander Konstantinopoulos-Wolfeschlegelsteinhausen',
  email: 'maximilian.alexander.konstantinopoulos@extremely-long-company-domain-name.example.com',
  branch: 'feature/JIRA-48213-refactor-the-entire-authentication-pipeline-so-that-it-handles-every-single-edge-case',
  branch2: 'bugfix/ünïcödé-名前-ветка-with-mixed-scripts-and-a-really-long-tail-segment',
  tag: 'v12.4.0-release-candidate.17+build.2026-12-10.sha.4f7a9c2e',
  remote: 'upstream-mirror-of-the-company-internal-gitlab-instance',
  subject:
    'Refactor the authentication pipeline so that token refresh, device flow, SSH agent forwarding and credential helpers all share one code path and stop racing each other on startup',
  unbroken:
    'chore:bump-dependency-versions-across-every-workspace-package-without-any-spaces-at-all-so-nothing-can-wrap-here-ever',
  dir: 'packages/application-shell/src/features/authentication/providers/oauth-device-flow/__tests__/fixtures',
  file: 'ExtremelyLongComponentNameThatKeepsGoingForTestingPurposes.integration.spec.tsx',
};

export function buildFixture(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: LONG.author,
    GIT_AUTHOR_EMAIL: LONG.email,
    GIT_COMMITTER_NAME: LONG.author,
    GIT_COMMITTER_EMAIL: LONG.email,
  };
  let t = Date.parse('2026-11-01T09:00:00Z') / 1000;
  const git = (...args) => execFileSync('git', args, { cwd: dir, env: { ...env, GIT_AUTHOR_DATE: `${t} +0000`, GIT_COMMITTER_DATE: `${t} +0000` }, stdio: 'pipe' }).toString();
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  const commit = (msg, author) => {
    t += 3600;
    git('add', '-A');
    git('commit', '-q', '-m', msg, ...(author ? ['--author', author] : []));
  };

  git('init', '-q', '-b', 'main');
  git('config', 'user.name', LONG.author);
  git('config', 'user.email', LONG.email);
  git('config', 'commit.gpgsign', 'false');
  git('remote', 'add', 'origin', 'https://github.com/gitjar-fixture/a-repository-with-a-name-that-is-much-longer-than-usual.git');
  git('remote', 'add', LONG.remote, 'git@gitlab.internal.extremely-long-company-domain-name.example.com:platform/team/sub-team/a-repository-with-a-name-that-is-much-longer-than-usual.git');

  write('README.md', '# Fixture\n');
  commit('Initial commit');
  for (let i = 0; i < 12; i++) {
    write(`${LONG.dir}/${i}-${LONG.file}`, `export const n = ${i};\n`.repeat(20));
    write(`src/file-${i}.ts`, `// ${i}\n`.repeat(40));
    commit(i % 3 === 0 ? LONG.subject : i % 3 === 1 ? LONG.unbroken : `Short commit ${i}`, i % 4 === 0 ? 'Ana <ana@example.com>' : undefined);
  }
  git('tag', LONG.tag);
  git('tag', 'v1');
  git('tag', '-a', 'v12.4.0-a-very-long-annotated-tag-name-for-the-sidebar', '-m', 'annotated');
  git('branch', 'release/2026.12');

  git('checkout', '-q', '-b', LONG.branch);
  for (let i = 0; i < 4; i++) {
    write(`${LONG.dir}/branch-${i}-${LONG.file}`, `branch ${i}\n`);
    commit(`日本語のコミットメッセージ ${i}: とても長い説明文がここに入ります。折り返しの確認用です。` + '🚀'.repeat(i));
  }
  git('checkout', '-q', '-b', LONG.branch2);
  write('notes.txt', 'mixed scripts\n');
  commit('Добавить очень длинное описание изменения на русском языке, чтобы проверить перенос строк в интерфейсе');
  git('checkout', '-q', 'main');
  write('src/merge.ts', 'merged\n');
  commit('Merge-ish commit on main so the graph has lanes');

  // A stash with a long message.
  write('src/file-1.ts', 'stashed change\n');
  git('stash', 'push', '-q', '-m', 'WIP: ' + LONG.subject);

  // Working copy: staged, unstaged, untracked, deleted, renamed, many files.
  write('src/file-2.ts', 'staged change\n'.repeat(5));
  git('add', 'src/file-2.ts');
  git('mv', 'src/file-3.ts', `${LONG.dir}/renamed-${LONG.file}`);
  fs.rmSync(path.join(dir, 'src/file-4.ts'));
  for (let i = 0; i < 6; i++) write(`${LONG.dir}/${i}-${LONG.file}`, `changed ${i}\n`);
  write(`${LONG.dir}/untracked/${LONG.file.replace('.tsx', '-new.tsx')}`, 'new\n');
  write('a file name with spaces and (parentheses) and more words than usual.txt', 'x\n');
  return dir;
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const dir = path.resolve(process.argv[2] || 'ui-audit-fixture');
  buildFixture(dir);
  console.log(dir);
}
