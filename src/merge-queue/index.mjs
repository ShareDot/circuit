#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { declaredParents } from '../lib/verify-pr-history.mjs';
import { loadConfig } from '../config.mjs';

const CIRCUIT_CONFIG = loadConfig();
const QUEUE_LABEL = CIRCUIT_CONFIG.queue.mergeLabel;
const BLOCKED_LABEL = CIRCUIT_CONFIG.queue.blockedLabel;
const BASE_BRANCH = CIRCUIT_CONFIG.defaultBranch;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AUTH_MARKER = 'diy-merge-queue:authorization:v1';
const NATIVE_MARKER = 'diy-merge-queue:native-entry:v1';
const UPDATE_GRACE_MS = 30 * 60 * 1000;
const RECORD_GRACE_MS = 15 * 60 * 1000;
const MERGE_WAIT_MS = 60 * 1000;
const MERGE_POLL_MS = 2 * 1000;
const VERIFY_CONTEXT = 'verify';
const QUEUE_STATUS_CONTEXT = 'merge-queue';
const REREAD_CONTEXT = 'merge-queue-reread';
const REREAD_STALE_MS = 12 * 60 * 1000;
const STALL_LABEL = CIRCUIT_CONFIG.queue.stallLabel;
const STALL_MS = 30 * 60 * 1000;
const CHECK_COMPLETION_GRACE_MS = 5 * 60 * 1000;
const VERIFY_GATE = (process.env.MERGE_QUEUE_VERIFY_GATE || 'on') !== 'off';
// Only a `verify` status the configured Verifier App's bot account created counts.
export const VERIFIER_BOT_ID = CIRCUIT_CONFIG.identities.verifierBotId;
const DEFAULT_APPROVERS = CIRCUIT_CONFIG.identities.approverIds;

export const growthCap = (size) => Math.max(Math.floor(size * 1.5), size + 300);
const changedLines = (pull) => (Number.isSafeInteger(pull?.additions) && Number.isSafeInteger(pull?.deletions)
  ? pull.additions + pull.deletions : null);
const sizeField = (pull) => (changedLines(pull) === null ? {} : { size: changedLines(pull) });
const CONFLICT_REASON = `it conflicts with current \`${BASE_BRANCH}\`. Rebase it onto \`${BASE_BRANCH}\`; ` +
  'the queue merges the new head once it passes';

/** The user ids whose `merge-queue` label counts (MERGE_QUEUE_APPROVERS or circuit.config.json). */
export function approverIds(value = process.env.MERGE_QUEUE_APPROVERS) {
  const ids = String(value ?? '').split(',').map((part) => part.trim()).filter(Boolean).map(Number);
  return ids.length && ids.every(Number.isSafeInteger) ? ids : DEFAULT_APPROVERS;
}

const isApprover = (actor) => actor?.type === 'User' && Number.isSafeInteger(actor.id) && approverIds().includes(actor.id);

export const QUEUE_ONLY_CHECKS = CIRCUIT_CONFIG.queue.queueOnlyChecks;
export const CHECK_WORKFLOWS = CIRCUIT_CONFIG.queue.checkWorkflows;

/** The checks a queued PR needs before it merges: the ruleset's (or config fallback), then queue-only checks. */
export function queueRequiredChecks(ruleset, fallbackChecks = CIRCUIT_CONFIG.queue.requiredChecks) {
  return [...new Set([...requiredChecksFromRuleset(ruleset, fallbackChecks), ...QUEUE_ONLY_CHECKS])];
}

export function requiresThreadResolution(ruleset) {
  return Boolean(ruleset?.rules?.find((rule) => rule.type === 'pull_request')?.parameters?.required_review_thread_resolution);
}

export function requiredChecksFromRuleset(ruleset, fallbackChecks = CIRCUIT_CONFIG.queue.requiredChecks) {
  const rule = ruleset?.rules?.find((candidate) => candidate.type === 'required_status_checks');
  const checks = rule?.parameters?.required_status_checks?.map((check) => check.context) ?? [];
  if (checks.length > 0) return checks;
  if (Array.isArray(fallbackChecks) && fallbackChecks.length > 0) return [...fallbackChecks];
  throw new Error('default branch ruleset does not declare required status checks and circuit.config.json queue.requiredChecks is empty');
}

export function classifyRequiredChecks(requiredChecks, checkRuns) {
  const latestByName = new Map();
  for (const run of checkRuns) {
    // Every label event starts the canonical workflow, and one it ignores (`bug` on a queued PR)
    // records its gate as skipped. The gate never passes by skipping (a PR that needs no canonical
    // work passes it with success), so a skipped one says nothing and the gate that ran still decides.
    if (QUEUE_ONLY_CHECKS.includes(run.name) && run.conclusion === 'skipped') continue;
    const current = latestByName.get(run.name);
    if (!current || Number(run.id ?? 0) > Number(current.id ?? 0)) {
      latestByName.set(run.name, run);
    }
  }

  const failed = [];
  const pending = [];
  for (const name of requiredChecks) {
    const run = latestByName.get(name);
    if (!run || run.status !== 'completed') {
      pending.push({ name, run });
    } else if (run.conclusion !== 'success') {
      failed.push({ name, run });
    }
  }

  if (failed.length > 0) return { state: 'failed', failed, pending };
  if (pending.length > 0) return { state: 'pending', failed, pending };
  return { state: 'success', failed, pending };
}

/**
 * The heads whose verdict speaks for `head`, nearest first: `head` itself, then back through every
 * update the queue made with main (its `transition` records, from any enrollment of the PR). A
 * transition proves its head is the earlier head plus main, so the earlier head's verdict holds:
 * a relabel after the queue's update keeps it (#2174 waited 35 minutes for a fresh one). Any other
 * merge, such as an "Update branch" click or a conflict resolved in GitHub, needs its own verdict.
 * scripts/verify-pr.mjs --pending lists PRs by the same rule, so the two cannot disagree.
 */
export function verdictHeads(records, head) {
  const madeFrom = new Map(records
    .filter((record) => record.type === 'transition')
    .map((record) => [record.toSha, record.fromSha]));
  const chain = [head];
  while (madeFrom.has(chain.at(-1)) && chain.length <= madeFrom.size) {
    chain.push(madeFrom.get(chain.at(-1)));
  }
  return chain;
}

/**
 * The Verifier's verdict on a head, from its statuses (GET /commits/{sha}/statuses, newest first):
 * the newest `verify` the Verifier App created. A `verify` from anyone else, older or newer, is
 * ignored. The combined status (/status) can't be used: it doesn't say who posted a status.
 */
export function classifyVerifyStatus(statuses, verifierId = VERIFIER_BOT_ID) {
  const status = (Array.isArray(statuses) ? statuses : []).find((candidate) =>
    candidate.context === VERIFY_CONTEXT && candidate.creator?.id === verifierId);
  if (!status || status.state === 'pending') return { state: 'pending', status };
  return { state: status.state === 'success' ? 'success' : 'failed', status };
}

export function sortByQueueTime(pulls) {
  return [...pulls].sort((left, right) => {
    const timeDifference = String(left.queuedAt).localeCompare(String(right.queuedAt));
    return timeDifference || left.number - right.number;
  });
}

export function labelsFor(pull) {
  return new Set((pull.labels ?? []).map((label) => label.name));
}

export function eventPullNumber(event) {
  return event.pull_request?.number ?? event.workflow_run?.pull_requests?.[0]?.number ?? null;
}

export function isRecoveryEvent(event) {
  // A run that skipped every job checked nothing, so it is no retry. Blocking a PR adds
  // `merge-queue-blocked`, and that label starts a Canonical PostgreSQL run that skips; counted as a
  // retry, its completion lifted the block, the same failed gate blocked the PR again, and the new
  // label started the next skipped run (#2461 looped every ~70 s on 2026-10-31 until its failed job
  // was re-run). A re-run's completion, passed or failed, still retries.
  if (event.workflow_run?.status === 'completed') return event.workflow_run.conclusion !== 'skipped';
  if (['synchronize', 'edited', 'reopened', 'ready_for_review'].includes(event.action)) return true;
  if (event.action === 'labeled' && event.label?.name === QUEUE_LABEL) return true;
  return event.action === 'unlabeled' && event.label?.name === BLOCKED_LABEL;
}

export async function waitForMergeability(
  api,
  pull,
  {
    maxPolls = 5,
    pollDelayMs = 2000,
    sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
  } = {},
) {
  let current = pull;
  for (let poll = 1; current.mergeable === null && poll <= maxPolls; poll += 1) {
    console.log(
      `GitHub is still computing mergeability for PR #${current.number}; ` +
        `retrying (${poll}/${maxPolls}).`,
    );
    await sleep(pollDelayMs);
    current = (await api.request('GET', `/pulls/${current.number}`)).data;
  }
  return current;
}

class GitHubApi {
  constructor({ token, repository, baseUrl }) {
    this.token = token;
    this.repository = repository;
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  async request(method, endpoint, { body, allowedStatuses = [] } = {}) {
    const url = endpoint.startsWith('http')
      ? endpoint
      : endpoint === '/user' || endpoint === '/graphql'
        ? `${this.baseUrl}${endpoint}`
      : `${this.baseUrl}/repos/${this.repository}${endpoint}`;
    const attempts = method === 'GET' ? 4 : 1;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'circuit-merge-queue',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }

      if (response.ok || allowedStatuses.includes(response.status)) {
        return { status: response.status, data, headers: response.headers };
      }
      if (attempt < attempts && (response.status === 429 || response.status >= 500)) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
        continue;
      }

      const detail = typeof data === 'object' && data?.message ? data.message : text;
      const error = new Error(`${method} ${url} failed (${response.status}): ${detail}`);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    throw new Error(`unreachable request failure for ${method} ${url}`);
  }

  async paginate(endpoint, key = null) {
    const separator = endpoint.includes('?') ? '&' : '?';
    const items = [];
    for (let page = 1; page <= 10; page += 1) {
      const { data } = await this.request('GET', `${endpoint}${separator}per_page=100&page=${page}`);
      const pageItems = key ? data[key] : data;
      items.push(...pageItems);
      if (pageItems.length < 100) return items;
    }
    throw new Error(`Pagination limit reached for ${endpoint}; refusing incomplete evidence`);
  }
}

async function ensureLabel(api, name, color, description) {
  const endpoint = `/labels/${encodeURIComponent(name)}`;
  const existing = await api.request('GET', endpoint, { allowedStatuses: [404] });
  if (existing.status === 404) {
    await api.request('POST', '/labels', { body: { name, color, description } });
    console.log(`Created repository label ${name}.`);
  }
}

/**
 * The queue's own label changes go through the workflow token (`api.labels`, set in main). Events that
 * token causes start no workflow, so the queue's `merge-queue-blocked` toggles no longer wake it, or a
 * skipped Canonical PostgreSQL run, again (S16: 30 toggles and their 19 skipped runs in the 24 h to
 * Nov 9). A person's removal still wakes it. Refused, the change goes through the queue's own token, as
 * before S16, so a block is never lost.
 */
async function changeLabel(api, method, endpoint, options) {
  if (api.labels) {
    try {
      return await api.labels.request(method, endpoint, options);
    } catch (error) {
      console.log(`The workflow token could not change a label (${error.message}); using the queue's token.`);
    }
  }
  return api.request(method, endpoint, options);
}

async function addLabel(api, number, name) {
  await changeLabel(api, 'POST', `/issues/${number}/labels`, { body: { labels: [name] } });
}

async function removeLabel(api, number, name) {
  await changeLabel(api, 'DELETE', `/issues/${number}/labels/${encodeURIComponent(name)}`, {
    allowedStatuses: [404],
  });
}

// Whether a scan re-reads this blocked PR (rereadScope): every one, or the event's own (its number or head).
const inScope = (pull, reread) => reread === 'all' || reread === pull.number || reread === pull.head?.sha;

async function queuedPulls(api, reread = 'all') {
  const pulls = await api.paginate(
    `/pulls?state=open&base=${encodeURIComponent(BASE_BRANCH)}&sort=created&direction=asc`,
  );
  const queued = pulls.filter((pull) => labelsFor(pull).has(QUEUE_LABEL));
  for (const pull of queued) {
    // A blocked PR this scan doesn't re-read costs no call (retryBlockedPulls skips it too).
    if (labelsFor(pull).has(BLOCKED_LABEL) && !inScope(pull, reread)) {
      pull.queuedAt = pull.created_at;
      continue;
    }
    // Kept for retriedSinceBlock, which reads what happened since a block.
    pull.events = await api.paginate(`/issues/${pull.number}/events`);
    pull.queuedAt = pull.events.findLast(
      (event) => event.event === 'labeled' && event.label?.name === QUEUE_LABEL,
    )?.created_at ?? pull.created_at;
  }
  return sortByQueueTime(queued);
}

