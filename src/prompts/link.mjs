#!/usr/bin/env node
/**
 * src/prompts/link.mjs: report-only `prompt-link` check for open PRs.
 *
 *   circuit prompt-link [--effective-at <iso>] [--trial-pr <n>]...
 *
 * Evaluates every open PR against the canonical prompt records on its linked
 * issues (`Part of #<issue>[, slice #<n>]`) and sets `prompt-link (#<pr>)`
 * commit status on the PR head whenever the status changes.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import { globToRegExp } from '../tools/pr-size-and-areas.mjs';
import { githubApi, parseRecord, PERMALINK, trusted } from './record.mjs';

const DEFAULT_EXEMPT_BRANCHES = ['automation/*', 'dependabot/*', 'renovate/*'];
const DEFAULT_DOCS_URL = 'https://github.com/ShareDot/circuit/blob/main/docs/circuit/PROMPT_RECORDS.md';

// A line of the record's text that quotes the user (`> ...`).
const QUOTED = /^[ \t]*>[ \t]*\S/m;

const recordsOf = (comments, buildersSlug, approverIds = []) => comments
  .filter((comment) => trusted(comment, buildersSlug, approverIds))
  .map((comment) => ({ ...parseRecord(comment.body), comment }))
  .filter((rec) => rec.kind);

export function isExemptBranch(branch, exemptBranches = DEFAULT_EXEMPT_BRANCHES) {
  const ref = String(branch ?? '');
  return (Array.isArray(exemptBranches) ? exemptBranches : DEFAULT_EXEMPT_BRANCHES)
    .map((pattern) => globToRegExp(String(pattern).endsWith('/*') ? `${String(pattern).slice(0, -2)}/**` : String(pattern)))
    .some((re) => re.test(ref));
}

/**
 * Extract the issues named by a PR body, slice first:
 * `Part of #2571, slice #2572` -> `[2572, 2571]`.
 */
export function partOf(body) {
  const match = /^Part of #(\d+)(?:, slice #(\d+))?/m.exec(String(body ?? ''));
  return match ? [match[2], match[1]].filter(Boolean).map(Number) : [];
}

/** Follow an origin chain of at most three hops to quoted user text: `{ ok, edited?, why? }`. */
export async function resolveOrigin(url, { repo, getComment, isPull = async () => false, buildersSlug = 'circuit-builders', approverIds = [] }) {
  const seen = new Set();
  let edited = false;
  for (let hop = 0; hop < 3; hop += 1) {
    const link = PERMALINK.exec(url ?? '');
    if (!link || link[1].toLowerCase() !== repo.toLowerCase()) {
      return { ok: false, why: 'its origin is not a comment in this repository' };
    }
    if (seen.has(link[3])) return { ok: false, why: 'its origin chain has a cycle' };
    seen.add(link[3]);
    const comment = await getComment(link[3]);
    // Prompt records live on issues only, never on PR comment threads.
    const rec = comment
      && String(comment.issue_url).endsWith(`/issues/${link[2]}`)
      && trusted(comment, buildersSlug, approverIds)
      && !(await isPull(Number(link[2])))
      && parseRecord(comment.body);
    if (!rec || !['initial', 'decision'].includes(rec.kind) || rec.status === 'not-found') {
      return { ok: false, why: 'its origin is gone or is no initial or decision record' };
    }
    if (!rec.origin && (rec.text === 'withheld' || !QUOTED.test(rec.words))) {
      return { ok: false, why: 'its origin quotes no text' };
    }
    edited ||= comment.updated_at !== comment.created_at;
    if (!rec.origin) return { ok: true, edited };
    url = rec.origin;
  }
  return { ok: false, why: 'its origin chain is longer than three hops' };
}

