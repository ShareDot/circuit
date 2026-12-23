import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ATOMIC_VERSION, change, emptyState, key, validate } from '../src/coordination/state.mjs';
import { Store } from '../src/coordination/github.mjs';
import { receiptName } from '../src/coordination/local.mjs';
import { activate, artifactAt, handoffBody, project, snapshot, transition } from '../src/coordination/handoff.mjs';
import { run } from '../bin/circuit.mjs';
import { gitApi } from './helpers/circuit-git.mjs';

const at = '2026-12-06T10:00:00Z';
const owner = { role: 'builder-test', slice: 'one', generation: 'g1' };
const text = { ...owner, target: 9, done: 'finished', checks: 'none: fixture', next: 'continue', blockers: 'none' };
async function fixture(t, version = ATOMIC_VERSION) {
  const base = gitApi(t), cwd = mkdtempSync(join(tmpdir(), 'circuit-work-')); t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Circuit test', '-c', 'user.email=circuit@example.invalid', ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'task/one'); git('commit', '-q', '--allow-empty', '-m', 'published fixture');
  const work = snapshot(cwd), comments = []; let remote = work.head, mode = '', lostAck = false, unreadable = 0, writes = 0, posts = 0, afterRef;
  const api = async (method, path, body) => {
    if (path === 'git/ref/heads/task%2Fone') return { object: { sha: remote } };
    if (path.startsWith('issues/9/comments?')) { if (mode === 'comments-offline') throw new Error('comments offline'); const page = Number(new URLSearchParams(path.split('?')[1]).get('page')); return comments.slice((page - 1) * 100, page * 100); }
    if (path === 'issues/9/comments' && method === 'POST') {
      posts++; if (mode === 'denied') throw Object.assign(new Error('POST rejected'), { status: 429 });
      const posted = { body: body.body, html_url: `https://github.com/org/repo/issues/9#issuecomment-${1000 + posts}` }; comments.push(posted);
      if (mode === 'lost-post') throw new Error('POST acknowledgment lost'); return posted;
    }
    if (path === 'issues/9') return method === 'GET' ? { body: '<!-- circuit:radar v1 -->' } : {};
    if (path === 'git/ref/heads/circuit/active-state' && unreadable) { unreadable--; throw new Error('read offline after commit'); }
    if (method === 'PATCH') { writes++; const value = await base.store.api(method, path, body); afterRef?.(); if (lostAck) { lostAck = false; unreadable = 1; throw new Error('ref acknowledgment lost'); } return value; }
    return base.store.api(method, path, body);
  };
  const store = new Store(api); await store.init(emptyState(9, version));
  const claim = { ...owner, branch: work.branch, issue: 9, paths: ['src/'], provider: 'claude', account: 'first', machine: 'mac' };
  await store.update((s) => change(s, 'claim', claim, at, owner.generation));
  return { store, cwd, work, git, comments, api, afterRef: (f) => { afterRef = f; }, setMode: (x) => { mode = x; }, setRemote: (x) => { remote = x; }, loseRefAndRead: () => { lostAck = true; }, writes: () => writes, posts: () => posts };
}

test('one ref update publishes the complete artifact and pause; POST rejection cannot strand canonical resume', async (t) => {
  const f = await fixture(t), before = f.writes(); const result = await transition(f.store, 'handoff', text, at, f.cwd);
  assert.equal(f.writes() - before, 1); assert.equal(result.head, (await f.store.read()).head);
  assert.equal(result.state.claims[0].status, 'paused'); assert.equal(result.state.claims[0].handoffId, result.artifact.id);
  for (const field of ['role', 'slice', 'generation', 'done', 'checks', 'next', 'blockers']) assert.equal(result.artifact[field], text[field]);
  assert.equal(result.artifact.head, f.work.head); assert.deepEqual(result.artifact.paths, ['src/']); assert.equal(result.state.claims[0].pendingHandoff, undefined);
  const damaged = structuredClone(result.state); damaged.handoffs[key(owner)].paths = ['another/'];
  assert.throws(() => validate(damaged), /paused claim differs/);
  f.setMode('denied'); await assert.rejects(project(f.api, result.artifact), /POST rejected/);
  f.setMode('comments-offline'); const resumed = await transition(new Store(f.api), 'resume', { ...owner, provider: 'gemini', account: 'second', machine: 'linux' }, at, f.cwd);
  assert.equal(resumed.state.claims[0].status, 'active'); assert.equal(resumed.state.claims[0].provider, 'gemini'); assert.notEqual(resumed.state.claims[0].generation, owner.generation);
  for (const action of ['heartbeat', 'release', 'resume']) assert.throws(() => change(resumed.state, action, owner, at), /stale generation/);
});