/**
 * An approval record, posted once per enrollment. Two writers that no concurrency group serializes
 * write these: the record-approval job and a scan's timeline recovery (#2719's review), and GitHub has
 * no compare-and-set for comments. So each writer posts, reads back, and deletes its own comment when an
 * earlier one already holds this enrollment's approval. The earliest stays, which countedApproval reads.
 */
async function postApprovalOnce(api, number, record, body, actorId) {
  const holds = (comment) => {
    const held = parseAuthorizationRecord(comment, actorId);
    return held?.type === 'approval' && held.enrollmentId === record.enrollmentId;
  };
  if ((await api.paginate(`/issues/${number}/comments`)).some(holds)) return false;
  const { data: posted } = await api.request('POST', `/issues/${number}/comments`, {
    body: { body: `${authorizationMarker(record)}\n${body}` },
  });
  const first = (await api.paginate(`/issues/${number}/comments`)).find(holds);
  if (!posted?.id || !first?.id || first.id === posted.id) return true;
  await api.request('DELETE', `/issues/comments/${posted.id}`, { allowedStatuses: [404] });
  console.log(`Another writer recorded PR #${number}'s approval first; removed this run's copy.`);
  return false;
}

const BLOCK_PATTERN = /<!-- diy-merge-queue:(?:approval-required|block:[\w-]+):(\S+) -->/;

/**
 * A block's comment, posted unless the PR's latest block comment already says it. So the latest one
 * always names the block in force, even after the same head is blocked again for an older reason
 * (retriedSinceBlock reads its head, and a stale one would lift the block on every scan).
 */
async function commentOnBlock(api, number, marker, body) {
  const latest = (await api.paginate(`/issues/${number}/comments`))
    .findLast((comment) => BLOCK_PATTERN.test(comment.body ?? ''));
  if (latest?.body?.includes(marker)) return;
  await api.request('POST', `/issues/${number}/comments`, { body: { body: `${marker}\n${body}` } });
}

async function commentOnce(api, number, marker, body, trustedActorId = null) {
  const comments = await api.paginate(`/issues/${number}/comments`);
  if (comments.some((comment) =>
    (trustedActorId === null || comment.user?.id === trustedActorId) &&
    comment.body?.includes(marker))) return;
  await api.request('POST', `/issues/${number}/comments`, { body: { body: `${marker}\n${body}` } });
}

function authorizationMarker(record) {
  return `<!-- ${AUTH_MARKER} ${JSON.stringify(record)} -->`;
}

function parseAuthorizationRecord(comment, actorId) {
  if (actorId !== null && comment.user?.id !== actorId) return null;
  if (comment.created_at && comment.updated_at && comment.created_at !== comment.updated_at) return null;
  const match = comment.body?.match(/<!-- diy-merge-queue:authorization:v1 (\{[^\n]*\}) -->/);
  if (!match) return null;
  try {
    const record = JSON.parse(match[1]);
    if (!['approval', 'update', 'transition'].includes(record.type)) return null;
    if (!Number.isSafeInteger(record.enrollmentId)) return null;
    return { ...record, recordedAt: comment.created_at };
  } catch {
    return null;
  }
}

/**
 * The authorization records of one enrollment, from a PR's issue events and comments, read the way
 * the queue reads them: the enrollment is the latest `merge-queue` label event, and only the queue
 * identity's unedited comments count. `allRecords` holds the records of every enrollment, for the
 * verdict chain (verdictHeads). scripts/verify-pr.mjs --pending passes no `actorId`, since it does
 * not know the queue token's identity, and then any unedited comment's record counts.
 */
export function enrollmentRecords(events, comments, actorId = null) {
  const enrollment = events.filter(
    (event) => event.event === 'labeled' && event.label?.name === QUEUE_LABEL,
  ).at(-1);
  const allRecords = comments
    .map((comment) => parseAuthorizationRecord(comment, actorId))
    .filter(Boolean);
  // Without an enrollment nothing counts toward approval.
  const records = allRecords.filter((record) => enrollment && record.enrollmentId === enrollment.id);
  return { enrollment, records, allRecords };
}

async function authorizationEvidence(api, number, actorId) {
  const events = await api.paginate(`/issues/${number}/events`);
  const comments = await api.paginate(`/issues/${number}/comments`);
  // The comments travel with the evidence, so the block checks need no read of their own.
  return { ...enrollmentRecords(events, comments, actorId), comments };
}

function reviewedHeadFromTimeline(timeline, enrollment) {
  if (!isApprover(enrollment?.actor) || !Number.isSafeInteger(enrollment.id)) return null;
  const index = timeline.findIndex((item) =>
    item.event === 'labeled' && item.label?.name === QUEUE_LABEL && item.id === enrollment.id);
  if (index < 0 || timeline.some((item, position) => position !== index && item.id === enrollment.id)) {
    return null;
  }
  // GitHub's timeline orders commits and label actions together. A later head
  // change makes the old human label insufficient, even if the SHA recurs.
  const headChanges = new Set(['committed', 'head_ref_force_pushed', 'head_ref_restored']);
  if (timeline.slice(index + 1).some((item) =>
    headChanges.has(item.event) || item.event === 'base_ref_changed')) return null;
  const commit = timeline.slice(0, index).findLast((item) => item.event === 'committed');
  return commit?.sha ?? null;
}

async function reconcileLostEnrollment(api, pull, actorId, evidence) {
  // The record-approval job writes an approver's record; the timeline stands in only once it is late.
  if (evidence.state === 'recording' || evidence.records.some((record) => record.type === 'approval') ||
      pull.base?.ref !== BASE_BRANCH || !labelsFor(pull).has(QUEUE_LABEL)) return false;
  const reviewedHead = reviewedHeadFromTimeline(
    await api.paginate(`/issues/${pull.number}/timeline`), evidence.enrollment);
  if (!reviewedHead || reviewedHead !== pull.head.sha) return false;
  const current = (await api.request('GET', `/pulls/${pull.number}`)).data;
  if (current.head.sha !== reviewedHead || current.base?.ref !== BASE_BRANCH ||
      !labelsFor(current).has(QUEUE_LABEL)) return false;
  const latest = await authorizationEvidence(api, pull.number, actorId);
  if (latest.enrollment?.id !== evidence.enrollment.id) return false;
  await postApprovalOnce(api, pull.number, {
    type: 'approval', enrollmentId: evidence.enrollment.id,
    headSha: reviewedHead, baseRef: BASE_BRANCH, reviewerId: evidence.enrollment.actor.id, ...sizeField(current),
  }, 'Recovered human queue approval from the unchanged GitHub label and commit timeline.', actorId);
  console.log(`Recovered human approval for PR #${pull.number} at ${reviewedHead}.`);
  return true;
}

async function reconcileLostTransition(api, pull, actorId, authorization) {
  if (authorization.heads?.has(pull.head.sha) || !authorization.enrollment ||
      authorization.records.some((record) => record.type === 'transition' && record.toSha === pull.head.sha)) return false;
  // A standing approval's queue updates can start from any head; a head-bound one's only from its own.
  const intents = authorization.records.filter((record) => record.type === 'update' && record.baseSha &&
    (authorization.standing || authorization.heads.has(record.fromSha)));
  if (!intents.length) return false;
  const commit = await api.request('GET', `/git/commits/${encodeURIComponent(pull.head.sha)}`, {
    allowedStatuses: [404],
  });
  const intent = intents.find((record) => commit.data.parents?.[0]?.sha === record.fromSha &&
    commit.data.parents?.[1]?.sha === record.baseSha);
  if (commit.status === 404 || commit.data.parents?.length !== 2 || !intent ||
      commit.data.committer?.name !== 'GitHub' ||
      commit.data.committer?.email !== 'noreply@github.com' ||
      commit.data.verification?.verified !== true) return false;
  const current = (await api.request('GET', `/pulls/${pull.number}`)).data;
  if (current.head.sha !== pull.head.sha || !labelsFor(current).has(QUEUE_LABEL)) return false;
  const marker = authorizationMarker({
    type: 'transition', enrollmentId: authorization.enrollment.id,
    fromSha: intent.fromSha, toSha: pull.head.sha,
  });
  await commentOnce(api, pull.number, marker,
    'Recovered the queue-requested GitHub-signed base update after its event was lost.', actorId);
  console.log(`Recovered queue update for PR #${pull.number} at ${pull.head.sha}.`);
  return true;
}

async function reconcileAuthorization(api, pull, actorId) {
  let authorization = await authorizationState(api, pull, actorId);
  let recovered = await reconcileLostEnrollment(api, pull, actorId, authorization);
  if (recovered) authorization = await authorizationState(api, pull, actorId);
  if (await reconcileLostTransition(api, pull, actorId, authorization)) {
    recovered = true;
    authorization = await authorizationState(api, pull, actorId);
  }
  return { ...authorization, recovered };
}

// The queue's latest block comment among `comments`, as its kind and the head it names, or null.
function latestBlockIn(comments, actorId) {
  const block = comments.findLast((comment) => comment.user?.id === actorId && BLOCK_PATTERN.test(comment.body ?? ''));
  const match = block?.body.match(/<!-- diy-merge-queue:(?:block:([\w-]+)|(approval-required)):(\S+) -->/);
  return match ? { kind: match[1] ?? match[2], head: match[3] } : null;
}

// The head the queue's latest block comment names, or null when the queue posted none.
async function latestBlockHead(api, pull, actorId) {
  return latestBlockIn(await api.paginate(`/issues/${pull.number}/comments`), actorId)?.head ?? null;
}

/**
 * Whether the cause of the queue's latest block on this head is gone, read again from GitHub's state:
 * the required checks no longer fail, no verdict in the head's chain fails, the PR is no longer a draft,
 * or GitHub finds it mergeable. A scan with no event reads this for every blocked PR, and an event for its
 * own PR, so a block whose event was lost (a replaced run, a race, a same-second window) still lifts on
 * the next scheduled scan at the latest. It costs no call on the queue's own token: the PR and its block
 * are already read, and checks and verdicts are read with the workflow token (1 call, or 1 per head in
 * the verdict chain, shared with retriedSinceBlock). Rules, update and fork blocks have no cause to read:
 * a push, a signal or a person.
 */
async function blockCleared(checksApi, pull, block, requiredChecks, authorization, checkRuns, api, threads) {
  if (block?.head !== pull.head.sha) return false;
  // Without the rule an open conversation blocks nothing. A failed read throws, and the caller keeps the block.
  if (block.kind === 'threads') return !threads || (await openThreadsAfterPass(api, checksApi, pull, authorization)).length === 0;
  if (block.kind === 'draft') return pull.draft === false;
  if (block.kind === 'conflict') return pull.mergeable === true && pull.mergeable_state !== 'dirty';
  if (block.kind === 'checks') {
    const checks = classifyRequiredChecks(requiredChecks, await checkRuns());
    if (checks.state === 'failed') return false;
    // Missing and orphaned checks hold their block while their workflow stays finished, or every
    // full re-read would unblock and reblock them. A going retry or a completed check lifts it.
    if (!checks.pending.length) return true;
    const { byCheck } = await requiredRuns(checksApi, pull.head.sha);
    return !checks.pending.some(({ name, run }) => !run ? byCheck[name]?.status === 'completed'
      : orphanedCheck(run, byCheck[name], pull.head.sha));
  }
  if (block.kind !== 'verify') return false;
  for (const sha of verdictHeads(authorization.allRecords, pull.head.sha)) {
    const verify = await verifierStatus(checksApi, sha);
    if (verify.state === 'success') return true;
    if (!verify.complete || verify.state === 'failed') return false;
  }
  return true;
}

// Issue events that retry a block: a title or base edit, a reopen, and ready for review.
const RETRY_EVENTS = new Set(['renamed', 'base_ref_changed', 'reopened', 'ready_for_review']);

/**
 * What retried a block since it was applied, read from GitHub's state, or null. A coalesced run can be
 * replaced before it starts, so the event that would have retried the block may never run (S16); each
 * recovery case in isRecoveryEvent leaves a trace here instead. The block is its latest label: issue
 * events count by their order after it, so one in the same second still counts, and a check run counts
 * once it finished after that second (the failure the block read can share it). A block applied again
 * needs something newer, and the queue's own removal (an unlabeled event, #1906) and a run that skipped
 * (#2461) are never one. A retry up to the end of the label's second is caught by recheckBlock.
 */
async function retriedSinceBlock(pull, block, events, requiredChecks, checkRuns) {
  // A push: the queue's latest block names an older head. A block the queue made on this head stays.
  if (block?.head && block.head !== pull.head.sha) return 'a new head';
  const at = events.findLastIndex((event) => event.event === 'labeled' && event.label?.name === BLOCKED_LABEL);
  if (at < 0) return null;
  const event = events.slice(at + 1).find((item) =>
    RETRY_EVENTS.has(item.event) || (item.event === 'labeled' && item.label?.name === QUEUE_LABEL));
  if (event) return event.event === 'labeled' ? `a new \`${QUEUE_LABEL}\` label` : event.event;
  const blockedAt = Math.floor(Date.parse(events[at].created_at) / 1000);
  const run = (await checkRuns()).find((check) =>
    requiredChecks.includes(check.name) && check.status === 'completed' && check.conclusion !== 'skipped' &&
    Math.floor(Date.parse(check.completed_at) / 1000) > blockedAt);
  return run ? `\`${run.name}\` finished` : null;
}

