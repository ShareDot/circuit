import assert from 'node:assert/strict';
import test from 'node:test';
import {
  approverIds,
  classifyRequiredChecks,
  classifyVerifyStatus,
  enrollmentRecords,
  growthCap,
  requiredChecksFromRuleset,
  sortByQueueTime,
  verdictHeads,
} from '../src/merge-queue/index.mjs';

test('approverIds parses comma-separated numeric IDs from env override', () => {
  assert.deepEqual(approverIds('101, 202'), [101, 202]);
});

test('growthCap enforces max(1.5x, +300) changed lines', () => {
  assert.equal(growthCap(100), 400);
  assert.equal(growthCap(1000), 1500);
});

test('enrollmentRecords extracts latest merge-queue enrollment and matching authorization records', () => {
  const events = [
    { id: 500, event: 'labeled', label: { name: 'merge-queue' }, created_at: '2026-12-20T10:00:00Z', actor: { id: 77, type: 'User', login: 'alice' } },
  ];
  const comments = [
    {
      created_at: '2026-12-20T10:00:05Z',
      updated_at: '2026-12-20T10:00:05Z',
      user: { id: 88, type: 'Bot' },
      body: '<!-- diy-merge-queue:authorization:v1 {"type":"approval","enrollmentId":500,"sha":"abc123"} -->',
    },
  ];
  const { enrollment, records, allRecords } = enrollmentRecords(events, comments, 88);
  assert.equal(enrollment.id, 500);
  assert.equal(records.length, 1);
  assert.equal(records[0].type, 'approval');
  assert.equal(allRecords.length, 1);
});

test('verdictHeads walks queue-authored transition records from head back to prior verified head', () => {
  const chain = verdictHeads([
    { type: 'transition', fromSha: 'sha1', toSha: 'sha2' },
    { type: 'transition', fromSha: 'sha2', toSha: 'sha3' },
  ], 'sha3');
  assert.deepEqual(chain, ['sha3', 'sha2', 'sha1']);
});

test('classifyVerifyStatus trusts only the configured verifierBotId', () => {
  const botId = 424242;
  const pass = classifyVerifyStatus([
    { context: 'verify', state: 'success', creator: { id: botId, type: 'Bot' }, updated_at: '2026-12-20T10:00:00Z' },
  ], botId);
  assert.equal(pass.state, 'success');

  const spoof = classifyVerifyStatus([
    { context: 'verify', state: 'success', creator: { id: 999999, type: 'Bot' }, updated_at: '2026-12-20T10:00:00Z' },
  ], botId);
  assert.equal(spoof.state, 'pending');
});

test('requiredChecksFromRuleset reads GitHub ruleset and falls back to config on private free-plan repos', () => {
  const fromRuleset = requiredChecksFromRuleset({
    rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'CI / test' }] } }],
  }, ['fallback']);
  assert.deepEqual(fromRuleset, ['CI / test']);

  const fromFallback = requiredChecksFromRuleset(null, ['CI / test', 'CI / lint']);
  assert.deepEqual(fromFallback, ['CI / test', 'CI / lint']);
});

test('classifyRequiredChecks evaluates success, pending, and failed check runs', () => {
  const ok = classifyRequiredChecks(
    ['CI / test'],
    [{ id: 1, name: 'CI / test', status: 'completed', conclusion: 'success' }],
  );
  assert.equal(ok.state, 'success');

  const pending = classifyRequiredChecks(
    ['CI / test'],
    [{ id: 1, name: 'CI / test', status: 'in_progress', conclusion: null }],
  );
  assert.equal(pending.state, 'pending');

  const failed = classifyRequiredChecks(
    ['CI / test'],
    [{ id: 1, name: 'CI / test', status: 'completed', conclusion: 'failure' }],
  );
  assert.equal(failed.state, 'failed');
});

test('sortByQueueTime orders PRs FIFO by enrollment time then PR number', () => {
  const sorted = sortByQueueTime([
    { number: 20, queuedAt: '2026-12-20T10:05:00Z' },
    { number: 12, queuedAt: '2026-12-20T10:00:00Z' },
    { number: 11, queuedAt: '2026-12-20T10:00:00Z' },
  ]);
  assert.deepEqual(sorted.map((p) => p.number), [11, 12, 20]);
});
