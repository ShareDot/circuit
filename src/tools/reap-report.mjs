#!/usr/bin/env node
// Report-only merged/closed-PR Circuit claim auditor (`circuit reap-report`).
// Strictly read-only: never mutates state.json or posts to GitHub.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_BUFFER = 8 * 1024 * 1024;

export const USAGE = [
  'Usage: circuit reap-report [options]',
  '  --json              Output structured JSON (default)',
  '  --markdown          Output a Markdown report table',
  '  --repo <owner/repo> Target GitHub repository (defaults to circuit.config.json / CIRCUIT_REPO)',
  '  --stale-hours <n>   Hours before a claim heartbeat is marked stale (default: 2)',
  '  --help              Show this help message',
].join('\n');

export function parseArgs(argv, cfg = loadConfig()) {
  let format = 'json';
  let repo = cfg.repo;
  let staleHours = 2;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--json') { format = 'json'; continue; }
    if (arg === '--markdown') { format = 'markdown'; continue; }
    if (arg === '--repo') { repo = argv[++i] ?? ''; continue; }
    if (arg === '--stale-hours') {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) throw new Error('--stale-hours must be a positive number');
      staleHours = n;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  if (!REPO_RE.test(repo)) throw new Error(`invalid --repo: ${repo}`);
  return { help: false, format, repo, staleHours };
}

function normalizePr(pr, repo) {
  if (!pr || typeof pr !== 'object') return null;
  const branch = typeof pr.headRefName === 'string' ? pr.headRefName : typeof pr.head?.ref === 'string' ? pr.head.ref : '';
  const number = Number(pr.number);
  if (!branch || !Number.isSafeInteger(number) || number <= 0) return null;
  const repoOwner = repo.split('/')[0].toLowerCase();
  const headOwner = typeof pr.head?.user?.login === 'string' ? pr.head.user.login.toLowerCase() : '';
  const crossRepo = pr.isCrossRepository === true
    || (typeof pr.head?.repo?.full_name === 'string' && pr.head.repo.full_name.toLowerCase() !== repo.toLowerCase())
    || (Boolean(headOwner) && headOwner !== repoOwner);
  if (crossRepo) return null;
  const mergedAt = typeof pr.mergedAt === 'string' ? pr.mergedAt : typeof pr.merged_at === 'string' ? pr.merged_at : null;
  const closedAt = typeof pr.closedAt === 'string' ? pr.closedAt : typeof pr.closed_at === 'string' ? pr.closed_at : null;
  const updatedAt = typeof pr.updatedAt === 'string' ? pr.updatedAt : typeof pr.updated_at === 'string' ? pr.updated_at : null;
  const rawState = String(pr.state ?? '').toLowerCase();
  const state = rawState === 'open' ? 'open' : (mergedAt || rawState === 'merged') ? 'merged' : rawState === 'closed' ? 'closed' : '';
  if (!state) return null;
  const url = typeof pr.html_url === 'string' ? pr.html_url : typeof pr.url === 'string' ? pr.url : '';
  return { number, branch, state, mergedAt, closedAt, updatedAt, url };
}

export function classifyClaimsForReap(claims, rawPrs, { repo = '', nowIso = new Date().toISOString(), staleHours = 2 } = {}) {
  const nowMs = Date.parse(nowIso);
  const staleMs = staleHours * 3600_000;
  const validClaims = Array.isArray(claims) ? claims.filter((c) => c && typeof c.branch === 'string' && Array.isArray(c.paths)) : [];
  const codeClaims = validClaims.filter((c) => c.paths.length > 0);
  const prsByBranch = new Map();
  for (const raw of Array.isArray(rawPrs) ? rawPrs : []) {
    const pr = normalizePr(raw, repo);
    if (!pr) continue;
    const list = prsByBranch.get(pr.branch) ?? [];
    list.push(pr);
    prsByBranch.set(pr.branch, list);
  }

  const candidates = [];
  for (const c of codeClaims) {
    const list = prsByBranch.get(c.branch) ?? [];
    if (list.length === 0 || list.some((pr) => pr.state === 'open')) continue;
    const latest = [...list].sort((a, b) => {
      const ta = Date.parse(a.mergedAt || a.closedAt || a.updatedAt || '') || 0;
      const tb = Date.parse(b.mergedAt || b.closedAt || b.updatedAt || '') || 0;
      return tb - ta || b.number - a.number;
    })[0];
    const updatedMs = Date.parse(c.updatedAt || '');
    const stale = Number.isFinite(nowMs) && Number.isFinite(updatedMs) ? nowMs - updatedMs > staleMs : false;
    candidates.push({
      scope: `${c.role}/${c.slice}`,
      branch: c.branch,
      issue: c.issue,
      status: String(c.status || 'active'),
      stale,
      updatedAt: c.updatedAt || '',
      pathsCount: c.paths.length,
      paths: [...c.paths],
      reason: latest.state === 'merged' ? 'pr_merged' : 'pr_closed',
      prNumber: latest.number,
      prUrl: latest.url,
      prEndedAt: latest.mergedAt || latest.closedAt || '',
    });
  }

  candidates.sort((a, b) =>
    (a.reason === b.reason ? 0 : a.reason === 'pr_merged' ? -1 : 1)
    || a.updatedAt.localeCompare(b.updatedAt)
    || a.scope.localeCompare(b.scope));

  return {
    generatedAt: nowIso,
    repo,
    totalClaims: validClaims.length,
    codeClaims: codeClaims.length,
    mergedCandidates: candidates.filter((c) => c.reason === 'pr_merged').length,
    closedCandidates: candidates.filter((c) => c.reason === 'pr_closed').length,
    candidates,
  };
}

