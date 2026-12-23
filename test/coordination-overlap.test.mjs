import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { change, emptyState } from '../src/coordination/state.mjs';
import { receiptName } from '../src/coordination/local.mjs';
import { findOpenPrOverlaps } from '../src/coordination/pr-overlap.mjs';
import { run } from '../bin/circuit.mjs';
import { gitApi } from './helpers/circuit-git.mjs';

const now = '2026-12-09T11:00:00Z';
const makeClaim = (overrides = {}) => ({
  role: 'builder-dry-run',
  slice: 'slice-one',
  paths: ['src/app.ts'],
  branch: 'task/one',
  issue: 3817,
  provider: 'any-provider',
  account: 'seat-1',
  machine: 'devbox',
  ...overrides,
});

function worktreeFixture(t, branch = 'task/one') {
  const cwd = mkdtempSync(join(tmpdir(), 'circuit-dry-run-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync('git', ['-C', cwd, 'init', '-q', '-b', branch]);
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'src/app.ts'), '');
  writeFileSync(join(cwd, 'AGENTS.md'), '');
  return cwd;
}

function mockPrApi(prs, filesByPr, fallback) {
  const calls = [];
  const api = async (method, path, body) => {
    calls.push({ method, path });
    if (path.startsWith('pulls?state=open')) {
      const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
      return prs.slice((page - 1) * 100, page * 100);
    }
    const filesMatch = path.match(/^pulls\/(\d+)\/files\?/);
    if (filesMatch) {
      const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
      return (filesByPr[Number(filesMatch[1])] ?? []).slice((page - 1) * 100, page * 100);
    }
    if (fallback) return fallback(method, path, body);
    throw new Error(`Unexpected API call: ${method} ${path}`);
  };
  return { api, calls };
}

test('claim --dry-run succeeds in both flag positions with zero writes and zero receipts', async (t) => {
  const { store } = gitApi(t);
  await store.init(emptyState(9));
  const cwd = worktreeFixture(t, 'task/one');
  const file = join(cwd, 'claim.json');
  const input = makeClaim({ paths: ['src/app.ts'] });
  writeFileSync(file, JSON.stringify(input));

  const ownPr = { number: 101, title: 'Own PR', draft: true, html_url: 'https://github.com/org/repo/pull/101', head: { ref: 'task/one' } };
  const otherPr = { number: 102, title: 'Other PR', draft: false, html_url: 'https://github.com/org/repo/pull/102', head: { ref: 'task/two' } };
  const { api, calls } = mockPrApi(
    [ownPr, otherPr],
    { 101: [{ filename: 'src/app.ts' }], 102: [{ filename: 'docs/readme.md' }] },
    store.api,
  );

  for (const argv of [['claim', '--dry-run', file], ['claim', file, '--dry-run']]) {
    let report;
    await run(argv, { api, cwd, output: (s) => { report = JSON.parse(s); } });
    assert.deepEqual(report, {
      dryRun: true,
      ok: true,
      branch: 'task/one',
      paths: ['src/app.ts'],
      claimError: null,
      openPrOverlaps: [],
    });
  }
  assert.ok(calls.length > 0);
  assert.ok(calls.every((c) => c.method === 'GET'));
  assert.equal(existsSync(join(cwd, '.git', receiptName(input))), false);
  assert.equal((await store.read()).state.claims.length, 0);
});

