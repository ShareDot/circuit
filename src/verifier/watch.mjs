#!/usr/bin/env node
/**
 * src/verifier/watch.mjs: lightweight local Verifier daemon (Option 2).
 *
 *   circuit watch-verifier --repos owner/repo[,owner/repo2] --provider codex-cli \
 *     [--interval 60] [--once] [--dry-run] [--no-require-ci] [--json]
 *
 * Polls open, non-draft PRs across one or more repositories, skips heads that
 * already carry a `verify` commit status or have pending/failing CI (both
 * Check Runs and Commit Statuses), and runs the isolated Verifier
 * (`src/verifier/review-api.mjs`) automatically using local CLI subscriptions
 * (`codex-cli`, `claude-cli`, `antigravity-cli`) or API keys (`anthropic`,
 * `openai`) — no GitHub Actions self-hosted runner needed.
 *
 * Designed as a single-host local daemon (uses atomic local lockfiles plus
 * GitHub `verify:pending` commit statuses; multi-host distributed consensus is
 * out of scope).
 */

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { findConfigFile, loadConfig } from '../config.mjs';
import { resolveRoleToken } from '../auth/token-provider.mjs';
import { createGitHubClient, verifyPullRequest } from './review-api.mjs';

const VALID_PROVIDERS = ['', 'codex-cli', 'claude-cli', 'antigravity-cli', 'anthropic', 'openai'];
const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'stale']);
const FAILING_STATUS_STATES = new Set(['failure', 'error']);
const MAX_INTERVAL_SECONDS = 86_400;
const DEFAULT_PENDING_STALE_MS = 15 * 60_000;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const USAGE = `Usage: circuit watch-verifier [options]

Options:
  --repos <a/b,c/d>       Comma-separated repositories to watch (defaults to circuit.config.json repo)
  --provider <name>       codex-cli | claude-cli | antigravity-cli | anthropic | openai
  --model <name>          Optional reviewer model override
  --effort <level>        Optional reasoning effort override (e.g. low, medium, high)
  --required-check <name> Required CI check/status name (repeatable; defaults to circuit.config.json queue.requiredChecks)
  --verifier-bot-id <id>  Optional GitHub user/bot ID trusted for 'verify' commit statuses
  --interval <seconds>    Poll interval in seconds (default: 60, range: 15..86400)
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
    requiredChecks: [],
    verifierBotId: null,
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
    else if (flag === '--required-check') {
      const name = next().trim();
      if (name) opts.requiredChecks.push(name);
    } else if (flag === '--verifier-bot-id') {
      const id = Number(next());
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error('--verifier-bot-id must be a positive integer');
      }
      opts.verifierBotId = id;
    } else if (flag === '--interval') {
      const n = Number(next());
      if (!Number.isFinite(n) || n < 15 || n > MAX_INTERVAL_SECONDS) {
        throw new Error(`--interval must be a number between 15 and ${MAX_INTERVAL_SECONDS} seconds`);
      }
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

/** Return a map of commit status context -> newest status entry (GitHub lists statuses newest-first). */
function latestStatusEntriesByContext(statuses) {
  const latest = new Map();
  for (const s of Array.isArray(statuses) ? statuses : []) {
    const ctx = String(s?.context ?? '');
    if (ctx && !latest.has(ctx)) {
      latest.set(ctx, {
        state: String(s?.state ?? '').toLowerCase(),
        updatedAt: s?.updated_at || s?.created_at || null,
      });
    }
  }
  return latest;
}

/** Return the newest `verify` commit status entry, restricted to `verifierBotId` when configured. */
function latestTrustedVerifyStatus(statuses, verifierBotId = null) {
  for (const s of Array.isArray(statuses) ? statuses : []) {
    if (String(s?.context ?? '') !== 'verify') continue;
    if (verifierBotId != null && s?.creator?.id !== verifierBotId) continue;
    return {
      state: String(s?.state ?? '').toLowerCase(),
      updatedAt: s?.updated_at || s?.created_at || null,
    };
  }
  return null;
}

/** Decide whether an open PR head is eligible for automatic verification. */
export function classifyPrForWatch({
  pr,
  statuses = [],
  checkRuns = [],
  requireCi = true,
  requiredChecks = [],
  verifierBotId = null,
  nowMs = Date.now(),
  pendingStaleMs = DEFAULT_PENDING_STALE_MS,
}) {
  if (!pr || pr.draft) return { eligible: false, reason: 'draft' };
  const statusByCtx = latestStatusEntriesByContext(statuses);
  const verifyEntry = latestTrustedVerifyStatus(statuses, verifierBotId);
  const verifyState = verifyEntry?.state;
  if (verifyState === 'pending') {
    const updatedMs = verifyEntry?.updatedAt ? Date.parse(verifyEntry.updatedAt) : NaN;
    const isStale = Number.isFinite(updatedMs) && (nowMs - updatedMs) >= pendingStaleMs;
    if (!isStale) {
      return { eligible: false, reason: 'verify-pending', state: 'pending' };
    }
  }
  // `error` indicates a prior transient verifier failure and remains eligible for retry.
  if (verifyState === 'success' || verifyState === 'failure') {
    return { eligible: false, reason: 'already-verified', state: verifyState };
  }
  if (requireCi) {
    const requiredList = Array.isArray(requiredChecks) ? requiredChecks.map((c) => String(c).trim()).filter(Boolean) : [];
    const requiredLower = new Set(requiredList.map((c) => c.toLowerCase()));
    const ciRuns = (Array.isArray(checkRuns) ? checkRuns : []).filter((r) => {
      const name = String(r?.name ?? '').toLowerCase();
      // Never ignore a check explicitly listed in requiredChecks.
      if (requiredLower.has(name)) return true;
      return name !== 'verifier';
    });
    const ciStatusStates = [...statusByCtx.entries()]
      .filter(([ctx]) => ctx !== 'verify')
      .map(([, entry]) => entry.state);

    if (ciRuns.length === 0 && ciStatusStates.length === 0) {
      return { eligible: false, reason: 'ci-missing' };
    }
    if (ciRuns.some((r) => r?.status !== 'completed') || ciStatusStates.includes('pending')) {
      return { eligible: false, reason: 'ci-pending' };
    }
    if (
      ciRuns.some((r) => FAILING_CONCLUSIONS.has(String(r?.conclusion ?? '').toLowerCase()))
      || ciStatusStates.some((state) => FAILING_STATUS_STATES.has(state))
    ) {
      return { eligible: false, reason: 'ci-failed' };
    }
    if (requiredList.length > 0) {
      const observedNames = new Set([
        ...ciRuns.map((r) => String(r?.name ?? '')),
        ...[...statusByCtx.keys()].filter((ctx) => ctx !== 'verify'),
      ]);
      for (const req of requiredList) {
        if (!observedNames.has(req)) {
          return { eligible: false, reason: 'ci-missing', missingCheck: req };
        }
      }
    }
  }
  return { eligible: true, reason: 'eligible' };
}

/**
 * Acquire an exclusive local lockfile for `(repo, sha)` to prevent overlapping
 * sweeps on this host from duplicating work. Each owner writes a unique token
 * and only unlinks the lockfile if it still holds that token on release.
 */
export function acquireHeadLock(lockDir, repo, sha, staleMs = DEFAULT_PENDING_STALE_MS) {
  mkdirSync(lockDir, { recursive: true });
  const key = createHash('sha256').update(`${repo}:${sha}`).digest('hex').slice(0, 24);
  const lockPath = join(lockDir, `${key}.lock`);
  const ownerToken = randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeFileSync(fd, ownerToken, 'utf8');
      } catch (writeErr) {
        closeSync(fd);
        rmSync(lockPath, { force: true });
        throw writeErr;
      }
      closeSync(fd);
      return () => {
        try {
          if (readFileSync(lockPath, 'utf8') === ownerToken) {
            rmSync(lockPath, { force: true });
          }
        } catch {
          // Lock already removed or replaced.
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const ageMs = Date.now() - statSync(lockPath).mtimeMs;
        if (ageMs >= staleMs) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      return null;
    }
  }
  return null;
}

/** Fetch all pages of GitHub Check Runs for a commit SHA, failing closed if truncated or incomplete. */
export async function listAllCheckRuns(gh, sha, { maxPages = 20 } = {}) {
  const all = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const payload = await gh.request('GET', `/commits/${sha}/check-runs?per_page=100&page=${page}`);
    const batch = Array.isArray(payload?.check_runs) ? payload.check_runs : [];
    all.push(...batch);
    const total = Number(payload?.total_count);
    const hasTotal = Number.isFinite(total);
    if (batch.length < 100) {
      if (hasTotal && all.length < total) {
        throw new Error(`check-runs pagination incomplete: fetched ${all.length} of ${total}`);
      }
      return all;
    }
    if (hasTotal && all.length >= total) return all;
    if (page === maxPages) {
      throw new Error(`check-runs pagination truncated after ${maxPages} pages (${all.length} fetched${hasTotal ? ` of ${total}` : ''})`);
    }
  }
  return all;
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
  requiredChecks = [],
  dryRun = false,
  lockDir = join(tmpdir(), 'circuit-watch-verifier-locks'),
  pendingStaleMs = DEFAULT_PENDING_STALE_MS,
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

    let statuses;
    let checkRuns = [];
    try {
      if (requireCi) {
        [statuses, checkRuns] = await Promise.all([
          gh.paginate(`/commits/${head}/statuses`),
          listAllCheckRuns(gh, head),
        ]);
      } else {
        // When CI gating is disabled, do not depend on the Check Runs API.
        statuses = await gh.paginate(`/commits/${head}/statuses`);
      }
    } catch (err) {
      // Fail closed when verification history or CI state cannot be determined.
      results.push({ repo, pr: pr.number, head, action: 'error', error: `eligibility lookup failed: ${err.message}` });
      continue;
    }

    const decision = classifyPrForWatch({
      pr,
      statuses,
      checkRuns,
      requireCi,
      requiredChecks,
      verifierBotId,
      pendingStaleMs,
    });
    if (!decision.eligible) {
      results.push({ repo, pr: pr.number, head, action: 'skipped', reason: decision.reason });
      continue;
    }
    if (dryRun) {
      results.push({ repo, pr: pr.number, head, action: 'would-verify', reason: 'eligible' });
      continue;
    }

    // Atomic local mutual exclusion prevents overlapping sweeps from double-claiming the same SHA.
    const releaseLock = acquireHeadLock(lockDir, repo, head, pendingStaleMs);
    if (!releaseLock) {
      results.push({ repo, pr: pr.number, head, action: 'skipped', reason: 'verify-pending' });
      continue;
    }

    let claimedPending = false;
    try {
      // Re-verify PR state, draft flag, head SHA, verify status, AND CI state right before claiming.
      const [currentPr, latestStatuses, latestCheckRuns] = await Promise.all([
        gh.request('GET', `/pulls/${pr.number}`),
        gh.paginate(`/commits/${head}/statuses`),
        requireCi ? listAllCheckRuns(gh, head) : Promise.resolve([]),
      ]);
      if (currentPr?.state && String(currentPr.state).toLowerCase() !== 'open') {
        results.push({ repo, pr: pr.number, head, action: 'skipped', reason: 'closed' });
        continue;
      }
      const currentHead = currentPr?.head?.sha ?? '';
      if (currentHead && currentHead !== head) {
        results.push({ repo, pr: pr.number, head: currentHead, action: 'skipped', reason: 'head-changed' });
        continue;
      }
      const recheck = classifyPrForWatch({
        pr: currentPr || pr,
        statuses: latestStatuses,
        checkRuns: latestCheckRuns,
        requireCi,
        requiredChecks,
        verifierBotId,
        pendingStaleMs,
      });
      if (!recheck.eligible) {
        results.push({ repo, pr: pr.number, head, action: 'skipped', reason: recheck.reason });
        continue;
      }

      // Claim the head with a pending `verify` status so other hosts also see it in progress.
      await gh.request('POST', `/statuses/${head}`, {
        state: 'pending',
        context: 'verify',
        description: 'Circuit Verifier review in progress',
      });
      claimedPending = true;

      const verifierEnv = {
        ...env,
        ...(provider ? { CIRCUIT_VERIFIER_PROVIDER: provider } : {}),
        ...(model ? { CIRCUIT_VERIFIER_MODEL: model } : {}),
        ...(effort ? { CIRCUIT_VERIFIER_EFFORT: effort } : {}),
      };
      const out = await verifyFn({
        repo,
        prNumber: pr.number,
        expectedHead: head,
        token,
        verifierBotId,
        env: verifierEnv,
        fetchImpl,
        ...(execImpl ? { execImpl } : {}),
      });
      const verifiedHead = out?.headSha || head;
      if (verifiedHead !== head) {
        results.push({ repo, pr: pr.number, head: verifiedHead, action: 'skipped', reason: 'head-changed' });
        continue;
      }
      const reviewerProvider = out?.provider ?? out?.modelInfo?.provider ?? (provider || 'auto');
      const reviewerModel = out?.model ?? out?.modelInfo?.model ?? 'default';
      results.push({
        repo,
        pr: pr.number,
        head: verifiedHead,
        action: 'verified',
        verdict: out.result.verdict,
        round: out.round,
        reviewer: `${reviewerProvider}/${reviewerModel}`,
      });
    } catch (err) {
      if (claimedPending) {
        // Release the `pending` claim by marking `error` so subsequent sweeps can retry cleanly.
        await gh.request('POST', `/statuses/${head}`, {
          state: 'error',
          context: 'verify',
          description: `Circuit Verifier error (retryable): ${err.message}`.slice(0, 140),
        }).catch(() => {});
      }
      results.push({ repo, pr: pr.number, head, action: 'error', error: err.message });
    } finally {
      releaseLock();
    }
  }
  return results;
}

function formatSweepSummary(results, { dryRun = false } = {}) {
  if (!results.length) return `circuit watch-verifier (${dryRun ? 'dry-run' : 'live'}): no open PRs found.`;
  return results
    .map((r) => {
      const target = r.pr != null ? `${r.repo}#${r.pr}` : r.repo;
      const sha7 = r.head ? ` (${String(r.head).slice(0, 7)})` : '';
      if (r.action === 'verified') return `[verified] ${target}${sha7}: ${r.verdict} (round ${r.round}, ${r.reviewer})`;
      if (r.action === 'would-verify') return `[would-verify] ${target}${sha7}`;
      if (r.action === 'error') return `[error] ${target}${sha7}: ${r.error}`;
      return `[skipped:${r.reason}] ${target}${sha7}`;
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

  // Load circuit.config.json when present (or explicitly configured) and let
  // malformed/unreadable config files fail visibly rather than silently dropping
  // queue.requiredChecks or verifierBotId.
  const explicitConfigPath = env.CIRCUIT_CONFIG ? resolve(env.CIRCUIT_CONFIG) : null;
  const discoveredConfigPath = explicitConfigPath || findConfigFile(cwd);
  const cfg = discoveredConfigPath
    ? loadConfig({ cwd, configPath: discoveredConfigPath, env })
    : null;

  const envVerifierBotIdRaw = env.CIRCUIT_VERIFIER_BOT_ID ? Number(env.CIRCUIT_VERIFIER_BOT_ID) : null;
  const envVerifierBotId = Number.isSafeInteger(envVerifierBotIdRaw) && envVerifierBotIdRaw > 0
    ? envVerifierBotIdRaw
    : null;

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
      const verifierBotId = opts.verifierBotId
        ?? envVerifierBotId
        ?? (cfg?.repo === repo ? cfg.identities.verifierBotId : null);
      const requiredChecks = opts.requiredChecks.length
        ? opts.requiredChecks
        : (cfg?.repo === repo ? (cfg.queue?.requiredChecks ?? []) : []);
      try {
        const repoResults = await sweepRepo({
          repo,
          token,
          verifierBotId,
          provider: opts.provider || env.CIRCUIT_VERIFIER_PROVIDER || '',
          model: opts.model || env.CIRCUIT_VERIFIER_MODEL || '',
          effort: opts.effort || env.CIRCUIT_VERIFIER_EFFORT || '',
          requireCi: opts.requireCi,
          requiredChecks,
          dryRun: opts.dryRun,
          env,
          fetchImpl,
          execImpl,
          verifyFn,
        });
        all.push(...repoResults);
      } catch (err) {
        all.push({ repo, pr: null, head: '', action: 'error', error: err.message });
      }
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
  let sleepTimer = null;
  let wakeSleep = null;
  const stop = () => {
    stopped = true;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (wakeSleep) {
      wakeSleep();
      wakeSleep = null;
    }
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  while (!stopped) {
    try {
      await runOneSweep();
    } catch (err) {
      console.error(`circuit watch-verifier sweep error: ${err.message}`);
    }
    if (stopped) break;
    await new Promise((resolve) => {
      wakeSleep = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = null;
        wakeSleep = null;
        resolve();
      }, opts.intervalSeconds * 1000);
    });
  }
  return { exitCode: 0, results: [] };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  runWatchVerifier().then(
    (res) => { if (res.exitCode) process.exitCode = res.exitCode; },
    (err) => { console.error(`circuit-watch-verifier: ${err.message}`); process.exitCode = 1; },
  );
}