/**
 * After a draft, checks or rules block: if the PR stopped being a draft, or a check the block read got a newer run,
 * between this run's read and its label, that retry is older than the label, and coalescing may have
 * dropped its event, so the block is lifted at once (#2720's review). For checks the read waits out the
 * label's second, since a later scan counts only check runs that finished after it.
 */
async function recheckBlock(api, checksApi, pull, failed = []) {
  const settle = Number(process.env.MERGE_QUEUE_RECHECK_SETTLE_MS ?? 1100);
  if (failed.length && settle > 0) await new Promise((resolve) => setTimeout(resolve, settle - (Date.now() % 1000)));
  const current = (await api.request('GET', `/pulls/${pull.number}`)).data;
  const runs = failed.length ? await requiredCheckRuns(checksApi, pull.head.sha) : [];
  const newer = failed.some(({ name, run }) => runs.some((check) =>
    check.name === name && Number(check.id) > Number(run?.id ?? 0) && check.conclusion !== 'skipped'));
  if (failed.length ? !newer : current.draft) return;
  await removeLabel(api, pull.number, BLOCKED_LABEL);
  console.log(`Retrying PR #${pull.number}: it changed while the queue blocked it.`);
}

async function graphQL(api, query, variables) {
  const { data } = await api.request('POST', '/graphql', { body: { query, variables } });
  if (data?.errors?.length || !data?.data) {
    throw new Error(`GitHub GraphQL rejected merge-queue request: ${
      data?.errors?.map((error) => error.message).join('; ') ?? 'missing data'}`);
  }
  return data.data;
}

export async function nativeQueueConfiguration(api) {
  const [owner, name] = api.repository.split('/');
  if (!owner || !name) throw new Error(`Invalid repository name: ${api.repository}`);
  const data = await graphQL(api,
    'query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){mergeQueue(branch:$branch){id configuration{mergeMethod}}}}',
    { owner, name, branch: BASE_BRANCH });
  if (!data.repository) throw new Error(`GitHub did not return repository ${api.repository}`);
  return data.repository.mergeQueue;
}

async function nativePullState(api, pull) {
  const data = await graphQL(api,
    'query($id:ID!){node(id:$id){... on PullRequest{id isMergeQueueEnabled mergeQueueEntry{id}}}}',
    { id: pull.node_id });
  if (!data.node?.id) throw new Error(`GitHub did not return native queue state for PR #${pull.number}`);
  return data.node;
}

async function nativeEntryOwnedByQueue(api, pull, entryId, actorId) {
  const comments = await api.paginate(`/issues/${pull.number}/comments`);
  return comments.some((comment) => parseNativeEntry(comment, actorId)?.entryId === entryId);
}

function parseNativeEntry(comment, actorId) {
  if (comment.user?.id !== actorId ||
      (comment.created_at && comment.updated_at && comment.created_at !== comment.updated_at)) return null;
  const match = comment.body?.match(/<!-- diy-merge-queue:native-entry:v1 (\{[^\n]*\}) -->/);
  if (!match) return null;
  try {
    const record = JSON.parse(match[1]);
    return record.entryId && Number.isSafeInteger(record.enrollmentId) && record.headSha
      ? record : null;
  } catch {
    return null;
  }
}

async function nativeEntryAlreadyAttempted(api, pull, authorization, actorId) {
  const comments = await api.paginate(`/issues/${pull.number}/comments`);
  return comments.some((comment) => {
    const record = parseNativeEntry(comment, actorId);
    return record?.enrollmentId === authorization.enrollment.id &&
      record.headSha === pull.head.sha;
  });
}

async function processNativeQueue(api, checksApi, actorId, configuration, requiredChecks = [], reread = 'all', markSha = null, threads = false) {
  console.log('GitHub native merge queue is configured; delegating integration to GitHub.');
  const all = await api.paginate(
    `/pulls?state=open&base=${encodeURIComponent(BASE_BRANCH)}&sort=created&direction=asc`);
  // A label removal or an unapproved head must cancel only an entry this
  // workflow enrolled; never touch manually enqueued PRs.
  for (const snapshot of all) {
    const pull = (await api.request('GET', `/pulls/${snapshot.number}`)).data;
    const state = await nativePullState(api, pull);
    if (!state.mergeQueueEntry ||
        !await nativeEntryOwnedByQueue(api, pull, state.mergeQueueEntry.id, actorId)) continue;
    const authorization = labelsFor(pull).has(QUEUE_LABEL)
      ? await reconcileAuthorization(api, pull, actorId) : { state: 'invalid' };
    // An entry stays only while its approval holds and its head has the Verifier App's success, so an
    // entry made on a verdict the queue no longer counts comes out too.
    const gate = authorization.state === 'authorized' && !labelsFor(pull).has(BLOCKED_LABEL)
      ? await verifyGate(api, checksApi, pull, authorization) : null;
    if (gate === 'open') continue;
    await graphQL(api,
      'mutation($id:ID!){dequeuePullRequest(input:{id:$id}){mergeQueueEntry{id}}}',
      { id: pull.node_id });
    if (labelsFor(pull).has(QUEUE_LABEL) && authorization.state === 'invalid') {
      await blockUnauthorizedPull(api, pull, null, authorization);
    }
    if (gate === 'waiting') {
      await blockPull(api, pull, 'native-verify',
        `it was in GitHub's native queue without the Verifier App's \`${VERIFY_CONTEXT}\` success on ` +
          `${pull.head.sha.slice(0, 7)}, so the queue took it out`, checksApi);
    }
    console.log(`Removed PR #${pull.number} from native queue: its approval or verdict no longer holds.`);
  }

  const queued = await queuedPulls(api, reread);
  await retryBlockedPulls(api, checksApi, queued, requiredChecks, actorId, new Set(), reread, markSha, threads);
  for (const snapshot of queued) {
    if (labelsFor(snapshot).has(BLOCKED_LABEL)) continue;
    let pull = (await api.request('GET', `/pulls/${snapshot.number}`)).data;
    if (!labelsFor(pull).has(QUEUE_LABEL) || labelsFor(pull).has(BLOCKED_LABEL)) continue;
    const authorization = await reconcileAuthorization(api, pull, actorId);
    if (authorization.state === 'invalid') {
      await blockUnauthorizedPull(api, pull, null, authorization);
      continue;
    }
    if (authorization.state === 'recording') await showRecording(checksApi, pull);
    if (unsettled(authorization.state)) continue;
    if (await verifyGate(api, checksApi, pull, authorization) !== 'open') continue;
    if (pull.draft) {
      await blockPull(api, pull, 'draft', 'the pull request is still a draft');
      await recheckBlock(api, checksApi, pull);
      continue;
    }
    if (pull.head.repo?.full_name !== api.repository) {
      await blockPull(api, pull, 'fork', 'cross-repository pull requests are not eligible for automated writes');
      continue;
    }
    const state = await nativePullState(api, pull);
    if (!state.isMergeQueueEnabled) throw new Error('Native queue configuration changed during scan');
    if (state.mergeQueueEntry) continue;
    if (await nativeEntryAlreadyAttempted(api, pull, authorization, actorId)) {
      await blockPull(api, pull, 'native-removed',
        'GitHub removed this PR from its native queue; inspect the GitHub timeline before retrying');
      continue;
    }
    if (configuration.configuration?.mergeMethod !== 'SQUASH') {
      await blockPull(api, pull, 'native-method', 'the native queue must use squash merging');
      continue;
    }
    pull = await waitForMergeability(api, pull);
    if (pull.mergeable === null) return;
    if (pull.mergeable === false || pull.mergeable_state === 'dirty') {
      await blockPull(api, pull, 'conflict', CONFLICT_REASON);
      continue;
    }
    const checkedHead = pull.head.sha;
    pull = (await api.request('GET', `/pulls/${pull.number}`)).data;
    if (pull.head.sha !== checkedHead || !labelsFor(pull).has(QUEUE_LABEL) ||
        labelsFor(pull).has(BLOCKED_LABEL) ||
        (await reconcileAuthorization(api, pull, actorId)).state !== 'authorized') continue;
    // Native mode (which this repository can't use) only never enrolls a PR that waits for a PR it says it's stacked
    // on, checked on this last read before enrolling it. An entry whose PR gains such a line later stays in GitHub's queue.
    if (await waitsForParents(api, checksApi, pull)) continue;
    let entryId = null;
    try {
      const result = await graphQL(api,
        'mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head}){mergeQueueEntry{id}}}',
        { id: pull.node_id, head: checkedHead });
      entryId = result.enqueuePullRequest?.mergeQueueEntry?.id;
      if (!entryId) throw new Error('GitHub did not return a native queue entry');
      const marker = `<!-- ${NATIVE_MARKER} ${JSON.stringify({
        entryId, enrollmentId: authorization.enrollment.id, headSha: checkedHead,
      })} -->`;
      await commentOnce(api, pull.number, marker,
        'The human-approved PR was enrolled in GitHub’s native merge queue.', actorId);
      console.log(`Enqueued PR #${pull.number} in GitHub native merge queue.`);
    } catch (error) {
      if (entryId) {
        await graphQL(api,
          'mutation($id:ID!){dequeuePullRequest(input:{id:$id}){mergeQueueEntry{id}}}',
          { id: pull.node_id });
      }
      await blockPull(api, pull, 'native-queue', `GitHub declined native queue enrollment: ${error.message}`);
    }
    return;
  }
}

// A stored approval counts only while its reviewer is on the approver list, so taking someone off the
// list also voids the approvals they already gave.
const countedApproval = (records) =>
  records.find((record) => record.type === 'approval' && approverIds().includes(record.reviewerId));

function authorizedHeads(records) {
  const approval = countedApproval(records);
  if (!approval || !approval.headSha || approval.baseRef !== BASE_BRANCH) return new Set();
  const heads = new Set([approval.headSha]);
  for (let step = 0; step < records.length; step += 1) {
    const size = heads.size;
    for (const record of records) {
      if (record.type === 'transition' && heads.has(record.fromSha) && record.toSha) {
        heads.add(record.toSha);
      }
    }
    if (heads.size === size) break;
  }
  return heads;
}

// An approver's label whose record the record-approval job hasn't written yet: the queue waits for it
// and never asks for a fresh label meanwhile.
const recording = (evidence) => isApprover(evidence.enrollment?.actor) &&
  !evidence.records.some((record) => record.type === 'approval') &&
  Date.now() - Date.parse(evidence.enrollment.created_at) < RECORD_GRACE_MS;
const unsettled = (state) => state === 'pending' || state === 'recording';
// What a PR whose approval is still being recorded shows, in both queue modes.
const showRecording = (checksApi, pull) =>
  showQueueState(checksApi, pull.head.sha, 'pending', 'Approval being recorded from the merge-queue label');

/**
 * The PRs `pull` says it's stacked on (`Stacked on #n` lines, as the Verifier reads them) that haven't merged. The
 * queue merges a PR only once every one has (native mode: enrolls it): a stack merges in its declared order, and
 * holding its base holds what's stacked on it without touching their labels (#2702). A PR closed unmerged, a number
 * that is no PR, or a failed read counts as unmerged, so the PR waits and its status names them. One read per PR named.
 */