test('claim --dry-run catches active-state overlap and open-PR overlap (directory containment and AGENTS/CLAUDE alias)', async (t) => {
  const { store } = gitApi(t);
  await store.init(emptyState(9));
  await store.update((s) => change(s, 'claim', makeClaim({ role: 'builder-other', slice: 'held', branch: 'task/held', paths: ['src/'] }), now, 'g1'));

  const cwd = worktreeFixture(t, 'task/one');
  const file = join(cwd, 'claim.json');
  const input = makeClaim({ paths: ['src/', 'CLAUDE.md'] });
  writeFileSync(file, JSON.stringify(input));

  const prs = [
    { number: 201, title: 'Touches src child', draft: false, html_url: 'https://github.com/org/repo/pull/201', head: { ref: 'task/pr-dir' } },
    { number: 202, title: 'Touches AGENTS.md', draft: true, html_url: 'https://github.com/org/repo/pull/202', head: { ref: 'task/pr-alias' } },
  ];
  const filesByPr = {
    201: [{ filename: 'src/nested/mod.ts' }],
    202: [{ filename: 'AGENTS.md' }],
  };
  const { api, calls } = mockPrApi(prs, filesByPr, store.api);

  let report;
  await assert.rejects(
    run(['claim', '--dry-run', file], { api, cwd, output: (s) => { report = JSON.parse(s); } }),
    /paths overlap builder-other\/held/,
  );
  assert.equal(report.dryRun, true);
  assert.equal(report.ok, false);
  assert.match(report.claimError, /paths overlap builder-other\/held/);
  assert.equal(report.openPrOverlaps.length, 2);
  assert.deepEqual(report.openPrOverlaps[0], {
    number: 201,
    title: 'Touches src child',
    branch: 'task/pr-dir',
    url: 'https://github.com/org/repo/pull/201',
    draft: false,
    paths: ['src/nested/mod.ts'],
  });
  assert.deepEqual(report.openPrOverlaps[1], {
    number: 202,
    title: 'Touches AGENTS.md',
    branch: 'task/pr-alias',
    url: 'https://github.com/org/repo/pull/202',
    draft: true,
    paths: ['AGENTS.md'],
  });
  assert.ok(calls.every((c) => c.method === 'GET'));
  assert.equal(existsSync(join(cwd, '.git', receiptName(input))), false);
});

test('claim --dry-run enforces branch match and valid flag usage', async (t) => {
  const { store } = gitApi(t);
  await store.init(emptyState(9));
  const cwd = worktreeFixture(t, 'task/actual');
  const file = join(cwd, 'claim.json');
  writeFileSync(file, JSON.stringify(makeClaim({ branch: 'task/wrong' })));

  await assert.rejects(run(['claim', '--dry-run', file], { api: store.api, cwd, output: () => {} }), /branch must match/);
  await assert.rejects(run(['claim', '--dry-run'], { api: store.api, cwd, output: () => {} }), /Commands:/);
});

