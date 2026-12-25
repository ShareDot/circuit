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

test('classifyPrForWatch skips drafts, verified heads, pending CI, and failed CI, and allows green unverified PRs', () => {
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
      requireCi: false,
    }),
    { eligible: true, reason: 'eligible' },
  );
});

test('sweepRepo and runWatchVerifier --once verify eligible PRs, skip ineligible ones, and handle errors per PR', async () => {
  const prs = [
    { number: 1, draft: true, head: { sha: '1'.repeat(40) } },
    { number: 2, draft: false, head: { sha: '2'.repeat(40) } }, // already verified
    { number: 3, draft: false, head: { sha: '3'.repeat(40) } }, // eligible -> PASS
    { number: 4, draft: false, head: { sha: '4'.repeat(40) } }, // ci pending
  ];
  const fetchImpl = async (url) => {
    if (url.includes('/pulls?state=open')) return { ok: true, status: 200, headers: new Headers(), json: async () => prs };
    if (url.includes(`/commits/${'2'.repeat(40)}/statuses`)) {
      return { ok: true, status: 200, headers: new Headers(), json: async () => [{ context: 'verify', state: 'success' }] };
    }
    if (url.includes('/statuses')) return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    if (url.includes(`/commits/${'4'.repeat(40)}/check-runs`)) {
      return { ok: true, status: 200, json: async () => ({ check_runs: [{ name: 'test', status: 'in_progress', conclusion: null }] }) };
    }
    if (url.includes('/check-runs')) {
      return { ok: true, status: 200, json: async () => ({ check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const verifiedPrs = [];
  const verifyFn = async ({ repo, prNumber, env }) => {
    verifiedPrs.push({ repo, prNumber, provider: env.CIRCUIT_VERIFIER_PROVIDER });
    return { round: 1, result: { verdict: 'PASS' }, modelInfo: { provider: 'codex-cli', model: 'gpt-6.1-sol:medium' } };
  };

  // Dry-run does not invoke verifyFn
  const dryResults = await sweepRepo({
    repo: 'acme/app',
    token: 'ghs_test',
    provider: 'codex-cli',
    dryRun: true,
    fetchImpl,
    verifyFn,
  });
  assert.equal(verifiedPrs.length, 0);
  assert.equal(dryResults.find((r) => r.pr === 3).action, 'would-verify');

  // Live --once sweep via runWatchVerifier
  const lines = [];
  const res = await runWatchVerifier(
    ['--repos', 'acme/app', '--provider', 'codex-cli', '--once', '--json'],
    {
      env: {},
      fetchImpl,
      verifyFn,
      resolveToken: async ({ role }) => {
        assert.equal(role, 'verifier');
        return { token: 'ghs_minted', provider: 'github-app' };
      },
      output: (s) => lines.push(s),
    },
  );
  assert.equal(res.exitCode, 0);
  assert.deepEqual(verifiedPrs, [{ repo: 'acme/app', prNumber: 3, provider: 'codex-cli' }]);
  const parsed = JSON.parse(lines.join('\n'));
  assert.equal(parsed.results.find((r) => r.pr === 1).reason, 'draft');
  assert.equal(parsed.results.find((r) => r.pr === 2).reason, 'already-verified');
  assert.equal(parsed.results.find((r) => r.pr === 3).action, 'verified');
  assert.equal(parsed.results.find((r) => r.pr === 4).reason, 'ci-pending');
});