async function unmergedParents(api, pull) {
  const waiting = [];
  for (const number of new Set(declaredParents(pull.body).filter((n) => n !== pull.number))) {
    const parent = await api.request('GET', `/pulls/${number}`).then(({ data }) => data,
      (error) => { console.log(`Could not read #${number}, which PR #${pull.number} is stacked on (${error.message}); it waits.`); return null; });
    if (parent?.merged !== true) waiting.push(number);
  }
  return waiting;
}
/** Whether `pull` waits for a PR it says it's stacked on; its status says which when it does. */
async function waitsForParents(api, checksApi, pull) {
  const waiting = await unmergedParents(api, pull);
  if (!waiting.length) return false;
  await showQueueState(checksApi, pull.head.sha, 'pending',
    `Waiting for ${waiting.map((n) => `#${n}`).join(', ')} to merge first: it says it's stacked on ${waiting.length > 1 ? 'them' : 'it'}`);
  return true;
}
/**
 * The guard on the queue's writes (#2702): a fresh read of PR `number` right before it's updated with main or merged,
 * and whether it now waits. However the body changed since the queue's other reads of it, a waiting PR is neither
 * updated nor merged; what's left is an edit that lands between this read and the write.
 */
async function waitsNow(api, checksApi, number) {
  return waitsForParents(api, checksApi, (await api.request('GET', `/pulls/${number}`)).data);
}

async function authorizationState(api, pull, actorId) {
  const evidence = await authorizationEvidence(api, pull.number, actorId);
  const heads = authorizedHeads(evidence.records);
  if (pull.base?.ref !== BASE_BRANCH || !evidence.enrollment || heads.size === 0) {
    return { state: pull.base?.ref === BASE_BRANCH && recording(evidence) ? 'recording' : 'invalid', ...evidence, heads };
  }
  const approved = countedApproval(evidence.records).size;
  if (Number.isSafeInteger(approved)) {
    // The list of open PRs carries no sizes, so a snapshot from it is read again.
    const size = changedLines(pull) ?? changedLines((await api.request('GET', `/pulls/${pull.number}`)).data);
    const grown = size === null || size > growthCap(approved) ? { size, cap: growthCap(approved), approved } : null;
    return { state: grown ? 'invalid' : 'authorized', standing: true, grown, ...evidence, heads };
  }
  if (heads.has(pull.head.sha)) return { state: 'authorized', ...evidence, heads };

  const now = Date.now();
  const pending = evidence.records.some((record) =>
    record.type === 'update' && heads.has(record.fromSha) &&
    Number.isFinite(Date.parse(record.recordedAt)) &&
    now - Date.parse(record.recordedAt) < UPDATE_GRACE_MS,
  );
  return { state: pending ? 'pending' : 'invalid', ...evidence, heads };
}

/**
 * Shows on the PR what the queue is doing with it, as a `merge-queue` commit status on its head, so
 * a PR the queue is still working on never looks stuck (a relabel to nudge #2174 cut into the run
 * that was merging it). Posted with the workflow token, whose events start no workflow; a state
 * already shown is not posted again. Without a token for it (native-queue and recovery paths), the
 * comments and labels still say it.
 */
/** Shows the queue's state on a head. True once it's shown; false when GitHub refused or failed the write. */
async function showQueueState(checksApi, sha, state, description, keep = null) {
  if (!checksApi || !sha) return false;
  const text = description.length > 140 ? `${description.slice(0, 139)}…` : description;
  try {
    const { data } = await checksApi.request('GET', `/commits/${encodeURIComponent(sha)}/status`);
    const shown = data?.statuses?.find((status) => status.context === QUEUE_STATUS_CONTEXT);
    // `keep` leaves a description it matches in place (a stall only a full re-read can clear).
    if (shown?.state === state && (shown?.description === text || keep?.test(shown?.description ?? ''))) return true;
    await checksApi.request('POST', `/statuses/${encodeURIComponent(sha)}`, {
      body: { state, context: QUEUE_STATUS_CONTEXT, description: text },
    });
    return true;
  } catch (error) {
    // Mostly a display: a failed status must never stop the block, update or merge around it.
    console.log(`Could not show the queue's state on ${sha.slice(0, 7)}: ${error.message}`);
    return false;
  }
}

// Why no approval covers the head, for the approval-required comment (#2614 was told the wrong reason).
function approvalGap(authorization) {
  const enrollment = authorization?.enrollment;
  const approval = authorization?.records?.find((record) => record.type === 'approval');
  if (!enrollment) return `the queue can't find the \`${QUEUE_LABEL}\` label event`;
  // A recorded approval whose approver has since left the list says so, before the label's own actor.
  if (approval && !approverIds().includes(approval.reviewerId)) {
    return 'the approver who applied the label is no longer on the approver list';
  }
  if (!isApprover(enrollment.actor)) {
    return `\`${QUEUE_LABEL}\` was applied by @${enrollment.actor?.login ?? 'unknown'}, who is not an approver`;
  }
  if (!approval) {
    return `no approval was recorded for the label @${enrollment.actor.login} applied at ${enrollment.created_at}. ` +
      'Its record-approval run was lost, and the timeline can\'t stand in for it, usually because the head ' +
      'changed after the label';
  }
  if (!Number.isSafeInteger(approval.size)) {
    return `the label was applied before approvals became standing, so it covers only ${String(approval.headSha).slice(0, 7)}`;
  }
  return 'the label\'s approval doesn\'t cover this head';
}

async function blockUnauthorizedPull(api, pull, checksApi = null, authorization = null) {
  const grown = authorization?.grown?.size ? authorization.grown : null;
  const marker = grown ? `<!-- diy-merge-queue:block:grown:${pull.head.sha} -->`
    : `<!-- diy-merge-queue:approval-required:${pull.head.sha} -->`;
  await showQueueState(checksApi, pull.head.sha, 'failure', grown
    ? `Blocked: grew past its approval (${grown.size} of ${grown.cap} lines); needs a fresh label`
    : 'Blocked: this head needs a fresh label from an approver');
  // The comment comes first, as in blockPull: a label without its comment would name no cause to re-read.
  await commentOnBlock(api, pull.number, marker, grown
    ? `@${pull.user.login}, this PR now changes ${grown.size} lines, past the ${grown.cap} its approval ` +
      `covers (it changed ${grown.approved} when \`${QUEUE_LABEL}\` was applied; the cap is the larger of ` +
      `1.5× and +300). The queue will not update or merge it until an approver reviews the larger PR, ` +
      `removes \`${QUEUE_LABEL}\`, and applies it again.`
    : `@${pull.user.login}, no approval covers this PR's current head: ${approvalGap(authorization)}. ` +
      `The queue will not update or merge it. An approver reviews the PR, removes ` +
      `\`${QUEUE_LABEL}\`, and applies it again.`,
  );
  await addLabel(api, pull.number, BLOCKED_LABEL);
  console.log(`Blocked PR #${pull.number}: ${grown ? 'it grew past its approval' : 'no approval covers its head'}.`);
}

async function blockPull(api, pull, kind, reason, checksApi = null) {
  const headSha = pull.head?.sha ?? 'unknown';
  const marker = `<!-- diy-merge-queue:block:${kind}:${headSha} -->`;
  await showQueueState(checksApi, pull.head?.sha, 'failure', `Blocked (${kind}): ${reason.replace(/`/g, '')}`);
  // The comment comes before the label. The label is the block, and its comment names the cause a scan
  // re-reads (blockCleared), so a label left without one, its comment write failed, would never lift once
  // the retry's event was coalesced away (#2720's review). A failed comment write now leaves no block, and
  // the next scan blocks again; commentOnBlock posts no second copy.
  await commentOnBlock(
    api,
    pull.number,
    marker,
    `@${pull.user.login}, the DIY merge queue paused this PR.\n\n` +
      `**Reason:** ${reason}\n\n` +
      `It remains enrolled under \`${QUEUE_LABEL}\`, but the queue will skip it while ` +
      `\`${BLOCKED_LABEL}\` is present. To retry the same head, re-run the failed check ` +
      `(a lost runner or a flake) or edit the title; do not remove and reapply ` +
      `\`${QUEUE_LABEL}\`, which starts a new approval and sends the PR to the back of the queue. ` +
      'To fix it, push to the same branch: the queue merges the new head once it passes. ' +
      'AGENTS.md (Pull Requests and Human Approval, items 5 and 6) allows that push only while this PR is blocked, and the new head needs no new label. ' +
      `After resolving a review thread, remove \`${BLOCKED_LABEL}\` to retry, ` +
      `or remove \`${QUEUE_LABEL}\` to leave the queue.`,
  );
  await addLabel(api, pull.number, BLOCKED_LABEL);
  console.log(`Blocked PR #${pull.number}: ${reason}`);
}

/**
 * Whether the PR's head carries the verifier's success, its own or, for a head the queue made by
 * updating the approved head with main, the nearest verdict back to the approved head
 * (verdictHeads). `open` when it does, when the gate is off, or when the approval itself is
 * unsettled (the approval checks own that case); `waiting` while no verdict is posted; `blocked`
 * once a failed verdict has blocked the PR.
 */
// The Verifier App's newest `verify` on a head. Statuses come newest first, so pages are read until one
// holds an App `verify` or the list ends. `complete` is false when the page limit stopped the read.
async function verifierStatus(checksApi, sha) {
  for (let page = 1; page <= 10; page += 1) {
    const { data } = await checksApi.request('GET',
      `/commits/${encodeURIComponent(sha)}/statuses?per_page=100&page=${page}`);
    const verify = classifyVerifyStatus(data);
    if (verify.status || !Array.isArray(data) || data.length < 100) return { ...verify, complete: true };
  }
  return { state: 'pending', complete: false };
}

// `behind`: a PR the scan doesn't work on this pass. It is blocked on a failed verdict like any other, so its
// builder can push the fix at once (CLAUDE.md, Pull Requests item 6), but a missing verdict writes nothing:
// the caller shows where it waits (#3836).
async function verifyGate(api, checksApi, pull, authorization, { behind = false } = {}) {
  if (!VERIFY_GATE || authorization.state !== 'authorized') return 'open';
  for (const sha of verdictHeads(authorization.allRecords, pull.head.sha)) {
    const verify = await verifierStatus(checksApi, sha);
    if (verify.state === 'success') return 'open';
    // A head whose history couldn't be read in full doesn't hand the decision to an older head.
    if (!verify.complete) break;
    if (verify.state === 'pending') continue;
    const description = verify.status.description ? ` (${verify.status.description})` : '';
    await blockPull(api, pull, 'verify',
      `the verifier's \`${VERIFY_CONTEXT}\` status on ${sha.slice(0, 7)} is ` +
        `\`${verify.status.state}\`${description}. Push a fix; the queue merges the new head once it passes`, checksApi);
    return 'blocked';
  }
  if (behind) return 'waiting';
  console.log(`PR #${pull.number} is waiting for a \`${VERIFY_CONTEXT}\` status on ${pull.head.sha.slice(0, 7)}.`);
  await showQueueState(checksApi, pull.head.sha, 'pending',
    `Waiting for the Verifier's verdict on ${pull.head.sha.slice(0, 7)}`);
  return 'waiting';
}

const THREADS_QUERY = 'query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name)' +
  '{pullRequest(number:$number){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor}' +
  'nodes{id isResolved path comments(first:1){nodes{url createdAt author{...on Bot{databaseId}}}}}}}}}';
const THREAD_PAGES = 10;
const THREADS_UNREAD = 'Waiting to read its review conversations';

/**
 * The PR's unresolved review threads, outdated ones too: `main` refuses the merge while any is open
 * (required_review_thread_resolution), outdated or not. A failed or unfinished read throws, so it never
 * passes as none open.
 */
async function unresolvedThreads(api, pull) {
  const [owner, name] = api.repository.split('/');
  const open = [];
  let after = null;
  for (let page = 1; page <= THREAD_PAGES; page += 1) {
    const data = await graphQL(api, THREADS_QUERY, { owner, name, number: pull.number, after });
    const threads = data.repository?.pullRequest?.reviewThreads;
    if (!threads) throw new Error(`GitHub returned no review threads for #${pull.number}`);
    for (const thread of threads.nodes ?? []) {
      if (thread.isResolved) continue;
      const first = thread.comments?.nodes?.[0];
      open.push({ id: thread.id ?? null, path: thread.path ?? null, url: first?.url ?? null,
        createdAt: first?.createdAt ?? null, byVerifier: first?.author?.databaseId === VERIFIER_BOT_ID });
    }
    if (!threads.pageInfo?.hasNextPage) return open;
    after = threads.pageInfo.endCursor;
  }
  throw new Error(`#${pull.number} has more than ${THREAD_PAGES * 100} review threads`);
}

// When the Verifier's PASS that admits this head was posted: the newest App `verify` in the head's
// verdict chain, as verifyGate reads it. null when there is none, or its time is unknown.
async function verifierPassedAt(checksApi, pull, authorization) {
  if (!VERIFY_GATE || authorization?.state !== 'authorized') return null;
  for (const sha of verdictHeads(authorization.allRecords, pull.head.sha)) {
    const verify = await verifierStatus(checksApi, sha);
    if (verify.state === 'success') return verify.status?.created_at ?? null;
    if (!verify.complete || verify.state !== 'pending') return null;
  }
  return null;
}

const RESOLVE_THREAD = 'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}';

/**
 * The PR's open review threads, once the Verifier's own threads that its PASS has settled are resolved.
 * The Verifier resolves its earlier threads before each verdict, but GitHub has refused its App that
 * since Nov 14 (docs/VERIFIER_LOOP.md), and a builder that forgets left a passed PR blocked until someone
 * noticed (#4210). A thread is resolved here only if the Verifier App started it before the PASS that
 * admits this head: that PASS reviewed the whole diff after it. Anyone else's thread, and one a failed
 * resolve leaves, stays open and blocks as before.
 */
