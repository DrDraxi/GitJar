// All-states UI audit: opens GitJar on a fixture repo full of edge cases
// (long names, long subjects, deep paths, non-Latin text), walks every main
// screen and dialog at several window sizes and pane widths, and reports
// anything that is cut off, overflowing or truncated without a tooltip.
//
//   npm run build:web
//   npm run audit:ui                 # all scenarios, fails on findings
//   npm run audit:ui -- --only=commit,pulls --sizes=900x560
//   npm run audit:ui -- --shots      # also save a screenshot per state
//
// Output: ui-audit-out/report.md (+ report.json, screenshots).
// Needs: a built backend (cargo build) and Playwright's Chromium
// (npx playwright install chromium, or set PW_CHROMIUM to a Chrome binary).
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildFixture } from './fixture.mjs';
import { FAKE_CONNECTION, mockGithub, mockWorkspace } from './mock-github.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const require = createRequire(import.meta.url);
const { chromium } = (() => {
  try {
    return require('playwright');
  } catch {
    return require(process.env.PLAYWRIGHT_PATH || '/opt/node-tools/node_modules/playwright');
  }
})();

const arg = (name, def) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : def;
};
const has = (name) => process.argv.includes(`--${name}`);
const OUT = path.resolve(root, arg('out', 'ui-audit-out'));
const PORT = +arg('port', '7431');
const SIZES = arg('sizes', '900x560,1280x800,1920x1080').split(',').map((s) => s.split('x').map(Number));
const LAYOUTS = {
  default: { side: 250, detail: 360 },
  narrow: { side: 180, detail: 280 },
  wide: { side: 440, detail: 680 },
};
const ONLY = arg('only', '');
const SHOTS = has('shots');
const SCALE = +arg('scale', '1');

const fx = buildFixture(path.join(os.tmpdir(), `gitjar-ui-audit-repo-${PORT}`));
// Same repo with nothing staged.
const unstaged = fx + '-unstaged';
fs.rmSync(unstaged, { recursive: true, force: true });
fs.cpSync(fx, unstaged, { recursive: true });
execFileSync('git', ['reset', '-q'], { cwd: unstaged });
const empty = path.join(os.tmpdir(), `gitjar-ui-audit-empty-${PORT}`);
fs.rmSync(empty, { recursive: true, force: true });
fs.mkdirSync(empty);
spawn('git', ['init', '-q', '-b', 'a-very-long-initial-branch-name-for-an-empty-repository'], { cwd: empty, stdio: 'ignore' });

// ---------------------------------------------------------------- backend
const exe = path.join(root, 'src-tauri/target', arg('profile', 'debug'), process.platform === 'win32' ? 'gitjar.exe' : 'gitjar');
if (!fs.existsSync(exe)) throw new Error(`No backend at ${exe}. Run: cargo build --manifest-path src-tauri/Cargo.toml`);
const dist = path.resolve(root, arg('dist', 'dist'));
if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error('No dist/. Run: npm run build:web');
const server = spawn(exe, ['--serve', '--port', String(PORT), '--dist', dist], { stdio: 'ignore' });
process.on('exit', () => server.kill());
const base = `http://localhost:${PORT}/`;
for (let i = 0; i < 50; i++) {
  try {
    if ((await fetch(base)).ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 200));
}

const detect = fs.readFileSync(path.join(here, 'detect.js'), 'utf8');
const local = (p) => `#/local/${encodeURIComponent(p)}`;

// ---------------------------------------------------------------- scenarios
// Each one gets a fresh page that already shows the fixture repo, and leaves
// it in the state to check.
const wait = (page, ms = 400) => page.waitForTimeout(ms);
const openRepo = async (page, p = fx) => {
  await page.goto(base + local(p));
  await page.waitForSelector('.commit-row', { timeout: 10000 }).catch(() => {});
  await wait(page, 600);
};
const tab = async (page, name) => {
  await page.locator('.view-seg button').filter({ hasText: new RegExp(`^\\s*${name}`) }).first().click();
  await wait(page, 800);
};
const commitRow = (page, text) => page.locator('.commit-row').filter({ hasText: text }).first();
const clickFirst = async (page, sel) => {
  await page.locator(sel).first().click();
  await wait(page, 800);
};