/** Evaluate a single PR's prompt-link outcome: `{ outcome, why }`. */
export async function evaluate(
  pr,
  {
    issues,
    effectiveAt,
    trialPrs = [],
    repo,
    getComment,
    isPull,
    buildersSlug = 'circuit-builders',
    approverIds = [],
    exemptBranches = DEFAULT_EXEMPT_BRANCHES,
  },
) {
  if (isExemptBranch(pr.head.ref, exemptBranches)) return { outcome: 'exempt', why: 'automation branch' };
  if (!effectiveAt && !trialPrs.includes(pr.number)) {
    return { outcome: 'not-in-effect', why: 'prompt records are not yet in effect' };
  }
  const numbers = partOf(pr.body);
  if (!numbers.length) return { outcome: 'missing', why: 'no `Part of #<issue>` line' };
  if (effectiveAt && Date.parse(issues.get(numbers[0]).created_at) < Date.parse(effectiveAt)) {
    return { outcome: 'exempt', why: `#${numbers[0]} predates the rule` };
  }
  const wants = new Set([`pr:${pr.number}`, `branch:${pr.head.ref}`]);
  const found = [];
  for (const number of numbers) {
    const records = recordsOf(issues.get(number).comments, buildersSlug, approverIds);
    const initials = [
      ...new Map(
        records
          .filter((rec) => rec.kind === 'initial' && (rec.origin || rec.status || rec.text === 'withheld' || rec.words.trim()))
          .map((rec) => [`${rec.id} ${rec.origin ?? ''}`, rec]),
      ).values(),
    ];
    if (initials.length > 1) return { outcome: 'conflict', why: `#${number} has ${initials.length} initial records` };
    const dispatches = records.filter((rec) => rec.kind === 'dispatch' && rec.targets.some((target) => wants.has(target)));
    for (const rec of [...dispatches, ...initials]) {
      if (rec.kind === 'dispatch' && !rec.origin) return { outcome: 'conflict', why: `a dispatch on #${number} has no origin` };
      const origin = rec.origin && await resolveOrigin(rec.origin, { repo, getComment, isPull, buildersSlug, approverIds });
      if (origin && !origin.ok) {
        return {
          outcome: 'conflict',
          why: `${rec.kind === 'dispatch' ? 'a dispatch on' : 'the initial record on'} #${number}: ${origin.why}`,
        };
      }
      found.push({ number, record: rec, origin });
    }
  }
  const edited = ({ record: rec, origin }) => (rec.comment.updated_at !== rec.comment.created_at ? ' (edited)' : '')
    + (origin?.edited ? ' (origin edited)' : '');
  const dispatch = found.find(({ record: rec }) => rec.kind === 'dispatch');
  if (dispatch) return { outcome: 'linked', why: `dispatch on #${dispatch.number}${edited(dispatch)}` };
  const initials = found.filter(({ record: rec }) => rec.kind === 'initial');
  const chosen = initials.find(({ record: rec }) => rec.status !== 'not-found');
  const { number, record: initial } = chosen ?? {};
  if (!initial) {
    return initials.length
      ? { outcome: 'not-found', why: `#${initials[0].number}'s prompt is recorded as not found` }
      : { outcome: 'missing', why: `no prompt record on #${numbers.join(' or #')}` };
  }
  const note = edited(chosen);
  if (initial.origin) return { outcome: 'linked', why: `#${number} links its prompt${note}` };
  if (initial.recovered) return { outcome: 'recovered', why: `#${number}'s prompt was recovered${note}` };
  if (initial.text === 'withheld') return { outcome: 'withheld', why: `#${number}'s prompt is withheld${note}` };
  return { outcome: 'captured', why: `#${number} records the prompt${note}` };
}

const FAILING = new Set(['missing', 'conflict']);

/**
 * Evaluate every open PR and post `prompt-link (#<pr>)` commit status on its head
 * whenever the status changed. Returns the evaluated results array.
 */
