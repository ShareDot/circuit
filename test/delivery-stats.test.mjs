import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computeDeliveryStats,
  formatStatsMarkdown,
  parseArgs,
  parseDeliveryJsonl,
  runCli,
} from '../src/delivery/stats.mjs';

const SAMPLE = [
  {
    schema: 'delivery-v1',
    repo: 'acme/app',
    pr: 1,
    state: 'merged',
    created_at: '2026-12-20T10:00:00Z',
    time_to_merge_s: 1200,
    raw_loc: 80,
    surfaces: ['api'],
    verifier_rounds: 1,
    first_verdict: 'PASS',
    final_verdict: 'PASS',
    prompt_origin: 'https://github.com/acme/app/issues/1#issuecomment-100',
    prompt_records: [{ id: 'aaaaaaaaaaaa', kind: 'initial' }],
    regressions: [],
  },
  {
    schema: 'delivery-v1',
    repo: 'acme/app',
    pr: 2,
    state: 'merged',
    created_at: '2026-12-21T10:00:00Z',
    time_to_merge_s: 3600,
    raw_loc: 200,
    surfaces: ['web', 'api'],
    verifier_rounds: 3,
    first_verdict: 'FAIL',
    final_verdict: 'PASS',
    prompt_origin: null,
    prompt_records: [],
    regressions: ['#99'],
  },
  {
    schema: 'delivery-v1',
    repo: 'acme/app',
    pr: 3,
    state: 'open',
    created_at: '2026-12-22T10:00:00Z',
    time_to_merge_s: null,
    raw_loc: 40,
    surfaces: [],
    verifier_rounds: 0,
    first_verdict: null,
    final_verdict: null,
    prompt_origin: 'https://github.com/acme/app/issues/2#issuecomment-200',
    prompt_records: [{ id: 'bbbbbbbbbbbb', kind: 'initial' }],
    regressions: [],
  },
];

test('computeDeliveryStats calculates first-pass rate, rounds, merge times, surfaces, and prompt cohorts', () => {
  const stats = computeDeliveryStats(SAMPLE);
  assert.equal(stats.repo, 'acme/app');
  assert.equal(stats.prs, 3);
  assert.equal(stats.merged_prs, 2);
  assert.equal(stats.open_prs, 1);
  assert.equal(stats.verified_prs, 2);
  assert.equal(stats.first_pass_count, 1);
  assert.equal(stats.first_pass_rate, 0.5);
  assert.equal(stats.avg_verifier_rounds, 2);
  assert.equal(stats.median_time_to_merge_s, 2400);
  assert.equal(stats.prompt_linked_prs, 2);
  assert.equal(stats.regression_prs, 1);
  assert.equal(stats.regression_rate, 0.5);
  assert.equal(stats.by_surface.api.prs, 2);
  assert.equal(stats.by_surface.web.prs, 1);
  assert.equal(stats.by_surface['(unmapped)'].prs, 1);
  assert.equal(stats.by_prompt_linkage.linked.first_pass_rate, 1);
  assert.equal(stats.by_prompt_linkage.unlinked.first_pass_rate, 0);

  // Filters: --merged-only and --since
  const filtered = computeDeliveryStats(SAMPLE, { mergedOnly: true, since: '2026-12-21T00:00:00Z' });
  assert.equal(filtered.prs, 1);
  assert.equal(filtered.merged_prs, 1);
});

test('formatStatsMarkdown and runCli render Markdown and JSON scorecards cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'circuit-stats-'));
  try {
    const file = join(dir, 'delivery-v1.jsonl');
    writeFileSync(file, `${SAMPLE.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
    assert.equal(parseDeliveryJsonl(SAMPLE.map((r) => JSON.stringify(r)).join('\n')).length, 3);

    const mdOut = [];
    assert.equal(runCli([file, '--markdown'], { output: (s) => mdOut.push(s) }), 0);
    assert.match(mdOut.join('\n'), /Circuit Delivery Scorecard/);
    assert.match(mdOut.join('\n'), /Prompt Linkage Comparison/);
    assert.match(mdOut.join('\n'), /Breakdown by Surface/);

    const jsonOut = [];
    assert.equal(runCli([file, '--json', '--merged-only'], { output: (s) => jsonOut.push(s) }), 0);
    const parsed = JSON.parse(jsonOut.join('\n'));
    assert.equal(parsed.prs, 2);
    assert.equal(parsed.open_prs, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseArgs validates flags and formatStatsMarkdown handles empty datasets', () => {
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
  const empty = computeDeliveryStats([]);
  assert.equal(empty.first_pass_rate, null);
  assert.match(formatStatsMarkdown(empty), /First-pass Verifier rate \| —/);
});