const escCell = (s) => String(s ?? '').replace(/[&<>|`[\]\\]/g, (ch) => `&#${ch.charCodeAt(0)};`).replace(/[\r\n]/g, ' ');
const safeLink = (u) => typeof u === 'string' && /^https:\/\/\S+$/i.test(u) && !/[)<>]/.test(u);

export function formatMarkdownReport(report) {
  const lines = [
    '# Circuit Claim Reap Report (report-only)',
    '',
    `Generated: ${report.generatedAt} | Repo: \`${report.repo}\` | Claims: ${report.totalClaims} total (${report.codeClaims} code) | Candidates: ${report.mergedCandidates} merged, ${report.closedCandidates} closed`,
    '',
  ];
  if (report.candidates.length === 0) {
    lines.push('No merged or closed PR claims found.');
  } else {
    lines.push('| Role / slice | Branch | Issue | PR | Reason | Claim state | Updated UTC | Paths |');
    lines.push('|---|---|---|---|---|---|---|---|');
    for (const c of report.candidates) {
      const prCell = safeLink(c.prUrl) ? `[#${c.prNumber}](${c.prUrl})` : `#${c.prNumber}`;
      const stateCell = `${c.status}, ${c.stale ? 'stale' : 'fresh'}`;
      lines.push(`| ${escCell(c.scope)} | ${escCell(c.branch)} | #${c.issue} | ${prCell} | ${c.reason} | ${stateCell} | ${escCell(c.updatedAt)} | ${c.pathsCount} |`);
    }
  }
  lines.push('', '_Report-only: stale and paused claims still reserve paths until released via `circuit release`._');
  return `${lines.join('\n')}\n`;
}

function defaultLoadState(repo) {
  if (process.env.CIRCUIT_STATE_FILE) return JSON.parse(fs.readFileSync(process.env.CIRCUIT_STATE_FILE, 'utf8'));
  const b64 = execFileSync('gh', ['api', '--jq', '.content', `repos/${repo}/contents/state.json?ref=circuit/active-state`], { encoding: 'utf8', maxBuffer: MAX_BUFFER });
  return JSON.parse(Buffer.from(b64.replace(/\s+/g, ''), 'base64').toString('utf8'));
}

function defaultLoadPrsForBranches(repo, branches) {
  const owner = repo.split('/')[0];
  const all = [];
  for (const branch of branches) {
    const endpoint = `repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=100`;
    const raw = execFileSync('gh', ['api', '--paginate', '--slurp', endpoint], { encoding: 'utf8', maxBuffer: MAX_BUFFER });
    const pages = JSON.parse(raw);
    if (Array.isArray(pages)) all.push(...pages.flat());
  }
  return all;
}

export function runCli(argv, deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const cfg = deps.config ?? loadConfig();
  let opts;
  try {
    opts = parseArgs(argv, cfg);
  } catch (err) {
    stderr.write(`${err.message}\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  const loadState = deps.loadState ?? defaultLoadState;
  const loadPrsForBranches = deps.loadPrsForBranches ?? defaultLoadPrsForBranches;
  try {
    const state = loadState(opts.repo);
    const claims = Array.isArray(state?.claims) ? state.claims : [];
    const branches = [...new Set(claims.filter((c) => Array.isArray(c?.paths) && c.paths.length > 0 && typeof c.branch === 'string').map((c) => c.branch))];
    const prs = loadPrsForBranches(opts.repo, branches);
    const report = classifyClaimsForReap(claims, prs, { repo: opts.repo, nowIso: deps.nowIso ?? new Date().toISOString(), staleHours: opts.staleHours });
    if (typeof state?.revision === 'number') report.revision = state.revision;
    stdout.write(opts.format === 'markdown' ? formatMarkdownReport(report) : `${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (err) {
    stderr.write(`circuit-reap-report: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  process.exitCode = runCli(process.argv.slice(2));
}