export async function check(
  api,
  {
    repo,
    effectiveAt = null,
    trialPrs = [],
    buildersSlug = 'circuit-builders',
    approverIds = [],
    exemptBranches = DEFAULT_EXEMPT_BRANCHES,
    docsUrl = DEFAULT_DOCS_URL,
    log = console.log,
  },
) {
  const issueCache = new Map();
  const issue = async (number) => {
    if (!issueCache.has(number)) {
      issueCache.set(
        number,
        Promise.all([api.get(`/issues/${number}`), api.paginate(`/issues/${number}/comments`)])
          .then(([data, comments]) => {
            if (!data) throw new Error(`#${number} is gone`);
            return {
              created_at: data.created_at,
              comments: data.pull_request ? [] : comments,
              isPull: Boolean(data.pull_request),
            };
          }),
      );
    }
    return issueCache.get(number);
  };
  const getComment = (id) => api.get(`/issues/comments/${id}`);
  const isPull = async (number) => (await issue(number)).isPull;
  const results = [];
  const judged = (pr) => Boolean(effectiveAt) || trialPrs.includes(pr.number);
  if (!effectiveAt && !trialPrs.length) return results;

  for (const pr of await api.paginate('/pulls?state=open')) {
    const context = `prompt-link (#${pr.number})`;
    if (!judged(pr)) {
      results.push({ pr: pr.number, outcome: 'not-in-effect' });
      log(`#${pr.number}: not-in-effect, no status posted`);
      continue;
    }
    let verdict;
    try {
      const issues = new Map(await Promise.all(partOf(pr.body).map(async (number) => [number, await issue(number)])));
      const { outcome, why } = await evaluate(pr, {
        issues,
        effectiveAt,
        trialPrs,
        repo,
        getComment,
        isPull,
        buildersSlug,
        approverIds,
        exemptBranches,
      });
      verdict = {
        pr: pr.number,
        outcome,
        state: FAILING.has(outcome) ? 'failure' : 'success',
        description: `${outcome}: ${why}`.slice(0, 140),
      };
      const current = (await api.paginate(`/commits/${pr.head.sha}/statuses`)).find((status) => status.context === context);
      if (current?.state === verdict.state && current?.description === verdict.description) {
        results.push({ pr: pr.number, outcome, state: verdict.state });
        log(`#${pr.number}: ${verdict.description}`);
        continue;
      }
    } catch (error) {
      results.push({ pr: pr.number, outcome: 'unreadable' });
      log(`#${pr.number}: unreadable, no status posted (${error.message})`);
      continue;
    }
    try {
      const { outcome, state, description } = verdict;
      await api.post(`/statuses/${pr.head.sha}`, {
        state,
        context,
        description,
        target_url: docsUrl,
      });
      results.push({ pr: pr.number, outcome, state });
      log(`#${pr.number}: ${description}`);
    } catch (error) {
      results.push({ pr: pr.number, outcome: 'write-failed' });
      log(`#${pr.number}: status not written (${error.message})`);
    }
  }

  const failedWrites = results.filter((result) => result.outcome === 'write-failed');
  if (failedWrites.length) {
    throw new Error(`${failedWrites.length} status write(s) failed (#${failedWrites.map((r) => r.pr).join(', #')}); their old statuses may be stale`);
  }
  const judgedResults = results.filter((result) => result.outcome !== 'not-in-effect');
  if (judgedResults.length && judgedResults.every((result) => result.outcome === 'unreadable')) {
    throw new Error(`all ${judgedResults.length} PRs were unreadable; no status posted`);
  }
  return results;
}

export async function runCli(argv = process.argv.slice(2), { cwd = process.cwd(), env = process.env, log = console.log } = {}) {
  const cfg = loadConfig({ cwd, env });
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (!token) throw new Error('no GH_TOKEN or GITHUB_TOKEN');
  if (!cfg.repo) throw new Error('Set repo in circuit.config.json or CIRCUIT_REPO=owner/repo');

  let effectiveAt = cfg.prompts.effectiveAt || null;
  let trialPrs = [];
  const legacyConfigPath = resolve(cwd, '.github/prompt-link.json');
  if (existsSync(legacyConfigPath)) {
    const legacy = JSON.parse(readFileSync(legacyConfigPath, 'utf8'));
    if (legacy.effectiveAt) effectiveAt = legacy.effectiveAt;
    if (Array.isArray(legacy.trialPrs)) trialPrs = legacy.trialPrs.map(Number).filter(Number.isSafeInteger);
  }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--effective-at') effectiveAt = argv[++i] || null;
    else if (flag === '--trial-pr') {
      const n = Number(argv[++i]);
      if (!Number.isSafeInteger(n) || n < 1) throw new Error('--trial-pr requires a positive PR number');
      trialPrs.push(n);
    } else throw new Error(`unknown argument ${flag}`);
  }

  const api = githubApi(token, cfg.repo, env.GITHUB_API_URL || 'https://api.github.com');
  await check(api, {
    repo: cfg.repo,
    effectiveAt,
    trialPrs,
    buildersSlug: cfg.identities.buildersSlug,
    approverIds: cfg.identities.approverIds,
    exemptBranches: cfg.exemptBranches,
    log,
  });
  return 0;
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  runCli().then(
    (code) => { process.exitCode = code; },
    (error) => { console.error(`prompt-link: ${error.message}`); process.exitCode = 1; },
  );
}
