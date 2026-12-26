import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acquireHeadLock,
  classifyPrForWatch,
  listAllCheckRuns,
  parseArgs,
  runWatchVerifier,
  sweepRepo,
} from '../src/verifier/watch.mjs';

const TRUSTED_BOT_ID = 42;
const TRUSTED_CREATOR = { id: TRUSTED_BOT_ID };

test('parseArgs validates repos, provider, interval, verifier-bot-id, and rejects flag-like values (B13)', () => {
  const opts = parseArgs([
    '--repos', 'acme/app,acme/web',
    '--provider', 'codex-cli',
    '--model', 'gpt-6.2-sol',
    '--effort', 'medium',
    '--verifier-bot-id', '42',
    '--verifier-slug', 'my-verifier',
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
  assert.equal(opts.verifierBotId, 42);
  assert.equal(opts.verifierSlug, 'my-verifier');
  assert.equal(opts.intervalSeconds, 30);
  assert.equal(opts.once, true);
  assert.equal(opts.dryRun, true);
  assert.equal(opts.requireCi, false);
  assert.equal(opts.json, true);

  assert.throws(() => parseArgs(['--interval', '5']), /interval/);
  assert.throws(() => parseArgs(['--interval', '2147484']), /interval/);
  assert.throws(() => parseArgs(['--provider', 'invalid']), /provider/);
  assert.throws(() => parseArgs(['--repos', 'bad-slug']), /invalid repository slug/);
  assert.throws(() => parseArgs(['--verifier-bot-id', '0']), /positive integer/);
  assert.throws(() => parseArgs(['--verifier-bot-id', 'abc']), /positive integer/);
  // B13: missing option value must not consume a following flag
  assert.throws(() => parseArgs(['--repos', 'acme/app', '--model', '--dry-run']), /--model requires a value/);
  assert.throws(() => parseArgs(['--repos', '--once']), /--repos requires a value/);
});

test('classifyPrForWatch enforces verifierBotId trust (B4), app-scoped verifier check filtering (B5), and required verify status (B6)', () => {
  const pr = { number: 1, draft: false, head: { sha: 'a'.repeat(40) } };
  const greenCi = [{ name: 'test', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }];

  assert.deepEqual(classifyPrForWatch({ pr: { ...pr, draft: true } }), { eligible: false, reason: 'draft' });

  // Trusted verify:pending and verify:success suppress review
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      statuses: [{ context: 'verify', state: 'pending', creator: TRUSTED_CREATOR }],
      verifierBotId: TRUSTED_BOT_ID,
    }),
    { eligible: false, reason: 'verify-pending', state: 'pending' },
  );
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      statuses: [{ context: 'verify', state: 'success', creator: TRUSTED_CREATOR }],
      verifierBotId: TRUSTED_BOT_ID,
    }),
    { eligible: false, reason: 'already-verified', state: 'success' },
  );

  // B4: with no trusted verifierBotId, or untrusted creator, verify:success does NOT suppress review
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      statuses: [{ context: 'verify', state: 'success', creator: { id: 999 } }],
      checkRuns: greenCi,
      verifierBotId: null,
    }),
    { eligible: true, reason: 'eligible' },
  );
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      statuses: [{ context: 'verify', state: 'success', creator: { id: 999 } }],
      checkRuns: greenCi,
      verifierBotId: TRUSTED_BOT_ID,
    }),
    { eligible: true, reason: 'eligible' },
  );
  // Trusted verify:success still wins even if an untrusted actor later posts verify:error
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      statuses: [
        { context: 'verify', state: 'error', creator: { id: 999 } },
        { context: 'verify', state: 'success', creator: TRUSTED_CREATOR },
      ],
      checkRuns: greenCi,
      verifierBotId: TRUSTED_BOT_ID,
    }),
    { eligible: false, reason: 'already-verified', state: 'success' },
  );

  // Empty CI checks/statuses -> ci-missing
  assert.deepEqual(classifyPrForWatch({ pr, statuses: [], checkRuns: [] }), { eligible: false, reason: 'ci-missing' });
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

  // Commit-status CI: pending/error block, newer success supersedes older failure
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

  // B5: ignores Verifier's own check run (matched by app.slug), but blocks on an unrelated CI job named `verifier`
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      checkRuns: [
        ...greenCi,
        { name: 'verifier', status: 'completed', conclusion: 'failure', app: { slug: 'circuit-verifier' } },
      ],
      verifierSlug: 'circuit-verifier',
    }),
    { eligible: true, reason: 'eligible' },
  );
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      checkRuns: [
        ...greenCi,
        { name: 'verifier', status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } },
      ],
      verifierSlug: 'circuit-verifier',
    }),
    { eligible: false, reason: 'ci-failed' },
  );

  // B5: a separate CI publisher's verify:failure or verify:pending blocks even when `verify` is not in requiredChecks
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      statuses: [{ context: 'verify', state: 'failure', creator: { id: 777 } }],
      checkRuns: greenCi,
      verifierBotId: TRUSTED_BOT_ID,
    }),
    { eligible: false, reason: 'ci-failed' },
  );

  // B6: --required-check verify can be satisfied by a separate CI publisher's verify:success status
  assert.deepEqual(
    classifyPrForWatch({
      pr,
      statuses: [{ context: 'verify', state: 'success', creator: { id: 777 } }],
      checkRuns: greenCi,
      requiredChecks: ['test', 'verify'],
      verifierBotId: TRUSTED_BOT_ID,
    }),
    { eligible: true, reason: 'eligible' },
  );

  // Missing required check blocks
  assert.deepEqual(
    classifyPrForWatch({ pr, checkRuns: greenCi, requiredChecks: ['test', 'lint'] }),
    { eligible: false, reason: 'ci-missing', missingCheck: 'lint' },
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

test('listAllCheckRuns fails closed on malformed payloads (B11), duplicate shifted rows (B4), maxPages truncation, and incomplete short pages', async () => {
  await assert.rejects(
    () => listAllCheckRuns({ request: async () => ({}) }, 'a'.repeat(40)),
    /missing check_runs array/,
  );
  // B4: duplicate row shifted across pages leaves unique count < total_count -> fail closed
  const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `c-${i}`, status: 'completed', conclusion: 'success' }));
  const page2WithDup = [{ id: 100, name: 'c-99', status: 'completed', conclusion: 'success' }];
  let p = 0;
  await assert.rejects(
    () => listAllCheckRuns({
      request: async () => {
        p += 1;
        return p === 1
          ? { total_count: 101, check_runs: page1 }
          : { total_count: 101, check_runs: page2WithDup };
      },
    }, 'a'.repeat(40)),
    /duplicate rows shifted across pages/,
  );
  const fullPage = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `c-${i}`, status: 'completed', conclusion: 'success' }));
  await assert.rejects(
    () => listAllCheckRuns({ request: async () => ({ total_count: 350, check_runs: fullPage }) }, 'a'.repeat(40), { maxPages: 2 }),
    /check-runs pagination truncated after 2 pages/,
  );
  await assert.rejects(
    () => listAllCheckRuns({ request: async () => ({ total_count: 5, check_runs: [{ id: 1, name: 'c-1', status: 'completed', conclusion: 'success' }] }) }, 'a'.repeat(40)),
    /check-runs pagination incomplete: fetched 1 unique of 5/,
  );
});

