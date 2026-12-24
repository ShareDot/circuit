import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatRecord,
  parseArgs,
  parseRecord,
  record,
  recordId,
  trusted,
  wordsFromFile,
} from '../src/prompts/record.mjs';
import {
  check,
  evaluate,
  isExemptBranch,
  partOf,
  resolveOrigin,
} from '../src/prompts/link.mjs';
import { ATOMIC_VERSION, change, emptyState } from '../src/coordination/state.mjs';

const REPO = 'acme/widgets';
const ORIGIN_1 = `https://github.com/${REPO}/issues/10#issuecomment-1001`;
const ORIGIN_2 = `https://github.com/${REPO}/issues/11#issuecomment-1002`;
const ORIGIN_3 = `https://github.com/${REPO}/issues/12#issuecomment-1003`;
const ORIGIN_4 = `https://github.com/${REPO}/issues/13#issuecomment-1004`;

const botComment = (body, { id = 1001, issue = 10, login = 'acme-builders[bot]', created = '2026-12-20T10:00:00Z', updated = created } = {}) => ({
  id,
  html_url: `https://github.com/${REPO}/issues/${issue}#issuecomment-${id}`,
  issue_url: `https://api.github.com/repos/${REPO}/issues/${issue}`,
  user: { login },
  author_association: 'NONE',
  created_at: created,
  updated_at: updated,
  body,
});

test('formatRecord and parseRecord round-trip canonical markers and enforce invariants', () => {
  const { id, body } = formatRecord({
    kind: 'dispatch',
    targets: ['pr:42', 'branch:feat/my-slice'],
    origin: ORIGIN_1,
    said_at: '2026-12-20T10:00:00Z',
    words: '> Build the widget queue',
  }, { repo: REPO });

  assert.equal(id, recordId('dispatch', ['branch:feat/my-slice', 'pr:42'], '> Build the widget queue'));
  const parsed = parseRecord(body);
  assert.equal(parsed.kind, 'dispatch');
  assert.equal(parsed.id, id);
  assert.deepEqual(parsed.targets, ['pr:42', 'branch:feat/my-slice']);
  assert.equal(parsed.origin, ORIGIN_1);
  assert.equal(parsed.said_at, '2026-12-20T10:00:00Z');
  assert.equal(parsed.words, '> Build the widget queue');

  // Linked initial defaults words to origin when omitted
  const linked = formatRecord({ kind: 'initial', origin: ORIGIN_1 }, { repo: REPO });
  assert.equal(parseRecord(linked.body).words, ORIGIN_1);

  // Rejects cross-repo origin, rolled-over UTC date, and missing dispatch origin
  assert.throws(() => formatRecord({ kind: 'initial', origin: 'https://github.com/other/repo/issues/1#issuecomment-2' }, { repo: REPO }), /not in acme\/widgets/);
  assert.throws(() => formatRecord({ kind: 'initial', said_at: '2026-02-30T10:00:00Z', words: '> Hi' }), /bad said_at/);
  assert.throws(() => formatRecord({ kind: 'dispatch', targets: ['pr:1'], words: '> Go' }), /needs an --origin/);
  assert.equal(parseRecord('not a prompt record'), null);
});

test('trusted honors configured buildersSlug, approverIds, and repo associations', () => {
  assert.equal(trusted({ user: { login: 'acme-builders[bot]' }, author_association: 'NONE' }, 'acme-builders'), true);
  assert.equal(trusted({ user: { login: 'other-builders[bot]' }, author_association: 'NONE' }, 'acme-builders'), false);
  assert.equal(trusted({ user: { id: 98765, login: 'org-member' }, author_association: 'NONE' }, 'acme-builders', [98765]), true);
  assert.equal(trusted({ user: { id: 11111, login: 'stranger' }, author_association: 'NONE' }, 'acme-builders', [98765]), false);
  assert.equal(trusted({ user: { login: 'alice' }, author_association: 'COLLABORATOR' }, 'acme-builders'), true);
  assert.equal(trusted({ user: { login: 'stranger' }, author_association: 'NONE' }, 'acme-builders'), false);
});

