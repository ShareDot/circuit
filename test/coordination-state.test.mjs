import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { change, emptyState, overlaps, pathClaim, radar } from '../src/coordination/state.mjs';
import { Store, github, syncRadar } from '../src/coordination/github.mjs';
import { canonicalPath, run } from '../bin/circuit.mjs';
import { atomicReceipt, readReceipt, receiptName } from '../src/coordination/local.mjs';
import { gitApi } from './helpers/circuit-git.mjs';

const now = '2026-12-06T07:00:00Z';
const claim = (slice = 'one', paths = ['src/']) => ({ role: 'builder-inbox', slice, paths, branch: `task/${slice}`, issue: 1, provider: 'any-provider', account: 'seat-1', machine: 'mac' });
const claimed = () => change(emptyState(9), 'claim', claim(), now, 'first');
const temporary = (t) => { const p = mkdtempSync(join(tmpdir(), 'circuit-')); t.after(() => rmSync(p, { recursive: true, force: true })); return p; };
// Real Git objects and ancestry decide CAS races; only the HTTP envelope is modeled.

test('literal paths, instruction aliases and Unicode/case variants reserve the same subtree', () => {
  for (const [a, b] of [['src/', 'src/file'], ['src', 'SRC/file'], ['σ.ts', 'ς.ts'], ['straße', 'STRAẞE'], ['é.ts', 'e\u0301.ts'], ['CLAUDE.md/', 'AGENTS.md/file'], ['GEMINI.md', 'AGENTS.md']]) assert.ok(overlaps(a, b));
  assert.equal(overlaps('src/', 'src-other/file'), false); assert.equal(overlaps('src/a', 'src/ab'), false);
  assert.equal(pathClaim('src/**'), 'src/'); assert.equal(pathClaim('mobile/app/[...parts].tsx'), 'mobile/app/[...parts].tsx');
  for (const p of ['', '/', '../a', 'a/../b', './a', 'a//b', 'a\\b', 'C:/x', 'a/*', 'a?b', '.git/config', 'x/.git/', 'a\nb', 'x\ud800']) assert.throws(() => pathClaim(p), undefined, p);
});

test('physical aliases resolve before claiming; unsafe or hidden aliases are refused', (t) => {
  const root = temporary(t), outside = temporary(t); mkdirSync(join(root, 'src')); writeFileSync(join(root, 'src/a'), '');
  mkdirSync(join(root, 'CaseDir')); writeFileSync(join(root, 'CaseDir/é.ts'), '');
  const exact = `CaseDir/${readdirSync(join(root, 'CaseDir'))[0]}`;
  assert.equal(canonicalPath(exact, root), exact);
  for (const [alias, probe] of [[`casedir/${exact.split('/')[1]}`, 'casedir'], ['casedir/new.ts', 'casedir'], [exact.normalize('NFD'), exact.normalize('NFD')], [exact.normalize('NFC'), exact.normalize('NFC')]]) if (alias !== exact && existsSync(join(root, probe))) assert.throws(() => canonicalPath(alias, root), /spelling differs/);
  symlinkSync('src', join(root, 'alias')); symlinkSync(outside, join(root, 'outside')); symlinkSync('missing', join(root, 'dangling'));
  assert.equal(canonicalPath('alias/new/file', root), 'src/new/file');
  assert.throws(() => canonicalPath('outside/new', root)); assert.throws(() => canonicalPath('dangling/new', root));
  symlinkSync('src/a', join(root, 'CLAUDE.md')); assert.equal(canonicalPath('CLAUDE.md', root), 'src/a');
  symlinkSync('../src/a', join(root, 'src/link')); assert.throws(() => canonicalPath('src/', root), /symlink/);
});