async function openThreadsAfterPass(api, checksApi, pull, authorization) {
  const open = await unresolvedThreads(api, pull);
  const settled = open.filter((thread) => thread.byVerifier && thread.id && thread.createdAt);
  if (!settled.length) return open;
  const passedAt = Date.parse(await verifierPassedAt(checksApi, pull, authorization));
  if (Number.isNaN(passedAt)) return open;
  const resolved = new Set();
  for (const thread of settled.filter(({ createdAt }) => Date.parse(createdAt) < passedAt)) {
    try {
      await graphQL(api, RESOLVE_THREAD, { id: thread.id });
      resolved.add(thread);
      console.log(`Resolved #${pull.number}'s Verifier conversation ${thread.url ?? thread.id}: its PASS came later.`);
    } catch (error) {
      console.log(`Could not resolve #${pull.number}'s Verifier conversation ${thread.url ?? thread.id} (${error.message}).`);
    }
  }
  return open.filter((thread) => !resolved.has(thread));
}

/**
 * Whether the PR has open review conversations, read while it is still in line (#3995). Before, the queue
 * found one only when GitHub refused the merge at the front, after it had updated the PR with main and run
 * its full CI, and the fix sent it through all of that again (5 times in the 72 hours to Dec 12). Now it is
 * blocked while queued, with each open conversation named, and its block lifts once they are resolved
 * (blockCleared). `open` when none is open, `blocked` once it has blocked the PR, and `unknown` when the
 * read failed: the PR is then not taken as the front this pass, and it is not blocked either.
 *
 * Call it only once verifyGate says `open`. After a FAIL the Verifier's own threads stay open until a
 * PASS settles them, so a read before the new verdict would block every fix.
 */
async function threadsGate(api, checksApi, pull, authorization) {
  let open;
  try {
    open = await openThreadsAfterPass(api, checksApi, pull, authorization);
  } catch (error) {
    console.log(`Could not read #${pull.number}'s review conversations (${error.message}); it waits for a later scan.`);
    return 'unknown';
  }
  if (!open.length) return 'open';
  const named = open.slice(0, 5).map(({ url, path: file }) => url ?? file ?? 'a conversation').join(', ');
  const more = open.length > 5 ? `, and ${open.length - 5} more` : '';
  await blockPull(api, pull, 'threads',
    `${open.length} review conversation${open.length === 1 ? ' is' : 's are'} unresolved, and \`${BASE_BRANCH}\` ` +
      `merges nothing with one open: ${named}${more}. Answer and resolve ${open.length === 1 ? 'it' : 'them'}; ` +
      'the queue lifts this block once none is open, and the PR keeps its place', checksApi);
  return 'blocked';
}

/**
 * The record-approval job's work for one `merge-queue` label event (S16): it runs in its own job with a
 * group per PR, so no newer event replaces it, and it records the head and size the label was applied
 * at, from the event, even after a later push (#2614 lost its record that way). The event's own label
 * came no earlier than the PR's last update in the event (`pull_request.updated_at`, less a second for
 * rounding) and no later than this run's creation (`eventAt`). It records only when that window holds
 * exactly one `merge-queue` label and it is the PR's latest. With two (a relabel in the same second, or a
 * run created late), which label is this event's is unknown, and a wrong record would carry the wrong
 * size cap, so it records nothing: the scan rebuilds the record from the timeline or says why. Without
 * `eventAt` the label can't be told from a later one, so the rule before S16 holds: it counts only while
 * it is the latest and the head hasn't moved, and it takes the PR's size now, not the event's, which may
 * be an older label's (#2719's review).
 */
export async function recordApproval(api, event, actorId, { eventAt = null } = {}) {
  if (event.action !== 'labeled' || event.label?.name !== QUEUE_LABEL) return null;
  const number = eventPullNumber(event);
  const head = event.pull_request?.head?.sha;
  if (!number || !head || !isApprover(event.sender) || event.pull_request.base?.ref !== BASE_BRANCH) return null;
  const response = await api.request('GET', `/pulls/${number}`, { allowedStatuses: [404] });
  if (response.status === 404 || response.data.state !== 'open' || !labelsFor(response.data).has(QUEUE_LABEL)) return null;
  const labels = (await api.paginate(`/issues/${number}/events`))
    .filter((item) => item.event === 'labeled' && item.label?.name === QUEUE_LABEL);
  const enrollment = labels.at(-1);
  const at = Date.parse(eventAt);
  const from = Date.parse(event.pull_request.updated_at) - 1000;
  const window = labels.filter((item) => Date.parse(item.created_at) <= at &&
    !(Date.parse(item.created_at) < from));
  const identified = Number.isFinite(at);
  const own = identified ? window.length === 1 && window[0] === enrollment : response.data.head.sha === head;
  if (!own || !enrollment?.id || enrollment.actor?.id !== event.sender.id) return null;
  const size = identified
    ? changedLines(event.pull_request) ?? (response.data.head.sha === head ? changedLines(response.data) : null)
    : changedLines(response.data);
  const record = {
    type: 'approval', enrollmentId: enrollment.id, headSha: head, baseRef: BASE_BRANCH,
    reviewerId: event.sender.id, ...(size === null ? {} : { size }),
  };
  await postApprovalOnce(api, number, record, size === null
    ? 'Human queue approval is bound to this reviewed PR head.'
    : 'Standing queue approval: the queue merges whichever head the Verifier passes with green checks, ' +
      `while the PR changes at most ${growthCap(size)} lines (${size} when labeled).`, actorId);
  console.log(`Recorded the approval of PR #${number} at ${head.slice(0, 7)}${size === null ? '' : `, ${size} lines`}.`);
  return record;
}

async function recordQueueTransition(api, event, actorId) {
  if (event.action !== 'synchronize' || event.sender?.id !== actorId ||
      !event.before || !event.after) return;
  const number = eventPullNumber(event);
  if (!number) return;
  const response = await api.request('GET', `/pulls/${number}`, { allowedStatuses: [404] });
  if (response.status === 404) return;
  const pull = response.data;
  if (!labelsFor(pull).has(QUEUE_LABEL) || pull.head.sha !== event.after) return;
  const prior = { ...pull, head: { ...pull.head, sha: event.before } };
  const authorization = await authorizationState(api, prior, actorId);
  if (authorization.state !== 'authorized') return;
  const intent = authorization.records.find((record) =>
    record.type === 'update' && record.fromSha === event.before && record.baseSha,
  );
  if (!intent) return;
  const commit = await api.request('GET', `/git/commits/${encodeURIComponent(event.after)}`, {
    allowedStatuses: [404],
  });
  if (commit.status === 404 || commit.data.parents?.length !== 2 ||
      commit.data.parents[0].sha !== event.before ||
      commit.data.parents[1].sha !== intent.baseSha) return;
  const marker = authorizationMarker({
    type: 'transition',
    enrollmentId: authorization.enrollment.id,
    fromSha: event.before,
    toSha: event.after,
  });
  await commentOnce(api, number, marker, 'The queue verified this base-branch update.', actorId);
}

// The scan job's work for its event. A label's approval is recorded by the record-approval job before
// this runs (recordApproval). A coalesced run may never start, so all of this has a recovery from state.
export async function handleQueueEvent(api, event, actorId) {
  await recordQueueTransition(api, event, actorId);
  await maybeRecoverEventPull(api, event, actorId);
}

async function maybeRecoverEventPull(api, event, actorId) {
  const number = eventPullNumber(event);
  if (!number || !isRecoveryEvent(event)) return;
  const response = await api.request('GET', `/pulls/${number}`, { allowedStatuses: [404] });
  if (response.status === 404 || response.data.state !== 'open') return;
  const labels = labelsFor(response.data);
  if (!labels.has(QUEUE_LABEL)) return;
  const authorization = await reconcileAuthorization(api, response.data, actorId);
  if (authorization.state === 'invalid') {
    await blockUnauthorizedPull(api, response.data, null, authorization);
    return;
  }
  if (unsettled(authorization.state)) {
    if (authorization.state === 'pending' && event.action === 'synchronize' && event.after === response.data.head.sha) {
      await blockUnauthorizedPull(api, response.data, null, authorization);
    }
    return;
  }
  // An unlabeled event is the retry itself: the block was already removed when it fired. If the
  // label is back by the time this run starts, a later run put it there, and removing it again
  // loops forever, because each removal is one more unlabeled event (#1906 flipped 307 times in
  // two hours on 2026-10-03).
  if (event.action === 'unlabeled') return;
  if (labels.has(QUEUE_LABEL) && labels.has(BLOCKED_LABEL)) {
    // A new head retries a block as a completed check or a title edit does, whoever applied the label,
    // unless the queue already blocked this head; the queue then waits for its verdict. A push can't
    // tell a person's hold from the queue's block, so to hold a PR, remove `merge-queue`.
    if (event.action === 'synchronize' &&
        await latestBlockHead(api, response.data, actorId) === response.data.head.sha) return;
    await removeLabel(api, number, BLOCKED_LABEL);
    console.log(`Retrying queued PR #${number} after ${event.action ?? 'workflow completion'}.`);
  }
}

async function compareWithBase(api, pull) {
  const baseRef = await api.request(
    'GET',
    `/git/ref/heads/${encodeURIComponent(BASE_BRANCH)}`,
  );
  const { data } = await api.request(
    'GET',
    `/compare/${encodeURIComponent(baseRef.data.object.sha)}...${encodeURIComponent(pull.head.sha)}`,
  );
  return { ...data, baseSha: baseRef.data.object.sha };
}

async function updateBranch(api, pull, authorization, baseSha, actorId, checksApi = null) {
  if (await waitsNow(api, checksApi, pull.number)) return 'waiting';
  // Before the update: the canonical run on the update commit reads this on its parent and runs (#3791).
  await showQueueState(checksApi, pull.head.sha, 'pending', `Next to merge; updating with ${BASE_BRANCH}, CI reruns on the new head`);
  const result = await api.request('PUT', `/pulls/${pull.number}/update-branch`, {
    body: { expected_head_sha: pull.head.sha },
    allowedStatuses: [403, 409, 422],
  });
  // GitHub refuses the update outright for some PRs, most often one that changes a file under
  // .github/workflows/ while the queue's token lacks the `workflow` scope (#2283, 2026-10-20).
  // Thrown, that stopped every queue run at the same PR and stalled the PRs behind it; blocked,
  // the queue moves on to the next one.
  if (result.status === 403) {
    const detail = typeof result.data === 'object' && result.data?.message ? result.data.message : 'GitHub answered 403';
    const fix = /workflow/i.test(detail)
      ? 'it changes a workflow file and the queue\'s token has no `workflow` scope. Rebase it onto ' +
        `\`${BASE_BRANCH}\` yourself, or give the token that scope; the queue merges the new head once it passes`
      : `rebase it onto \`${BASE_BRANCH}\` yourself; the queue merges the new head once it passes`;
    await blockPull(api, pull, 'update', `GitHub refused to update it with \`${BASE_BRANCH}\` (${detail}): ${fix}`, checksApi);
    return 'blocked';
  }
  if (result.status === 202) {
    const marker = authorizationMarker({
      type: 'update',
      enrollmentId: authorization.enrollment.id,
      fromSha: pull.head.sha,
      baseSha,
    });
    await commentOnce(api, pull.number, marker, 'Queue update accepted; waiting for GitHub synchronization.', actorId);
    console.log(`Updated PR #${pull.number} with current ${BASE_BRANCH}; CI will rerun.`);
    return 'updated';
  }
  return 'rejected';
}

/**
 * Squash-merge through GitHub's asynchronous merge API (PUT /pulls/{n}/merge-async). The synchronous
 * PUT /pulls/{n}/merge answers 403 for a stacked pull request ("Merging stacked PRs via this endpoint
 * is not supported"), and GitHub calls a PR stacked once another PR is based on its branch, so one
 * stacked PR stopped every run behind it (2026-10-12, #2116). The queue only takes PRs based on
 * BASE_BRANCH, so a stacked PR here is the bottom of its stack, and merging it merges nothing else.
 *
 * GitHub answers 202 with a request id and merges in the background; the request is polled until it
 * says merged or failed, for at most `waitMs`. Still running then, or already running from an
 * earlier run (409), it is left pending: the next run sees the PR merged, or asks again.
 */
export async function mergePull(api, pull, { waitMs = MERGE_WAIT_MS, pollMs = MERGE_POLL_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const started = await api.request('PUT', `/pulls/${pull.number}/merge-async`, {
    body: {
      sha: pull.head.sha,
      merge_method: 'squash',
      merge_action: 'direct_merge',
      commit_title: `${pull.title} (#${pull.number})`,
    },
    allowedStatuses: [400, 405, 409, 422],
  });
  if (started.status === 409) return { state: 'pending' };
  if (started.status !== 200 && started.status !== 202) {
    return { state: 'failed', message: started.data?.message ?? started.data?.details?.message ?? null };
  }
  let answer = started.data;
  const uuid = answer?.details?.uuid;
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (answer?.status === 'merged') return { state: 'merged', sha: answer.details?.sha ?? null };
    if (answer?.status === 'failed') return { state: 'failed', message: answer.details?.message ?? null };
    // Pending (or enqueued, which a direct merge never is): ask again until the wait runs out.
    if (!uuid || Date.now() >= deadline) return { state: 'pending' };
    if (answer !== started.data) await sleep(pollMs);
    answer = (await api.request('GET', `/pulls/${pull.number}/merge-async/${encodeURIComponent(uuid)}`)).data;
  }
}

