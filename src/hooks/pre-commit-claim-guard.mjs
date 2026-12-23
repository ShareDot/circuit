import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

import { loadConfig } from '../config.mjs';

const DEFAULT_REPO = loadConfig().repo;
const MAX_LISTED = 10;
const MAX_STATE_BUFFER = 8 * 1024 * 1024;

const conflictKey = (p) => p.normalize('NFD').toUpperCase().toLowerCase().toUpperCase().normalize('NFC');

export function normalizeClaimPath(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 240 || raw !== raw.toWellFormed()) return '';
  if (/[\x00-\x1f\x7f]/.test(raw)) return '';
  const path = raw.replace(/\/\*\*$/, '/');
  if (/[\\*?]/.test(path) || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return '';
  const body = path.replace(/\/$/, '');
  const parts = body.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git')) return '';
  return conflictKey(body).replace(/^(?:CLAUDE|GEMINI)\.MD(?=\/|$)/, 'AGENTS.MD');
}

export function pathsOverlap(a, b) {
  const na = normalizeClaimPath(a);
  const nb = normalizeClaimPath(b);
  if (!na || !nb) return false;
  return na === nb || nb.startsWith(`${na}/`) || na.startsWith(`${nb}/`);
}

export function evaluateStagedClaims({ branch, stagedPaths, claims }) {
  const staged = [...new Set((stagedPaths ?? []).filter((p) => typeof p === 'string' && p.length > 0))];
  if (!branch || staged.length === 0) {
    return { branch: branch || '', ownClaims: [], collisions: [], unclaimed: [], noBranchClaim: false };
  }
  const validClaims = Array.isArray(claims)
    ? claims.filter((c) => c && typeof c.branch === 'string' && typeof c.role === 'string' && typeof c.slice === 'string' && Array.isArray(c.paths))
    : [];
  const own = validClaims.filter((c) => c.branch === branch);
  const others = validClaims.filter((c) => c.branch !== branch);
  const collisions = [];
  const unclaimed = [];

  for (const path of staged) {
    for (const c of others) {
      if (c.paths.some((q) => pathsOverlap(path, q))) {
        collisions.push({ path, owner: `${c.role}/${c.slice}`, status: String(c.status || 'active'), issue: c.issue, branch: c.branch });
      }
    }
    if (own.length > 0 && !own.some((c) => c.paths.some((q) => pathsOverlap(path, q)))) {
      unclaimed.push(path);
    }
  }
  return {
    branch,
    ownClaims: own.map((c) => `${c.role}/${c.slice}`),
    collisions,
    unclaimed,
    noBranchClaim: own.length === 0,
  };
}

export function formatClaimWarnings(result) {
  if (!result || (!result.noBranchClaim && result.collisions.length === 0 && result.unclaimed.length === 0)) return '';
  const lines = ['claim-guard [warn-only]:'];
  if (result.collisions.length > 0) {
    lines.push('  staged paths overlap another Circuit claim:');
    for (const hit of result.collisions.slice(0, MAX_LISTED)) {
      lines.push(`    - ${hit.path} -> ${hit.owner} (${hit.status}, #${hit.issue ?? '?'}, branch ${hit.branch})`);
    }
    if (result.collisions.length > MAX_LISTED) lines.push(`    ... (+${result.collisions.length - MAX_LISTED} more collisions)`);
  }
  if (result.noBranchClaim) {
    lines.push(`  branch '${result.branch}' has no active Circuit claim; run 'node scripts/circuit.mjs claim' before editing.`);
  } else if (result.unclaimed.length > 0) {
    lines.push(`  staged paths outside your claim (${result.ownClaims.join(', ')}):`);
    for (const p of result.unclaimed.slice(0, MAX_LISTED)) lines.push(`    - ${p}`);
    if (result.unclaimed.length > MAX_LISTED) lines.push(`    ... (+${result.unclaimed.length - MAX_LISTED} more)`);
  }
  lines.push('  (warn-only: commit allowed)');
  return `${lines.join('\n')}\n`;
}

function loadState(env = process.env, cwd = process.cwd()) {
  try {
    if (env.CLAIM_GUARD_STATE_FILE) {
      const parsed = JSON.parse(fs.readFileSync(env.CLAIM_GUARD_STATE_FILE, 'utf8'));
      return Array.isArray(parsed?.claims) ? parsed : null;
    }
    try {
      const raw = execFileSync('git', ['show', 'origin/circuit/active-state:state.json'], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, maxBuffer: MAX_STATE_BUFFER });
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.claims)) return parsed;
    } catch { /* fall back to gh api below */ }
    const repo = env.CIRCUIT_REPO || DEFAULT_REPO;
    const b64 = execFileSync('gh', ['api', '--jq', '.content', `repos/${repo}/contents/state.json?ref=circuit/active-state`], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, maxBuffer: MAX_STATE_BUFFER });
    const parsed = JSON.parse(Buffer.from(b64.replace(/\s+/g, ''), 'base64').toString('utf8'));
    return Array.isArray(parsed?.claims) ? parsed : null;
  } catch {
    return null;
  }
}

export function runClaimGuard({ env = process.env, cwd = process.cwd(), stderr = process.stderr } = {}) {
  try {
    let branch = '';
    try {
      branch = execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim();
    } catch { return 0; }
    const stagedRaw = execFileSync('git', ['diff', '--cached', '--no-renames', '--name-only', '-z', '--diff-filter=ACMRDT'], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, maxBuffer: MAX_STATE_BUFFER });
    const stagedPaths = stagedRaw.split('\0').filter(Boolean);
    if (stagedPaths.length === 0) return 0;
    const state = loadState(env, cwd);
    if (!state) {
      stderr.write("claim-guard [warn-only]: Circuit state unavailable locally; run 'node scripts/circuit.mjs status' to check claims.\n");
      return 0;
    }
    const warning = formatClaimWarnings(evaluateStagedClaims({ branch, stagedPaths, claims: state.claims }));
    if (warning) stderr.write(warning);
  } catch {
    // Strictly warn-only: never block a commit.
  }
  return 0;
}

if (process.env.CLAIM_GUARD_RUN === '1') {
  runClaimGuard();
  process.exit(0);
}