test('acquireHeadLock keeps live-PID locks past staleMs (B1), evicts dead-PID locks, protects replacement locks (B2), and normalizes repo case (B3)', async () => {
  const { mkdtempSync, rmSync, utimesSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const lockDir = mkdtempSync(join(tmpdir(), 'circuit-watch-lock-owner-'));
  try {
    const sha = 'e'.repeat(40);
    // B3: case-insensitive repo slug shares the same lockfile
    const first = acquireHeadLock(lockDir, 'Acme/App', sha, 1000, { pid: 1111, isAlive: (p) => p === 1111 });
    assert.ok(first);
    assert.equal(acquireHeadLock(lockDir, 'acme/app', sha, 1000, { pid: 2222, isAlive: (p) => p === 1111 }), null);

    // B1: backdated lock whose owning PID is still alive must NOT be evicted
    const [lockName] = readdirSync(lockDir);
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(join(lockDir, lockName), oldTime, oldTime);
    assert.equal(acquireHeadLock(lockDir, 'acme/app', sha, 1000, { pid: 2222, isAlive: (p) => p === 1111 }), null);

    // Once the owning PID is dead, a second process evicts the stale lock
    const second = acquireHeadLock(lockDir, 'acme/app', sha, 1000, { pid: 2222, isAlive: (p) => p === 2222 });
    assert.ok(second);

    // B2: first owner calling release late must NOT delete the second owner's lockfile
    first.release();
    assert.equal(acquireHeadLock(lockDir, 'acme/app', sha, 1000, { pid: 3333, isAlive: (p) => p === 2222 }), null);

    second.release();
    const fourth = acquireHeadLock(lockDir, 'acme/app', sha, 1000, { pid: 3333, isAlive: () => false });
    assert.ok(fourth);
    fourth.release();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
});

test('sweepRepo handles lookup errors, pagination, races, duplicate heads across bases (B8), non-clobbering sanitized errors (B9/B10), and per-PR lock errors (B12)', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const lockDir = mkdtempSync(join(tmpdir(), 'circuit-watch-sweep-'));
  try {
    const prs = [
      { number: 1, draft: false, base: { ref: 'main' }, head: { sha: '1'.repeat(40) } }, // status lookup fails -> fail closed
      { number: 2, draft: false, base: { ref: 'main' }, head: { sha: '2'.repeat(40) } }, // failing check-run on page 2 -> ci-failed
      { number: 3, draft: false, base: { ref: 'main' }, head: { sha: '3'.repeat(40) } }, // head changes before verify -> head-changed
      { number: 4, draft: false, base: { ref: 'main' }, head: { sha: '4'.repeat(40) } }, // verifyFn throws with secret -> sanitized verify:error
      { number: 5, draft: false, base: { ref: 'main' }, head: { sha: '5'.repeat(40) } }, // eligible -> claims pending + PASS
      { number: 6, draft: false, base: { ref: 'main' }, head: { sha: '6'.repeat(40) } }, // converted to draft -> draft
      { number: 7, draft: false, base: { ref: 'main' }, head: { sha: '7'.repeat(40) } }, // closed -> closed
      { number: 8, draft: false, base: { ref: 'main' }, head: { sha: '8'.repeat(40) } }, // overlapping sweep claims pending -> verify-pending
      { number: 9, draft: false, base: { ref: 'main' }, head: { sha: 'a'.repeat(40) } }, // B8 duplicate head (main)
      { number: 10, draft: false, base: { ref: 'release/1.0' }, head: { sha: 'a'.repeat(40) } }, // B8 duplicate head (release/1.0)
      { number: 11, draft: false, base: { ref: 'main' }, head: { sha: 'b'.repeat(40) } }, // B9 throws AFTER verify:success already posted
    ];
    const hundredGreen = Array.from({ length: 100 }, (_, i) => ({ name: `c-${i}`, status: 'completed', conclusion: 'success' }));
    let pr8StatusReads = 0;
    let pr11PostedSuccess = false;
    const postedStatuses = [];

    const fetchImpl = async (url, init = {}) => {
      if (init.method === 'POST' && url.includes('/statuses/')) {
        postedStatuses.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 201, json: async () => ({}) };
      }
      if (url.includes('/pulls?state=open')) return { ok: true, status: 200, headers: new Headers(), json: async () => prs };
      if (url.includes(`/commits/${'1'.repeat(40)}/statuses`)) return { ok: false, status: 500, text: async () => 'boom' };
      if (url.includes(`/commits/${'8'.repeat(40)}/statuses`)) {
        pr8StatusReads += 1;
        const body = pr8StatusReads === 1 ? [] : [{ context: 'verify', state: 'pending', creator: TRUSTED_CREATOR }];
        return { ok: true, status: 200, headers: new Headers(), json: async () => body };
      }
      if (url.includes(`/commits/${'b'.repeat(40)}/statuses`)) {
        const body = pr11PostedSuccess ? [{ context: 'verify', state: 'success', creator: TRUSTED_CREATOR }] : [];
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
      if (url.endsWith('/pulls/6')) return { ok: true, status: 200, json: async () => ({ number: 6, state: 'open', draft: true, head: { sha: '6'.repeat(40) } }) };
      if (url.endsWith('/pulls/7')) return { ok: true, status: 200, json: async () => ({ number: 7, state: 'closed', draft: false, head: { sha: '7'.repeat(40) } }) };
      const m = url.match(/\/pulls\/(\d+)$/);
      if (m) {
        const match = prs.find((p) => p.number === Number(m[1]));
        return { ok: true, status: 200, json: async () => ({ ...match, state: 'open' }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    const verifyFn = async ({ prNumber, expectedHead }) => {
      if (prNumber === 4) throw new Error('provider failed with secret sk-live-SUPERSECRET');
      if (prNumber === 11) {
        pr11PostedSuccess = true;
        throw new Error('response lost after publish');
      }
      return {
        prNumber,
        headSha: expectedHead,
        round: 1,
        result: { verdict: 'PASS' },
        provider: 'codex-cli',
        model: 'gpt-6.2-sol',
      };
    };

    const results = await sweepRepo({
      repo: 'acme/app',
      token: 'ghs_test',
      verifierBotId: TRUSTED_BOT_ID,
      provider: 'codex-cli',
      lockDir,
      fetchImpl,
      verifyFn,
    });

    assert.equal(results.find((r) => r.pr === 1).action, 'error');
    assert.equal(results.find((r) => r.pr === 2).reason, 'ci-failed');
    assert.equal(results.find((r) => r.pr === 3).reason, 'head-changed');
    assert.equal(results.find((r) => r.pr === 4).action, 'error');
    assert.equal(results.find((r) => r.pr === 5).action, 'verified');
    assert.equal(results.find((r) => r.pr === 6).reason, 'draft');
    assert.equal(results.find((r) => r.pr === 7).reason, 'closed');
    assert.equal(results.find((r) => r.pr === 8).reason, 'verify-pending');
    // B8: duplicate head across two base branches fails closed
    assert.equal(results.find((r) => r.pr === 9).action, 'error');
    assert.match(results.find((r) => r.pr === 9).error, /ambiguous head SHA/);
    assert.equal(results.find((r) => r.pr === 10).action, 'error');

    // B6 + B10: verify:error status AND local/JSON error output for PR #4 must NOT leak API secrets
    const pr4ErrorStatus = postedStatuses.find((s) => s.url.endsWith(`/statuses/${'4'.repeat(40)}`) && s.body.state === 'error');
    assert.ok(pr4ErrorStatus);
    assert.equal(pr4ErrorStatus.body.description.includes('SUPERSECRET'), false);
    assert.equal(results.find((r) => r.pr === 4).error.includes('SUPERSECRET'), false);
    assert.match(results.find((r) => r.pr === 4).error, /\[REDACTED\]/);

    // B1: live sweepRepo without verifierBotId fails closed
    await assert.rejects(
      () => sweepRepo({ repo: 'acme/app', token: 'ghs_test', verifierBotId: null, fetchImpl, verifyFn }),
      /verifierBotId is required in live mode/,
    );

    // B2: PR retargeted after a terminal verify:success is re-verified rather than skipped as already-verified
    let retargetVerified = false;
    const retargetFetch = async (url, init = {}) => {
      if (init.method === 'POST' && url.includes('/statuses/')) return { ok: true, status: 201, json: async () => ({}) };
      if (url.includes('/pulls?state=open')) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => [{ number: 20, draft: false, base: { ref: 'release/1.0' }, head: { sha: 'f'.repeat(40) } }] };
      }
      if (url.includes('/statuses')) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => [{ context: 'verify', state: 'success', creator: TRUSTED_CREATOR }] };
      }
      if (url.includes('/check-runs')) {
        return { ok: true, status: 200, json: async () => ({ total_count: 1, check_runs: [{ id: 1, name: 'test', status: 'completed', conclusion: 'success' }] }) };
      }
      if (url.endsWith('/pulls/20')) return { ok: true, status: 200, json: async () => ({ number: 20, state: 'open', draft: false, base: { ref: 'release/1.0' }, head: { sha: 'f'.repeat(40) } }) };
      if (url.includes('/pulls/20/reviews')) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => [{ commit_id: 'f'.repeat(40), user: TRUSTED_CREATOR, state: 'APPROVED', submitted_at: '2026-12-20T00:00:00Z' }] };
      }
      if (url.includes('/issues/20/events')) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => [{ event: 'base_ref_changed', created_at: '2026-12-20T01:00:00Z' }] };
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const retargetRes = await sweepRepo({
      repo: 'acme/app',
      token: 'ghs_test',
      verifierBotId: TRUSTED_BOT_ID,
      lockDir,
      fetchImpl: retargetFetch,
      verifyFn: async ({ prNumber, expectedHead }) => {
        retargetVerified = true;
        return { prNumber, headSha: expectedHead, round: 2, result: { verdict: 'PASS' }, provider: 'codex-cli', model: 'gpt-6.2-sol' };
      },
    });
    assert.equal(retargetVerified, true);
    assert.equal(retargetRes[0].action, 'verified');

    // B9: PR #11 threw after verify:success was published -> must NOT post verify:error
    const pr11ErrorStatus = postedStatuses.find((s) => s.url.endsWith(`/statuses/${'b'.repeat(40)}`) && s.body.state === 'error');
    assert.equal(pr11ErrorStatus, undefined);

    // B12: lock acquisition failure is isolated per PR (does not abort sweep)
    const badLockPath = join(lockDir, 'not-a-dir');
    writeFileSync(badLockPath, 'file', 'utf8');
    const lockErrResults = await sweepRepo({
      repo: 'acme/app',
      token: 'ghs_test',
      verifierBotId: TRUSTED_BOT_ID,
      lockDir: badLockPath,
      fetchImpl: async (url) => {
        if (url.includes('/pulls?state=open')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => [
              { number: 1, draft: true, head: { sha: '1'.repeat(40) } },
              { number: 2, draft: false, base: { ref: 'main' }, head: { sha: '2'.repeat(40) } },
            ],
          };
        }
        if (url.includes('/statuses')) return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
        if (url.includes('/check-runs')) return { ok: true, status: 200, json: async () => ({ total_count: 1, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] }) };
        throw new Error(`unexpected fetch ${url}`);
      },
      verifyFn,
    });
    assert.equal(lockErrResults.length, 2);
    assert.equal(lockErrResults[0].reason, 'draft');
    assert.equal(lockErrResults[1].action, 'error');
    assert.match(lockErrResults[1].error, /lock acquisition failed/);
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
});