const SCENARIOS = {
  home: async (page) => {
    await page.goto(base + '#/');
    await wait(page, 800);
  },
  'home-github': async (page) => {
    await page.goto(base + '#/');
    await wait(page, 600);
    await page.locator('button, [role="tab"]').filter({ hasText: /GitHub|Work account/ }).first().click();
    await wait(page, 1000);
  },
  'commit-panel': async (page) => {
    await openRepo(page);
    await page.locator('.commit-box input').first().fill('A commit summary that is clearly far too long for the box and keeps on going past seventy-two characters');
    await wait(page);
  },
  // Nothing staged: the button reads "Stage all and commit (N)", the case
  // that was cut off.
  'commit-panel-unstaged': async (page) => {
    await openRepo(page, unstaged);
    await page.locator('.commit-box input').first().fill('Short summary');
    await wait(page);
  },
  'commit-panel-clean': async (page) => {
    await openRepo(page, empty);
  },
  'commit-detail': async (page) => {
    await openRepo(page);
    await commitRow(page, 'Refactor the authentication').click();
    await wait(page, 800);
  },
  'commit-file-diff': async (page) => {
    await openRepo(page);
    await commitRow(page, 'Refactor the authentication').click();
    await wait(page, 600);
    await page.locator('.detail .file-row, .detail-panel .file-row, .file-list .file-row').first().click().catch(() => {});
    await wait(page, 800);
  },
  'branch-menu': async (page) => {
    await openRepo(page);
    await page.locator('.side-item').filter({ hasText: 'feature/' }).first().click({ button: 'right' });
    await wait(page);
  },
  compare: async (page) => {
    await openRepo(page);
    await tab(page, 'Compare');
  },
  pulls: async (page) => {
    await openRepo(page);
    await tab(page, 'Pull requests');
  },
  'pull-detail': async (page) => {
    await openRepo(page);
    await tab(page, 'Pull requests');
    await clickFirst(page, '.pr-row, [class*="pr-row"]:not(.pr-row-main):not(.pr-row-title)');
  },
  issues: async (page) => {
    await openRepo(page);
    await tab(page, 'Issues');
  },
  'issue-detail': async (page) => {
    await openRepo(page);
    await tab(page, 'Issues');
    await clickFirst(page, '.pr-row, [class*="issue-row"]:not(.issue-row-assignees)');
  },
  actions: async (page) => {
    await openRepo(page);
    await tab(page, 'Actions');
  },
  'action-run': async (page) => {
    await openRepo(page);
    await tab(page, 'Actions');
    await clickFirst(page, '.pr-row, .run-row');
    await wait(page, 800);
  },
  'pulls-error': async (page) => {
    await page.route('https://api.github.com/**', (r) =>
      r.fulfill({ status: 500, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ message: 'Server error: ' + 'something-went-terribly-wrong-and-this-message-has-no-spaces-'.repeat(3) + ' and then a long sentence explaining it in more detail than anyone needs.' }) }),
    );
    await openRepo(page);
    await tab(page, 'Pull requests');
  },
  'working-file-diff': async (page) => {
    await openRepo(page);
    await clickFirst(page, '.wc-panel .file-row, .wc-panel [class*="wc-row"]');
  },
  'action-log': async (page) => {
    await openRepo(page);
    await tab(page, 'Actions');
    await clickFirst(page, '.pr-row');
    await page.locator('button').filter({ hasText: /^Log$/ }).first().click();
    await wait(page, 1000);
  },
  'pull-files': async (page) => {
    await openRepo(page);
    await tab(page, 'Pull requests');
    await clickFirst(page, '.pr-row');
    await page.locator('.pr-tabs button, button').filter({ hasText: /^Files/ }).first().click();
    await wait(page, 800);
  },
  'light-compact': async (page) => {
    await page.addInitScript(() => localStorage.setItem('gj.prefs', JSON.stringify({ theme: 'light', density: 'compact' })));
    await openRepo(page);
  },
  palette: async (page) => {
    await openRepo(page);
    await page.keyboard.press('Control+k');
    await wait(page);
  },
  settings: async (page) => {
    await openRepo(page);
    await page.locator('button[title*="Settings" i]').first().click();
    await wait(page);
  },
  'commit-settings': async (page) => {
    await openRepo(page);
    await page.locator('.commit-who').click();
    await wait(page);
  },
  dialogs: async (page) => {
    // Every palette command whose name ends in "…" opens a dialog: open the
    // first few to catch dialog layout issues.
    await openRepo(page);
  },
};

// Dialog states reached through the command palette, by its labels.
for (const [name, cmd] of Object.entries({
  'dlg-new-branch': 'Create branch',
  'dlg-reflog': 'Show reflog',
  'dlg-rebase': 'Edit recent commits',
  'dlg-new-pr': 'New pull request',
  'dlg-new-issue': 'New issue',
  'dlg-run-workflow': 'Run workflow',
  'dlg-add-remote': 'Add remote',
  'dlg-force-push': 'Force push',
  'dlg-stash': 'Stash all changes',
  'dlg-publish': 'Publish to a new',
  deployments: 'Show deployments',
})) {
  SCENARIOS[name] = async (page) => {
    await openRepo(page);
    await page.keyboard.press('Control+k');
    await wait(page, 300);
    await page.keyboard.type(cmd);
    await wait(page, 300);
    await page.keyboard.press('Enter');
    await wait(page, 1000);
  };
}
delete SCENARIOS.dialogs;

