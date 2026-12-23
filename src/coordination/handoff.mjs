import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ATOMIC_VERSION, cell, change, key, need, sha, slug, validate, validateArtifact } from './state.mjs';

export function snapshot(cwd) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  need(!git('status', '--porcelain=v1', '--untracked-files=all'), 'commit work in progress before handoff; worktree is dirty');
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) need(!existsSync(resolve(cwd, git('rev-parse', '--git-path', name))), 'finish the Git operation before handoff');
  return { branch: git('symbolic-ref', '--short', 'HEAD'), head: git('rev-parse', 'HEAD'), worktree: git('rev-parse', '--show-toplevel') };
}
export async function activate(store, expectedHead) {
  need(sha(expectedHead), 'activation needs the exact coordination head and Drew approval');
  return store.update((s, head) => {
    need(head === expectedHead && s.version === 1, 'coordination head/version changed; re-read before activation');
    need(s.claims.every((c) => c.status === 'active' && !c.pendingHandoff && !c.handoffId), 'reconcile legacy handoffs and paused rows before activation');
    return validate({ ...s, version: ATOMIC_VERSION, revision: s.revision + 1, handoffs: {} });
  });
}
export function artifactAt(state, role, slice) {
  need(slug(role) && slug(slice), 'invalid role/slice');
  need(state.version === ATOMIC_VERSION, 'atomic handoffs require v8; use the legacy handoff runtime on v1, activation requires Drew approval');
  return state.handoffs[`${role}/${slice}`] ?? null;
}
export async function transition(store, action, input, at, cwd) {
  const before = await store.read();
  artifactAt(before.state, input.role, input.slice);
  const original = snapshot(cwd), prior = before.state.claims.find((c) => key(c) === key(input));
  need(prior?.generation === input.generation && prior.branch === original.branch, 'ownership/branch differs; read status and the scoped handoff');
  const check = async () => {
    const current = snapshot(cwd);
    need(JSON.stringify(current) === JSON.stringify(original), 'checkout changed; canonical ownership is unchanged');
    const remote = await store.api('GET', `git/ref/heads/${encodeURIComponent(original.branch)}`);
    need(remote.object.sha === original.head, 'push/check out the exact published branch SHA before handoff or resume');
  };
  const previous = before.state.handoffs[key(input)];
  let result, artifact;
  if (action === 'handoff' && prior.status === 'paused') {
    artifact = previous;
    need(artifact?.id === prior.handoffId && artifact.head === original.head, 'paused artifact differs from checkout');
    for (const field of ['target', 'done', 'checks', 'next', 'blockers']) need(input[field] === undefined || input[field] === artifact[field], 'retry differs from canonical handoff');
    await check(); result = before;
  } else {
    artifact = action === 'handoff' ? validateArtifact({ role: prior.role, slice: prior.slice, generation: prior.generation, provider: prior.provider, account: prior.account, machine: prior.machine, paths: prior.paths, issue: prior.issue, ...original, id: randomUUID(), at, target: input.target ?? prior.issue, ...Object.fromEntries(['done', 'checks', 'next', 'blockers'].map((k) => [k, input[k]])) }) : previous;
    const generation = randomUUID();
    result = await store.update(async (s) => { await check(); return change(s, action, { ...input, branch: original.branch, head: original.head, artifact }, at, generation); });
  }
  let checkout = 'unchanged';
  try { need(JSON.stringify(snapshot(cwd)) === JSON.stringify(original), 'checkout changed'); }
  catch { checkout = 'checkout changed after commit; preserve it locally and inspect canonical state before editing'; }
  return { ...result, artifact, checkout };
}
export function handoffBody(a) {
  validateArtifact(a);
  const scope = Object.fromEntries(['role', 'slice', 'generation', 'head', 'id'].map((k) => [k, a[k]]));
  return `<!-- circuit:handoff v1 -->\n<!-- circuit:scope ${JSON.stringify(scope).replaceAll('<', '\\u003c')} -->\nRole: ${cell(a.role)}\nSlice: ${cell(a.slice)}\nUTC: ${a.at}\n\n- Branch: ${cell(a.branch)}\n- Head: ${a.head}\n- Worktree: ${cell(a.worktree)}\n- Uncommitted: none\n- Runtime: ${cell(a.provider)} / ${cell(a.account)} / ${cell(a.machine)}\n- Issue: #${a.issue}\n- Claimed paths: ${cell(a.paths.join(', '))}\n- Done: ${cell(a.done)}\n- Checks: ${cell(a.checks)}\n- Next: ${cell(a.next)}\n- Blockers: ${cell(a.blockers)}\n\nDerived projection of the committed v8 artifact. Read canonical state for current ownership; resume never trusts this comment.\n`;
}
export async function project(api, artifact) {
  const body = handoffBody(artifact);
  const find = async () => {
    for (let page = 1; ; page++) {
      const batch = await api('GET', `issues/${artifact.target}/comments?per_page=100&page=${page}`);
      const found = batch.find((c) => c.body === body); if (found) return found;
      if (batch.length < 100) return null;
    }
  };
  const existing = await find(); if (existing) return existing.html_url;
  try { return (await api('POST', `issues/${artifact.target}/comments`, { body })).html_url; }
  catch (error) { const observed = await find(); if (observed) return observed.html_url; throw error; }
}
