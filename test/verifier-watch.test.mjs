import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyPrForWatch,
  listAllCheckRuns,
  parseArgs,
  runWatchVerifier,
  sweepRepo,
} from '../src/verifier/watch.mjs';

test('parseArgs validates repos, provider, interval, and boolean flags', () => {
  const opts = parseArgs([
    '--repos', 'acme/app,acme/web',
    '--provider', 'codex-cli',
    '--model', 'gpt-6.2-sol',
    '--effort', 'medium',
    '--interval', '30',
    '--once',
    '--dry-run',
    '--no-require-ci',
    '--json',
  ]);
  assert.deepEqual(opts.repos, ['acme/app', 'acme/web']);
  assert.equal(opts.provider, 'codex-cli');
  assert.equal(opts.model, 'gpt-6.2-sol');
  assert.equal(opts.effort, 'medium');
  assert.equal(opts.intervalSeconds, 30);
  assert.equal(opts.once, true);
  assert.equal(opts.dryRun, true);
  assert.equal(opts.requireCi, false);
  assert.equal(opts.json, true);

  assert.throws(() => parseArgs(['--interval', '5']), /interval/);
  assert.throws(() => parseArgs(['--interval', '2147484']), /interval/);
  assert.throws(() => parseArgs(['--provider', 'invalid']), /provider/);
  assert.throws(() => parseArgs(['--repos', 'bad-slug']), /invalid repository slug/);
});

test('classifyPrForWatch evaluates drafts, pending/completed verify status, check-runs, and latest commit-status CI per context', () => {
  const pr = { number: 1, draft: false, head: { sha: 'a'.repeat(40) } };
  assert.deepEqual(classifyPrForWatch({ pr: { ...pr, draft: true } }), { eligible: false, reason: 'draft' });
  assert.deepEqual(
    classifyPrForWatch({ pr, statuses: [{ context: 'verify', state: 'pending' }] }),
    { eligible: false, reason: 'verify-pending', state: 'pending' },
  );
  assert.deepEqual(
    classifyPrForWatch({ pr, statuses: [{ context: 'verify', state: 'success' }] }),
    { eligible: false, reason: 'already-verified', state: 'success' },
  );
  // Empty CI checks/statuses -> ci-missing (do not review before CI registers)
  assert.deepEqual(
    classifyPrForWatch({ pr, statuses: [], checkRuns: [] }),
    { eligible: false, reason: 'ci-missing' },
  );
  assert.deepEqual(
    classifyPrForWatch({ pr, checkRuns: [{ name: 'test', status: 'in_progress', conclusion: null }] }),
    { eligible: false, reason: 'ci-pending' },
  );
  assert.deepEqual(
    classifyPrForWatch({ pr, checkRuns: [{ name: 'test', status: 'completed', conclusion: 'failure' }] }),
    { eligible: false, reason: 'ci-failed' },
  );
  assert.deepEqual(
    classifyPrForWatch({ pr, checkRuns: [{ name: 'test', status: 'completed', conclusion: 'stale' }] }),
    { eligible: false, reason: 'ci-failed' },
  );
  // Commit-status-based CI: pending or failure blocks, newer success supersedes older failure
  assert.deepEqual(
    classifyPrForWatch({ pr, statuses: [{ context: 'ci/build', state: 'pending' }] }),
    { eligible: false, reason: 'ci-pending' },
  );
  assert.deepEqual(
    classifyPrForWatch({ pr, statuses: [{ context: 'ci/build', state: 'error' }] }),
    { eligible: false, reason: 'ci-failed' },
  );
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      statuses: [
        { context: 'ci/build', state: 'success' },
        { context: 'ci/build', state: 'failure' },
      ],
    }),
    { eligible: true, reason: 'eligible' },
  );
  // Ignores verifier's own check run and accepts green CI
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      checkRuns: [
        { name: 'test', status: 'completed', conclusion: 'success' },
        { name: 'verifier', status: 'completed', conclusion: 'failure' },
      ],
    }),
    { eligible: true, reason: 'eligible' },
  );
  // Required checks: blocks until every required check has registered, and does not ignore a required check named `verifier`
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      checkRuns: [{ name: 'test', status: 'completed', conclusion: 'success' }],
      requiredChecks: ['test', 'lint'],
    }),
    { eligible: false, reason: 'ci-missing', missingCheck: 'lint' },
  );
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      checkRuns: [
        { name: 'test', status: 'completed', conclusion: 'success' },
        { name: 'verifier', status: 'completed', conclusion: 'failure' },
      ],
      requiredChecks: ['test', 'verifier'],
    }),
    { eligible: false, reason: 'ci-failed' },
  );
  // --no-require-ci bypasses missing/pending/failed CI
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      checkRuns: [{ name: 'test', status: 'in_progress', conclusion: null }],
      statuses: [{ context: 'ci/build', state: 'failure' }],
      requireCi: false,
    }),
    { eligible: true, reason: 'eligible' },
  );
});