test('stale and paused claims hold paths; generations fence release and reacquisition', () => {
  let s = claimed(); const owner = s.claims[0];
  assert.throws(() => change(s, 'claim', claim('two'), '2027-01-01T00:00:00Z'), /overlap/);
  assert.throws(() => change(s, 'claim', { ...claim('two', ['other/']), branch: owner.branch }, now), /branch is owned/);
  assert.throws(() => change(s, 'claim', claim('two', []), now), /must claim/);
  for (const status of ['active', 'paused']) { const held = structuredClone(s); held.claims[0].status = status; held.claims[0].pendingHandoff = { id: 'legacy' }; assert.throws(() => change(held, 'release', owner, now), /legacy handoff/); }
  s = change(s, 'release', owner, now); s = change(s, 'claim', claim(), now, 'second');
  for (const action of ['heartbeat', 'release']) assert.throws(() => change(s, action, owner, now), /stale generation/);
  assert.equal(s.version, 1); assert.throws(() => change({ ...s, version: 2 }, 'release', s.claims[0], now), /unsupported/);
});

test('two claims may name a shared path exactly; its directory and other paths stay exclusive', (t) => {
  const list = 'packages/api/tests/shared.list', other = 'packages/api/tests/other.list';
  const prev = process.env.CIRCUIT_SHARED_PATHS;
  process.env.CIRCUIT_SHARED_PATHS = list;
  t.after(() => { if (prev === undefined) delete process.env.CIRCUIT_SHARED_PATHS; else process.env.CIRCUIT_SHARED_PATHS = prev; });
  let s = change(emptyState(9), 'claim', claim('one', [list, other]), now, 'g1');
  s = change(s, 'claim', claim('two', [list, 'two/']), now, 'g2');
  assert.deepEqual(s.claims.map((c) => c.slice), ['one', 'two']);
  assert.throws(() => change(s, 'claim', claim('three', ['packages/api/tests/']), now), /paths overlap builder-inbox\/one/);
  assert.throws(() => change(s, 'claim', claim('three', [other]), now), /paths overlap builder-inbox\/one/);
  const held = change(emptyState(9), 'claim', claim('one', ['packages/api/tests/']), now, 'g1');
  assert.throws(() => change(held, 'claim', claim('two', [list]), now), /paths overlap builder-inbox\/one/);
});

test('overlapping machine races have one winner; disjoint races retain both writers', async (t) => {
  const { store } = gitApi(t); await store.init(emptyState(9));
  const race = await Promise.allSettled(['one', 'two'].map((s) => store.update((state) => change(state, 'claim', claim(s), now))));
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1); assert.match(race.find((r) => r.status === 'rejected').reason.message, /overlap/);
  const winner = (await store.read()).state.claims[0]; await store.update((s) => change(s, 'release', winner, now));
  await Promise.all(['one', 'two'].map((s) => store.update((state) => change(state, 'claim', claim(s, [`${s}/`]), now, s))));
  assert.equal((await store.read()).state.claims.length, 2);
});

test('lost ref acknowledgments preserve the committed generation; duplicate IDs cannot adopt successors', async (t) => {
  const { store, loseNextResponse } = gitApi(t); await store.init(emptyState(9)); loseNextResponse();
  const { state: own } = await store.update((s) => change(s, 'claim', claim(), now, 'first'), 'operation');
  assert.equal(own.claims[0].generation, 'first'); assert.equal((await store.read()).state.revision, 1);
  await store.update((s) => change(s, 'release', own.claims[0], now));
  await store.update((s) => change(s, 'claim', claim(), now, 'second'));
  await assert.rejects(store.update(() => assert.fail('must not replay'), 'operation'), /already applied/);
});