async function requiredCheckRuns(api, sha) {
  return api.paginate(`/commits/${sha}/check-runs?filter=latest`, 'check_runs');
}

function checkFailureReason(classification) {
  return classification.failed
    .map(({ name, run }) => `\`${name}\` finished with \`${run.conclusion ?? 'unknown'}\``)
    .join('; ');
}

/**
 * The newest pull_request run on a head of each required check's workflow (CHECK_WORKFLOWS), by check name,
 * and all the head's runs: one read with the workflow token (`actions: read`), made only while a required
 * check is pending or the front may be stalled. A run that skipped every job (a canonical run for another
 * label) was never going to create its gate, so it is passed over.
 */
async function requiredRuns(checksApi, sha) {
  const { data } = await checksApi.request('GET',
    `/actions/runs?head_sha=${encodeURIComponent(sha)}&event=pull_request&per_page=100`);
  const all = data?.workflow_runs ?? [];
  const newest = (file) => all.filter((run) => run.path === file && run.conclusion !== 'skipped')
    .sort((a, b) => Number(b.id) - Number(a.id))[0] ?? null;
  return { all, byCheck: Object.fromEntries(Object.keys(CHECK_WORKFLOWS).map((name) => [name, newest(CHECK_WORKFLOWS[name])])) };
}

// A pending check belongs to this completed Actions workflow, rather than an unrelated check with
// the same name or a previous workflow on the head. A success conclusion alone never passes a gate.
function orphanedCheck(check, run, sha) {
  return check && check.status !== 'completed' && check.app?.id === 15368 &&
    check.head_sha === sha && run?.head_sha === sha && run.status === 'completed' &&
    run.path === CHECK_WORKFLOWS[check.name] && Number.isSafeInteger(run.check_suite_id) &&
    check.check_suite?.id === run.check_suite_id;
}

function recoverableCheck(check, run, sha, now) {
  return run?.status === 'completed' && (!check || (orphanedCheck(check, run, sha) &&
    now - Date.parse(run.updated_at) >= CHECK_COMPLETION_GRACE_MS));
}

// How many times the queue re-runs a front's run that waited for the queue or was cancelled for the front.
const FRONT_RERUNS = 3;
const waitedForQueue = ({ check, run }) => !check && run.path === CHECK_WORKFLOWS['canonical-gate'] && run.conclusion === 'success';
// A job that failed on its own, not a gate failing for a cancelled job: a real failure, never re-run (B5).
async function failedOnItsOwn(checksApi, run) {
  const { data } = await checksApi.request('GET', `/actions/runs/${run.id}/jobs?per_page=100`);
  return (data?.jobs ?? []).some((job) => !GATE_JOBS.includes(job.name) && ['failure', 'timed_out'].includes(job.conclusion));
}

/**
 * A missing gate (#2715), or an Actions gate still pending five minutes after its workflow finished
 * (#3206), gets one full workflow retry. GitHub's run_attempt bounds retries across scans. A repeated
 * orphan or a refusal blocks with `checks`, so later PRs proceed. Checks are never marked successful.
 */
async function rescuePendingChecks(api, checksApi, pull, pending, runs, now = Date.now()) {
  const finished = pending.filter(({ name, run }) => recoverableCheck(run, runs.byCheck[name], pull.head.sha, now));
  if (!finished.length) return null;
  // Confirm both sides of an orphan: another workflow/retry may have started, or the check completed.
  const freshRuns = finished.some(({ run }) => run) ? await requiredRuns(checksApi, pull.head.sha) : runs;
  const current = classifyRequiredChecks(finished.map(({ name }) => name), await requiredCheckRuns(checksApi, pull.head.sha));
  const lacking = [];
  for (const { name, run: check } of current.pending) {
    const listed = freshRuns.byCheck[name];
    if (!recoverableCheck(check, listed, pull.head.sha, now)) continue;
    const { data: run } = await checksApi.request('GET', `/actions/runs/${listed.id}`);
    if (run.id === listed.id && Number.isSafeInteger(run.run_attempt) && run.run_attempt >= 1 &&
      recoverableCheck(check, run, pull.head.sha, now)) lacking.push({ name, check, run });
  }
  if (!lacking.length) return 'appeared';
  // Shown first: a canonical run re-run here reads this status to know the head is the front (#3791). Without
  // it the re-run would wait again and spend the head's one retry, so a failed write re-runs nothing this scan.
  if (!await showQueueState(checksApi, pull.head.sha, 'pending', `Next to merge; re-running ${lacking.map(({ name, check, run }) =>
    `${run.name} run ${run.id} (it ended ${run.conclusion} ${check ? 'with an orphaned' : 'without'} ${name})`).join(' and ')}`)) return 'unmarked';
  const what = ({ name, check, run }) => `\`${name}\` is ${check ? 'orphaned' : 'missing'}: [${run.name} run ${run.id}](${run.html_url}) ` +
    `ended \`${run.conclusion}\` on attempt ${run.run_attempt} ` +
    (check ? `but its check is still \`${check.status}\`` : 'without creating it');
  for (const item of lacking) {
    // Retry/block only the still-enrolled head we inspected. The rerun API has no expected-head guard;
    // a later push can only cause a redundant retry of the old run, never a merge of unchecked code.
    const fresh = (await api.request('GET', `/pulls/${pull.number}`)).data;
    if (fresh.state !== 'open' || fresh.head.sha !== pull.head.sha || fresh.draft || fresh.base.ref !== BASE_BRANCH ||
      fresh.head.repo?.full_name !== api.repository || !labelsFor(fresh).has(QUEUE_LABEL) || labelsFor(fresh).has(BLOCKED_LABEL)) return 'appeared';
    // A canonical run that only waited for the queue (#3791: it succeeded with its gate skipped) gets up to
    // FRONT_RERUNS re-runs: if the front changes before a re-run's scope reads the marker, it waits again
    // (#3792's round 2, B1), and only a new front, a real event, can do that. Anything else gets one.
    // A run cancelled before its gate existed (yieldRunners, or a person) is judged as rerunCancelled judges
    // one: a job that failed on its own blocks now, and otherwise it gets FRONT_RERUNS re-runs (#3823 round 3, B1, B2).
    const cancelled = item.run.conclusion === 'cancelled';
    if (cancelled && await failedOnItsOwn(checksApi, item.run)) {
      await blockPull(api, pull, 'checks', `${what(item)}, and a job in it failed. Push a fix`, checksApi);
      return 'blocked';
    }
    if (Number(item.run.run_attempt) > (waitedForQueue(item) || cancelled ? FRONT_RERUNS : 1)) {
      await blockPull(api, pull, 'checks', `${what(item)}. Re-run it, or push a fix`, checksApi);
      return 'blocked';
    }
    try {
      await api.request('POST', `/actions/runs/${item.run.id}/rerun`);
    } catch (error) {
      // A run already going again (an earlier scan's re-run, or a person's) is no refusal.
      const fresh = await checksApi.request('GET', `/actions/runs/${item.run.id}`).then(({ data }) => data, () => null);
      if (fresh && (fresh.status !== 'completed' || Number(fresh.run_attempt) > Number(item.run.run_attempt))) continue;
      await blockPull(api, pull, 'checks', `${what(item)}, and GitHub refused to re-run it (${error.message})`, checksApi);
      return 'blocked';
    }
    console.log(`Re-ran ${item.run.name} run ${item.run.id} for PR #${pull.number}: ${what(item)}.`);
  }
  return 'rerun';
}

const hhmm = (ms) => `${new Date(ms).toISOString().slice(11, 16)}Z`;

/**
 * Why the front, waiting for its `pending` checks, has made no progress for STALL_MS, or null. The clock
 * starts at the latest of its enrollment, its head's push (dated as the Verifier watchdog dates it: the PR's
 * creation, the head commit and the head's runs) and the last change to a pending check's run. Stalled is
 * a pending check with nothing of its workflow running, or a job of theirs queued for a runner (and not
 * started) for STALL_MS from the later of its creation and that clock; a running job is bounded by its own
 * timeout-minutes. Reads only for a front enrolled STALL_MS ago: the head's runs, the head commit while a
 * check has nothing running, and each going run's jobs.
 */
async function stallOf(checksApi, pull, queuedAt, pending, runsOf, now = Date.now()) {
  const latest = (...times) => Math.max(...times.map((time) => Date.parse(time)).filter(Number.isFinite));
  const old = (from) => now - from >= STALL_MS;
  if (!old(latest(queuedAt, pull.created_at))) return null;
  const runs = await runsOf();
  if (!runs) return null;
  const { all, byCheck } = runs;
  const theirs = [...new Set(pending.map(({ name }) => byCheck[name]).filter(Boolean))];
  let from = latest(queuedAt, pull.created_at, ...all.map((run) => run.created_at), ...theirs.map((run) => run.updated_at));
  if (!old(from)) return null;
  // Each pending check counts on its own: CI running doesn't cover a canonical run that never started (#2745's review).
  const idle = pending.filter(({ name }) => !byCheck[name] || byCheck[name].status === 'completed').map(({ name }) => name);
  if (idle.length) {
    const { data } = await checksApi.request('GET', `/git/commits/${encodeURIComponent(pull.head.sha)}`, { allowedStatuses: [404] });
    const since = Math.max(from, latest(data?.committer?.date));
    if (old(since)) return { since, cause: `nothing running for ${idle.join(', ')} on ${pull.head.sha.slice(0, 7)}` };
  }
  for (const run of theirs.filter((candidate) => candidate.status !== 'completed')) {
    const { data } = await checksApi.request('GET', `/actions/runs/${run.id}/jobs?per_page=100`);
    const jobs = data?.jobs?.length ? data.jobs : [run];
    const waiting = jobs.find((job) => ['queued', 'waiting', 'pending'].includes(job.status) && !job.runner_name &&
      old(Math.max(from, Date.parse(job.created_at))));
    if (waiting) {
      return { since: Date.parse(waiting.created_at), cause: `waiting for a runner since ${hhmm(waiting.created_at)}` +
        (waiting.labels?.length ? ` (labels: ${waiting.labels.join(', ')})` : '') };
    }
  }
  return null;
}

/**
 * The stalled-queue alarm: one open issue labeled STALL_LABEL while the front is stalled (stallOf), opened
 * once, edited when its front or cause changes, and closed by the next full re-read whose front isn't. The
 * workflow token writes it (`issues: write`), so it comes from github-actions[bot] and GitHub notifies
 * Drew, as it doesn't for the queue's own token, his account. Checked at the end of each full re-read in
 * the DIY mode: 1 read, and a write only on a change. A failed read or write is logged as an error.
 */
async function raiseStallAlarm(checksApi, stall) {
  try {
    const { data } = await checksApi.request('GET', `/issues?labels=${STALL_LABEL}&state=open&per_page=10`);
    const open = (Array.isArray(data) ? data : []).filter((issue) => !issue.pull_request);
    if (!stall) {
      for (const issue of open) {
        await checksApi.request('PATCH', `/issues/${issue.number}`, { body: { state: 'closed' } });
        console.log(`Closed #${issue.number}: the merge queue's front is no longer stalled.`);
      }
      return;
    }
    const title = `Merge queue stalled behind #${stall.number}: ${stall.cause}`;
    const body = `The merge queue's front, #${stall.number}, has waited for ${stall.checks.map((name) => `\`${name}\``).join(', ')} ` +
      `on ${stall.head.slice(0, 7)} since ${hhmm(stall.since)}, ${stall.cause}. The queue can't move it on its own, and ` +
      'the PRs behind it wait too. Re-run its runs, push to it, or remove `merge-queue` from it.\n\n' +
      'The queue checks this on every full re-read, at least every 12 minutes, and closes this issue once the front moves.';
    if (open[0]) {
      if (open[0].title !== title || open[0].body !== body) {
        await checksApi.request('PATCH', `/issues/${open[0].number}`, { body: { title, body } });
      }
      return;
    }
    await checksApi.request('POST', '/labels', { body: { name: STALL_LABEL, color: 'B60205',
      description: 'The merge queue\'s front has stalled' }, allowedStatuses: [422] });
    const { data: issue } = await checksApi.request('POST', '/issues', { body: { title, body, labels: [STALL_LABEL] } });
    console.log(`::warning::Opened #${issue?.number}: the merge queue is stalled behind #${stall.number}.`);
  } catch (error) {
    console.log(`::error::Could not raise or clear the stalled-queue alarm (${error.message}).`);
  }
}

// Scans in one run, each after the scan before it blocked the PR at the front.
const SCANS_PER_RUN = 5;