test('record is idempotent and auto-captures open PR head SHA on decision records', async () => {
  const posted = [];
  const existing = [];
  const api = {
    repo: REPO,
    get: async (url) => (url === '/pulls/42' ? { state: 'open', head: { sha: 'a'.repeat(40) } } : null),
    paginate: async () => existing,
    post: async (url, payload) => {
      const comment = botComment(payload.body, { id: 2000 + posted.length, issue: 10 });
      posted.push({ url, payload });
      existing.push(comment);
      return comment;
    },
  };

  const first = await record(api, 10, {
    kind: 'decision',
    targets: ['pr:42'],
    words: '> Split into two PRs',
  }, { buildersSlug: 'acme-builders' });
  assert.equal(first.posted, true);
  assert.equal(parseRecord(posted[0].payload.body).head, 'a'.repeat(40));

  const second = await record(api, 10, {
    kind: 'decision',
    targets: ['pr:42'],
    words: '> Split into two PRs',
  }, { buildersSlug: 'acme-builders' });
  assert.equal(second.posted, false);
  assert.equal(second.url, first.url);
  assert.equal(posted.length, 1);
});

test('parseArgs and wordsFromFile handle CLI arguments cleanly', () => {
  const parsed = parseArgs([
    '--issue', '42',
    '--kind', 'dispatch',
    '--target', 'pr:7',
    '--target', 'branch:feat/x',
    '--origin', ORIGIN_1,
    '--recovered',
    '--file', '/tmp/p.md',
  ]);
  assert.equal(parsed.issue, 42);
  assert.equal(parsed.fields.kind, 'dispatch');
  assert.deepEqual(parsed.fields.targets, ['pr:7', 'branch:feat/x']);
  assert.equal(parsed.fields.recovered, true);
  assert.equal(wordsFromFile('> hello\n'), '> hello');
  assert.equal(wordsFromFile('> line1\n> line2\r\n'), '> line1\n> line2');
});

test('partOf extracts slice-first issue list and isExemptBranch matches globs', () => {
  assert.deepEqual(partOf('Part of #10, slice #12\nDetails here'), [12, 10]);
  assert.deepEqual(partOf('Part of #10.'), [10]);
  assert.deepEqual(partOf('No issue link'), []);
  assert.equal(isExemptBranch('dependabot/npm_and_yarn/foo'), true);
  assert.equal(isExemptBranch('bot/release', ['bot/*']), true);
  assert.equal(isExemptBranch('feat/prompt-records'), false);
});

test('resolveOrigin enforces 3-hop cap, cycle detection, PR-comment rejection, and edit propagation', async () => {
  const baseBody = formatRecord({ kind: 'initial', words: '> Ship it' }, { repo: REPO }).body;
  const hop2Body = formatRecord({ kind: 'initial', origin: ORIGIN_1 }, { repo: REPO }).body;
  const hop3Body = formatRecord({ kind: 'initial', origin: ORIGIN_2 }, { repo: REPO }).body;
  const hop4Body = formatRecord({ kind: 'initial', origin: ORIGIN_3 }, { repo: REPO }).body;
  const cycleBody = formatRecord({ kind: 'initial', origin: ORIGIN_4 }, { repo: REPO }).body;

  const comments = new Map([
    ['1001', botComment(baseBody, { id: 1001, issue: 10, updated: '2026-12-20T10:05:00Z' })],
    ['1002', botComment(hop2Body, { id: 1002, issue: 11 })],
    ['1003', botComment(hop3Body, { id: 1003, issue: 12 })],
    ['1004', botComment(hop4Body, { id: 1004, issue: 13 })],
    ['1005', botComment(cycleBody, { id: 1005, issue: 13 })],
  ]);

  const ok = await resolveOrigin(ORIGIN_3, {
    repo: REPO,
    buildersSlug: 'acme-builders',
    getComment: async (id) => comments.get(id) ?? null,
  });
  assert.deepEqual(ok, { ok: true, edited: true });

  const tooDeep = await resolveOrigin(ORIGIN_4, {
    repo: REPO,
    buildersSlug: 'acme-builders',
    getComment: async (id) => comments.get(id) ?? null,
  });
  assert.equal(tooDeep.ok, false);
  assert.match(tooDeep.why, /longer than three hops/);

  // PR comment rejected even via /issues/<n>#issuecomment-<id>
  const onPr = await resolveOrigin(ORIGIN_1, {
    repo: REPO,
    buildersSlug: 'acme-builders',
    getComment: async (id) => comments.get(id) ?? null,
    isPull: async (num) => num === 10,
  });
  assert.equal(onPr.ok, false);
});