test('cold restart recovers a lost ref acknowledgment and unreadable follow-up without any local recovery proof', async (t) => {
  const f = await fixture(t); f.loseRefAndRead();
  await assert.rejects(transition(f.store, 'handoff', text, at, f.cwd), /read offline after commit/);
  const cold = new Store(f.api), canonical = await cold.read(), artifact = artifactAt(canonical.state, owner.role, owner.slice), writes = f.writes();
  assert.equal(canonical.state.claims[0].status, 'paused'); assert.equal(artifact.done, text.done);
  const replay = await transition(cold, 'handoff', text, at, f.cwd); assert.equal(replay.artifact.id, artifact.id); assert.equal(f.writes(), writes);
  await assert.rejects(transition(cold, 'handoff', { ...text, next: 'different' }, at, f.cwd), /retry differs/);
});

test('concurrent handoffs have one canonical winner and cannot replace its artifact', async (t) => {
  const f = await fixture(t); const results = await Promise.allSettled(['first', 'second'].map((done) => transition(new Store(f.api), 'handoff', { ...text, done }, at, f.cwd)));
  const state = (await f.store.read()).state, artifact = state.handoffs[key(owner)];
  assert.ok(results.some((x) => x.status === 'fulfilled')); assert.equal(state.revision, 2);
  assert.equal(state.claims[0].handoffId, artifact.id); assert.ok(['first', 'second'].includes(artifact.done));
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
});

test('projection traverses all pages, reconciles lost POST responses, and retries without another ownership write', async (t) => {
  const f = await fixture(t), result = await transition(f.store, 'handoff', text, at, f.cwd), writes = f.writes();
  f.comments.push(...Array.from({ length: 205 }, () => ({ body: 'other role or report' }))); f.setMode('lost-post');
  const url = await project(f.api, result.artifact); assert.match(url, /issuecomment-/);
  assert.equal(await project(f.api, result.artifact), url); assert.equal(f.posts(), 1); assert.equal(f.writes(), writes);
  f.comments.pop(); f.setMode(''); await project(f.api, result.artifact); assert.equal(f.posts(), 2); assert.equal(f.writes(), writes);
});

test('two providers resuming one generation cannot both own it', async (t) => {
  const f = await fixture(t); await transition(f.store, 'handoff', text, at, f.cwd);
  const results = await Promise.allSettled(['codex', 'gemini'].map((provider) => transition(new Store(f.api), 'resume', { ...owner, provider, account: 'new', machine: 'other' }, at, f.cwd)));
  const winner = results.filter((r) => r.status === 'fulfilled'); assert.equal(winner.length, 1);
  const current = (await f.store.read()).state; assert.equal(current.claims[0].generation, winner[0].value.state.claims[0].generation);
  assert.throws(() => change(current, 'release', owner, at), /stale generation/);
});

test('a checkout edit after the ref commit warns without rolling back the complete canonical artifact', async (t) => {
  const f = await fixture(t); f.afterRef(() => writeFileSync(join(f.cwd, 'late-edit'), 'preserve me'));
  const result = await transition(f.store, 'handoff', text, at, f.cwd);
  assert.match(result.checkout, /changed after commit/); assert.equal((await f.store.read()).state.handoffs[key(owner)].id, result.artifact.id);
  assert.equal(readFileSync(join(f.cwd, 'late-edit'), 'utf8'), 'preserve me');
});