// ---------------------------------------------------------------- run
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'shots'), { recursive: true });
const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
const results = [];
const names = Object.keys(SCENARIOS).filter((n) => !ONLY || ONLY.split(',').some((o) => n.includes(o)));
for (const [w, h] of SIZES) {
  for (const [lname, layout] of Object.entries(LAYOUTS)) {
    for (const name of names) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: SCALE });
      await ctx.addInitScript(([layout, fx, conn]) => {
        if (sessionStorage.getItem('gj.audit')) return;
        sessionStorage.setItem('gj.audit', '1');
        localStorage.clear();
        localStorage.setItem('gj.layout', JSON.stringify(layout));
        localStorage.setItem('gj.connections', JSON.stringify([conn]));
        localStorage.setItem('gj.connections.migrated', '1');
        localStorage.setItem('gj.conn.token.' + conn.id, 'not-a-real-token');
        const long = 'a-repository-with-a-name-that-is-much-longer-than-usual-and-then-some';
        localStorage.setItem('gj.recents', JSON.stringify([
          { kind: 'local', route: '#/local/' + encodeURIComponent(fx), label: long, sub: fx + '/' + 'deeply/nested/'.repeat(6) },
          { kind: 'github', route: '#/github/gitjar-fixture/' + long, label: 'gitjar-fixture/' + long, sub: 'github.com' },
          { kind: 'local', route: '#/local/x', label: '名前のとても長いリポジトリ名前のとても長いリポジトリ', sub: 'C:\\Users\\someone\\Documents\\GitHub\\名前のとても長いリポジトリ' },
        ]));
      }, [layout, fx, FAKE_CONNECTION]);
      const page = await ctx.newPage();
      page.setDefaultTimeout(5000);
      await mockGithub(page);
      await mockWorkspace(page, fx);
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      let findings = [];
      let failed = null;
      try {
        await SCENARIOS[name](page);
        findings = await page.evaluate(`(${detect})()`);
      } catch (e) {
        failed = String(e.message || e).split('\n')[0];
      }
      const id = `${name}@${w}x${h}-${lname}`;
      if (SHOTS) await page.screenshot({ path: path.join(OUT, 'shots', id + '.png') }).catch(() => {});
      results.push({ id, scenario: name, size: `${w}x${h}`, layout: lname, findings, errors, failed });
      process.stdout.write(`${findings.length ? '✗' : failed ? '?' : '✓'} ${id}${findings.length ? ` (${findings.length})` : ''}${failed ? ` [${failed}]` : ''}\n`);
      await ctx.close();
    }
  }
}
await browser.close();
server.kill();

// ---------------------------------------------------------------- report
// Group the same finding across sizes so the report stays readable.
const groups = new Map();
for (const r of results)
  for (const f of r.findings) {
    // Same kind of element in the same kind of container = one finding.
    const shape = (d) => (d || '').replace(/ ".*$/, '');
    const key = `${f.kind} | ${shape(f.el)} | ${shape(f.container)}`;
    const g = groups.get(key) || { ...f, where: [] };
    if (!g.where.includes(r.id)) g.where.push(r.id);
    groups.set(key, g);
  }
const lines = [`# GitJar UI audit`, '', `${results.length} states checked, ${groups.size} distinct findings.`, ''];
for (const g of [...groups.values()].sort((a, b) => a.kind.localeCompare(b.kind))) {
  lines.push(`- **${g.kind}** ${g.el}${g.by ? ` (by ${g.by}px)` : ''}${g.container ? ` in ${g.container}` : ''}`);
  lines.push(`  - ${g.where.length} state(s): ${g.where.slice(0, 6).join(', ')}${g.where.length > 6 ? ', …' : ''}`);
}
const broken = results.filter((r) => r.failed || r.errors.length);
if (broken.length) {
  lines.push('', '## States that could not be reached or threw');
  for (const r of broken) lines.push(`- ${r.id}: ${r.failed || ''} ${r.errors.join('; ')}`);
}
fs.writeFileSync(path.join(OUT, 'report.md'), lines.join('\n') + '\n');
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(results, null, 2));
console.log(`\n${groups.size} distinct findings in ${results.length} states. Report: ${path.relative(root, path.join(OUT, 'report.md'))}`);
process.exit(groups.size ? 1 : 0);
