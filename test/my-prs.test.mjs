import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMyPrStatus,
  classifyVerdict,
  formatMarkdown,
  parseArgs,
  runCli,
} from '../src/tools/my-prs.mjs';

const REPO = 'acme/app';
const VERIFIER_BOT_ID = 424242;
const SHA_A = `abcdef1${'0'.repeat(33)}`;
const SHA_B = `abcdef1${'1'.repeat(33)}`;
const SHA_OLD = `1234567${'0'.repeat(33)}`;
const BOT = { id: VERIFIER_BOT_ID, login: 'circuit-verifier[bot]' };
const SPOOF = { id: 999999, login: 'circuit-verifier[bot]' };

test('classifyVerdict reuses verdictsIn and distinguishes pass, fail, stale, none, and spoofed comments', () => {
  const cases = [
    ['PASS at current head', SHA_A, [{ user: BOT, body: `VERIFY #10 abcdef1: PASS\nhead: ${SHA_A}; round: 1` }], 'pass', 'PASS'],
    ['FAIL at current head', SHA_A, [{ user: BOT, body: `VERIFY #10 abcdef1: FAIL\nhead: ${SHA_A}; round: 1` }], 'fail', 'FAIL'],
    ['stale when PR moved past verdict head', SHA_A, [{ user: BOT, body: `VERIFY #10 1234567: PASS\nhead: ${SHA_OLD}; round: 1` }], 'stale', 'PASS'],
    ['stale when 7-char prefix collides with different full recorded head', SHA_B, [{ user: BOT, body: `VERIFY #10 abcdef1: PASS\nhead: ${SHA_A}; round: 1` }], 'stale', 'PASS'],
    ['stale when paragraph break precedes recorded head (B3)', SHA_B, [{ user: BOT, body: `VERIFY #10 abcdef1: PASS\n\nhead: ${SHA_A}; round: 1` }], 'stale', 'PASS'],
    ['spoofed non-verifier comment ignored', SHA_A, [{ user: SPOOF, body: 'VERIFY #10 abcdef1: PASS' }], 'none', null],
    ['no verdict comments', SHA_A, [{ user: BOT, body: 'unrelated note' }], 'none', null],
  ];
  for (const [label, head, comments, status, lastVerdict] of cases) {
    const res = classifyVerdict(10, head, comments, VERIFIER_BOT_ID);
    assert.equal(res.status, status, `${label}: status`);
    assert.equal(res.lastVerdict, lastVerdict, `${label}: lastVerdict`);
  }
});

test('buildMyPrStatus joins all claims per branch, excludes deleted/other forks, and projects queue labels', () => {
  const claims = [
    { role: 'builder-a', slice: 'first', issue: 100, branch: 'agent/a/s1', status: 'active', paths: ['a.mjs'] },
    { role: 'builder-a', slice: 'second', issue: 100, branch: 'agent/a/s1', status: 'active', paths: ['c.mjs'] },
    { role: 'builder-a', slice: 'no-pr', issue: 101, branch: 'agent/a/no-pr', status: 'paused', paths: ['b.mjs'] },
  ];
  const openPrs = [
    { number: 10, state: 'open', draft: false, html_url: `https://github.com/${REPO}/pull/10`, head: { ref: 'agent/a/s1', sha: SHA_A, repo: { full_name: REPO } }, labels: [{ name: 'merge-queue' }, { name: 'merge-queue-blocked' }] },
    { number: 11, state: 'open', draft: false, html_url: `https://github.com/${REPO}/pull/11`, head: { ref: 'agent/a/s1', sha: SHA_A, repo: { full_name: 'fork/app' } }, labels: [] },
    // Deleted fork owned by org (head.repo === null) must be excluded
    { number: 12, state: 'open', draft: false, html_url: `https://github.com/${REPO}/pull/12`, head: { ref: 'agent/a/no-pr', sha: SHA_A, repo: null, user: { login: 'acme' } }, labels: [] },
  ];
  const report = buildMyPrStatus({
    claims,
    openPrs,
    commentsByPr: { 10: [{ user: BOT, body: `VERIFY #10 abcdef1: PASS\nhead: ${SHA_A}` }] },
    all: true,
    repo: REPO,
    verifierBotId: VERIFIER_BOT_ID,
    nowIso: '2026-12-13T07:00:00Z',
  });
  assert.equal(report.informational, true);
  assert.equal(report.prs.length, 1);
  assert.deepEqual(
    { pr: report.prs[0].pr, claims: report.prs[0].claims, verdict: report.prs[0].verdict, queueState: report.prs[0].queueState, queued: report.prs[0].queued, queueBlocked: report.prs[0].queueBlocked },
    { pr: 10, claims: ['builder-a/first', 'builder-a/second'], verdict: 'pass', queueState: 'blocked', queued: true, queueBlocked: true },
  );
  assert.equal(report.claimsWithoutPr.length, 1);
  assert.equal(report.claimsWithoutPr[0].claim, 'builder-a/no-pr');
  const md = formatMarkdown(report);
  assert.match(md, /informational — gates nothing/);
  assert.match(md, /builder-a\/first, builder-a\/second/);
  assert.match(md, /\[#10\]\(https:\/\/github\.com\/acme\/app\/pull\/10\)/);
});

test('parseArgs & runCli handle --json, --markdown, --help, auto-branch, and errors', async () => {
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseArgs(['--repo', 'bad']), /invalid --repo/);

  let out = '', err = '';
  const code = await runCli(['--json', '--repo', REPO], {
    verifierBotId: VERIFIER_BOT_ID,
    currentBranch: () => 'agent/a/s1',
    loadState: async () => ({ claims: [{ role: 'builder-a', slice: 's1', issue: 100, branch: 'agent/a/s1', status: 'active', paths: ['a.mjs'] }] }),
    loadOpenPrs: async () => [{ number: 10, state: 'open', html_url: `https://github.com/${REPO}/pull/10`, head: { ref: 'agent/a/s1', sha: SHA_A, repo: { full_name: REPO } }, labels: [{ name: 'merge-queue' }] }],
    loadComments: async () => [{ user: BOT, body: `VERIFY #10 abcdef1: FAIL\nhead: ${SHA_A}` }],
    nowIso: '2026-12-13T07:00:00Z',
    stdout: { write(s) { out += s; } },
    stderr: { write(s) { err += s; } },
  });
  assert.equal(code, 0);
  assert.equal(err, '');
  const parsed = JSON.parse(out);
  assert.equal(parsed.prs[0].verdict, 'fail');
  assert.equal(parsed.prs[0].queueState, 'queued');

  let badErr = '';
  assert.equal(await runCli(['--unknown'], { stdout: { write() {} }, stderr: { write(s) { badErr += s; } } }), 2);
  assert.match(badErr, /Usage:/);
});
