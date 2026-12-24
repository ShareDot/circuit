#!/usr/bin/env node
// Informational read-only Circuit PR status viewer (`circuit my-prs`).
// Gates nothing and never mutates GitHub or Circuit state.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import { Store, github } from '../coordination/github.mjs';
import { cell, key } from '../coordination/state.mjs';
import { verdictsIn } from '../lib/verify-pr-history.mjs';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_BUFFER = 8 * 1024 * 1024;

export const USAGE = [
  'Usage: circuit my-prs [options]',
  '  --json              Output structured JSON (default)',
  '  --markdown          Output a Markdown table',
  '  --role <role>       Filter by Circuit role name',
  '  --branch <branch>   Filter by branch (repeatable; defaults to current git branch)',
  '  --all               Show all open PRs and claims',
  '  --repo <owner/repo> Target repository (defaults to circuit.config.json / CIRCUIT_REPO)',
  '  --help              Show this help message',
].join('\n');

export function parseArgs(argv, cfg = loadConfig()) {
  let format = 'json', role = '', all = false, repo = cfg.repo;
  const branches = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--json') { format = 'json'; continue; }
    if (a === '--markdown') { format = 'markdown'; continue; }
    if (a === '--all') { all = true; continue; }
    if (a === '--role') { role = argv[++i] ?? ''; if (!role) throw new Error('--role requires a value'); continue; }
    if (a === '--branch') { const b = argv[++i] ?? ''; if (!b) throw new Error('--branch requires a value'); branches.push(b); continue; }
    if (a === '--repo') { repo = argv[++i] ?? ''; continue; }
    throw new Error(`unknown argument: ${a}`);
  }
  if (!REPO_RE.test(repo)) throw new Error(`invalid --repo: ${repo}`);
  return { help: false, format, role, branches, all, repo };
}

export function classifyVerdict(prNumber, headSha, comments, verifierBotId) {
  const botId = verifierBotId ?? loadConfig().identities.verifierBotId;
  const trusted = (Array.isArray(comments) ? comments : []).filter((c) => botId != null && c?.user?.id === botId);
  const matched = [];
  for (const c of trusted) {
    const body = typeof c?.body === 'string' ? c.body : '';
    for (const v of verdictsIn(prNumber, [body])) matched.push({ ...v, body });
  }
  const last = matched.at(-1);
  if (!last) return { status: 'none', lastVerdict: null, verdictHead: null };
  const fullHead = typeof headSha === 'string' ? headSha.toLowerCase() : '';
  const recorded = /^head:\s*([0-9a-f]{40})\b/im.exec(last.body)?.[1]?.toLowerCase() ?? null;
  const markerSha = new RegExp(`<!--\\s*verifier-loop\\s+${prNumber}-([0-9a-f]{40})\\b`, 'i').exec(last.body)?.[1]?.toLowerCase() ?? null;
  const atHead = Boolean(fullHead)
    && fullHead.startsWith(last.head.toLowerCase())
    && (!recorded || recorded === fullHead)
    && (!markerSha || markerSha === fullHead);
  return {
    status: atHead ? last.verdict.toLowerCase() : 'stale',
    lastVerdict: last.verdict,
    verdictHead: recorded ?? markerSha ?? last.head,
  };
}

function normalizeOpenPr(pr, repo) {
  if (!pr || typeof pr !== 'object' || String(pr.state ?? 'open').toLowerCase() !== 'open') return null;
  const number = Number(pr.number);
  const branch = typeof pr.head?.ref === 'string' ? pr.head.ref : typeof pr.headRefName === 'string' ? pr.headRefName : '';
  const headSha = typeof pr.head?.sha === 'string' ? pr.head.sha.toLowerCase() : typeof pr.headRefOid === 'string' ? pr.headRefOid.toLowerCase() : '';
  if (!Number.isSafeInteger(number) || number <= 0 || !branch) return null;
  if (pr.isCrossRepository === true) return null;
  if ('head' in pr) {
    const fullName = typeof pr.head?.repo?.full_name === 'string' ? pr.head.repo.full_name.toLowerCase() : '';
    if (fullName !== repo.toLowerCase()) return null;
  }
  const labels = (Array.isArray(pr.labels) ? pr.labels : []).map((l) => (typeof l === 'string' ? l : l?.name ?? '').toLowerCase()).filter(Boolean);
  const url = typeof pr.html_url === 'string' ? pr.html_url : typeof pr.url === 'string' ? pr.url : '';
  return { number, branch, headSha, draft: pr.draft === true, labels, url };
}