export async function processQueue(api, checksApi, requiredChecks, actorId, mergeOptions = {}) {
  const nativeQueue = await nativeQueueConfiguration(api);
  if (nativeQueue) {
    await processNativeQueue(api, checksApi, actorId, nativeQueue, requiredChecks,
      mergeOptions.reread === undefined ? 'all' : mergeOptions.reread, mergeOptions.markSha ?? null, mergeOptions.threads === true);
    return;
  }
  // A block's own label used to start the run that moved on to the next PR. It starts none now
  // (changeLabel), so the run that blocked the PR at the front scans again. A scan never takes a PR an
  // earlier scan in this run took, even while the list of open PRs doesn't show its block yet, and the
  // bound keeps the run inside its timeout; the schedule covers the rest.
  const taken = new Set();
  // A full re-read also judges whether the front has stalled (stallOf), then raises or clears the alarm.
  const alarm = mergeOptions.alarm ? { stall: null } : null;
  for (let scan = 1; scan <= SCANS_PER_RUN; scan += 1) {
    // Only the run's first scan re-reads blocked PRs; a rescan after a block reads none.
    const options = { ...mergeOptions, alarm, ...(scan === 1 ? {} : { reread: null, markSha: null }) };
    const picked = await scanQueue(api, checksApi, requiredChecks, actorId, options, taken);
    if (picked === null) break;
    taken.add(picked.number);
    // A PR found waiting right before its update or merge is passed over like a blocked one: the run scans again.
    if (picked.waiting) continue;
    const { data } = await api.request('GET', `/pulls/${picked.number}`);
    if (!labelsFor(data).has(BLOCKED_LABEL)) break;
  }
  if (alarm && !alarm.unknown) await raiseStallAlarm(checksApi, alarm.stall);
}

/**
 * Lifts the block on each queued PR whose approval now covers its head, whose cause is gone (blockCleared),
 * or that something retried since (retriedSinceBlock), in both queue modes: a coalesced run's own event may
 * never run. Only the PRs `reread` names are read: 'all' on a scan with no event (the schedule, the Circuit
 * clock or a manual run), else the event's own PR (its number, or the head a status names). Each costs 4
 * calls on the queue's token (the PR, its events twice, its comments), and a PR outside the scope none: at
 * 10 blocked PRs, 10 full re-reads and 30 scans an hour, at most about 520, against about 1,200 before (S16 PR 3).
 * A failed read keeps the block. A PR this run already took was just blocked.
 */
async function retryBlockedPulls(api, checksApi, pulls, requiredChecks, actorId, taken = new Set(), reread = 'all', markSha = null, threads = false) {
  for (const blocked of pulls.filter((pull) => labelsFor(pull).has(BLOCKED_LABEL) && !taken.has(pull.number) && inScope(pull, reread))) {
    try {
      const current = (await api.request('GET', `/pulls/${blocked.number}`)).data;
      if (!labelsFor(current).has(QUEUE_LABEL) || !labelsFor(current).has(BLOCKED_LABEL)) continue;
      const authorization = await reconcileAuthorization(api, current, actorId);
      if (authorization.state !== 'authorized') continue;
      const block = latestBlockIn(authorization.comments ?? [], actorId);
      let runs = null;
      const checkRuns = async () => (runs ??= await requiredCheckRuns(checksApi, current.head.sha));
      // An approval or growth block lifts once an approval covers the head, whoever recorded it: the
      // record-approval job can finish after its grace ran out, and a relabel can come before the block.
      const retry = block?.head === current.head.sha && ['approval-required', 'grown'].includes(block.kind)
        ? 'an approval now covers its head'
        : await blockCleared(checksApi, current, block, requiredChecks, authorization, checkRuns, api, threads) ? 'its cause is gone'
        : await retriedSinceBlock(current, block, blocked.events ?? [], requiredChecks, checkRuns);
      if (!retry) continue;
      await removeLabel(api, current.number, BLOCKED_LABEL);
      blocked.labels = blocked.labels.filter((label) => label.name !== BLOCKED_LABEL);
      console.log(`Retrying blocked PR #${current.number}: ${retry} since the block.`);
    } catch (error) {
      // Never lift a block on a read that failed (a 403, a 429 or a 5xx): it stays for a later scan.
      console.log(`Kept the block on PR #${blocked.number}: a read failed (${error.message}).`);
    }
  }
  if (reread !== 'all' || !markSha) return;
  try {
    await checksApi.request('POST', `/statuses/${encodeURIComponent(markSha)}`, {
      body: { state: 'success', context: REREAD_CONTEXT, description: 'The merge queue re-read every blocked PR\'s cause' },
    });
  } catch (error) {
    // Every scan does the full re-read while the mark can't be left, so a stuck one must show (#2720).
    console.log(`::error::Could not leave the full re-read's mark (${error.message}); the next scan re-reads every PR.`);
  }
}

/**
 * Which blocked PRs this run re-reads the cause of (retryBlockedPulls), from one read of main's status:
 * 'all' on a scan with no event (the schedule, the Circuit clock or a manual run), and on an event scan
 * when no full re-read has left its mark for REREAD_STALE_MS, since coalescing can replace scheduled scans
 * under a steady stream of events; else the event's own PR (its number, or the head a status names).
 * `markSha` is main's head, where a full re-read leaves its mark; a failed read means a full re-read.
 * `alarm` says the run also judges whether the front has stalled, which a full re-read does.
 */
export async function rereadScope(checksApi, event, eventName, now = Date.now()) {
  let sha = null;
  let mark = null;
  try {
    const { data } = await checksApi.request('GET', `/commits/${encodeURIComponent(BASE_BRANCH)}/status`);
    sha = data?.sha ?? null;
    mark = data?.statuses?.find((status) => status.context === REREAD_CONTEXT);
  } catch (error) {
    console.log(`::error::Could not read the last full re-read (${error.message}); this scan re-reads every blocked PR.`);
  }
  const fresh = now - Date.parse(mark?.updated_at ?? mark?.created_at) < REREAD_STALE_MS;
  const reread = ['schedule', 'workflow_dispatch'].includes(eventName) || !fresh ? 'all'
    : eventPullNumber(event) ?? event.sha ?? null;
  return { reread, markSha: reread === 'all' ? sha : null, alarm: reread === 'all' };
}

// One pass: clear stale approval blocks, pick the first PR whose verdict lets it move (other than those
// in `taken`), and advance it. Returns that PR's number, or null when none could move.
async function scanQueue(api, checksApi, requiredChecks, actorId, mergeOptions, taken = new Set()) {
  const reread = mergeOptions.reread === undefined ? 'all' : mergeOptions.reread;
  // On when the ruleset requires resolved conversations (main sets it from requiresThreadResolution).
  const threads = mergeOptions.threads === true;
  const pulls = await queuedPulls(api, reread);
  await retryBlockedPulls(api, checksApi, pulls, requiredChecks, actorId, taken, reread, mergeOptions.markSha ?? null, threads);
  const active = pulls.filter((pull) => !labelsFor(pull).has(BLOCKED_LABEL) && !taken.has(pull.number));
  console.log(
    `Queue contains ${pulls.length} PR(s): ${active.length} active, ` +
      `${pulls.length - active.length} blocked.`,
  );
  // A PR still waiting for its verdict does not hold up the PRs queued behind it.
  let candidate = null;
  const blocked = new Set();
  for (const queued of active) {
    // Reconciled first: a queue update whose event was lost gets its transition back, so the head it
    // came from still speaks for it (a standing approval never reaches the recovery below otherwise).
    const authorization = await reconcileAuthorization(api, queued, actorId);
    if (authorization.state === 'recording') {
      await showRecording(checksApi, queued);
      continue;
    }
    // Nor does a PR waiting for a PR it says it's stacked on; a failed verdict still blocks it (#3836).
    if (await waitsForParents(api, checksApi, queued)) {
      // A failed conversation read leaves the parent wait showing: that is what holds this PR.
      const verdict = await verifyGate(api, checksApi, queued, authorization, { behind: true });
      if (verdict === 'blocked' || (verdict === 'open' && threads && authorization.state === 'authorized' &&
        await threadsGate(api, checksApi, queued, authorization) === 'blocked')) blocked.add(queued);
      continue;
    }
    if (await verifyGate(api, checksApi, queued, authorization) === 'open') {
      // Read before the front is chosen, so a PR with an open conversation gets no update or CI (#3995).
      const gate = threads && authorization.state === 'authorized' ? await threadsGate(api, checksApi, queued, authorization) : 'open';
      if (gate === 'blocked') {
        blocked.add(queued);
        continue;
      }
      if (gate === 'unknown') {
        await showQueueState(checksApi, queued.head.sha, 'pending', THREADS_UNREAD);
        continue;
      }
      candidate = queued;
      break;
    }
  }
  if (!candidate) return null;
  // Every PR behind the front has its verdict read too: a FAIL is blocked now, not when the PR nears the
  // front, so its builder can push the fix meanwhile (#3836; #3826, #3759 and #3788 waited on a relabel).
  for (const behind of active.slice(active.indexOf(candidate) + 1)) {
    const authorization = await reconcileAuthorization(api, behind, actorId);
    let gate = 'open';
    if (authorization.state === 'authorized') {
      gate = await verifyGate(api, checksApi, behind, authorization, { behind: true });
      if (gate === 'open' && threads) gate = await threadsGate(api, checksApi, behind, authorization);
    }
    if (gate === 'blocked') {
      blocked.add(behind);
      continue;
    }
    await showQueueState(checksApi, behind.head.sha, 'pending',
      gate === 'unknown' ? THREADS_UNREAD : `Queued behind #${candidate.number}`);
  }
  // A blocked PR's runs are its fix's checks: never cancelled.
  await yieldRunners(api, checksApi, active.filter((pull) => pull !== candidate && !blocked.has(pull)), candidate);
  const result = await advancePull(api, checksApi, requiredChecks, actorId, mergeOptions, candidate);
  return { number: candidate.number, waiting: result === 'waiting' };
}

// CI and Canonical PostgreSQL, the workflows that hold the CI host's ci-test and ci-heavy runners.
const RUNNER_WORKFLOWS = [CHECK_WORKFLOWS['ci-gate'], CHECK_WORKFLOWS['canonical-gate']];
// The required checks that are gate jobs: each fails when a job it needs was cancelled, so it says nothing.
const GATE_JOBS = ['ci-gate', 'canonical-gate'];

/**
 * The front gets the runners (#3813). The queue updates each PR with main before it merges it, and CI runs
 * again on that head, so CI still going on another enrolled PR's head is thrown away; meanwhile it holds the
 * CI host's runners, and the front waited behind it for up to an hour on Dec 9. Each such run is cancelled;
 * it runs again when that PR is the front (rerunCancelled). A failure here only costs runner time, so it
 * never stops the scan.
 *
 * Each PR is read again first, so one blocked earlier in this scan keeps its runs: a fix pushed to a blocked
 * PR needs its CI to clear the block (#3792's round 3, B4). Runs are listed by SHA, so a run on the front's
 * own head, or one GitHub ties to another PR, is never cancelled (B1).
 */
async function yieldRunners(api, checksApi, pulls, front) {
  for (const pull of pulls) {
    try {
      const fresh = (await api.request('GET', `/pulls/${pull.number}`)).data;
      if (fresh.state !== 'open' || fresh.head.sha !== pull.head.sha || !labelsFor(fresh).has(QUEUE_LABEL) ||
        labelsFor(fresh).has(BLOCKED_LABEL) || pull.head.sha === front.head.sha) continue;
      const { all } = await requiredRuns(checksApi, pull.head.sha);
      for (const run of all) {
        const others = (run.pull_requests ?? []).map(({ number }) => number);
        if (run.status === 'completed' || !RUNNER_WORKFLOWS.includes(run.path) || (run.head_sha && run.head_sha !== pull.head.sha) ||
          others.some((number) => number !== pull.number)) continue; // shared with any other PR (#3823 round 1, B1)
        await api.request('POST', `/actions/runs/${run.id}/cancel`);
        console.log(`Cancelled ${run.name} run ${run.id} on #${pull.number} (${pull.head.sha.slice(0, 7)}): #${front.number} is the front.`);
      }
    } catch (error) {
      console.log(`Could not free #${pull.number}'s runners for the front: ${error.message}`);
    }
  }
}

/**
 * The front's required checks failed only because their runs were cancelled, by yieldRunners while another
 * PR was the front or by a person: re-run them, at most FRONT_RERUNS times, instead of blocking. 'rerun'
 * when it re-ran them or will try again next scan; 'waiting' while a re-run it asked for hasn't finished, so
 * its gate still shows the old failure (#3792's round 3, B2); null when the checks really failed. A run
 * with a job that failed on its own, not a gate failing for a cancelled job, is a real failure (B5).
 */
