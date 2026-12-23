import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { change, emptyState, radar } from '../src/coordination/state.mjs';
import { approverIds, growthCap, queueRequiredChecks, requiredChecksFromRuleset } from '../src/merge-queue/index.mjs';

test('loadConfig reads circuit.config.json and applies env overrides without hardcoded repo defaults', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'circuit-cfg-'));
  try {
    fs.writeFileSync(path.join(tmp, 'circuit.config.json'), JSON.stringify({
      repo: 'acme/widgets',
      defaultBranch: 'main',
      sharedPaths: ['lists/shared.txt'],
      identities: { verifierBotId: 999001, approverIds: [42, 43] },
      queue: { requiredChecks: ['ci-gate'], queueOnlyChecks: ['e2e-gate'] },
    }));
    const cfg = loadConfig({ cwd: tmp, env: {} });
    assert.equal(cfg.repo, 'acme/widgets');
    assert.deepEqual(cfg.sharedPaths, ['lists/shared.txt']);
    assert.equal(cfg.identities.verifierBotId, 999001);
    assert.deepEqual(cfg.identities.approverIds, [42, 43]);
    assert.deepEqual(cfg.queue.requiredChecks, ['ci-gate']);

    // Env overrides take precedence
    const overridden = loadConfig({ cwd: tmp, env: { CIRCUIT_REPO: 'other/repo', MERGE_QUEUE_APPROVERS: '101,102' } });
    assert.equal(overridden.repo, 'other/repo');
    assert.deepEqual(overridden.identities.approverIds, [101, 102]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('coordination state machine claims, heartbeats, and releases cleanly', () => {
  const s0 = emptyState(10, 1);
  const s1 = change(s0, 'claim', {
    role: 'builder-core', slice: 'init', provider: 'claude', account: 'seat-a', machine: 'devbox',
    issue: 100, branch: 'feat/init', paths: ['src/app.mjs'],
  }, '2026-12-23T00:00:00Z', 'gen-1');
  assert.equal(s1.claims.length, 1);
  assert.equal(s1.revision, 1);
  assert.ok(radar(s1, '2026-12-23T00:05:00Z').includes('builder-core/init'));

  // Overlapping path from another builder is rejected
  assert.throws(() => change(s1, 'claim', {
    role: 'builder-other', slice: 'conflict', provider: 'codex', account: 'seat-b', machine: 'mac',
    issue: 101, branch: 'feat/other', paths: ['src/app.mjs'],
  }, '2026-12-23T00:01:00Z', 'gen-2'), /paths overlap/);

  const s2 = change(s1, 'release', { role: 'builder-core', slice: 'init', generation: 'gen-1' }, '2026-12-23T00:10:00Z');
  assert.equal(s2.claims.length, 0);
  assert.equal(s2.revision, 2);
});

test('merge-queue falls back to config requiredChecks when a private free-plan repo has no ruleset', () => {
  assert.deepEqual(requiredChecksFromRuleset(null, ['ci-gate']), ['ci-gate']);
  assert.deepEqual(queueRequiredChecks({ rules: [] }, ['ci-gate', 'lint']), ['ci-gate', 'lint']);
  assert.throws(() => requiredChecksFromRuleset({ rules: [] }, []), /required status checks/);
  assert.deepEqual(approverIds('77,88'), [77, 88]);
  assert.equal(growthCap(100), 400);
  assert.equal(growthCap(1000), 1500);
});