export function buildMyPrStatus({
  claims = [],
  openPrs = [],
  commentsByPr = {},
  role = '',
  branches = [],
  all = false,
  repo = '',
  verifierBotId,
  mergeLabel = 'merge-queue',
  blockedLabel = 'merge-queue-blocked',
  nowIso = new Date().toISOString(),
}) {
  const branchSet = new Set(branches);
  const validClaims = (Array.isArray(claims) ? claims : []).filter((c) => c && typeof c.branch === 'string' && typeof c.role === 'string' && typeof c.slice === 'string');
  const claimsByBranch = new Map();
  for (const c of validClaims) {
    const list = claimsByBranch.get(c.branch) ?? [];
    list.push(c);
    claimsByBranch.set(c.branch, list);
  }
  const normalizedPrs = (Array.isArray(openPrs) ? openPrs : []).map((p) => normalizeOpenPr(p, repo)).filter(Boolean);
  const matchBranch = (b, cs) => all || (role ? cs.some((c) => c.role === role) : false) || (branchSet.size > 0 && branchSet.has(b));
  const matchedPrs = normalizedPrs.filter((p) => matchBranch(p.branch, claimsByBranch.get(p.branch) ?? []));
  const prBranches = new Set(matchedPrs.map((p) => p.branch));

  const prs = matchedPrs.map((p) => {
    const branchClaims = (claimsByBranch.get(p.branch) ?? [])
      .filter((c) => !role || c.role === role || all || branchSet.has(p.branch))
      .sort((a, b) => key(a).localeCompare(key(b)));
    const claimKeys = branchClaims.map((c) => key(c));
    const verdict = classifyVerdict(p.number, p.headSha, commentsByPr[p.number] ?? [], verifierBotId);
    const queued = p.labels.includes(mergeLabel.toLowerCase());
    const queueBlocked = p.labels.includes(blockedLabel.toLowerCase());
    return {
      pr: p.number, url: p.url, branch: p.branch, headSha: p.headSha, draft: p.draft,
      claim: claimKeys[0] ?? null, claims: claimKeys, claimStatus: branchClaims[0]?.status ?? 'unclaimed',
      verdict: verdict.status, lastVerdict: verdict.lastVerdict, verdictHead: verdict.verdictHead,
      queued, queueBlocked, queueState: queueBlocked ? 'blocked' : queued ? 'queued' : 'unqueued',
    };
  }).sort((a, b) => a.pr - b.pr);

  const claimsWithoutPr = validClaims
    .filter((c) => matchBranch(c.branch, [c]) && !prBranches.has(c.branch))
    .map((c) => ({ claim: key(c), branch: c.branch, issue: c.issue, status: c.status, pathsCount: Array.isArray(c.paths) ? c.paths.length : 0 }))
    .sort((a, b) => a.claim.localeCompare(b.claim));

  return { informational: true, generatedAt: nowIso, repo, prs, claimsWithoutPr };
}

const safeLink = (u) => typeof u === 'string' && /^https:\/\/\S+$/i.test(u) && !/[)<>]/.test(u);

export function formatMarkdown(report) {
  const lines = ['# Circuit PR Status (informational — gates nothing)', '', `Generated: ${report.generatedAt} | Repo: \`${report.repo}\``, ''];
  if (report.prs.length === 0) {
    lines.push('No matching open PRs.');
  } else {
    lines.push('| PR | Branch | Claim | Head | Verdict | Queue |');
    lines.push('|---|---|---|---|---|---|');
    for (const p of report.prs) {
      const prCell = safeLink(p.url) ? `[#${p.pr}](${p.url})` : `#${p.pr}`;
      const claimCell = p.claims.length > 0 ? p.claims.join(', ') : 'unclaimed';
      const vCell = p.verdict === 'stale' ? `stale (${p.lastVerdict} @ ${String(p.verdictHead).slice(0, 7)})` : p.verdict;
      lines.push(`| ${prCell} | ${cell(p.branch)} | ${cell(claimCell)} | ${cell(p.headSha.slice(0, 7))} | ${cell(vCell)} | ${p.queueState} |`);
    }
  }
  if (report.claimsWithoutPr.length > 0) {
    lines.push('', `Claims without an open PR: ${report.claimsWithoutPr.map((c) => `${cell(c.claim)} (${cell(c.branch)})`).join(', ')}`);
  }
  return `${lines.join('\n')}\n`;
}

const ghSlurp = (endpoint) => JSON.parse(execFileSync('gh', ['api', '--paginate', '--slurp', endpoint], { encoding: 'utf8', maxBuffer: MAX_BUFFER })).flat();

export async function runCli(argv, deps = {}) {
  const stdout = deps.stdout ?? process.stdout, stderr = deps.stderr ?? process.stderr;
  const cfg = deps.config ?? loadConfig();
  let opts;
  try { opts = parseArgs(argv, cfg); } catch (err) { stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { stdout.write(`${USAGE}\n`); return 0; }
  let branches = opts.branches;
  if (!opts.all && !opts.role && branches.length === 0) {
    const cur = (deps.currentBranch ?? (() => {
      try { return execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
    }))();
    if (cur) branches = [cur];
  }
  try {
    const state = deps.loadState ? await deps.loadState(opts.repo) : (await new Store(github(opts.repo)).read()).state;
    const openPrs = deps.loadOpenPrs ? await deps.loadOpenPrs(opts.repo) : ghSlurp(`repos/${opts.repo}/pulls?state=open&per_page=100`);
    const loadComments = deps.loadComments ?? ((repo, prNum) => {
      const comments = ghSlurp(`repos/${repo}/issues/${prNum}/comments?per_page=100`);
      const reviews = ghSlurp(`repos/${repo}/pulls/${prNum}/reviews?per_page=100`);
      return [...comments, ...reviews].sort((a, b) =>
        String(a?.created_at || a?.submitted_at || '').localeCompare(String(b?.created_at || b?.submitted_at || '')));
    });
    const verifierBotId = deps.verifierBotId ?? cfg.identities.verifierBotId;
    const preview = buildMyPrStatus({ claims: state?.claims, openPrs, role: opts.role, branches, all: opts.all, repo: opts.repo, verifierBotId });
    const commentsByPr = {};
    for (const p of preview.prs) commentsByPr[p.pr] = await loadComments(opts.repo, p.pr);
    const report = buildMyPrStatus({
      claims: state?.claims,
      openPrs,
      commentsByPr,
      role: opts.role,
      branches,
      all: opts.all,
      repo: opts.repo,
      verifierBotId,
      mergeLabel: cfg.queue.mergeLabel,
      blockedLabel: cfg.queue.blockedLabel,
      nowIso: deps.nowIso ?? new Date().toISOString(),
    });
    stdout.write(opts.format === 'markdown' ? formatMarkdown(report) : `${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (err) {
    stderr.write(`circuit-my-prs: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
