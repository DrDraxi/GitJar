// Fake api.github.com answers for the UI audit: pull requests, issues and
// Actions with extreme data (long titles, long branch names, many labels,
// long log lines). Plugged in with Playwright's page.route().
import { LONG } from './fixture.mjs';

const now = Date.parse('2026-12-10T12:00:00Z');
const iso = (h) => new Date(now - h * 3600e3).toISOString();
const user = (login) => ({ login, avatar_url: '', html_url: `https://github.com/${login}` });
const LONG_LOGIN = 'a-very-long-github-username-that-hits-the-thirty-nine-limit';
const label = (name, color) => ({ id: name.length, name, color, description: `Label ${name}` });
const LABELS = [
  label('bug', 'd73a4a'),
  label('needs-triage-by-the-platform-and-infrastructure-team', 'fbca04'),
  label('area/authentication/oauth-device-flow', '0e8a16'),
  label('good first issue', '7057ff'),
  label('priority: P0 — drop everything', 'b60205'),
];
const TITLE =
  'Refactor the authentication pipeline so that token refresh, device flow, SSH agent forwarding and credential helpers all share one code path and stop racing each other on startup';

function pull(n) {
  return {
    number: n,
    title: n === 1 ? TITLE : n === 2 ? LONG.unbroken : n === 3 ? '日本語のプルリクエストのタイトル。とても長い説明文がここに入ります。' : `Small fix ${n}`,
    state: n === 5 ? 'closed' : 'open',
    merged_at: n === 5 ? iso(30) : null,
    draft: n === 2,
    user: user(n % 2 ? LONG_LOGIN : 'ana'),
    head: { ref: n === 1 ? LONG.branch : `fix-${n}`, sha: 'f'.repeat(40), repo: { full_name: n === 3 ? 'some-fork-owner-with-a-long-name/a-repository-with-a-name-that-is-much-longer-than-usual' : 'gitjar-fixture/a-repository-with-a-name-that-is-much-longer-than-usual' } },
    base: { ref: n === 4 ? 'release/2026.12-long-lived-maintenance-branch-for-enterprise-customers' : 'main', sha: 'e'.repeat(40) },
    created_at: iso(n * 5),
    updated_at: iso(n),
    comments: n * 3,
    review_comments: n,
    html_url: `https://github.com/x/y/pull/${n}`,
    labels: n === 1 ? LABELS : n === 2 ? LABELS.slice(1, 3) : [],
    body: n === 1 ? (TITLE + '\n\n').repeat(3) + '```\n' + 'const x = ' + 'a'.repeat(300) + ';\n```\n\nhttps://example.com/' + 'very-long-url-segment/'.repeat(10) : 'Body',
    mergeable: true,
    mergeable_state: n === 1 ? 'dirty' : 'clean',
    additions: 12345,
    deletions: 6789,
    changed_files: 42,
    requested_reviewers: [user(LONG_LOGIN), user('ana')],
    assignees: [user(LONG_LOGIN)],
    milestone: { title: 'Milestone with a long name: Q1 2027 platform stabilisation' },
  };
}

function issue(n) {
  return {
    number: 100 + n,
    title: n === 1 ? TITLE : n === 2 ? LONG.unbroken : n === 3 ? 'Добавить очень длинное описание проблемы на русском языке, чтобы проверить перенос' : `Issue ${n}`,
    state: n === 6 ? 'closed' : 'open',
    state_reason: n === 6 ? 'not_planned' : null,
    user: user(n % 2 ? LONG_LOGIN : 'ana'),
    created_at: iso(n * 7),
    updated_at: iso(n * 2),
    closed_at: n === 6 ? iso(1) : null,
    comments: n,
    html_url: `https://github.com/x/y/issues/${100 + n}`,
    labels: n === 1 ? LABELS : n === 2 ? LABELS.slice(0, 2) : [],
    assignees: n === 1 ? [user(LONG_LOGIN), user('ana'), user('bob')] : [],
    milestone: n === 1 ? { title: 'Milestone with a long name: Q1 2027 platform stabilisation' } : null,
    body: n === 1 ? (TITLE + ' ').repeat(4) + '\n\n' + LONG.unbroken.repeat(3) : 'Body',
  };
}