test('evaluate covers captured, linked, missing, conflict, and exempt outcomes', async () => {
  const initialBody = formatRecord({ kind: 'initial', words: '> Add prompt tracking' }, { repo: REPO }).body;
  const issue10 = { created_at: '2026-12-21T00:00:00Z', comments: [botComment(initialBody, { id: 1001, issue: 10 })] };
  const basePr = { number: 7, body: 'Part of #10', head: { ref: 'feat/prompts', sha: 'b'.repeat(40) } };
  const opts = {
    issues: new Map([[10, issue10]]),
    effectiveAt: '2026-12-20T00:00:00Z',
    repo: REPO,
    buildersSlug: 'acme-builders',
    getComment: async (id) => (id === '1001' ? issue10.comments[0] : null),
    isPull: async () => false,
  };

  assert.equal((await evaluate(basePr, opts)).outcome, 'captured');
  assert.equal((await evaluate({ ...basePr, body: 'No link' }, opts)).outcome, 'missing');
  assert.equal((await evaluate({ ...basePr, head: { ref: 'dependabot/foo', sha: 'b'.repeat(40) } }, opts)).outcome, 'exempt');
  assert.equal((await evaluate(basePr, { ...opts, effectiveAt: null })).outcome, 'not-in-effect');

  // Multiple distinct initial records -> conflict
  const secondInitial = formatRecord({ kind: 'initial', words: '> Different prompt' }, { repo: REPO }).body;
  const conflictIssues = new Map([[10, {
    created_at: '2026-12-21T00:00:00Z',
    comments: [botComment(initialBody, { id: 1001, issue: 10 }), botComment(secondInitial, { id: 1002, issue: 10 })],
  }]]);
  assert.equal((await evaluate(basePr, { ...opts, issues: conflictIssues })).outcome, 'conflict');
});

test('check posts prompt-link status only when changed and skips API calls when not in effect', async () => {
  let apiCalls = 0;
  const idleApi = { paginate: async () => { apiCalls += 1; return []; } };
  assert.deepEqual(await check(idleApi, { repo: REPO, effectiveAt: null, trialPrs: [] }), []);
  assert.equal(apiCalls, 0);

  const postedStatuses = [];
  const initialBody = formatRecord({ kind: 'initial', words: '> Build it' }, { repo: REPO }).body;
  const api = {
    get: async (url) => (url === '/issues/10' ? { created_at: '2026-12-21T00:00:00Z' } : null),
    paginate: async (url) => {
      if (url === '/pulls?state=open') return [{ number: 7, body: 'Part of #10', head: { ref: 'feat/x', sha: 'c'.repeat(40) } }];
      if (url === '/issues/10/comments') return [botComment(initialBody, { id: 1001, issue: 10 })];
      if (url.startsWith('/commits/')) return [];
      return [];
    },
    post: async (url, body) => { postedStatuses.push({ url, body }); return {}; },
  };
  const results = await check(api, {
    repo: REPO,
    effectiveAt: '2026-12-20T00:00:00Z',
    buildersSlug: 'acme-builders',
    log: () => {},
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].outcome, 'captured');
  assert.equal(results[0].state, 'success');
  assert.equal(postedStatuses.length, 1);
  assert.equal(postedStatuses[0].body.context, 'prompt-link (#7)');
});

test('coordination claim validates and persists optional origin and sessionId and enforces prompts.mode=required', () => {
  const state = emptyState(1, ATOMIC_VERSION);
  const now = '2026-12-24T00:00:00Z';
  const baseClaim = {
    role: 'builder-core',
    slice: 'prompts',
    provider: 'codex',
    account: 'seat-a',
    machine: 'dev-box',
    issue: 10,
    branch: 'agent/builder-core/prompts',
    paths: ['src/prompts/'],
  };

  // Advisory mode: origin & sessionId optional, persisted when provided
  const withLineage = change(state, 'claim', {
    ...baseClaim,
    origin: ORIGIN_1,
    sessionId: 'session-1234',
  }, now, 'gen-1', { requireOrigin: false, repo: REPO });
  assert.equal(withLineage.claims[0].origin, ORIGIN_1);
  assert.equal(withLineage.claims[0].sessionId, 'session-1234');

  // Rejects invalid origin permalink or cross-repo origin
  assert.throws(
    () => change(state, 'claim', { ...baseClaim, origin: 'not-a-url' }, now, 'gen-2'),
    /invalid claim prompt origin permalink/,
  );
  assert.throws(
    () => change(state, 'claim', { ...baseClaim, origin: 'https://github.com/other/repo/issues/1#issuecomment-2' }, now, 'gen-2', { repo: REPO }),
    /not in acme\/widgets/,
  );

  // Required mode: rejects claim without origin
  assert.throws(
    () => change(state, 'claim', baseClaim, now, 'gen-3', { requireOrigin: true, repo: REPO }),
    /prompts\.mode=required/,
  );
});
