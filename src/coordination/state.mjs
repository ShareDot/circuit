import { randomUUID } from 'node:crypto';
import { isSharedPath } from './shared-paths.mjs';
import { PERMALINK } from '../prompts/record.mjs';

export const need = (ok, message) => { if (!ok) throw new Error(message); };
export const slug = (s) => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(s);
export const line = (s) => typeof s === 'string' && s.length > 0 && s.length <= 500 && !/[\x00-\x1f\x7f]/.test(s);
// Comparison only; retain the physical spelling when resolving a claim.
const conflictKey = (p) => p.normalize('NFD').toUpperCase().toLowerCase().toUpperCase().normalize('NFC');
export function pathClaim(value) {
  need(line(value) && value.length <= 240 && value === value.toWellFormed(), 'invalid claimed path');
  const path = value.replace(/\/\*\*$/, '/');
  need(!/[\\*?]/.test(path) && !path.startsWith('/') && !/^[A-Za-z]:/.test(path), 'use repository-relative literals or directories ending in /');
  need(path.replace(/\/$/, '').split('/').every((p) => p && p !== '.' && p !== '..' && p.toLowerCase() !== '.git'), 'unsafe claimed path');
  return path;
}
export function overlaps(a, b) {
  [a, b] = [a, b].map((p) => conflictKey(pathClaim(p).replace(/\/$/, '')).replace(/^(?:CLAUDE|GEMINI)\.MD(?=\/|$)/, 'AGENTS.MD'));
  return a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`);
}
export const key = (c) => `${c.role}/${c.slice}`;
export const ATOMIC_VERSION = 8, sha = (s) => typeof s === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
export function validateArtifact(a) {
  need(a && slug(a.role) && slug(a.slice) && slug(a.id) && line(a.generation) && sha(a.head), 'invalid handoff scope');
  runtime(a);
  for (const field of ['branch', 'worktree', 'done', 'checks', 'next', 'blockers']) need(line(a[field]), `handoff needs ${field}`);
  need(Number.isFinite(Date.parse(a.at)) && Number.isSafeInteger(a.target) && a.target > 0 && Number.isSafeInteger(a.issue) && a.issue > 0, 'invalid handoff time/target');
  need(Array.isArray(a.paths) && a.paths.length <= 32, 'invalid handoff paths'); a.paths.forEach(pathClaim);
  return a;
}
function runtime(input) {
  for (const field of ['provider', 'account', 'machine']) need(line(input[field]), `${field} must be a non-secret alias`);
  return Object.fromEntries(['provider', 'account', 'machine'].map((k) => [k, input[k]]));
}
export function validate(state) {
  need([1, ATOMIC_VERSION].includes(state?.version) && Number.isSafeInteger(state.revision) && state.revision >= 0, 'unsupported Circuit state');
  need(Number.isSafeInteger(state.radarIssue) && state.radarIssue > 0 && Array.isArray(state.claims) && Array.isArray(state.applied), 'invalid Circuit state');
  if (state.version === ATOMIC_VERSION) {
    need(state.handoffs && typeof state.handoffs === 'object' && !Array.isArray(state.handoffs), 'invalid handoff index');
    for (const [scope, a] of Object.entries(state.handoffs)) need(key(validateArtifact(a)) === scope, 'handoff index scope differs');
  }
  const keys = new Set();
  for (const c of state.claims) {
    need(slug(c.role) && slug(c.slice) && !keys.has(key(c)), 'invalid or duplicate role/slice'); keys.add(key(c));
    runtime(c);
    need(line(c.branch) && line(c.generation) && Number.isSafeInteger(c.issue) && c.issue > 0, 'invalid claim identity');
    need(['active', 'paused'].includes(c.status) && Number.isFinite(Date.parse(c.updatedAt)), 'invalid claim status');
    need(Array.isArray(c.paths) && c.paths.length <= 32, 'invalid claim paths'); c.paths.forEach(pathClaim);
    if (c.origin !== undefined) need(typeof c.origin === 'string' && PERMALINK.test(c.origin), 'invalid claim prompt origin permalink');
    if (c.sessionId !== undefined) need(line(c.sessionId) && c.sessionId.length <= 160, 'invalid claim sessionId');
    if (state.version === ATOMIC_VERSION) need(!c.pendingHandoff && !c.handoff && (c.status === 'paused') === Boolean(c.handoffId), 'v8 ownership requires canonical handoff pointers');
    if (c.handoffId) { const a = state.handoffs?.[key(c)]; need(c.status === 'paused' && a?.id === c.handoffId && a.generation === c.generation && a.branch === c.branch && a.issue === c.issue && JSON.stringify(a.paths) === JSON.stringify(c.paths), 'paused claim differs from its canonical artifact'); }
  }
  return state;
}
export const emptyState = (radarIssue, version = 1) => ({ version, revision: 0, radarIssue, claims: [], applied: [], ...(version === ATOMIC_VERSION ? { handoffs: {} } : {}) });
export function change(state, action, input, now, generation = randomUUID(), { requireOrigin = false, repo = '' } = {}) {
  validate(state);
  need(slug(input.role) && slug(input.slice) && Number.isFinite(Date.parse(now)), 'invalid role, slice or time');
  const next = structuredClone(state), index = next.claims.findIndex((c) => key(c) === key(input)), current = next.claims[index];
  if (action === 'claim') {
    need(!current, `${key(input)} already has an owner; use its handoff`);
    const paths = [...new Set((input.paths ?? []).map(pathClaim))];
    need(!input.role.startsWith('builder-') || paths.length > 0, 'builders must claim their files');
    need(paths.length <= 32 && line(input.branch) && Number.isSafeInteger(input.issue) && input.issue > 0, 'invalid branch, issue or paths');
    if (requireOrigin) need(typeof input.origin === 'string' && PERMALINK.test(input.origin), 'claim requires a valid prompt origin permalink (prompts.mode=required)');
    if (input.origin !== undefined) {
      need(typeof input.origin === 'string' && PERMALINK.test(input.origin), 'invalid claim prompt origin permalink');
      if (repo) need(PERMALINK.exec(input.origin)[1].toLowerCase() === repo.toLowerCase(), `claim prompt origin is not in ${repo}`);
    }
    if (input.sessionId !== undefined) need(line(input.sessionId) && input.sessionId.length <= 160, 'invalid claim sessionId');
    for (const c of next.claims) {
      // Two claims may name a shared path exactly (#4351); a directory that holds it stays exclusive.
      need(!paths.some((p) => c.paths.some((q) => overlaps(p, q) && !(p === q && isSharedPath(p)))), `paths overlap ${key(c)} (${c.status}); ask its owner`);
      need(!paths.length || !c.paths.length || input.branch !== c.branch, `branch is owned by ${key(c)}`);
    }
    const claimRecord = { role: input.role, slice: input.slice, ...runtime(input), paths, issue: input.issue, branch: input.branch, generation, status: 'active', updatedAt: now };
    if (input.origin !== undefined) claimRecord.origin = input.origin;
    if (input.sessionId !== undefined) claimRecord.sessionId = input.sessionId;
    next.claims.push(claimRecord);
  } else {
    need(current && current.generation === input.generation, 'ownership changed; stale generation refused');
    need(!current.pendingHandoff && (current.status === 'active' || current.handoffId), 'paused or pending legacy handoff; reconcile with the live handoff runtime first');
    if (action === 'handoff') {
      need(state.version === ATOMIC_VERSION && current.status === 'active', 'atomic handoff requires active v8 ownership');
      const a = validateArtifact(input.artifact);
      need(key(a) === key(current) && a.generation === current.generation && a.branch === current.branch && a.issue === current.issue && a.at === now && ['provider', 'account', 'machine', 'paths'].every((k) => JSON.stringify(a[k]) === JSON.stringify(current[k])), 'handoff differs from ownership');
      next.handoffs[key(current)] = structuredClone(a); Object.assign(current, { status: 'paused', handoffId: a.id, updatedAt: now }); delete current.handoff;
    } else if (action === 'resume') {
      const a = next.handoffs?.[key(current)];
      need(state.version === ATOMIC_VERSION && current.status === 'paused' && a?.id === current.handoffId && input.head === a.head && input.branch === a.branch, 'resume requires the exact canonical handoff checkout');
      Object.assign(current, runtime(input), { generation, status: 'active', updatedAt: now }); delete current.handoffId;
    } else if (action === 'release') next.claims.splice(index, 1);
    else { need(action === 'heartbeat' && current.status === 'active', 'paused ownership cannot heartbeat'); current.updatedAt = now; }
  }
  next.revision += 1;
  validate(next);
  need((radar(next, now).length < 58000 || radar(next, now).length < radar(state, now).length) && (JSON.stringify(next).length < 800000 || JSON.stringify(next).length < JSON.stringify(state).length), 'registry full; release completed claims');
  return next;
}
export const cell = (s) => String(s).replace(/[&<>|`\[\]\\]/g, (c) => `&#${c.charCodeAt(0)};`).replace(/[\r\n]/g, ' ');
export function radar(state, now = new Date().toISOString(), canonicalUrl = '') {
  validate(state);
  const rows = state.claims.map((c) => {
    const freshness = Date.parse(now) - Date.parse(c.updatedAt) > 2 * 3600_000 ? 'stale' : 'fresh';
    const handoff = c.handoffId ? (canonicalUrl ? `[canonical handoff](${canonicalUrl})` : cell(c.handoffId)) : /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/\d+#issuecomment-\d+$/.test(c.handoff ?? '') ? `[handoff](${c.handoff})` : '—';
    return `| ${cell(key(c))} | ${cell(c.provider)} / ${cell(c.account)} / ${cell(c.machine)} | ${cell(c.branch)} | #${c.issue} | ${cell(c.paths.join(', ') || '(no code)')} | ${c.status}, ${freshness} | ${cell(c.updatedAt)} | ${handoff} |`;
  });
  return `<!-- circuit:radar v1 -->\n# Circuit active radar\n\nRevision ${state.revision}; rendered ${now}. Heartbeats age after two hours; **stale and paused rows still reserve paths**. This is a derived view: run \`node scripts/circuit.mjs status\` before editing. Roles absent from this opt-in registry have **unknown** ownership; inspect legacy issue claims and open PRs too.\n\n| Role / slice | Provider / account alias / machine | Branch | Issue | Claimed paths | State | Updated UTC | Latest handoff |\n|---|---|---|---|---|---|---|---|\n${rows.join('\n')}\n`;
}