test('check-prs paginates PRs and files, checks previous_filename, supports --exclude-branch and --json', async (t) => {
  const cwd = worktreeFixture(t, 'task/one');
  const fillerPrs = Array.from({ length: 100 }, (_, i) => ({
    number: i + 1,
    title: `Filler ${i + 1}`,
    draft: false,
    html_url: `https://github.com/org/repo/pull/${i + 1}`,
    head: { ref: `task/filler-${i + 1}` },
  }));
  const targetPr = {
    number: 101,
    title: 'Rename on page 2',
    draft: true,
    html_url: 'https://github.com/org/repo/pull/101',
    head: { ref: 'task/rename-pr' },
  };
  const fillerFiles = Array.from({ length: 100 }, (_, i) => ({ filename: `unrelated/f${i}.ts` }));
  const filesByPr = {
    101: [...fillerFiles, { filename: 'src/moved.ts', previous_filename: 'src/app.ts' }],
  };
  const { api, calls } = mockPrApi([...fillerPrs, targetPr], filesByPr);

  let jsonOut;
  await assert.rejects(
    run(['check-prs', '--json', 'src/app.ts'], { api, cwd, output: (s) => { jsonOut = JSON.parse(s); } }),
    /open PR overlap: #101 \(task\/rename-pr\)/,
  );
  assert.equal(jsonOut.ok, false);
  assert.deepEqual(jsonOut.paths, ['src/app.ts']);
  assert.equal(jsonOut.openPrOverlaps.length, 1);
  assert.deepEqual(jsonOut.openPrOverlaps[0].paths, ['src/app.ts']);
  assert.ok(calls.some((c) => c.path === 'pulls?state=open&per_page=100&page=2'));
  assert.ok(calls.some((c) => c.path === 'pulls/101/files?per_page=100&page=2'));
  assert.ok(calls.every((c) => c.method === 'GET'));

  // --exclude-branch clears the collision
  let clearOut;
  await run(['check-prs', '--json', '--exclude-branch', 'task/rename-pr', 'src/app.ts'], {
    api,
    cwd,
    output: (s) => { clearOut = JSON.parse(s); },
  });
  assert.deepEqual(clearOut, {
    ok: true,
    paths: ['src/app.ts'],
    excludeBranch: 'task/rename-pr',
    openPrOverlaps: [],
  });

  // Human-readable output when clear and on overlap
  let textClear = '';
  await run(['check-prs', '--exclude-branch=task/rename-pr', 'src/**'], { api, cwd, output: (s) => { textClear = s; } });
  assert.match(textClear, /No open PR overlaps for src\//);

  let textHit = '';
  await assert.rejects(
    run(['check-prs', 'src/app.ts'], { api, cwd, output: (s) => { textHit = s; } }),
    /open PR overlap/,
  );
  assert.match(textHit, /#101 \[draft\] \(task\/rename-pr\): Rename on page 2/);
});

test('findOpenPrOverlaps returns empty immediately for empty paths', async () => {
  const calls = [];
  const overlaps = await findOpenPrOverlaps(async (...a) => { calls.push(a); return []; }, []);
  assert.deepEqual(overlaps, []);
  assert.equal(calls.length, 0);
});

test('findOpenPrOverlaps does not exclude fork PRs with the same branch name (B1)', async () => {
  const prs = [
    {
      number: 50,
      title: 'Same-repo own PR',
      draft: false,
      html_url: 'https://github.com/acme/app/pull/50',
      head: { ref: 'task/one', repo: { id: 1, full_name: 'acme/app' } },
      base: { repo: { id: 1, full_name: 'acme/app' } },
    },
    {
      number: 51,
      title: 'Fork PR on same branch name',
      draft: false,
      html_url: 'https://github.com/acme/app/pull/51',
      head: { ref: 'task/one', repo: { id: 2, full_name: 'forker/app' } },
      base: { repo: { id: 1, full_name: 'acme/app' } },
    },
  ];
  const { api } = mockPrApi(prs, {
    50: [{ filename: 'src/app.ts' }],
    51: [{ filename: 'src/app.ts' }],
  });
  const hits = await findOpenPrOverlaps(api, ['src/app.ts'], { excludeBranch: 'task/one' });
  assert.deepEqual(hits.map((h) => h.number), [51]);
});

test('findOpenPrOverlaps fails closed when a PR file list is truncated past 3,000 files (B2)', async () => {
  const prs = [{ number: 77, title: 'Huge PR', draft: false, head: { ref: 'task/huge' } }];
  const api = async (method, path) => {
    assert.equal(method, 'GET');
    if (path.startsWith('pulls?state=open')) return path.includes('page=1') ? prs : [];
    if (path.startsWith('pulls/77/files')) {
      const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
      return Array.from({ length: 100 }, (_, i) => ({ filename: `other/p${page}_f${i}.ts` }));
    }
    if (path === 'pulls/77') return { number: 77, changed_files: 3001 };
    throw new Error(`unexpected ${path}`);
  };
  await assert.rejects(
    findOpenPrOverlaps(api, ['src/app.ts']),
    /open PR #77 file list truncated \(3000 of 3001 files\); cannot verify overlap/,
  );
});

test('findOpenPrOverlaps matches valid Git paths longer than 240 characters (B3)', async () => {
  const longPath = `src/${'directory/'.repeat(24)}app.ts`;
  assert.ok(longPath.length > 240);
  const prs = [{ number: 88, title: 'Deep path', draft: false, head: { ref: 'task/deep' } }];
  const { api } = mockPrApi(prs, { 88: [{ filename: longPath }] });
  const hits = await findOpenPrOverlaps(api, ['src/']);
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0].paths, [longPath]);
});

