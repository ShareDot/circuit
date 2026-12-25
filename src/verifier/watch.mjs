#!/usr/bin/env node
/**
 * src/verifier/watch.mjs: lightweight local Verifier daemon (Option 2).
 *
 *   circuit watch-verifier --repos owner/repo[,owner/repo2] --provider codex-cli \
 *     [--interval 60] [--once] [--dry-run] [--no-require-ci] [--json]
 *
 * Polls open, non-draft PRs across one or more repositories, skips heads that
 * already carry a `verify` commit status or have pending/failing CI, and runs
 * the isolated Verifier (`src/verifier/review-api.mjs`) automatically using
 * local CLI subscriptions (`codex-cli`, `claude-cli`, `antigravity-cli`) or
 * API keys (`anthropic`, `openai`) — no GitHub Actions self-hosted runner needed.
 */

import { realpathSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import { resolveRoleToken } from '../auth/token-provider.mjs';
import { createGitHubClient, verifyPullRequest } from './review-api.mjs';

const VALID_PROVIDERS = ['', 'codex-cli', 'claude-cli', 'antigravity-cli', 'anthropic', 'openai'];
const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required']);
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const USAGE = `Usage: circuit watch-verifier [options]

Options:
  --repos <a/b,c/d>       Comma-separated repositories to watch (defaults to circuit.config.json repo)
  --provider <name>       codex-cli | claude-cli | antigravity-cli | anthropic | openai
  --model <name>          Optional reviewer model override
  --effort <level>        Optional reasoning effort override (e.g. low, medium, high)
  --interval <seconds>    Poll interval in seconds (default: 60, minimum: 15)
  --once                  Run a single sweep and exit (ideal for cron, launchd, or testing)
  --no-require-ci         Verify PRs even while CI checks are pending or failing
  --dry-run               Report eligible PRs without invoking the Verifier model
  --json                  Output machine-readable JSON per sweep
  --help, -h              Show this help message`;

export function parseArgs(argv) {
  const opts = {
    repos: [],
    provider: '',
    model: '',
    effort: '',
    intervalSeconds: 60,
    once: false,
    requireCi: true,
    dryRun: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${flag} requires a value`);
      return argv[(i += 1)];
    };
    if (flag === '--help' || flag === '-h') opts.help = true;
    else if (flag === '--repos' || flag === '--repo') {
      const list = next().split(',').map((s) => s.trim()).filter(Boolean);
      opts.repos.push(...list);
    } else if (flag === '--provider') opts.provider = next().toLowerCase();
    else if (flag === '--model') opts.model = next();
    else if (flag === '--effort') opts.effort = next();
    else if (flag === '--interval') {
      const n = Number(next());
      if (!Number.isFinite(n) || n < 15) throw new Error('--interval must be a number >= 15 seconds');
      opts.intervalSeconds = Math.floor(n);
    } else if (flag === '--once') opts.once = true;
    else if (flag === '--no-require-ci') opts.requireCi = false;
    else if (flag === '--require-ci') opts.requireCi = true;
    else if (flag === '--dry-run') opts.dryRun = true;
    else if (flag === '--json') opts.json = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  if (!VALID_PROVIDERS.includes(opts.provider)) {
    throw new Error(`--provider must be one of: ${VALID_PROVIDERS.filter(Boolean).join(', ')}`);
  }
  for (const repo of opts.repos) {
    if (!REPO_RE.test(repo)) throw new Error(`invalid repository slug: ${repo}`);
  }
  return opts;
}

/** Decide whether an open PR head is eligible for automatic verification. */
export function classifyPrForWatch({ pr, statuses = [], checkRuns = [], requireCi = true }) {
  if (!pr || pr.draft) return { eligible: false, reason: 'draft' };
  const verifyStatus = (Array.isArray(statuses) ? statuses : []).find((s) => s?.context === 'verify');
  if (verifyStatus && (verifyStatus.state === 'success' || verifyStatus.state === 'failure')) {
    return { eligible: false, reason: 'already-verified', state: verifyStatus.state };
  }
  if (requireCi) {
    const ciRuns = (Array.isArray(checkRuns) ? checkRuns : []).filter((r) => {
      const name = String(r?.name ?? '').toLowerCase();
      return name !== 'verifier';
    });
    if (ciRuns.some((r) => r?.status !== 'completed')) {
      return { eligible: false, reason: 'ci-pending' };
    }
    if (ciRuns.some((r) => FAILING_CONCLUSIONS.has(String(r?.conclusion ?? '').toLowerCase()))) {
      return { eligible: false, reason: 'ci-failed' };
    }
  }
  return { eligible: true, reason: 'eligible' };
}

/** Run one verification sweep over all open PRs in a single repository. */
export async function sweepRepo({
  repo,
  token,
  verifierBotId = null,
  provider = '',
  model = '',
  effort = '',
  requireCi = true,
  dryRun = false,
  env = process.env,
  fetchImpl = fetch,
  execImpl,
  verifyFn = verifyPullRequest,
}) {
  const gh = createGitHubClient({ token, repo, fetchImpl });
  const prs = await gh.paginate('/pulls?state=open');
  const results = [];

  for (const pr of prs) {
    const head = pr?.head?.sha ?? '';
    if (pr?.draft) {
      results.push({ repo, pr: pr.number, head, action: 'skipped', reason: 'draft' });
      continue;
    }
    const [statuses, checkRunsPayload] = await Promise.all([
      gh.paginate(`/commits/${head}/statuses`).catch(() => []),
      gh.request('GET', `/commits/${head}/check-runs?per_page=100`).catch(() => ({ check_runs: [] })),
    ]);
    const decision = classifyPrForWatch({
      pr,
      statuses,
      checkRuns: checkRunsPayload?.check_runs ?? [],
      requireCi,
    });
    if (!decision.eligible) {
      results.push({ repo, pr: pr.number, head, action: 'skipped', reason: decision.reason });
      continue;
    }
    if (dryRun) {
      results.push({ repo, pr: pr.number, head, action: 'would-verify', reason: 'eligible' });
      continue;
    }
    try {
      const verifierEnv = {
        ...env,
        ...(provider ? { CIRCUIT_VERIFIER_PROVIDER: provider } : {}),
        ...(model ? { CIRCUIT_VERIFIER_MODEL: model } : {}),
        ...(effort ? { CIRCUIT_VERIFIER_EFFORT: effort } : {}),
      };
      const out = await verifyFn({
        repo,
        prNumber: pr.number,
        token,
        verifierBotId,
        env: verifierEnv,
        fetchImpl,
        ...(execImpl ? { execImpl } : {}),
      });
      results.push({
        repo,
        pr: pr.number,
        head,
        action: 'verified',
        verdict: out.result.verdict,
        round: out.round,
        reviewer: `${out.modelInfo.provider}/${out.modelInfo.model}`,
      });
    } catch (err) {
      results.push({ repo, pr: pr.number, head, action: 'error', error: err.message });
    }
  }
  return results;
}

function formatSweepSummary(results, { dryRun = false } = {}) {
  if (!results.length) return `circuit watch-verifier (${dryRun ? 'dry-run' : 'live'}): no open PRs found.`;
  return results
    .map((r) => {
      const sha7 = String(r.head || '').slice(0, 7);
      if (r.action === 'verified') return `[verified] ${r.repo}#${r.pr} (${sha7}): ${r.verdict} (round ${r.round}, ${r.reviewer})`;
      if (r.action === 'would-verify') return `[would-verify] ${r.repo}#${r.pr} (${sha7})`;
      if (r.action === 'error') return `[error] ${r.repo}#${r.pr} (${sha7}): ${r.error}`;
      return `[skipped:${r.reason}] ${r.repo}#${r.pr} (${sha7})`;
    })
    .join('\n');
}

