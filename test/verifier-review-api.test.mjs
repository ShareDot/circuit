import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_MAX_ROUNDS,
  SYSTEM_PROMPT,
  buildReviewPrompt,
  formatVerdictBody,
  invokeReviewerModel,
  isForkPullRequest,
  isolatedCliEnv,
  parseVerdictJson,
  resolveMaxRounds,
  verifyPullRequest,
} from '../src/verifier/review-api.mjs';

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

test('SYSTEM_PROMPT enforces single-round completeness, Blocking-over-Notes precedence, PR-scoped blockers, CI check attribution, and strict JSON verdict rules', () => {
  assert.match(SYSTEM_PROMPT, /## How to review/);
  assert.match(SYSTEM_PROMPT, /Report EVERY blocking defect you can find in this single review/);
  assert.match(SYSTEM_PROMPT, /failing CI check blocker must name the failing check/);
  assert.match(SYSTEM_PROMPT, /## Blocking vs\. Notes/);
  assert.match(SYSTEM_PROMPT, /Blocking rules below ALWAYS override Notes/);
  assert.match(SYSTEM_PROMPT, /Blocking \(FAIL\) unconditionally, regardless of origin:\n- Failing required CI checks on the PR head\./);
  assert.match(SYSTEM_PROMPT, /Pre-existing code problems this PR did not introduce or make worse stay in `notes`/);
  assert.match(SYSTEM_PROMPT, /Changed code that contradicts an explicit claim the PR description makes about behavior introduced or modified by this PR/);
  assert.match(SYSTEM_PROMPT, /applies ONLY when an issue does not match any Blocking rule above/);
  assert.match(SYSTEM_PROMPT, /Return PASS if and only if `blockers` is empty\./);
});

test('buildReviewPrompt includes metadata, CI checks, and enforces maxDiffChars budget', () => {
  const prompt = buildReviewPrompt({
    pr: { number: 12, title: 'feat: add queue', body: 'Part of #5', base: { ref: 'main' }, head: { ref: 'feat/q', sha: HEAD_SHA }, additions: 10, deletions: 2 },
    files: [
      { filename: 'src/a.mjs', status: 'modified', additions: 5, deletions: 1, patch: '+const a = 1;' },
      { filename: 'src/huge.mjs', status: 'added', additions: 500, deletions: 0, patch: 'x'.repeat(2000) },
    ],
    checkRuns: [{ name: 'CI / test', status: 'completed', conclusion: 'success' }],
    maxDiffChars: 200,
  });
  assert.match(prompt, /PR #12: feat: add queue/);
  assert.match(prompt, /CI \/ test: status=completed, conclusion=success/);
  assert.match(prompt, /src\/a\.mjs/);
  assert.match(prompt, /1 additional file patch\(es\) omitted/);
});

test('parseVerdictJson validates PASS, FAIL, fenced JSON, and fails closed when PASS includes blockers', () => {
  const pass = parseVerdictJson('```json\n{"verdict":"PASS","summary":"Looks solid.","blockers":[],"notes":["Nit"]}\n```');
  assert.equal(pass.verdict, 'PASS');
  assert.deepEqual(pass.notes, ['Nit']);

  const failClosed = parseVerdictJson('{"verdict":"PASS","summary":"Mostly ok","blockers":["SQL injection in src/db.mjs"]}');
  assert.equal(failClosed.verdict, 'FAIL');
  assert.equal(failClosed.blockers.length, 1);

  assert.throws(() => parseVerdictJson('not json'), /non-JSON/);
  assert.throws(() => parseVerdictJson('{"verdict":"MAYBE"}'), /invalid verdict/);
});

test('invokeReviewerModel routes to Anthropic, OpenAI, codex-cli, or claude-cli and strips secrets from CLI env', async () => {
  await assert.rejects(() => invokeReviewerModel({ prompt: 'hi', env: {} }), /No Verifier provider/);

  const safeEnv = isolatedCliEnv({
    PATH: '/usr/bin',
    HOME: '/home/runner',
    CODEX_HOME: '/home/runner/.codex',
    GH_TOKEN: 'secret_gh',
    CIRCUIT_VERIFIER_APP_KEY_PEM: 'secret_pem',
    ANTHROPIC_API_KEY: 'secret_key',
  });
  assert.equal(safeEnv.CODEX_HOME, '/home/runner/.codex');
  assert.equal('GH_TOKEN' in safeEnv, false);
  assert.equal('CIRCUIT_VERIFIER_APP_KEY_PEM' in safeEnv, false);
  assert.equal('ANTHROPIC_API_KEY' in safeEnv, false);

  const codex = await invokeReviewerModel({
    prompt: 'review this',
    env: { CIRCUIT_VERIFIER_PROVIDER: 'codex-cli', GH_TOKEN: 'must_not_leak' },
    execImpl: (cmd, args, opts) => {
      assert.equal(cmd.endsWith('codex'), true);
      assert.equal(args[0], 'exec');
      assert.equal(args.includes('--ignore-user-config'), true);
      assert.equal(args.includes('--sandbox'), true);
      assert.equal(args.includes('approval_policy="never"'), true);
      assert.equal(args[args.indexOf('--model') + 1], 'gpt-6.2-sol');
      assert.equal(args.includes('model_reasoning_effort="medium"'), true);
      assert.equal('GH_TOKEN' in opts.env, false);
      return '{"verdict":"PASS","summary":"Codex CLI OK","blockers":[],"notes":[]}';
    },
  });
  assert.equal(codex.provider, 'codex-cli');
  assert.equal(codex.model, 'gpt-6.2-sol');
  assert.equal(codex.effort, 'medium');

  const claude = await invokeReviewerModel({
    prompt: 'review this',
    env: { CIRCUIT_VERIFIER_PROVIDER: 'claude-cli', GH_TOKEN: 'must_not_leak' },
    execImpl: (cmd, args, opts) => {
      assert.equal(cmd.endsWith('claude'), true);
      assert.equal(args[0], '-p');
      assert.equal(args.includes('--tools'), true);
      assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-5-5');
      assert.equal(args[args.indexOf('--effort') + 1], 'medium');
      assert.equal('GH_TOKEN' in opts.env, false);
      return '{"verdict":"PASS","summary":"Claude CLI OK","blockers":[],"notes":[]}';
    },
  });
  assert.equal(claude.provider, 'claude-cli');
  assert.equal(claude.model, 'claude-opus-5-5');
  assert.equal(claude.effort, 'medium');

  // Explicit model & effort overrides pass through, while malformed effort fails closed before exec
  const codexOverride = await invokeReviewerModel({
    prompt: 'review this',
    env: { CIRCUIT_VERIFIER_PROVIDER: 'codex-cli', CIRCUIT_VERIFIER_MODEL: 'gpt-6.3-pro', CIRCUIT_VERIFIER_EFFORT: 'high' },
    execImpl: (_cmd, args) => {
      assert.equal(args[args.indexOf('--model') + 1], 'gpt-6.3-pro');
      assert.equal(args.includes('model_reasoning_effort="high"'), true);
      return '{"verdict":"PASS","summary":"Override OK","blockers":[],"notes":[]}';
    },
  });
  assert.equal(codexOverride.model, 'gpt-6.3-pro');
  assert.equal(codexOverride.effort, 'high');

  await assert.rejects(
    () => invokeReviewerModel({
      prompt: 'review this',
      env: { CIRCUIT_VERIFIER_PROVIDER: 'codex-cli', CIRCUIT_VERIFIER_EFFORT: 'medium"bad' },
      execImpl: () => { throw new Error('should not spawn codex on malformed effort'); },
    }),
    /Invalid CIRCUIT_VERIFIER_EFFORT/,
  );

  await assert.rejects(
    () => invokeReviewerModel({
      prompt: 'review this',
      env: { CIRCUIT_VERIFIER_PROVIDER: 'claude-cli', CIRCUIT_VERIFIER_EFFORT: 'minimal' },
      execImpl: () => { throw new Error('should not spawn claude on unsupported effort'); },
    }),
    /Invalid CIRCUIT_VERIFIER_EFFORT.*claude-cli/,
  );

  const agy = await invokeReviewerModel({
    prompt: 'review this',
    env: { CIRCUIT_VERIFIER_PROVIDER: 'antigravity-cli', GH_TOKEN: 'must_not_leak' },
    execImpl: (cmd, args, opts) => {
      assert.equal(cmd.endsWith('agy'), true);
      assert.equal(args[0], '-p');
      assert.equal(args.includes('--mode'), true);
      assert.equal(args.includes('--sandbox'), true);
      assert.equal('GH_TOKEN' in opts.env, false);
      return '{"verdict":"PASS","summary":"Antigravity CLI OK","blockers":[],"notes":[]}';
    },
  });
  assert.equal(agy.provider, 'antigravity-cli');

  const anth = await invokeReviewerModel({
    prompt: 'review this',
    env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      assert.equal(init.headers['x-api-key'], 'sk-ant-test');
      return { ok: true, json: async () => ({ content: [{ type: 'text', text: '{"verdict":"PASS","summary":"OK","blockers":[]}' }] }) };
    },
  });
  assert.equal(anth.provider, 'anthropic');

  const oai = await invokeReviewerModel({
    prompt: 'review this',
    env: { OPENAI_API_KEY: 'sk-oai-test' },
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.openai.com/v1/chat/completions');
      assert.equal(init.headers.authorization, 'Bearer sk-oai-test');
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"verdict":"FAIL","summary":"Bug","blockers":["Crash"]}' } }] }) };
    },
  });
  assert.equal(oai.provider, 'openai');
});