test('listAllCheckRuns fails closed on maxPages truncation and on short pages with higher total_count', async () => {
  const fullPage = Array.from({ length: 100 }, (_, i) => ({ name: `c-${i}`, status: 'completed', conclusion: 'success' }));
  await assert.rejects(
    () => listAllCheckRuns({ request: async () => ({ total_count: 350, check_runs: fullPage }) }, 'a'.repeat(40), { maxPages: 2 }),
    /check-runs pagination truncated after 2 pages/,
  );
  await assert.rejects(
    () => listAllCheckRuns({ request: async () => ({ total_count: 5, check_runs: [{ name: 'c-1', status: 'completed', conclusion: 'success' }] }) }, 'a'.repeat(40)),
    /check-runs pagination incomplete: fetched 1 of 5/,
  );
});

test('sweepRepo fails closed on lookup errors, paginates check-runs, guards races/overlaps, and isolates per-PR verifier errors', async () => {
  const prs = [
    { number: 1, draft: false, head: { sha: '1'.repeat(40) } }, // status lookup fails -> fail closed
    { number: 2, draft: false, head: { sha: '2'.repeat(40) } }, // failing check-run on page 2 -> ci-failed
    { number: 3, draft: false, head: { sha: '3'.repeat(40) } }, // head changes before verify -> head-changed
    { number: 4, draft: false, head: { sha: '4'.repeat(40) } }, // verifyFn throws -> error
    { number: 5, draft: false, head: { sha: '5'.repeat(40) } }, // eligible -> claims pending + PASS
    { number: 6, draft: false, head: { sha: '6'.repeat(40) } }, // converted to draft before verify -> draft
    { number: 7, draft: false, head: { sha: '7'.repeat(40) } }, // closed before verify -> closed
    { number: 8, draft: false, head: { sha: '8'.repeat(40) } }, // overlapping sweep claims pending before recheck -> verify-pending
  ];
  const hundredGreen = Array.from({ length: 100 }, (_, i) => ({ name: `c-${i}`, status: 'completed', conclusion: 'success' }));
  let pr8StatusReads = 0;
  const claimedHeads = [];

  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'POST' && url.includes('/statuses/')) {
      claimedHeads.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 201, json: async () => ({}) };
    }
    if (url.includes('/pulls?state=open')) return { ok: true, status: 200, headers: new Headers(), json: async () => prs };
    if (url.includes(`/commits/${'1'.repeat(40)}/statuses`)) return { ok: false, status: 500, text: async () => 'boom' };
    if (url.includes(`/commits/${'8'.repeat(40)}/statuses`)) {
      pr8StatusReads += 1;
      const body = pr8StatusReads === 1 ? [] : [{ context: 'verify', state: 'pending' }];
      return { ok: true, status: 200, headers: new Headers(), json: async () => body };
    }
    if (url.includes('/statuses')) return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    if (url.includes(`/commits/${'2'.repeat(40)}/check-runs`) && url.includes('&page=1')) {
      return { ok: true, status: 200, json: async () => ({ total_count: 101, check_runs: hundredGreen }) };
    }
    if (url.includes(`/commits/${'2'.repeat(40)}/check-runs`) && url.includes('&page=2')) {
      return { ok: true, status: 200, json: async () => ({ total_count: 101, check_runs: [{ name: 'late-fail', status: 'completed', conclusion: 'failure' }] }) };
    }
    if (url.includes('/check-runs')) {
      return { ok: true, status: 200, json: async () => ({ total_count: 1, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] }) };
    }
    if (url.endsWith('/pulls/3')) return { ok: true, status: 200, json: async () => ({ number: 3, state: 'open', draft: false, head: { sha: '9'.repeat(40) } }) };
    if (url.endsWith('/pulls/4')) return { ok: true, status: 200, json: async () => ({ number: 4, state: 'open', draft: false, head: { sha: '4'.repeat(40) } }) };
    if (url.endsWith('/pulls/5')) return { ok: true, status: 200, json: async () => ({ number: 5, state: 'open', draft: false, head: { sha: '5'.repeat(40) } }) };
    if (url.endsWith('/pulls/6')) return { ok: true, status: 200, json: async () => ({ number: 6, state: 'open', draft: true, head: { sha: '6'.repeat(40) } }) };
    if (url.endsWith('/pulls/7')) return { ok: true, status: 200, json: async () => ({ number: 7, state: 'closed', draft: false, head: { sha: '7'.repeat(40) } }) };
    if (url.endsWith('/pulls/8')) return { ok: true, status: 200, json: async () => ({ number: 8, state: 'open', draft: false, head: { sha: '8'.repeat(40) } }) };
    throw new Error(`unexpected fetch ${url}`);
  };

  const called = [];
  const verifyFn = async ({ prNumber, expectedHead }) => {
    called.push({ prNumber, expectedHead });
    if (prNumber === 4) throw new Error('model timeout');
    return {
      prNumber,
      headSha: expectedHead,
      round: 1,
      result: { verdict: 'PASS' },
      provider: 'codex-cli',
      model: 'gpt-6.2-sol:medium',
    };
  };

  const results = await sweepRepo({
    repo: 'acme/app',
    token: 'ghs_test',
    provider: 'codex-cli',
    fetchImpl,
    verifyFn,
  });

  assert.equal(results.find((r) => r.pr === 1).action, 'error');
  assert.match(results.find((r) => r.pr === 1).error, /eligibility lookup failed/);
  assert.equal(results.find((r) => r.pr === 2).reason, 'ci-failed');
  assert.equal(results.find((r) => r.pr === 3).reason, 'head-changed');
  assert.equal(results.find((r) => r.pr === 4).action, 'error');
  assert.match(results.find((r) => r.pr === 4).error, /model timeout/);
  assert.equal(results.find((r) => r.pr === 5).action, 'verified');
  assert.equal(results.find((r) => r.pr === 5).reviewer, 'codex-cli/gpt-6.2-sol:medium');
  assert.equal(results.find((r) => r.pr === 6).reason, 'draft');
  assert.equal(results.find((r) => r.pr === 7).reason, 'closed');
  assert.equal(results.find((r) => r.pr === 8).reason, 'verify-pending');
  assert.deepEqual(called.map((c) => c.prNumber), [4, 5]);
  assert.equal(claimedHeads.some((c) => c.url.endsWith(`/statuses/${'5'.repeat(40)}`) && c.body.state === 'pending' && c.body.context === 'verify'), true);
});

