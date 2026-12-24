import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DELIVERY_SCHEMA,
  buildDeliveryRecord,
  classifySurfaces,
  extractLinkedIssues,
  formatDeliveryJsonl,
} from '../src/delivery/records.mjs';

test('extractLinkedIssues parses Part of, Fixes, Closes, and slice references deterministically', () => {
  assert.deepEqual(extractLinkedIssues('Part of #4445, slice #4690\nFixes #100\nPart of #4445'), [100, 4445, 4690]);
  assert.deepEqual(extractLinkedIssues(''), []);
});

test('classifySurfaces maps changed files to configured delivery surface globs', () => {
  const surfaces = classifySurfaces(
    [{ filename: 'web/src/app.tsx' }, { filename: 'api/src/index.ts' }, { filename: 'README.md' }],
    { web: ['web/**'], api: ['api/**'], mobile: ['mobile/**'] },
  );
  assert.deepEqual(surfaces, ['api', 'web']);
});

test('buildDeliveryRecord trusts only configured verifierBotId, skips INCOMPLETE, and sorts verdicts chronologically', () => {
  const record = buildDeliveryRecord({
    repo: 'acme/app',
    verifierBotId: 424242,
    surfaceGlobs: { api: ['src/**'] },
    pr: {
      number: 42,
      title: 'feat: add queue fallback',
      html_url: 'https://github.com/acme/app/pull/42',
      body: 'Part of #10',
      state: 'closed',
      created_at: '2026-12-20T10:00:00Z',
      merged_at: '2026-12-20T11:30:00Z',
      closed_at: '2026-12-20T11:30:00Z',
      merge_commit_sha: 'deadbeef',
      additions: 120,
      deletions: 30,
      head: { ref: 'agent/builder/queue', sha: '1111111222222233333334444444555555566666' },
    },
    files: [{ filename: 'src/queue.mjs', additions: 120, deletions: 30 }],
    comments: [
      { user: { id: 424242 }, created_at: '2026-12-20T10:30:00Z', body: 'VERIFY #42 aaaaaaa: FAIL' },
      { user: { id: 424242 }, created_at: '2026-12-20T10:45:00Z', body: 'VERIFY #42 bbbbbbb: INCOMPLETE' },
      { user: { id: 999999 }, created_at: '2026-12-20T10:50:00Z', body: 'VERIFY #42 ccccccc: PASS' },
      { user: { id: 424242 }, created_at: '2026-12-20T11:00:00Z', body: 'VERIFY #42 1111111: PASS' },
    ],
  });

  assert.equal(record.schema, DELIVERY_SCHEMA);
  assert.equal(record.state, 'merged');
  assert.equal(record.time_to_merge_s, 5400);
  assert.equal(record.raw_loc, 150);
  assert.deepEqual(record.linked_issues, [10]);
  assert.deepEqual(record.surfaces, ['api']);
  assert.equal(record.verifier_rounds, 2);
  assert.equal(record.first_verdict, 'FAIL');
  assert.equal(record.final_verdict, 'PASS');

  const jsonl = formatDeliveryJsonl([record]);
  assert.equal(jsonl.endsWith('\n'), true);
  assert.equal(JSON.parse(jsonl.trim()).pr, 42);
  assert.equal(record.prompt_origin, null);
  assert.deepEqual(record.prompt_records, []);
});

test('buildDeliveryRecord extracts prompt_origin and prompt_records from trusted issue comments', async () => {
  const { formatRecord } = await import('../src/prompts/record.mjs');
  const originUrl = 'https://github.com/acme/app/issues/10#issuecomment-500';
  const initialBody = formatRecord({ kind: 'initial', words: '> Add queue fallback' }, { repo: 'acme/app' }).body;
  const record = buildDeliveryRecord({
    repo: 'acme/app',
    buildersSlug: 'acme-builders',
    pr: {
      number: 43,
      title: 'feat: queue fallback',
      html_url: 'https://github.com/acme/app/pull/43',
      body: 'Part of #10',
      state: 'open',
      created_at: '2026-12-20T10:00:00Z',
      head: { ref: 'feat/queue', sha: '2'.repeat(40) },
    },
    issueComments: [
      {
        html_url: originUrl,
        user: { login: 'acme-builders[bot]' },
        author_association: 'NONE',
        created_at: '2026-12-20T09:50:00Z',
        body: initialBody,
      },
      {
        html_url: 'https://github.com/acme/app/issues/10#issuecomment-501',
        user: { login: 'untrusted-user' },
        author_association: 'NONE',
        created_at: '2026-12-20T09:55:00Z',
        body: initialBody,
      },
    ],
  });

  assert.equal(record.prompt_origin, originUrl);
  assert.equal(record.prompt_records.length, 1);
  assert.equal(record.prompt_records[0].kind, 'initial');
  assert.equal(record.prompt_records[0].url, originUrl);
});