test('verifyPullRequest posts verify status, PR review, and verifier check run end-to-end', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ method, url, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/pulls/42')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          number: 42,
          title: 'feat: x',
          body: '',
          base: { ref: 'main', repo: { full_name: 'acme/app' } },
          head: { ref: 'feat/x', sha: HEAD_SHA, repo: { full_name: 'acme/app' } },
        }),
      };
    }
    if (url.includes('/pulls/42/files')) {
      return { ok: true, status: 200, headers: new Headers(), json: async () => [{ filename: 'src/x.mjs', status: 'added', additions: 5, deletions: 0, patch: '+export const x = 1;' }] };
    }
    if (url.endsWith(`/commits/${HEAD_SHA}/check-runs`)) {
      return { ok: true, status: 200, json: async () => ({ check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }) };
    }
    if (url.includes('/issues/42/comments')) {
      return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    }
    if (url.includes('/pulls/42/reviews') && method === 'GET') {
      return { ok: true, status: 200, headers: new Headers(), json: async () => [{ user: { id: 424242 }, body: 'VERIFY #42 1111111: FAIL' }] };
    }
    if (url === 'https://api.anthropic.com/v1/messages') {
      return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: '{"verdict":"PASS","summary":"Clean change.","blockers":[],"notes":[]}' }] }) };
    }
    return { ok: true, status: 201, json: async () => ({ id: 1 }) };
  };

  const out = await verifyPullRequest({
    repo: 'acme/app',
    prNumber: 42,
    token: 'ghs_verifier_token',
    verifierBotId: 424242,
    env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    fetchImpl,
  });

  assert.equal(out.round, 2);
  assert.equal(out.result.verdict, 'PASS');
  assert.match(out.body, /^VERIFY #42 abcdef1: PASS\nhead: abcdef1234567890abcdef1234567890abcdef12; round: 2;/);

  const statusCall = calls.find((c) => c.method === 'POST' && c.url.endsWith(`/statuses/${HEAD_SHA}`));
  const commentCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/42/comments'));
  const reviewCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/pulls/42/reviews'));
  const checkCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/check-runs'));
  assert.equal(statusCall.body.context, 'verify');
  assert.equal(statusCall.body.state, 'success');
  assert.equal(commentCall, undefined);
  assert.equal(reviewCall.body.event, 'APPROVE');
  assert.match(reviewCall.body.body, /^VERIFY #42 abcdef1: PASS/);
  assert.equal(checkCall.body.name, 'verifier');
  assert.equal(checkCall.body.conclusion, 'success');

  const formatted = formatVerdictBody({ prNumber: 42, headSha: HEAD_SHA, round: 2, result: { verdict: 'FAIL', summary: 'Bad', blockers: ['B1'], notes: ['N1'] }, provider: 'openai', model: 'gpt-4.1' });
  assert.match(formatted, /### Blockers/);
  assert.match(formatted, /### Notes/);
});

test('isForkPullRequest and verifyPullRequest fail closed on missing/fork head repo (B1), reject non-boolean allowForks (B2), and allow explicit opt-in', async () => {
  assert.equal(isForkPullRequest({ head: { repo: { full_name: 'Acme/App' } }, base: { repo: { full_name: 'acme/app' } } }), false);
  assert.equal(isForkPullRequest({ head: { repo: { full_name: 'stranger/app' } }, base: { repo: { full_name: 'acme/app' } } }), true);
  assert.equal(isForkPullRequest({ head: { repo: null }, base: { repo: { full_name: 'acme/app' } } }), true);
  // B1: missing head.repo or full_name fails closed as fork
  assert.equal(isForkPullRequest({ head: { sha: HEAD_SHA }, base: { repo: { full_name: 'acme/app' } } }), true);
  assert.equal(isForkPullRequest({ head: { repo: {} }, base: { repo: { full_name: 'acme/app' } } }), true);

  // B2: string "false" must NOT opt into fork verification
  await assert.rejects(
    () => verifyPullRequest({
      repo: 'acme/app',
      prNumber: 99,
      token: 'ghs_test',
      allowForks: /** @type {any} */ ('false'),
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
      fetchImpl: async () => { throw new Error('must not fetch when allowForks is non-boolean'); },
    }),
    /allowForks must be a boolean/,
  );

  let llmCalled = false;
  const writes = [];
  const forkFetch = async (url, init = {}) => {
    if (init.method === 'POST') writes.push(url);
    if (url.includes('api.anthropic.com')) {
      llmCalled = true;
      return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: '{"verdict":"PASS","summary":"OK","blockers":[],"notes":[]}' }] }) };
    }
    if (url.endsWith('/pulls/99')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          number: 99,
          title: 'fork PR',
          body: '',
          base: { ref: 'main', repo: { full_name: 'acme/app' } },
          head: { ref: 'feat/fork', sha: HEAD_SHA, repo: { full_name: 'stranger/app' } },
        }),
      };
    }
    if (url.includes('/files')) return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    if (url.includes('/check-runs')) return { ok: true, status: 200, json: async () => ({ check_runs: [] }) };
    if (url.includes('/comments') || url.includes('/reviews')) return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    return { ok: true, status: 201, json: async () => ({ id: 1 }) };
  };

  const skipped = await verifyPullRequest({
    repo: 'acme/app',
    prNumber: 99,
    token: 'ghs_test',
    verifierBotId: 42,
    env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    fetchImpl: forkFetch,
  });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'fork-pr');
  assert.equal(llmCalled, false);
  assert.equal(writes.length, 0);

  // B8: undocumented CIRCUIT_VERIFIER_ALLOW_FORKS=true or yes must NOT opt in
  const stillSkipped = await verifyPullRequest({
    repo: 'acme/app',
    prNumber: 99,
    token: 'ghs_test',
    verifierBotId: 42,
    env: { ANTHROPIC_API_KEY: 'sk-ant-test', CIRCUIT_VERIFIER_ALLOW_FORKS: 'true' },
    fetchImpl: forkFetch,
  });
  assert.equal(stillSkipped.skipped, true);
  assert.equal(llmCalled, false);

  const allowed = await verifyPullRequest({
    repo: 'acme/app',
    prNumber: 99,
    token: 'ghs_test',
    verifierBotId: 42,
    env: { ANTHROPIC_API_KEY: 'sk-ant-test', CIRCUIT_VERIFIER_ALLOW_FORKS: '1' },
    fetchImpl: forkFetch,
  });
  assert.equal(allowed.skipped, false);
  assert.equal(allowed.result.verdict, 'PASS');
  assert.equal(llmCalled, true);

  // B6: live mode without verifierBotId fails closed
  await assert.rejects(
    () => verifyPullRequest({
      repo: 'acme/app',
      prNumber: 99,
      token: 'ghs_test',
      verifierBotId: null,
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
      fetchImpl: forkFetch,
    }),
    /verifierBotId is required in live mode/,
  );
});