function run(n) {
  const states = [
    ['completed', 'failure'],
    ['in_progress', null],
    ['completed', 'success'],
    ['waiting', null],
    ['queued', null],
    ['completed', 'cancelled'],
  ];
  const [status, conclusion] = states[n % states.length];
  return {
    id: 9000 + n,
    name: n % 2 ? 'Build, test and package the desktop application for every supported platform' : 'CI',
    display_title: n === 0 ? TITLE : n === 1 ? LONG.unbroken : `Run ${n}`,
    run_number: 12345 + n,
    run_attempt: n === 0 ? 3 : 1,
    event: n % 3 ? 'push' : 'workflow_dispatch',
    status,
    conclusion,
    head_branch: n % 2 ? LONG.branch : 'main',
    head_sha: 'a'.repeat(40),
    path: '.github/workflows/build-test-and-package-the-desktop-application.yml',
    workflow_id: 1 + (n % 2),
    actor: user(LONG_LOGIN),
    created_at: iso(n),
    run_started_at: iso(n),
    updated_at: iso(n - 0.5),
    html_url: `https://github.com/x/y/actions/runs/${9000 + n}`,
    pull_requests: n === 0 ? [{ number: 1 }] : [],
  };
}

const job = (n) => ({
  id: 700 + n,
  name: n === 0 ? 'build (windows-latest, x86_64-pc-windows-msvc, stable, --features=everything-and-the-kitchen-sink)' : `test ${n}`,
  status: 'completed',
  conclusion: n === 0 ? 'failure' : 'success',
  started_at: iso(2),
  completed_at: iso(1),
  html_url: '',
  runner_name: 'GitHub Actions 1000000042 with a long runner name',
  labels: ['windows-latest', 'self-hosted', 'x64', 'gpu-enabled-large-runner'],
  steps: [
    { number: 1, name: 'Set up job', status: 'completed', conclusion: 'success', started_at: iso(2), completed_at: iso(1.9) },
    { number: 2, name: 'Run a really long step name that describes everything the step does in great detail and then some more', status: 'completed', conclusion: n === 0 ? 'failure' : 'success', started_at: iso(1.9), completed_at: iso(1) },
  ],
});

const LOG = Array.from({ length: 60 }, (_, i) =>
  `2026-12-10T11:${String(i).padStart(2, '0')}:00.0000000Z ` + (i % 7 === 0 ? '##[error]' : '') + (i % 5 === 0 ? 'x'.repeat(400) : `line ${i} ${TITLE}`),
).join('\n');

const PATCH = '@@ -1,3 +1,4 @@\n-old line\n+' + 'new line with a very long content '.repeat(10) + '\n context\n+added\n';

