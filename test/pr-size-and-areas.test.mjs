import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkSize,
  countLines,
  globToRegExp,
  labelGrant,
  leadRule,
  sizeReport,
  subtractMain,
} from '../src/tools/pr-size-and-areas.mjs';

const CONFIG = {
  warnAbove: 400,
  failAbove: 1500,
  rawMax: 800,
  testWeight: 0.5,
  exceptionLabel: 'size-exception',
  excluded: ['**/package-lock.json', '**/*.snap'],
  tests: ['**/*.test.mjs', 'test/**'],
  askOwner: ['auth/**', '.github/workflows/**'],
};

const apiFrom = (routes) => ({
  get: async (url) => {
    if (!(url in routes)) throw new Error(`GET ${url}: HTTP 404`);
    return { data: routes[url] };
  },
  paginate: async (url) => routes[url] ?? [],
});

test('globToRegExp and countLines split code, deletions, tests, excluded, and sensitive askOwner paths', () => {
  assert.equal(globToRegExp('auth/**').test('auth/session.ts'), true);
  assert.equal(globToRegExp('**/*.test.mjs').test('src/a.test.mjs'), true);
  const size = countLines([
    { filename: 'src/app.mjs', additions: 120, deletions: 30 },
    { filename: 'test/app.test.mjs', additions: 200, deletions: 0 },
    { filename: 'package-lock.json', additions: 9000, deletions: 100 },
    { filename: 'src/moved.mjs', previous_filename: 'auth/login.mjs', additions: 5, deletions: 5 },
  ], CONFIG);
  assert.equal(size.counted, 360);
  assert.equal(size.files, 3);
  assert.equal(size.left.length, 1);
  assert.deepEqual(size.split, { code: 125, tests: 200, deletions: 35 });
  assert.deepEqual(size.asks, ['auth/login.mjs']);
});

test('leadRule weights test lines at testWeight and enforces rawMax and sensitive paths', () => {
  const weightedOk = leadRule({ counted: 550, split: { code: 200, deletions: 50, tests: 300 }, asks: [] }, CONFIG);
  assert.equal(weightedOk.weighted, 400);
  assert.equal(weightedOk.over, false);
  assert.equal(weightedOk.overRaw, false);

  const rawTooBig = leadRule({ counted: 850, split: { code: 100, deletions: 0, tests: 750 }, asks: [] }, CONFIG);
  assert.equal(rawTooBig.overRaw, true);
});

test('subtractMain drops files identically absorbed from main while keeping PR-modified files', () => {
  const files = [
    { filename: 'a.mjs', status: 'modified', patch: '@@ main @@' },
    { filename: 'b.mjs', status: 'modified', patch: '@@ pr + main @@' },
  ];
  const absorbed = [
    { filename: 'a.mjs', status: 'modified', patch: '@@ main @@' },
    { filename: 'b.mjs', status: 'modified', patch: '@@ main only @@' },
  ];
  assert.deepEqual(subtractMain(files, absorbed).map((f) => f.filename), ['b.mjs']);
});

test('checkSize handles ok, fail, human-approver exception, and bot-applied exception rejection', async () => {
  const pull = {
    number: 10,
    body: '',
    changed_files: 1,
    additions: 1600,
    deletions: 0,
    base: { sha: 'base1' },
    head: { sha: 'head1' },
    labels: [{ name: 'size-exception' }],
  };
  const files = [{ filename: 'src/big.mjs', additions: 1600, deletions: 0 }];

  const humanOk = await checkSize(apiFrom({
    '/pulls/10': pull,
    '/pulls/10/files': files,
    '/issues/10/events': [{ event: 'labeled', label: { name: 'size-exception' }, actor: { id: 77, login: 'alice', type: 'User' } }],
  }), 10, CONFIG, [77]);
  assert.equal(humanOk.level, 'excepted');
  assert.match(sizeReport(humanOk, CONFIG), /holds/);

  const botRejected = await checkSize(apiFrom({
    '/pulls/10': pull,
    '/pulls/10/files': files,
    '/issues/10/events': [{ event: 'labeled', label: { name: 'size-exception' }, actor: { id: 77, login: 'circuit-builders[bot]', type: 'Bot' } }],
  }), 10, CONFIG, [77]);
  assert.equal(botRejected.level, 'fail');
  assert.equal(labelGrant([{ event: 'labeled', label: { name: 'size-exception' }, actor: { id: 77 } }], 'size-exception').id, 77);
});