test('late or edited comments never replace canonical latest; release preserves the full scoped artifact', async (t) => {
  const f = await fixture(t), first = await transition(f.store, 'handoff', text, at, f.cwd);
  const resumed = await transition(f.store, 'resume', { ...owner, provider: 'codex', account: 'new', machine: 'mac' }, at, f.cwd), next = resumed.state.claims[0];
  const second = await transition(f.store, 'handoff', { ...text, generation: next.generation, done: 'new work' }, at, f.cwd);
  await project(f.api, second.artifact); await project(f.api, first.artifact); f.comments[0].body = 'edited projection';
  const released = await f.store.update((s) => change(s, 'release', second.state.claims[0], at));
  assert.equal(released.state.claims.length, 0); assert.equal(artifactAt(released.state, owner.role, owner.slice).id, second.artifact.id);
  assert.equal(artifactAt(released.state, 'builder-other', 'two'), null);
  let latest; await run(['latest', owner.role, owner.slice], { api: f.api, output: (s) => { latest = JSON.parse(s); } });
  assert.equal(latest.artifact.done, 'new work'); assert.equal(latest.historical, true); assert.match(latest.canonical, /\/blob\/[a-f0-9]{40}\/state.json$/);
});

test('dirty/in-progress/wrong-branch and unpublished checkouts refuse before ownership changes', async (t) => {
  const f = await fixture(t), writes = f.writes(); writeFileSync(join(f.cwd, 'dirty'), 'x');
  await assert.rejects(transition(f.store, 'handoff', text, at, f.cwd), /dirty/); rmSync(join(f.cwd, 'dirty'));
  writeFileSync(join(f.cwd, '.git/CHERRY_PICK_HEAD'), f.work.head); assert.throws(() => snapshot(f.cwd), /Git operation/); rmSync(join(f.cwd, '.git/CHERRY_PICK_HEAD'));
  f.git('switch', '-q', '-c', 'other'); await assert.rejects(transition(f.store, 'handoff', text, at, f.cwd), /ownership\/branch differs/); f.git('switch', '-q', 'task/one');
  f.setRemote('f'.repeat(40)); await assert.rejects(transition(f.store, 'handoff', text, at, f.cwd), /published branch SHA/); assert.equal(f.writes(), writes);
  f.setRemote(f.work.head); await transition(f.store, 'handoff', text, at, f.cwd); f.setRemote('f'.repeat(40));
  await assert.rejects(transition(f.store, 'resume', { ...owner, provider: 'codex', account: 'new', machine: 'mac' }, at, f.cwd), /published branch SHA/);
});

test('v1 never silently activates; explicit activation is head-fenced and refuses unresolved legacy handoffs', async (t) => {
  const f = await fixture(t, 1), initial = await f.store.read();
  await assert.rejects(transition(f.store, 'handoff', text, at, f.cwd), /atomic handoffs require v8/); assert.equal((await f.store.read()).state.version, 1);
  await assert.rejects(activate(f.store, 'a'.repeat(40)), /head\/version changed/);
  const held = structuredClone(initial.state); held.claims[0].pendingHandoff = { id: 'legacy' }; await f.store.update(() => held);
  await assert.rejects(activate(f.store, (await f.store.read()).head), /reconcile legacy/);
  await f.store.update((s) => { delete s.claims[0].pendingHandoff; return s; }); const before = await f.store.read();
  const active = await activate(f.store, before.head); assert.equal(active.state.version, 8); assert.equal(active.state.claims[0].generation, owner.generation);
  assert.throws(() => validate({ ...active.state, claims: [{ ...active.state.claims[0], status: 'paused' }] }), /canonical handoff pointers/);
  assert.throws(() => validate({ ...active.state, handoffs: { wrong: {} } }), /invalid handoff/);
});

test('CLI reports committed canonical state when a projection is rejected; local receipts contain generation only', async (t) => {
  const f = await fixture(t), file = join(tmpdir(), `circuit-input-${f.work.head}.json`); t.after(() => rmSync(file, { force: true }));
  writeFileSync(file, JSON.stringify(text)); f.setMode('denied'); let output;
  await run(['handoff', file], { api: f.api, cwd: f.cwd, output: (s) => { output = JSON.parse(s); } });
  assert.equal(output.committed, true); assert.equal(output.claim.status, 'paused'); assert.match(output.handoff, /canonical artifact is safe/);
  assert.deepEqual(JSON.parse(readFileSync(join(f.cwd, '.git', receiptName(owner)), 'utf8')), { ...owner, released: false });
  assert.deepEqual(readdirSync(join(f.cwd, '.git')).filter((n) => n.startsWith('circuit-')), [receiptName(owner)]); assert.match(handoffBody(output.artifact), /^<!-- circuit:handoff v1 -->/);
  assert.equal((await f.store.read()).state.revision, 2); assert.equal(readFileSync(file, 'utf8'), JSON.stringify(text));
});
