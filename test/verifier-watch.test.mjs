import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyPrForWatch,
  parseArgs,
  runWatchVerifier,
  sweepRepo,
} from '../src/verifier/watch.mjs';

test('parseArgs validates repos, provider, interval, and boolean flags', () => {
  const opts = parseArgs([
    '--repos', 'acme/app,acme/web',
    '--provider', 'codex-cli',
    '--model', 'gpt-6.1-sol',
    '--effort', 'medium',
    '--interval', '30',
    '--once',
    '--dry-run',
    '--no-require-ci',
    '--json',
  ]);
  assert.deepEqual(opts.repos, ['acme/app', 'acme/web']);
  assert.equal(opts.provider, 'codex-cli');
  assert.equal(opts.model, 'gpt-6.1-sol');
  assert.equal(opts.effort, 'medium');
  assert.equal(opts.intervalSeconds, 30);
  assert.equal(opts.once, true);
  assert.equal(opts.dryRun, true);
  assert.equal(opts.requireCi, false);
  assert.equal(opts.json, true);

  assert.throws(() => parseArgs(['--interval', '5']), /interval/);
  assert.throws(() => parseArgs(['--provider', 'invalid']), /provider/);
  assert.throws(() => parseArgs(['--repos', 'bad-slug']), /invalid repository slug/);
});

test('classifyPrForWatch evaluates drafts, verify status, check-runs, and latest commit-status CI per context', () => {
  const pr = { number: 1, draft: false, head: { sha: 'a'.repeat(40) } };
  assert.deepEqual(classifyPrForWatch({ pr: { ...pr, draft: true } }), { eligible: false, reason: 'draft' });
  assert.deepEqual(
    classifyPrForWatch({ pr, statuses: [{ context: 'verify', state: 'success' }] }),
    { eligible: false, reason: 'already-verified', state: 'success' },
  );
  assert.deepEqual(
    classifyPrForWatch({ pr, checkRuns: [{ name: 'test', status: 'in_progress', conclusion: null }] }),
    { eligible: false, reason: 'ci-pending' },
  );
  assert.deepEqual(
    classifyPrForWatch({ pr, checkRuns: [{ name: 'test', status: 'completed', conclusion: 'failure' }] }),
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
  // --no-require-ci bypasses pending/failed CI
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

test('sweepRepo fails closed on lookup errors, paginates check-runs, guards changed heads, and isolates per-PR verifier errors', async () => {
  const prs = [
    { number: 1, draft: false, head: { sha: '1'.repeat(40) } }, // status lookup fails -> fail closed
    { number: 2, draft: false, head: { sha: '2'.repeat(40) } }, // failing check-run on page 2 -> ci-failed
    { number: 3, draft: false, head: { sha: '3'.repeat(40) } }, // head changes before verify -> head-changed
    { number: 4, draft: false, head: { sha: '4'.repeat(40) } }, // verifyFn throws -> error
    { number: 5, draft: false, head: { sha: '5'.repeat(40) } }, // eligible -> PASS
  ];
  const hundredGreen = Array.from({ length: 100 }, (_, i) => ({ name: `c-${i}`, status: 'completed', conclusion: 'success' }));

  const fetchImpl = async (url) => {
    if (url.includes('/pulls?state=open')) return { ok: true, status: 200, headers: new Headers(), json: async () => prs };
    if (url.includes(`/commits/${'1'.repeat(40)}/statuses`)) return { ok: false, status: 500, text: async () => 'boom' };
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
    if (url.endsWith('/pulls/3')) return { ok: true, status: 200, json: async () => ({ number: 3, head: { sha: '9'.repeat(40) } }) };
    if (url.endsWith('/pulls/4')) return { ok: true, status: 200, json: async () => ({ number: 4, head: { sha: '4'.repeat(40) } }) };
    if (url.endsWith('/pulls/5')) return { ok: true, status: 200, json: async () => ({ number: 5, head: { sha: '5'.repeat(40) } }) };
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
      model: 'gpt-6.1-sol:medium',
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
  assert.equal(results.find((r) => r.pr === 5).reviewer, 'codex-cli/gpt-6.1-sol:medium');
  assert.deepEqual(called.map((c) => c.prNumber), [4, 5]);
});

test('runWatchVerifier isolates repository failures so subsequent repos still run', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/repos/acme/broken/pulls')) return { ok: false, status: 404, text: async () => 'not found' };
    if (url.includes('/repos/acme/healthy/pulls?state=open')) {
      return { ok: true, status: 200, headers: new Headers(), json: async () => [{ number: 7, draft: false, head: { sha: '7'.repeat(40) } }] };
    }
    if (url.includes('/statuses')) return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    if (url.includes('/check-runs')) {
      return { ok: true, status: 200, json: async () => ({ total_count: 1, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] }) };
    }
    if (url.endsWith('/pulls/7')) return { ok: true, status: 200, json: async () => ({ number: 7, head: { sha: '7'.repeat(40) } }) };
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
        model: 'gpt-6.1-sol:medium',
      }),
      output: (s) => lines.push(s),
    },
  );

  assert.equal(res.exitCode, 1);
  const parsed = JSON.parse(lines.join('\n'));
  assert.equal(parsed.results.find((r) => r.repo === 'acme/broken').action, 'error');
  assert.equal(parsed.results.find((r) => r.repo === 'acme/healthy' && r.pr === 7).action, 'verified');
});