test('offline/denied writes fail closed, init preserves existing state, projections cannot overwrite unrelated issues', async (t) => {
  const { store } = gitApi(t); await store.init(emptyState(9)); await assert.rejects(store.init(emptyState(10)), /already exists/);
  await assert.rejects(new Store(async () => { throw new Error('offline'); }).update(() => assert.fail()), /offline/);
  const denied = new Store(async (m, p, b) => { if (m === 'PATCH') throw new Error('denied'); return store.api(m, p, b); });
  await assert.rejects(denied.update((s) => change(s, 'claim', claim(), now)), /denied/); assert.equal((await store.read()).state.claims.length, 0);
  await assert.rejects(syncRadar({ read: () => store.read(), api: async () => ({ body: 'unrelated' }) }, radar), /unrelated/);
  const saved = process.env.GH_TOKEN; delete process.env.GH_TOKEN;
  try { await assert.rejects(github('org/repo')('POST', 'issues', {}), /explicit GH_TOKEN/); } finally { if (saved !== undefined) process.env.GH_TOKEN = saved; }
});

test('generation receipts survive interrupted replacement and reject identity collisions; explicit generation recovers damage', (t) => {
  const path = join(temporary(t), 'receipt'); const c = claimed().claims[0]; atomicReceipt(path, c);
  assert.throws(() => atomicReceipt(path, { ...c, generation: 'bad' }, { rename: () => { throw new Error('interrupted'); } }));
  assert.equal(JSON.parse(readFileSync(path)).generation, 'first');
  assert.notEqual(receiptName({ role: 'a-b', slice: 'c' }), receiptName({ role: 'a', slice: 'b-c' }));
  assert.throws(() => readReceipt(path, path, { role: 'other', slice: c.slice }, 'heartbeat'), /identity/);
  writeFileSync(path, '{'); assert.deepEqual(readReceipt(path, path, c, 'heartbeat'), {});
  assert.throws(() => readReceipt(path, path, { role: c.role, slice: c.slice }, 'heartbeat'), /damaged/);
});

test('CLI init requires an existing marked issue; radar has eight escaped columns and ages without releasing', async () => {
  await assert.rejects(run(['init'], { api: async () => { throw Object.assign(new Error('missing'), { status: 404 }); } }), /existing marked/);
  await assert.rejects(run(['init', '9'], { api: async (m, p) => { if (p.startsWith('git/')) throw Object.assign(new Error('missing'), { status: 404 }); return { body: 'unrelated' }; } }), /unrelated/);
  const state = claimed(); state.claims[0].account = '| @<person>'; const body = radar(state, '2026-12-07T00:00:00Z');
  assert.match(body, /active, stale/); assert.doesNotMatch(body, /<person>/); assert.match(body, /&#124;/);
  for (const row of body.split('\n').filter((r) => r.startsWith('|'))) assert.equal(row.split('|').length - 2, 8);
  assert.equal(state.claims.length, 1);
});

test('CLI commits ownership despite a projection outage, saves only generation metadata, and recovers with explicit generation', async (t) => {
  const { store } = gitApi(t); await store.init(emptyState(9)); const cwd = temporary(t);
  execFileSync('git', ['-C', cwd, 'init', '-q', '-b', 'task/one']); const file = join(cwd, 'input.json');
  const api = async (m, p, b) => { if (p === 'issues/9') { if (m === 'PATCH') throw new Error('view offline'); return { body: '<!-- circuit:radar v1 -->' }; } return store.api(m, p, b); };
  let result; const output = (s) => { result = JSON.parse(s); }; writeFileSync(file, JSON.stringify(claim()));
  await run(['claim', file], { api, cwd, output }); assert.equal(result.committed, true); assert.match(result.radar, /view offline/);
  const owner = result.claim, receipt = join(cwd, '.git', receiptName(owner));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(receipt))).sort(), ['generation', 'released', 'role', 'slice']);
  writeFileSync(file, JSON.stringify({ role: owner.role, slice: owner.slice })); await run(['heartbeat', file], { api, cwd, output });
  writeFileSync(receipt, '{'); writeFileSync(file, JSON.stringify(owner)); await run(['release', file], { api, cwd, output });
  assert.equal(result.claim, null); assert.equal((await store.read()).state.claims.length, 0);
  await assert.rejects(run(['handoff', file], { api, cwd, output }), /atomic handoffs require v8/);
});