test('resolveMaxRounds, concurrency, parse-failure accounting, header-anchored synthetic cap, fail-closed history, over-cap files 503, GET-only retry, and credit errors', async () => {
  assert.equal(resolveMaxRounds(null, {}), DEFAULT_MAX_ROUNDS);
  assert.equal(resolveMaxRounds(null, { CIRCUIT_VERIFIER_MAX_ROUNDS: '3' }), 3);
  assert.throws(() => resolveMaxRounds(null, { CIRCUIT_VERIFIER_MAX_ROUNDS: '0' }), /Invalid CIRCUIT_VERIFIER_MAX_ROUNDS/);
  assert.throws(() => resolveMaxRounds(null, { CIRCUIT_VERIFIER_MAX_ROUNDS: 'abc' }), /Invalid CIRCUIT_VERIFIER_MAX_ROUNDS/);
  assert.throws(() => resolveMaxRounds(null, { CIRCUIT_VERIFIER_MAX_ROUNDS: '5.0000000000000001' }), /Invalid CIRCUIT_VERIFIER_MAX_ROUNDS/);
  assert.throws(() => resolveMaxRounds(null, { CIRCUIT_VERIFIER_MAX_ROUNDS: '1e2' }), /Invalid CIRCUIT_VERIFIER_MAX_ROUNDS/);

  // B5: genuine bot review quoting `reviewer: circuit-verifier/round-cap` in prose MUST still count as round 1
  const reviewHistory = [
    {
      user: { id: 42 },
      body: 'VERIFY #55 1111111: FAIL\nhead: 1111111111111111111111111111111111111111; round: 1; reviewer: anthropic/claude\n\n### Blockers\n- Quotes reviewer: circuit-verifier/round-cap in prose.',
    },
  ];
  let llmCalls = 0;
  let getFailuresRemaining = 1; // B2: exercise transient `fetch failed` retry on GET
  let filesUnavailable = false; // B7: exercise /files 503 when already over cap
  let reviewsUnavailable = false; // B3: exercise fail-closed history read
  let modelPayload = 'not valid json';
  const postHeaders = [];

  const statefulFetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (method === 'GET' && url.endsWith('/pulls/55') && getFailuresRemaining > 0) {
      getFailuresRemaining -= 1;
      throw new TypeError('fetch failed');
    }
    if (method === 'POST' && url.includes('api.github.com')) {
      postHeaders.push(init.headers?.connection);
    }
    if (method === 'POST' && url.endsWith('/pulls/55/reviews')) {
      const parsed = JSON.parse(init.body);
      reviewHistory.push({ user: { id: 42 }, body: parsed.body });
      return { ok: true, status: 201, json: async () => ({ id: reviewHistory.length }) };
    }
    if (url.includes('api.anthropic.com')) {
      llmCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: modelPayload }] }) };
    }
    if (url.endsWith('/pulls/55')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          number: 55,
          title: 'stateful cap test',
          body: '',
          base: { ref: 'main', repo: { full_name: 'acme/app' } },
          head: { ref: 'feat/loop', sha: HEAD_SHA, repo: { full_name: 'acme/app' } },
        }),
      };
    }
    if (url.includes('/files')) {
      if (filesUnavailable) return { ok: false, status: 503, text: async () => 'files unavailable' };
      return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    }
    if (url.includes('/check-runs')) return { ok: true, status: 200, json: async () => ({ check_runs: [] }) };
    if (url.includes('/comments')) return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    if (url.includes('/reviews')) {
      if (reviewsUnavailable) return { ok: false, status: 503, text: async () => 'reviews unavailable' };
      return { ok: true, status: 200, headers: new Headers(), json: async () => [...reviewHistory] };
    }
    return { ok: true, status: 201, json: async () => ({ id: 1 }) };
  };

  // B3: 503 on reviews fails closed instead of treating history as empty
  reviewsUnavailable = true;
  await assert.rejects(
    () => verifyPullRequest({ repo: 'acme/app', prNumber: 55, token: 'ghs_test', verifierBotId: 42, maxRounds: 2, env: { ANTHROPIC_API_KEY: 'sk-ant-test' }, fetchImpl: statefulFetch }),
    /HTTP 503/,
  );
  reviewsUnavailable = false;

  // B3 + B4 + B5: Two concurrent calls with 1 prior verdict (quoting synthetic reviewer in prose) and cap=2:
  // - Call 1 runs as round 2, gets invalid JSON, records fail-closed FAIL (consuming round 2).
  // - Call 2 waits for Call 1, sees 2 recorded verdicts, hits cap=2 without calling the LLM, even if /files is 503.
  const [first, second] = await Promise.all([
    verifyPullRequest({ repo: 'acme/app', prNumber: 55, token: 'ghs_test', verifierBotId: 42, maxRounds: 2, env: { ANTHROPIC_API_KEY: 'sk-ant-test' }, fetchImpl: statefulFetch }),
    verifyPullRequest({ repo: 'acme/app', prNumber: 55, token: 'ghs_test', verifierBotId: 42, maxRounds: 2, env: { ANTHROPIC_API_KEY: 'sk-ant-test' }, fetchImpl: statefulFetch }),
  ]);
  assert.equal(llmCalls, 1);
  assert.equal(getFailuresRemaining, 0);
  assert.equal(postHeaders.every((h) => h === 'close'), true);
  assert.equal(first.round, 2);
  assert.equal(first.result.verdict, 'FAIL');
  assert.match(first.result.summary, /invalid verdict JSON/);
  assert.equal(second.round, 3);
  assert.equal(second.provider, 'circuit-verifier');
  assert.equal(second.model, 'round-cap');
  assert.match(second.result.summary, /round cap reached/i);

  // B7: Over-cap PR still publishes round-cap FAIL even when /files returns 503
  filesUnavailable = true;
  const overCapWithFiles503 = await verifyPullRequest({
    repo: 'acme/app',
    prNumber: 55,
    token: 'ghs_test',
    verifierBotId: 42,
    maxRounds: 2,
    env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    fetchImpl: statefulFetch,
  });
  assert.equal(overCapWithFiles503.result.verdict, 'FAIL');
  assert.equal(llmCalls, 1);
  filesUnavailable = false;

  // B5: Raising cap from 2 -> 3 ignores the synthetic round-cap FAIL and allows round 3 to invoke the LLM and PASS!
  modelPayload = '{"verdict":"PASS","summary":"Fixed.","blockers":[],"notes":[]}';
  const third = await verifyPullRequest({
    repo: 'acme/app',
    prNumber: 55,
    token: 'ghs_test',
    verifierBotId: 42,
    maxRounds: 3,
    env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    fetchImpl: statefulFetch,
  });
  assert.equal(llmCalls, 2);
  assert.equal(third.round, 3);
  assert.equal(third.result.verdict, 'PASS');

  // N1: Both Anthropic and OpenAI HTTP 401/402/429 surface fail-closed credit/key diagnostics
  for (const status of [401, 402, 429]) {
    await assert.rejects(
      () => invokeReviewerModel({
        prompt: 'hi',
        env: { CIRCUIT_VERIFIER_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-empty' },
        fetchImpl: async () => ({ ok: false, status, text: async () => 'billing/auth error' }),
      }),
      /check ANTHROPIC_API_KEY and account credits\/quota; Verifier failed closed/,
    );
    await assert.rejects(
      () => invokeReviewerModel({
        prompt: 'hi',
        env: { CIRCUIT_VERIFIER_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-openai-empty' },
        fetchImpl: async () => ({ ok: false, status, text: async () => 'billing/auth error' }),
      }),
      /check OPENAI_API_KEY and account credits\/quota; Verifier failed closed/,
    );
  }
});