const LIST = 'packages/api/tests/shared.list';
const appended = (filename = LIST) => ({ filename, status: 'modified', additions: 1, deletions: 0 });
const pr = (number) => ({ number, title: `PR ${number}`, draft: false, html_url: `https://github.com/org/repo/pull/${number}`, head: { ref: `task/pr-${number}` } });
const withSharedList = (t) => {
  const prev = process.env.CIRCUIT_SHARED_PATHS;
  process.env.CIRCUIT_SHARED_PATHS = LIST;
  t.after(() => { if (prev === undefined) delete process.env.CIRCUIT_SHARED_PATHS; else process.env.CIRCUIT_SHARED_PATHS = prev; });
};

test('findOpenPrOverlaps skips lines added to a shared path, by the file and by its directory', async (t) => {
  withSharedList(t);
  const { api } = mockPrApi([pr(301), pr(302)], { 301: [appended()], 302: [appended(), { filename: 'packages/api/tests/a.test.ts', status: 'added', deletions: 0 }] });
  assert.deepEqual(await findOpenPrOverlaps(api, [LIST]), []);
  const hits = await findOpenPrOverlaps(api, ['packages/api/tests/']);
  assert.deepEqual(hits.map((h) => [h.number, h.paths]), [[302, ['packages/api/tests/a.test.ts']]]);
});

test('findOpenPrOverlaps still counts a shared path deleted from, edited, renamed or removed, and unshared appends', async (t) => {
  withSharedList(t);
  const files = {
    311: [{ ...appended(), additions: 2, deletions: 1 }],
    312: [{ filename: LIST, previous_filename: 'packages/api/tests/old.list', status: 'renamed', deletions: 0 }],
    313: [{ filename: 'packages/api/tests/new.list', previous_filename: LIST, status: 'renamed', deletions: 0 }],
    314: [appended('packages/api/tests/other.list')],
    // Each condition holds on its own: a removal with no lines, and a listed previous name.
    315: [{ filename: LIST, status: 'removed', deletions: 0 }],
    316: [{ ...appended(), previous_filename: 'packages/api/tests/old.list' }],
  };
  const { api } = mockPrApi(Object.keys(files).map(Number).map(pr), files);
  const hits = await findOpenPrOverlaps(api, [LIST]);
  assert.deepEqual(hits.map((h) => [h.number, h.paths]), [[311, [LIST]], [312, [LIST]], [313, [LIST]], [315, [LIST]], [316, [LIST]]]);
  const byDirectory = await findOpenPrOverlaps(api, ['packages/api/tests/']);
  assert.deepEqual(byDirectory.map((h) => h.number), [311, 312, 313, 314, 315, 316]);
  assert.deepEqual((await findOpenPrOverlaps(api, ['packages/api/tests/other.list'])).map((h) => h.number), [314]);
});

test('claim --dry-run accepts a shared path another claim and an open PR add lines to', async (t) => {
  withSharedList(t);
  const { store } = gitApi(t);
  await store.init(emptyState(9));
  await store.update((s) => change(s, 'claim', makeClaim({ role: 'builder-other', slice: 'held', branch: 'task/held', paths: [LIST] }), now, 'g1'));
  const cwd = worktreeFixture(t, 'task/one');
  const file = join(cwd, 'claim.json');
  writeFileSync(file, JSON.stringify(makeClaim({ paths: [LIST] })));
  const { api } = mockPrApi([pr(321)], { 321: [appended()] }, store.api);
  let report;
  await run(['claim', '--dry-run', file], { api, cwd, output: (s) => { report = JSON.parse(s); } });
  assert.deepEqual(report, { dryRun: true, ok: true, branch: 'task/one', paths: [LIST], claimError: null, openPrOverlaps: [] });
});