test('runWatchVerifier resolves tokens per repo (B7), matches config case-insensitively (B3), rejects invalid CIRCUIT_VERIFIER_BOT_ID (B4), and fails on malformed config', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const tmp = mkdtempSync(join(tmpdir(), 'circuit-watch-run-'));
  try {
    // B7: static CIRCUIT_VERIFIER_TOKEN is rejected in continuous daemon mode (must mint fresh tokens per sweep)
    await assert.rejects(
      () => runWatchVerifier(['--repos', 'acme/app'], {
        cwd: tmp,
        env: { CIRCUIT_VERIFIER_TOKEN: 'ghs_static_expiring_token' },
        resolveToken: async () => ({ token: 'unused' }),
      }),
      /CIRCUIT_VERIFIER_TOKEN cannot be used in continuous daemon mode/,
    );

    // B4: invalid CIRCUIT_VERIFIER_BOT_ID fails closed
    await assert.rejects(
      () => runWatchVerifier(['--repos', 'acme/app', '--once'], {
        cwd: tmp,
        env: { CIRCUIT_VERIFIER_BOT_ID: 'not-a-number' },
        resolveToken: async () => ({ token: 'unused' }),
      }),
      /Invalid CIRCUIT_VERIFIER_BOT_ID/,
    );

    // Malformed circuit.config.json fails visibly even when --repos is supplied
    const badDir = join(tmp, 'bad');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(badDir);
    writeFileSync(join(badDir, 'circuit.config.json'), '{ malformed json', 'utf8');
    await assert.rejects(
      () => runWatchVerifier(['--repos', 'acme/app', '--once'], {
        cwd: badDir,
        env: {},
        resolveToken: async () => ({ token: 'unused' }),
      }),
      SyntaxError,
    );

    // B3 + B7: case-insensitive config match + per-repo token resolution + failure isolation
    const goodDir = join(tmp, 'good');
    mkdirSync(goodDir);
    writeFileSync(join(goodDir, 'circuit.config.json'), JSON.stringify({
      version: 1,
      repo: 'Acme/Healthy',
      identities: { verifierBotId: TRUSTED_BOT_ID, verifierSlug: 'custom-verifier' },
      queue: { requiredChecks: ['test', 'lint'] },
    }), 'utf8');

    const tokenCalls = [];
    const fetchImpl = async (url, init = {}) => {
      if (init.method === 'POST' && url.includes('/statuses/')) return { ok: true, status: 201, json: async () => ({}) };
      if (url.includes('/repos/acme/broken/pulls')) return { ok: false, status: 404, text: async () => 'not found' };
      if (url.includes('/repos/acme/healthy/pulls?state=open')) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => [{ number: 7, draft: false, base: { ref: 'main' }, head: { sha: '7'.repeat(40) } }] };
      }
      if (url.includes('/statuses')) return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
      // Only `test` present (missing `lint` from Acme/Healthy config) -> proves case-insensitive config match!
      if (url.includes('/check-runs')) {
        return { ok: true, status: 200, json: async () => ({ total_count: 1, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    const lines = [];
    const res = await runWatchVerifier(
      ['--repos', 'acme/broken,acme/healthy', '--provider', 'codex-cli', '--once', '--json'],
      {
        cwd: goodDir,
        env: {},
        fetchImpl,
        resolveToken: async ({ role, repo }) => {
          tokenCalls.push({ role, repo });
          return { token: `ghs_${repo}`, provider: 'github-app' };
        },
        verifyFn: async () => { throw new Error('should not verify when required lint check is missing'); },
        output: (s) => lines.push(s),
      },
    );

    assert.equal(res.exitCode, 1);
    assert.deepEqual(tokenCalls, [
      { role: 'verifier', repo: 'acme/broken' },
      { role: 'verifier', repo: 'acme/healthy' },
    ]);
    const parsed = JSON.parse(lines.join('\n'));
    assert.equal(parsed.results.find((r) => r.repo === 'acme/broken').action, 'error');
    assert.equal(parsed.results.find((r) => r.repo === 'acme/healthy' && r.pr === 7).reason, 'ci-missing');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