function route(path, method) {
  const m = (re) => path.match(re);
  if (method !== 'GET') return [422, { message: 'Validation failed: ' + TITLE + ' ' + LONG.unbroken }];
  let x;
  if (m(/\/pulls\?/)) return [200, [1, 2, 3, 4, 5, 6].map(pull)];
  if ((x = m(/\/pulls\/(\d+)\/files/))) return [200, x && path.includes('page=1') ? Array.from({ length: 6 }, (_, i) => ({ filename: `${LONG.dir}/${i}-${LONG.file}`, previous_filename: i === 1 ? `old/${LONG.dir}/${LONG.file}` : undefined, status: i === 1 ? 'renamed' : 'modified', additions: 1234, deletions: 567, changes: 1801, patch: PATCH })) : []];
  if (m(/\/pulls\/\d+\/commits/)) return [200, [1, 2, 3].map((i) => ({ sha: String(i).repeat(40), parents: [], author: user(LONG_LOGIN), commit: { message: i === 1 ? TITLE : LONG.unbroken, author: { name: LONG.author, email: LONG.email, date: iso(i) }, committer: { date: iso(i) } } }))];
  if (m(/\/pulls\/\d+\/reviews/)) return [200, path.includes('page=1') ? [{ id: 1, user: user(LONG_LOGIN), state: 'CHANGES_REQUESTED', body: TITLE + ' ' + LONG.unbroken, submitted_at: iso(3) }] : []];
  if (m(/\/pulls\/\d+\/comments/)) return [200, path.includes('page=1') ? [{ id: 11, user: user(LONG_LOGIN), body: LONG.unbroken + ' ' + TITLE, created_at: iso(2), path: `${LONG.dir}/0-${LONG.file}`, line: 2, side: 'RIGHT', diff_hunk: PATCH }] : []];
  if ((x = m(/\/pulls\/(\d+)$/))) return [200, pull(+x[1])];
  if (m(/\/issues\/\d+\/comments/)) return [200, [{ id: 1, user: user(LONG_LOGIN), body: TITLE + '\n\n' + LONG.unbroken, created_at: iso(5), updated_at: iso(5), html_url: '' }]];
  if (m(/\/issues\?/)) return [200, path.includes('page=1') ? [1, 2, 3, 4, 5, 6].map(issue) : []];
  if ((x = m(/\/issues\/(\d+)$/))) return [200, issue(+x[1] - 100)];
  if (m(/\/labels/)) return [200, path.includes('page=2') ? [] : LABELS];
  if (m(/\/assignees/)) return [200, [user(LONG_LOGIN), user('ana')]];
  if (m(/\/actions\/workflows\?|\/actions\/workflows$/))
    return [200, { workflows: [
      { id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active', html_url: '' },
      { id: 2, name: 'Build, test and package the desktop application for every supported platform', path: '.github/workflows/build-test-and-package-the-desktop-application.yml', state: 'disabled_manually', html_url: '' },
    ] }];
  if ((x = m(/\/actions\/runs\/(\d+)\/jobs/))) return [200, { jobs: [0, 1, 2].map(job) }];
  if (m(/\/actions\/runs\/\d+\/artifacts/)) return [200, { artifacts: [{ id: 1, name: 'gitjar-windows-x64-installer-with-a-long-artifact-name.zip', size_in_bytes: 123456789 }] }];
  if (m(/\/actions\/runs\/\d+\/pending_deployments/)) return [200, [{ environment: { id: 1, name: 'production-europe-west-with-a-long-environment-name' }, current_user_can_approve: true, reviewers: [{ reviewer: user(LONG_LOGIN) }] }]];
  if ((x = m(/\/actions\/runs\/(\d+)$/))) return [200, run(+x[1] - 9000)];
  if (m(/\/actions\/(workflows\/\d+\/)?runs/)) return [200, { total_count: 6, workflow_runs: [0, 1, 2, 3, 4, 5].map(run) }];
  if (m(/\/actions\/jobs\/\d+\/logs/)) return [200, LOG, 'text/plain'];
  if (m(/\/check-runs/)) return [200, { check_runs: [{ id: 1, name: 'build (windows-latest, x86_64-pc-windows-msvc, stable)', status: 'completed', conclusion: 'failure', html_url: '', details_url: '' }, { id: 2, name: 'lint', status: 'in_progress', conclusion: null, html_url: '' }] }];
  if (m(/\/status$/)) return [200, { state: 'pending', statuses: [] }];
  if (m(/\/environments/)) return [200, { environments: [{ id: 1, name: 'production-europe-west-with-a-long-environment-name' }] }];
  if ((x = m(/\/deployments\/\d+\/statuses/))) return [200, [{ state: 'success', created_at: iso(1), environment_url: 'https://' + 'very-long-subdomain.'.repeat(4) + 'example.com', description: TITLE }]];
  if (m(/\/deployments/)) return [200, [1, 2].map((i) => ({ id: i, environment: 'production-europe-west-with-a-long-environment-name', ref: LONG.branch, sha: 'a'.repeat(40), creator: user(LONG_LOGIN), created_at: iso(i), updated_at: iso(i), description: TITLE }))];
  if (m(/\/contents\//)) return [200, { content: Buffer.from('on:\n  workflow_dispatch:\n    inputs:\n      a_really_long_input_name_that_describes_the_setting:\n        description: ' + TITLE + '\n        type: choice\n        options: [one, ' + LONG.unbroken + ']\n').toString('base64') }];
  if (m(/^\/user(\?|$)/)) return [200, { ...user(LONG_LOGIN), name: LONG.author, id: 1 }];
  if (m(/^\/(user|users\/[^/]+|orgs\/[^/]+)\/repos/))
    return [200, path.includes('page=1') || !path.includes('page=') ? Array.from({ length: 8 }, (_, i) => ({
      name: i % 2 ? 'a-repository-with-a-name-that-is-much-longer-than-usual-' + i : 'repo-' + i,
      full_name: (i % 3 ? 'an-organization-with-a-long-name-for-testing' : LONG_LOGIN) + '/repo-' + i,
      owner: { login: i % 3 ? 'an-organization-with-a-long-name-for-testing' : LONG_LOGIN },
      private: i % 2 === 0,
      default_branch: i === 1 ? LONG.branch : 'main',
      pushed_at: iso(i * 5),
      description: i === 1 ? TITLE + ' ' + LONG.unbroken : '',
    })) : []];
  if (m(/\/repos\/[^/]+\/[^/]+$/)) return [200, { name: 'a-repository-with-a-name-that-is-much-longer-than-usual', full_name: 'gitjar-fixture/a-repository-with-a-name-that-is-much-longer-than-usual', default_branch: 'main', html_url: '', permissions: { push: true, admin: true } }];
  return [200, []];
}

/** Install the fake API on a Playwright page or context. */
export async function mockGithub(target) {
  await target.route('https://api.github.com/**', async (r) => {
    const url = new URL(r.request().url());
    const [status, body, type] = route(url.pathname + url.search, r.request().method());
    await r.fulfill({
      status,
      contentType: type || 'application/json',
      headers: { 'access-control-allow-origin': '*', 'x-ratelimit-remaining': '5000' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  });
  // Avatars: answer quickly with nothing so no network is needed.
  await target.route(/avatars\.githubusercontent\.com|github\.com\/.*\.png/, (r) => r.fulfill({ status: 404, body: '' }));
}

/**
 * The start screen's repo list comes from the backend's workspace file. Answer
 * it here instead, with long names, so the audit never scans the disk or
 * changes the real workspace of whoever runs it.
 */
export async function mockWorkspace(target, fixturePath) {
  const repo = (name, branch, i) => ({ path: `${fixturePath}/../projects/${name}`, name, branch, lastActive: Date.now() / 1000 - i * 3600 });
  const long = 'a-repository-with-a-name-that-is-much-longer-than-usual-and-keeps-going';
  const ws = {
    folders: [
      { path: 'C:\\Users\\someone\\Documents\\GitHub\\' + 'nested-folder\\'.repeat(5), repos: [repo(long, LONG.branch, 1), repo('short', 'main', 2), repo('名前のとても長いリポジトリ名前のとても長いリポジトリ', LONG.branch2, 3)] },
    ],
    discovered: [repo('another-' + long, null, 4), repo('x', 'main', 5)],
    scannedAt: Date.now(),
    home: '/home/someone',
  };
  await target.route(/\/api\/workspace(\/.*)?$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ws) }));
}

/** A GitHub connection with a long login and org, for the start screen. */
export const FAKE_CONNECTION = {
  id: 'audit-gh',
  kind: 'github',
  host: 'github.com',
  auth: 'token',
  login: 'a-very-long-github-username-that-hits-the-thirty-nine-limit',
  owner: 'an-organization-with-a-long-name-for-testing',
  label: 'Work account with a deliberately long label for the audit',
  addedAt: 1,
};
