#!/usr/bin/env node
/**
 * src/verifier/watch.mjs: lightweight local Verifier daemon (Option 2).
 *
 *   circuit watch-verifier --repos owner/repo[,owner/repo2] --provider codex-cli \
 *     [--verifier-bot-id <id>] [--interval 60] [--once] [--dry-run] [--no-require-ci] [--json]
 *
 * Polls open, non-draft PRs across one or more repositories, skips heads that
 * already carry a trusted `verify` commit status or have pending/failing CI
 * (both Check Runs and Commit Statuses), and runs the isolated Verifier
 * (`src/verifier/review-api.mjs`) automatically using local CLI subscriptions
 * (`codex-cli`, `claude-cli`, `antigravity-cli`) or API keys (`anthropic`,
 * `openai`) — no GitHub Actions self-hosted runner needed.
 *
 * Designed as a single-host local daemon (uses atomic local lockfiles with
 * owning-PID liveness checks plus GitHub `verify:pending` commit statuses;
 * multi-host distributed consensus is out of scope).
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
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
  --verifier-bot-id <id>  GitHub user/bot ID trusted for 'verify' commit statuses (or CIRCUIT_VERIFIER_BOT_ID / circuit.config.json)
  --verifier-slug <slug>  GitHub App slug for the Verifier check run (defaults to circuit.config.json identities.verifierSlug)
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
    verifierSlug: '',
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
      if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('-')) {
        throw new Error(`${flag} requires a value`);
      }
      return argv[(i += 1)];
    };
    if (flag === '--help' || flag === '-h') opts.help = true;
    else if (flag === '--repos' || flag === '--repo') {
      const list = next().split(',').map((s) => s.trim()).filter(Boolean);
      if (!list.length) throw new Error(`${flag} requires at least one repository`);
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
    } else if (flag === '--verifier-slug') {
      opts.verifierSlug = next().trim();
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

/** Deduplicate repository slugs case-insensitively while preserving the first spelling. */
function dedupeReposCaseInsensitive(list) {
  const seen = new Set();
  const out = [];
  for (const repo of list) {
    const key = repo.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(repo);
    }
  }
  return out;
}

/** Return the newest `verify` commit status created by the trusted `verifierBotId`. */
export function latestTrustedVerifyStatus(statuses, verifierBotId = null) {
  if (!Number.isSafeInteger(verifierBotId) || verifierBotId <= 0) return null;
  for (const s of Array.isArray(statuses) ? statuses : []) {
    if (String(s?.context ?? '') !== 'verify') continue;
    if (s?.creator?.id !== verifierBotId) continue;
    return {
      state: String(s?.state ?? '').toLowerCase(),
      updatedAt: s?.updated_at || s?.created_at || null,
    };
  }
  return null;
}

/**
 * Return a map of CI commit status context -> newest status entry (GitHub lists
 * statuses newest-first). Excludes the trusted verifier's own `verify` status so
 * a separate CI publisher's `verify` status can still satisfy `--required-check verify`.
 */
function latestCiStatusEntriesByContext(statuses, verifierBotId = null) {
  const latest = new Map();
  for (const s of Array.isArray(statuses) ? statuses : []) {
    const ctx = String(s?.context ?? '');
    if (!ctx) continue;
    if (ctx === 'verify' && Number.isSafeInteger(verifierBotId) && verifierBotId > 0 && s?.creator?.id === verifierBotId) {
      continue;
    }
    if (!latest.has(ctx)) {
      latest.set(ctx, {
        state: String(s?.state ?? '').toLowerCase(),
        updatedAt: s?.updated_at || s?.created_at || null,
      });
    }
  }
  return latest;
}