test('sweepRepo with requireCi=false skips Check Runs API entirely', async () => {
  const fetchImpl = async (url, init = {}) => {
    if (url.includes('/check-runs')) throw new Error('check-runs API must not be called when requireCi=false');
    if (init.method === 'POST' && url.includes('/statuses/')) return { ok: true, status: 201, json: async () => ({}) };
    if (url.includes('/pulls?state=open')) {
      return { ok: true, status: 200, headers: new Headers(), json: async () => [{ number: 9, draft: false, head: { sha: '9'.repeat(40) } }] };
    }
    if (url.includes('/statuses')) return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    if (url.endsWith('/pulls/9')) return { ok: true, status: 200, json: async () => ({ number: 9, state: 'open', draft: false, head: { sha: '9'.repeat(40) } }) };
    throw new Error(`unexpected fetch ${url}`);
  };
  const results = await sweepRepo({
    repo: 'acme/app',
    token: 'ghs_test',
    requireCi: false,
    fetchImpl,
    verifyFn: async ({ prNumber, expectedHead }) => ({
      prNumber,
      headSha: expectedHead,
      round: 1,
      result: { verdict: 'PASS' },
      provider: 'codex-cli',
      model: 'gpt-6.2-sol:medium',
    }),
  });
  assert.equal(results[0].action, 'verified');
});

test('runWatchVerifier isolates repository failures so subsequent repos still run', async () => {
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'POST' && url.includes('/statuses/')) return { ok: true, status: 201, json: async () => ({}) };
    if (url.includes('/repos/acme/broken/pulls')) return { ok: false, status: 404, text: async () => 'not found' };
    if (url.includes('/repos/acme/healthy/pulls?state=open')) {
      return { ok: true, status: 200, headers: new Headers(), json: async () => [{ number: 7, draft: false, head: { sha: '7'.repeat(40) } }] };
    }
    if (url.includes('/statuses')) return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    if (url.includes('/check-runs')) {
      return { ok: true, status: 200, json: async () => ({ total_count: 1, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] }) };
    }
    if (url.endsWith('/pulls/7')) return { ok: true, status: 200, json: async () => ({ number: 7, state: 'open', draft: false, head: { sha: '7'.repeat(40) } }) };
    throw new Error(`unexpected fetch ${url}`);
  };

  const lines = [];
  const res = await runWatchVerifier(
    ['--repos', 'acme/broken,acme/healthy', '--provider', 'codex-cli', '--once', '--json'],
    {
      env: {},
      fetchImpl,
      resolveToken: async ({ role }) => {
        assert.equal(role, 'verifier');
        return { token: 'ghs_minted', provider: 'github-app' };
      },
      verifyFn: async ({ prNumber, expectedHead }) => ({
        prNumber,
        headSha: expectedHead,
        round: 1,
        result: { verdict: 'PASS' },
        provider: 'codex-cli',
        model: 'gpt-6.2-sol:medium',
      }),
      output: (s) => lines.push(s),
    },
  );

  assert.equal(res.exitCode, 1);
  const parsed = JSON.parse(lines.join('\n'));
  assert.equal(parsed.results.find((r) => r.repo === 'acme/broken').action, 'error');
  assert.equal(parsed.results.find((r) => r.repo === 'acme/healthy' && r.pr === 7).action, 'verified');
});