export async function runWatchVerifier(
  argv = process.argv.slice(2),
  {
    cwd = process.cwd(),
    env = process.env,
    output = console.log,
    fetchImpl = fetch,
    execImpl,
    verifyFn = verifyPullRequest,
    resolveToken = resolveRoleToken,
  } = {},
) {
  const opts = parseArgs(argv);
  if (opts.help) {
    output(USAGE);
    return { exitCode: 0, help: true };
  }

  let cfg = null;
  try { cfg = loadConfig({ cwd, env }); } catch { /* optional when --repos is supplied */ }

  const envRepos = String(env.CIRCUIT_REPOS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const repos = opts.repos.length
    ? [...new Set(opts.repos)]
    : (envRepos.length ? [...new Set(envRepos)] : (cfg?.repo ? [cfg.repo] : []));
  if (!repos.length) {
    throw new Error('Specify at least one repo via --repos owner/repo, CIRCUIT_REPOS, or circuit.config.json');
  }

  const runOneSweep = async () => {
    const resolved = env.CIRCUIT_VERIFIER_TOKEN || await resolveToken({ role: 'verifier', env, fetchImpl });
    const token = typeof resolved === 'string' ? resolved : resolved?.token;
    if (!token) throw new Error('Failed to resolve verifier GitHub token');
    const all = [];
    for (const repo of repos) {
      const verifierBotId = cfg?.repo === repo ? cfg.identities.verifierBotId : null;
      const repoResults = await sweepRepo({
        repo,
        token,
        verifierBotId,
        provider: opts.provider || env.CIRCUIT_VERIFIER_PROVIDER || '',
        model: opts.model || env.CIRCUIT_VERIFIER_MODEL || '',
        effort: opts.effort || env.CIRCUIT_VERIFIER_EFFORT || '',
        requireCi: opts.requireCi,
        dryRun: opts.dryRun,
        env,
        fetchImpl,
        execImpl,
        verifyFn,
      });
      all.push(...repoResults);
    }
    output(opts.json ? JSON.stringify({ at: new Date().toISOString(), results: all }, null, 2) : formatSweepSummary(all, { dryRun: opts.dryRun }));
    return all;
  };

  if (opts.once) {
    const results = await runOneSweep();
    const hasErrors = results.some((r) => r.action === 'error');
    return { exitCode: hasErrors ? 1 : 0, results };
  }

  let stopped = false;
  const stop = () => { stopped = true; };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  while (!stopped) {
    try {
      await runOneSweep();
    } catch (err) {
      console.error(`circuit watch-verifier sweep error: ${err.message}`);
    }
    if (stopped) break;
    await new Promise((resolve) => setTimeout(resolve, opts.intervalSeconds * 1000));
  }
  return { exitCode: 0, results: [] };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  runWatchVerifier().then(
    (res) => { if (res.exitCode) process.exitCode = res.exitCode; },
    (err) => { console.error(`circuit-watch-verifier: ${err.message}`); process.exitCode = 1; },
  );
}