/** Decide whether an open PR head is eligible for automatic verification. */
export function classifyPrForWatch({
  pr,
  statuses = [],
  checkRuns = [],
  requireCi = true,
  requiredChecks = [],
  verifierBotId = null,
  verifierSlug = 'circuit-verifier',
  nowMs = Date.now(),
  pendingStaleMs = DEFAULT_PENDING_STALE_MS,
}) {
  if (!pr || pr.draft) return { eligible: false, reason: 'draft' };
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
    const slugLower = String(verifierSlug || '').trim().toLowerCase();
    const ciRuns = (Array.isArray(checkRuns) ? checkRuns : []).filter((r) => {
      const name = String(r?.name ?? '').toLowerCase();
      // Never ignore a check explicitly listed in requiredChecks.
      if (requiredLower.has(name)) return true;
      // Only ignore the Verifier's own check run (matched by app slug), never an unrelated CI job named `verifier`.
      if (name === 'verifier' && slugLower && String(r?.app?.slug ?? '').toLowerCase() === slugLower) {
        return false;
      }
      return true;
    });
    const ciStatusByCtx = latestCiStatusEntriesByContext(statuses, verifierBotId);
    const ciStatusEntries = [...ciStatusByCtx.entries()];
    const ciStatusStates = ciStatusEntries.map(([, entry]) => entry.state);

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
        ...ciStatusEntries.map(([ctx]) => ctx),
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

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** Redact common API keys and bearer tokens before emitting errors to logs or JSON output. */
export function sanitizeErrorMessage(message) {
  return String(message ?? '')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[psou]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
}

function createLockHandle(lockPath, ownerRecord) {
  const fd = openSync(lockPath, 'wx');
  try {
    writeFileSync(fd, ownerRecord, 'utf8');
  } catch (writeErr) {
    closeSync(fd);
    rmSync(lockPath, { force: true });
    throw writeErr;
  }
  closeSync(fd);
  const touch = () => {
    try {
      if (readFileSync(lockPath, 'utf8') === ownerRecord) {
        const now = new Date();
        utimesSync(lockPath, now, now);
      }
    } catch {
      // Ignore best-effort heartbeat errors.
    }
  };
  const release = () => {
    try {
      if (readFileSync(lockPath, 'utf8') === ownerRecord) {
        rmSync(lockPath, { force: true });
      }
    } catch {
      // Lock already removed or replaced.
    }
  };
  return { release, touch, lockPath };
}

/**
 * Acquire an exclusive local lockfile for `(repo, sha)` to prevent overlapping
 * sweeps on this host from duplicating work. Each lockfile records `<pid>:<token>`
 * and a live owner's lock is never evicted. Dead-PID stale reclamation is serialized
 * behind an exclusive `.gc` mutex so concurrent reclaimers cannot delete a new owner's lock.
 */
export function acquireHeadLock(
  lockDir,
  repo,
  sha,
  staleMs = DEFAULT_PENDING_STALE_MS,
  { pid = process.pid, isAlive = isProcessAlive } = {},
) {
  mkdirSync(lockDir, { recursive: true });
  const key = createHash('sha256').update(`${String(repo).toLowerCase()}:${sha}`).digest('hex').slice(0, 24);
  const lockPath = join(lockDir, `${key}.lock`);
  const gcLockPath = `${lockPath}.gc`;
  const ownerRecord = `${pid}:${randomUUID()}`;

  try {
    return createLockHandle(lockPath, ownerRecord);
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  // Serialize dead-PID stale reclamation behind an exclusive `.gc` mutex.
  let gcFd = null;
  try {
    gcFd = openSync(gcLockPath, 'wx');
    writeFileSync(gcFd, `${pid}:${randomUUID()}`, 'utf8');
    closeSync(gcFd);
    gcFd = null;
  } catch (err) {
    if (gcFd !== null) {
      try { closeSync(gcFd); } catch { /* ignore */ }
    }
    if (err?.code === 'EEXIST') return null;
    throw err;
  }

  try {
    let existingContent = '';
    try {
      existingContent = readFileSync(lockPath, 'utf8').trim();
    } catch (readErr) {
      if (readErr?.code === 'ENOENT') {
        return createLockHandle(lockPath, ownerRecord);
      }
      throw readErr;
    }
    const existingPid = Number(existingContent.split(':')[0]);
    if (isAlive(existingPid)) return null;
    const ageMs = Date.now() - statSync(lockPath).mtimeMs;
    if (ageMs < staleMs) return null;
    rmSync(lockPath, { force: true });
    return createLockHandle(lockPath, ownerRecord);
  } catch (err) {
    if (err?.code === 'EEXIST') return null;
    throw err;
  } finally {
    rmSync(gcLockPath, { force: true });
  }
}

/** Fetch all pages of GitHub Check Runs for a commit SHA, failing closed on malformed, duplicate, or truncated responses. */
export async function listAllCheckRuns(gh, sha, { maxPages = 20 } = {}) {
  const all = [];
  const seenIds = new Set();
  let sawDuplicate = false;
  for (let page = 1; page <= maxPages; page += 1) {
    const payload = await gh.request('GET', `/commits/${sha}/check-runs?per_page=100&page=${page}`);
    if (!payload || !Array.isArray(payload.check_runs)) {
      throw new Error('check-runs response missing check_runs array');
    }
    const batch = payload.check_runs;
    for (const run of batch) {
      if (run?.id != null) {
        if (seenIds.has(run.id)) {
          sawDuplicate = true;
          continue;
        }
        seenIds.add(run.id);
      }
      all.push(run);
    }
    const total = Number(payload.total_count);
    const hasTotal = Number.isFinite(total);
    if (batch.length < 100) {
      if (hasTotal && all.length < total) {
        throw new Error(`check-runs pagination incomplete: fetched ${all.length} unique of ${total}${sawDuplicate ? ' (duplicate rows shifted across pages)' : ''}`);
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

/**
 * Verify that a terminal `verify` commit status actually belongs to THIS PR and
 * that the PR's base branch has not been retargeted since that review.
 */
async function terminalVerdictAppliesToPr(gh, prNumber, head, verifierBotId) {
  const [reviews, events] = await Promise.all([
    gh.paginate(`/pulls/${prNumber}/reviews`),
    gh.paginate(`/issues/${prNumber}/events`),
  ]);
  const matchingReviews = (Array.isArray(reviews) ? reviews : [])
    .filter((r) => r?.commit_id === head && r?.user?.id === verifierBotId && (r?.state === 'APPROVED' || r?.state === 'CHANGES_REQUESTED'));
  if (!matchingReviews.length) return false;
  const latestReviewMs = Math.max(
    ...matchingReviews.map((r) => Date.parse(r?.submitted_at || r?.created_at || '') || 0),
  );
  const retargetedAfterReview = (Array.isArray(events) ? events : []).some((e) => {
    if (e?.event !== 'base_ref_changed') return false;
    const eventMs = Date.parse(e?.created_at || '') || 0;
    return eventMs > latestReviewMs;
  });
  return !retargetedAfterReview;
}

/** Run one verification sweep over all open PRs in a single repository. */
export async function sweepRepo({
  repo,
  token,
  verifierBotId = null,
  verifierSlug = 'circuit-verifier',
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
  if (!dryRun && (!Number.isSafeInteger(verifierBotId) || verifierBotId <= 0)) {
    throw new Error('verifierBotId is required in live mode (set --verifier-bot-id, CIRCUIT_VERIFIER_BOT_ID, or circuit.config.json identities.verifierBotId)');
  }
  const gh = createGitHubClient({ token, repo, fetchImpl });
  const prs = await gh.paginate('/pulls?state=open');
  const results = [];

  // Detect open non-draft PRs sharing the same head SHA across different base branches,
  // since GitHub Commit Statuses (`verify`) are commit-scoped and cannot represent two
  // distinct diffs on the same SHA without clobbering each other.
  const basesByHead = new Map();
  for (const pr of prs) {
    if (pr?.draft || !pr?.head?.sha) continue;
    const sha = pr.head.sha;
    const base = String(pr?.base?.ref ?? '');
    if (!basesByHead.has(sha)) basesByHead.set(sha, new Set());
    basesByHead.get(sha).add(base);
  }

  for (const pr of prs) {
    const head = pr?.head?.sha ?? '';
    if (pr?.draft) {
      results.push({ repo, pr: pr.number, head, action: 'skipped', reason: 'draft' });
      continue;
    }

    if (head && (basesByHead.get(head)?.size ?? 0) > 1) {
      results.push({
        repo,
        pr: pr.number,
        head,
        action: 'error',
        error: 'ambiguous head SHA open against multiple base branches',
      });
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
      results.push({ repo, pr: pr.number, head, action: 'error', error: sanitizeErrorMessage(`eligibility lookup failed: ${err.message}`) });
      continue;
    }

    let decision = classifyPrForWatch({
      pr,
      statuses,
      checkRuns,
      requireCi,
      requiredChecks,
      verifierBotId,
      verifierSlug,
      pendingStaleMs,
    });
    if (!decision.eligible && decision.reason === 'already-verified') {
      try {
        const applies = await terminalVerdictAppliesToPr(gh, pr.number, head, verifierBotId);
        if (!applies) {
          // Terminal status belonged to a different PR or a previous base branch — re-evaluate CI without the stale verify status.
          const statusesWithoutTerminalVerify = statuses.filter(
            (s) => !(String(s?.context ?? '') === 'verify' && s?.creator?.id === verifierBotId),
          );
          decision = classifyPrForWatch({
            pr,
            statuses: statusesWithoutTerminalVerify,
            checkRuns,
            requireCi,
            requiredChecks,
            verifierBotId,
            verifierSlug,
            pendingStaleMs,
          });
        }
      } catch (err) {
        results.push({ repo, pr: pr.number, head, action: 'error', error: sanitizeErrorMessage(`verdict provenance lookup failed: ${err.message}`) });
        continue;
      }
    }
    if (!decision.eligible) {
      results.push({ repo, pr: pr.number, head, action: 'skipped', reason: decision.reason });
      continue;
    }
    if (dryRun) {
      results.push({ repo, pr: pr.number, head, action: 'would-verify', reason: 'eligible' });
      continue;
    }

    let lock;
    try {
      // Atomic local mutual exclusion prevents overlapping sweeps from double-claiming the same SHA.
      lock = acquireHeadLock(lockDir, repo, head, pendingStaleMs);
    } catch (err) {
      results.push({ repo, pr: pr.number, head, action: 'error', error: sanitizeErrorMessage(`lock acquisition failed: ${err.message}`) });
      continue;
    }
    if (!lock) {
      results.push({ repo, pr: pr.number, head, action: 'skipped', reason: 'verify-pending' });
      continue;
    }

    let claimedPending = false;
    const leaseMs = Math.max(5_000, Math.floor(pendingStaleMs / 3));
    let leaseTimer = null;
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
      let recheck = classifyPrForWatch({
        pr: currentPr || pr,
        statuses: latestStatuses,
        checkRuns: latestCheckRuns,
        requireCi,
        requiredChecks,
        verifierBotId,
        verifierSlug,
        pendingStaleMs,
      });
      if (!recheck.eligible && recheck.reason === 'already-verified') {
        const applies = await terminalVerdictAppliesToPr(gh, pr.number, head, verifierBotId);
        if (!applies) {
          const filtered = latestStatuses.filter(
            (s) => !(String(s?.context ?? '') === 'verify' && s?.creator?.id === verifierBotId),
          );
          recheck = classifyPrForWatch({
            pr: currentPr || pr,
            statuses: filtered,
            checkRuns: latestCheckRuns,
            requireCi,
            requiredChecks,
            verifierBotId,
            verifierSlug,
            pendingStaleMs,
          });
        }
      }
      if (!recheck.eligible) {
        results.push({ repo, pr: pr.number, head, action: 'skipped', reason: recheck.reason });
        continue;
      }

      // Claim the head with a pending `verify` status so other watchers see it in progress.
      await gh.request('POST', `/statuses/${head}`, {
        state: 'pending',
        context: 'verify',
        description: 'Circuit Verifier review in progress',
      });
      claimedPending = true;

      // Keep local lockfile mtime fresh while long reviews run (avoid racing GitHub statuses with verifyFn).
      leaseTimer = setInterval(() => {
        lock.touch();
      }, leaseMs);
      if (typeof leaseTimer.unref === 'function') leaseTimer.unref();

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
        // Only release the `pending` claim if no terminal verdict (`success`/`failure`) was already published.
        let shouldPostError = true;
        try {
          const postErrStatuses = await gh.paginate(`/commits/${head}/statuses`);
          const currentVerify = latestTrustedVerifyStatus(postErrStatuses, verifierBotId);
          if (currentVerify && (currentVerify.state === 'success' || currentVerify.state === 'failure')) {
            shouldPostError = false;
          }
        } catch {
          shouldPostError = false;
        }
        if (shouldPostError) {
          // Never publish raw `err.message` to public GitHub commit statuses.
          await gh.request('POST', `/statuses/${head}`, {
            state: 'error',
            context: 'verify',
            description: 'Circuit Verifier error (retryable); see local watcher logs',
          }).catch(() => {});
        }
      }
      results.push({ repo, pr: pr.number, head, action: 'error', error: sanitizeErrorMessage(err.message) });
    } finally {
      if (leaseTimer) clearInterval(leaseTimer);
      lock.release();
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

  let envVerifierBotId = null;
  if (env.CIRCUIT_VERIFIER_BOT_ID != null && String(env.CIRCUIT_VERIFIER_BOT_ID).trim() !== '') {
    const parsed = Number(String(env.CIRCUIT_VERIFIER_BOT_ID).trim());
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error(`Invalid CIRCUIT_VERIFIER_BOT_ID: ${env.CIRCUIT_VERIFIER_BOT_ID} (must be a positive integer)`);
    }
    envVerifierBotId = parsed;
  }

  const envRepos = String(env.CIRCUIT_REPOS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const repos = dedupeReposCaseInsensitive(
    opts.repos.length
      ? opts.repos
      : (envRepos.length ? envRepos : (cfg?.repo ? [cfg.repo] : [])),
  );
  if (!repos.length) {
    throw new Error('Specify at least one repo via --repos owner/repo, CIRCUIT_REPOS, or circuit.config.json');
  }

  if (!opts.once && env.CIRCUIT_VERIFIER_TOKEN) {
    throw new Error('CIRCUIT_VERIFIER_TOKEN cannot be used in continuous daemon mode; configure GitHub App credentials so a fresh token is minted per sweep, or pass --once');
  }

  const runOneSweep = async () => {
    const all = [];
    for (const repo of repos) {
      const cfgMatchesRepo = Boolean(cfg?.repo && cfg.repo.toLowerCase() === repo.toLowerCase());
      const verifierBotId = opts.verifierBotId
        ?? envVerifierBotId
        ?? (cfgMatchesRepo ? cfg.identities.verifierBotId : null);
      const verifierSlug = opts.verifierSlug
        || env.CIRCUIT_VERIFIER_SLUG
        || (cfgMatchesRepo ? cfg.identities.verifierSlug : 'circuit-verifier');
      const requiredChecks = opts.requiredChecks.length
        ? opts.requiredChecks
        : (cfgMatchesRepo ? (cfg.queue?.requiredChecks ?? []) : []);
      try {
        // Mint a fresh scoped token per repository via resolveRoleToken (static CIRCUIT_VERIFIER_TOKEN is only permitted with --once).
        const resolved = (opts.once && env.CIRCUIT_VERIFIER_TOKEN) || await resolveToken({ role: 'verifier', repo, env, fetchImpl });
        const token = typeof resolved === 'string' ? resolved : resolved?.token;
        if (!token) throw new Error('Failed to resolve verifier GitHub token');
        const repoResults = await sweepRepo({
          repo,
          token,
          verifierBotId,
          verifierSlug,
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
        all.push({ repo, pr: null, head: '', action: 'error', error: sanitizeErrorMessage(err.message) });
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
    await new Promise((resolvePromise) => {
      wakeSleep = resolvePromise;
      sleepTimer = setTimeout(() => {
        sleepTimer = null;
        wakeSleep = null;
        resolvePromise();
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