async function rerunCancelled(api, checksApi, pull, failed) {
  const runs = await requiredRuns(checksApi, pull.head.sha);
  // Each failed gate's own run, by its check suite: a newer run that only waited for the queue (its gate
  // skipped) is the newest run of the workflow but not the one this gate failed in (#3823 round 3, B3).
  const named = failed.map(({ name, run: check }) => runs.all.find((run) => Number.isSafeInteger(run.check_suite_id) &&
    run.check_suite_id === check?.check_suite?.id) ?? runs.byCheck[name]);
  if (named.some((run) => !run)) return null;
  // Each run on its own (#3823 round 1, B2): one re-run can start a scan before another is posted.
  const unique = [...new Map(named.map((run) => [run.id, run])).values()];
  const going = [];
  const toRerun = [];
  for (const run of unique) {
    if (run.status !== 'completed' && Number(run.run_attempt) > 1) { going.push(run); continue; }
    if (run.status !== 'completed' || run.conclusion !== 'cancelled' || Number(run.run_attempt) > FRONT_RERUNS) return null;
    if (await failedOnItsOwn(checksApi, run)) return null;
    toRerun.push(run);
  }
  if (!toRerun.length) return 'waiting';
  if (!await showQueueState(checksApi, pull.head.sha, 'pending',
    `Next to merge; re-running cancelled ${toRerun.map((run) => `${run.name} run ${run.id}`).join(' and ')}`)) return 'rerun';
  for (const run of toRerun) {
    try {
      await api.request('POST', `/actions/runs/${run.id}/rerun`);
    } catch (error) {
      // GitHub may have taken the re-run and lost its answer: a run going again, or on a later attempt, is
      // that re-run, so the PR waits for it rather than being blocked (#3823 round 3, B4).
      const fresh = await checksApi.request('GET', `/actions/runs/${run.id}`).then(({ data }) => data, () => null);
      if (fresh && (fresh.status !== 'completed' || Number(fresh.run_attempt) > Number(run.run_attempt))) continue;
      throw error;
    }
  }
  console.log(`Re-ran cancelled ${toRerun.map((run) => run.id).join(', ')} for PR #${pull.number}, the front.`);
  return 'rerun';
}

// One transition for the PR at the front: block it, update it with main, wait for its checks, or merge.
async function advancePull(api, checksApi, requiredChecks, actorId, mergeOptions, candidate) {
  let pull = (await api.request('GET', `/pulls/${candidate.number}`)).data;
  console.log(`Processing PR #${pull.number}: ${pull.title}`);
  if (!labelsFor(pull).has(QUEUE_LABEL) || labelsFor(pull).has(BLOCKED_LABEL)) return;
  let authorization = await reconcileAuthorization(api, pull, actorId);
  if (authorization.state === 'invalid') {
    await blockUnauthorizedPull(api, pull, checksApi, authorization);
    return;
  }
  if (authorization.state === 'recording') await showRecording(checksApi, pull);
  if (unsettled(authorization.state)) return;
  if (pull.draft) {
    await blockPull(api, pull, 'draft', 'the pull request is still a draft', checksApi);
    await recheckBlock(api, checksApi, pull);
    return;
  }
  if (pull.head.repo?.full_name !== api.repository) {
    await blockPull(api, pull, 'fork', 'cross-repository pull requests are not eligible for automated branch writes', checksApi);
    return;
  }
  pull = await waitForMergeability(api, pull);
  if (pull.mergeable === null) {
    console.log(
      `GitHub is still computing mergeability for PR #${pull.number} after retries; ` +
        'the next scheduled queue run will try again.',
    );
    await showQueueState(checksApi, pull.head.sha, 'pending', 'Next to merge; GitHub is still computing mergeability');
    return;
  }
  if (pull.mergeable === false || pull.mergeable_state === 'dirty') {
    await blockPull(api, pull, 'conflict', CONFLICT_REASON, checksApi);
    return;
  }

  let comparison = await compareWithBase(api, pull);
  if (comparison.behind_by > 0) {
    const result = await updateBranch(api, pull, authorization, comparison.baseSha, actorId, checksApi);
    if (result === 'waiting') return result;
    if (result === 'updated') {
      await showQueueState(checksApi, pull.head.sha, 'pending',
        `Next to merge; updating with ${BASE_BRANCH}, CI reruns on the new head`);
    }
    if (result === 'rejected') {
      pull = (await api.request('GET', `/pulls/${pull.number}`)).data;
      if (pull.mergeable === false || pull.mergeable_state === 'dirty') {
        await blockPull(api, pull, 'conflict', `GitHub could not update it with current \`${BASE_BRANCH}\``, checksApi);
      } else {
        console.log(`PR #${pull.number} changed while its branch was being updated; retrying later.`);
      }
    }
    return;
  }

  const checkedHeadSha = pull.head.sha;
  const checkRuns = await requiredCheckRuns(checksApi, pull.head.sha);
  const checks = classifyRequiredChecks(requiredChecks, checkRuns);
  if (checks.state === 'pending') {
    const names = checks.pending.map(({ name }) => name);
    console.log(`PR #${pull.number} is waiting for: ${names.join(', ')}.`);
    // A failed read leaves the front waiting, as before, and the alarm as it was.
    const { alarm } = mergeOptions;
    const failed = (what) => (error) => {
      console.log(`::error::Could not ${what} for PR #${pull.number} (${error.message}); it waits.`);
      if (alarm) alarm.unknown = true;
      return null;
    };
    let runs;
    const runsOf = async () => (runs !== undefined ? runs
      : (runs = await requiredRuns(checksApi, pull.head.sha).catch(failed('read the runs on its head'))));
    const rescue = await runsOf()
      ? await rescuePendingChecks(api, checksApi, pull, checks.pending, runs, mergeOptions.now)
        .catch(failed('confirm its pending checks')) : null;
    if (rescue === 'rerun' || rescue === 'blocked') return;
    // A marker GitHub refused re-ran nothing and judged nothing: the alarm stays as it was (#3822 round 1, B3).
    if (rescue === 'unmarked' && alarm) alarm.unknown = true;
    // A check that appeared since the first read is progress, and the reads above are stale: no stall (#2745's review).
    const stall = alarm && rescue !== 'appeared' && rescue !== 'unmarked' ? await stallOf(checksApi, pull, candidate.queuedAt, checks.pending, runsOf,
      mergeOptions.now).catch(failed('judge whether it has stalled')) : null;
    if (alarm) alarm.stall = stall && { ...stall, number: pull.number, head: pull.head.sha, checks: names };
    // A stall shows on the front until the next full re-read, the only scan that judges one.
    await showQueueState(checksApi, pull.head.sha, 'pending', stall ? `Stalled: ${stall.cause}; see the ${STALL_LABEL} issue`
      : `Next to merge; waiting for ${names.join(', ')} on ${pull.head.sha.slice(0, 7)}`, alarm ? null : /^Stalled: /);
    return;
  }
  if (checks.state === 'failed') {
    // A failed read here blocks as before: the checks did fail.
    const cancelled = await rerunCancelled(api, checksApi, pull, checks.failed).catch((error) => {
      console.log(`Could not re-run #${pull.number}'s cancelled checks: ${error.message}`);
      return null;
    });
    if (cancelled === 'waiting') {
      await showQueueState(checksApi, pull.head.sha, 'pending', `Next to merge; waiting for the re-run of ${checks.failed.map(({ name }) => name).join(', ')}`);
      return;
    }
    if (cancelled) return;
    await blockPull(api, pull, 'checks', checkFailureReason(checks), checksApi);
    await recheckBlock(api, checksApi, pull, checks.failed);
    return;
  }

  pull = (await api.request('GET', `/pulls/${pull.number}`)).data;
  if (!labelsFor(pull).has(QUEUE_LABEL) || labelsFor(pull).has(BLOCKED_LABEL)) return;
  if (pull.head.sha !== checkedHeadSha) return;
  authorization = await reconcileAuthorization(api, pull, actorId);
  if (authorization.state === 'invalid') {
    await blockUnauthorizedPull(api, pull, checksApi, authorization);
    return;
  }
  if (authorization.state === 'recording') await showRecording(checksApi, pull);
  if (unsettled(authorization.state)) return;
  // An approval recovered during this run skipped the check above; never merge without a verdict.
  if (await verifyGate(api, checksApi, pull, authorization) !== 'open') return;
  comparison = await compareWithBase(api, pull);
  if (comparison.behind_by > 0) return updateBranch(api, pull, authorization, comparison.baseSha, actorId, checksApi);
  if (await waitsNow(api, checksApi, pull.number)) return 'waiting'; // the guard on the merge, as on each update

  const merge = await mergePull(api, pull, mergeOptions);
  if (merge.state === 'merged') {
    console.log(`Squash-merged PR #${pull.number}: ${merge.sha ?? 'merged'}`);
    return;
  }
  if (merge.state === 'pending') {
    console.log(`GitHub is still merging PR #${pull.number}; the next queue run will see it land or ask again.`);
    await showQueueState(checksApi, pull.head.sha, 'pending', 'Merging');
    return;
  }

  pull = (await api.request('GET', `/pulls/${pull.number}`)).data;
  comparison = await compareWithBase(api, pull);
  if (comparison.behind_by > 0) {
    authorization = await authorizationState(api, pull, actorId);
    return authorization.state === 'authorized'
      ? updateBranch(api, pull, authorization, comparison.baseSha, actorId, checksApi) : undefined;
  }
  const message = merge.message ?? 'GitHub reported that the PR is not mergeable';
  await blockPull(
    api,
    pull,
    'rules',
    `${message}. Resolve any open review conversations or other branch-rule blockers`,
    checksApi,
  );
  // GitHub can refuse the merge because a required check was re-run after the read above; a newer run
  // of any required check retries the block, as for a checks block (#2720's review).
  await recheckBlock(api, checksApi, pull, requiredChecks.map((name) => ({ name,
    run: checkRuns.filter((check) => check.name === name).sort((a, b) => Number(b.id) - Number(a.id))[0] })));
}

// When this run was created, which is no earlier than its event (recordApproval). Null when unreadable.
async function runCreatedAt(checksApi) {
  try {
    return (await checksApi.request('GET', `/actions/runs/${process.env.GITHUB_RUN_ID}`)).data?.created_at ?? null;
  } catch (error) {
    console.log(`Could not read this run's creation time (${error.message}); the label counts only while it is the latest.`);
    return null;
  }
}

async function resolveActorId(api) {
  try {
    const id = (await api.request('GET', '/user')).data?.id;
    if (id) return id;
  } catch (error) {
    // GitHub App installation tokens cannot call GET /user (HTTP 403); resolve `<buildersSlug>[bot]` instead.
    const slug = CIRCUIT_CONFIG.identities?.buildersSlug;
    if (!slug) throw error;
    const bot = (await api.request('GET', `${api.baseUrl}/users/${encodeURIComponent(`${slug}[bot]`)}`)).data;
    if (bot?.id) return bot.id;
    throw error;
  }
  throw new Error('GitHub automation token actor id is required');
}

async function main() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const checksToken = process.env.GH_CHECKS_TOKEN || token;
  const repository = process.env.GITHUB_REPOSITORY || CIRCUIT_CONFIG.repo;
  if (!token) throw new Error('GH_TOKEN is required');
  if (!checksToken) throw new Error('GH_CHECKS_TOKEN is required');
  if (!repository) throw new Error('GITHUB_REPOSITORY is required');

  const rulesetPath = process.env.MERGE_QUEUE_RULESET_PATH
    ? path.resolve(process.env.MERGE_QUEUE_RULESET_PATH)
    : path.join(process.cwd(), '.github/rulesets/main.json');
  const ruleset = fs.existsSync(rulesetPath) ? JSON.parse(fs.readFileSync(rulesetPath, 'utf8')) : null;
  const requiredChecks = queueRequiredChecks(ruleset);
  const event = process.env.GITHUB_EVENT_PATH
    ? JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
    : {};
  const api = new GitHubApi({
    token,
    repository,
    baseUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
  });
  const checksApi = new GitHubApi({
    token: checksToken,
    repository,
    baseUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
  });

  if (process.argv[2] === 'record-approval') {
    const actorId = await resolveActorId(api);
    await recordApproval(api, event, actorId, { eventAt: await runCreatedAt(checksApi) });
    return;
  }
  await ensureLabel(api, QUEUE_LABEL, '0E8A16', 'Merge sequentially after required checks pass');
  await ensureLabel(api, BLOCKED_LABEL, 'D93F0B', 'Merge queue needs a code, conflict, or policy fix');
  // The queue's own label changes go through the workflow token, whose events wake nothing (changeLabel).
  api.labels = checksApi;
  const actorId = await resolveActorId(api);
  await handleQueueEvent(api, event, actorId);
  // Every blocked PR's cause on a scan with no event or when the last full re-read is stale; else the
  // event's own PR's (rereadScope).
  await processQueue(api, checksApi, requiredChecks, actorId,
    { ...await rereadScope(checksApi, event, process.env.GITHUB_EVENT_NAME), threads: requiresThreadResolution(ruleset) });
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    console.error(`DIY merge queue failed: ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}
