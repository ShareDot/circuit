#!/usr/bin/env node
// Repository-agnostic PR size and sensitive-area check for Circuit.
// Writes job summary and workflow annotations; never posts PR comments.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../config.mjs';
import { approverIds } from '../merge-queue/index.mjs';
import { declaredParents } from '../lib/verify-pr-history.mjs';

export const CONFIG = '.github/pr-size.json';
const n = (value) => value.toLocaleString('en-US');

// A glob as a RegExp: `**/` is any directories (or none), `*` part of one name, `?` one character.
export function globToRegExp(glob) {
  const source = glob.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) =>
    ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[token] ?? `\\${token}`);
  return new RegExp(`^${source}$`);
}

/**
 * Changed lines in `files`, separating `excluded` generated/lock files and splitting the rest into
 * test lines, non-test deletions, and code additions. `asks` lists every path matching `askOwner`
 * (or legacy alias `askApprover`), including renamed previous paths.
 */
export function countLines(files, { excluded = [], tests = [], askOwner = [], askApprover = [] }) {
  const askGlobs = [...askOwner, ...askApprover];
  const [skip, test, ask] = [excluded, tests, askGlobs].map((globs) => globs.map(globToRegExp));
  const size = { counted: 0, files: 0, left: [], split: { code: 0, tests: 0, deletions: 0 }, asks: [] };
  for (const { filename, previous_filename: renamed, additions = 0, deletions = 0 } of files) {
    for (const touched of new Set([renamed, filename].filter(Boolean))) {
      if (ask.some((pattern) => pattern.test(touched))) size.asks.push(touched);
    }
    if (skip.some((pattern) => pattern.test(filename))) {
      size.left.push({ filename, lines: additions + deletions });
      continue;
    }
    size.counted += additions + deletions;
    size.files += 1;
    if (test.some((pattern) => pattern.test(filename))) size.split.tests += additions + deletions;
    else { size.split.code += additions; size.split.deletions += deletions; }
  }
  return size;
}

/**
 * Weighted size rule for PRs over `warnAbove`: code + non-test deletions in full, test lines at
 * `testWeight` (rounded up), checked against `warnAbove`, `rawMax`, and sensitive `asks` paths.
 */
export function leadRule({ counted, split, asks }, config) {
  const weighted = split ? split.code + split.deletions + Math.ceil(split.tests * config.testWeight) : counted;
  return { split, weighted, asks, over: weighted > config.warnAbove, overRaw: counted > config.rawMax };
}

/** Who last applied `label`, from the PR's issue events. */
export function labelGrant(events, label) {
  return events.findLast((event) => event.event === 'labeled' && event.label?.name === label)?.actor ?? null;
}

/** Whether the exception label holds: the last actor to apply it is a human merge-queue approver. */
async function exceptionFor(api, pull, config, approvers) {
  const actor = labelGrant(await api.paginate(`/issues/${pull.number}/events`), config.exceptionLabel);
  if (!actor) return { holds: false, why: "the PR's events show no one applying it" };
  const by = actor.login ?? 'an unknown account';
  return actor.type === 'User' && approvers.includes(actor.id)
    ? { holds: true, why: `${by}, a merge queue approver, applied it` }
    : { holds: false, why: `${by} applied it, and only a label from the merge queue's approvers counts` };
}

/** First open PR declared via `Stacked on #n`. */
async function openParent(api, pull) {
  for (const number of declaredParents(pull.body).filter((parent) => parent !== pull.number)) {
    const parent = await api.get(`/pulls/${number}`).then(({ data }) => data, () => null);
    if (parent?.state === 'open') return parent;
  }
  return null;
}

/** Drops files whose patch in compare matches main's absorbed commits identically. */
export function subtractMain(files, absorbed) {
  const main = new Map(absorbed.map((file) => [file.filename, file]));
  return files.filter((file) => {
    const theirs = main.get(file.filename);
    return !(theirs?.patch !== undefined && theirs.patch === file.patch && theirs.status === file.status &&
      theirs.previous_filename === file.previous_filename);
  });
}

async function withoutMain(api, pull, compare, config) {
  const counted = (files) => countLines(files, config);
  const parentSide = compare.merge_base_commit?.sha;
  const mainBase = await api.get(`/compare/${pull.base.sha}...${pull.head.sha}`)
    .then(({ data }) => data?.merge_base_commit?.sha, () => null);
  if (!parentSide || !mainBase || mainBase === parentSide) return counted(compare.files);
  const absorbed = await api.get(`/compare/${parentSide}...${mainBase}`)
    .then(({ data }) => (data?.ahead_by > 0 && data.files?.length < 300 ? data.files : null), () => null);
  return counted(absorbed ? subtractMain(compare.files, absorbed) : compare.files);
}

/** Computes the size verdict (`ok`, `warn`, `excepted`, or `fail`) for PR `number`. */
export async function checkSize(api, number, config, approvers = approverIds()) {
  const { data: pull } = await api.get(`/pulls/${number}`);
  const listed = await api.paginate(`/pulls/${number}/files`);
  const own = countLines(listed, config);
  if (listed.length < pull.changed_files) {
    Object.assign(own, { counted: pull.additions + pull.deletions, files: pull.changed_files, left: [], listed: listed.length, split: null });
  }
  const parent = await openParent(api, pull);
  const onParent = parent && await api.get(`/compare/${parent.head.sha}...${pull.head.sha}`)
    .then(({ data }) => (data.files?.length < 300 ? withoutMain(api, pull, data, config) : null), () => null);
  const stacked = onParent && onParent.counted < own.counted;
  const size = stacked ? onParent : own;
  const result = { size, parent: stacked ? parent.number : undefined, raw: pull.additions + pull.deletions, exception: null };
  result.level = 'ok';
  if (size.counted <= config.failAbove) {
    if (size.counted <= config.warnAbove) return result;
    const lead = result.lead = leadRule(size, config);
    if (lead.over || lead.overRaw || lead.asks.length || !lead.split) result.level = 'warn';
    return result;
  }
  result.level = 'fail';
  if (!pull.labels.some((label) => label.name === config.exceptionLabel)) return result;
  result.exception = await exceptionFor(api, pull, config, approvers);
  if (result.exception.holds) result.level = 'excepted';
  return result;
}

const count = (value, noun) => `${n(value)} ${noun}${value === 1 ? '' : 's'}`;
const approverLabel = (c) => c.ownerLabel || 'an approver';
const leadOutcome = (c, lead) => {
  if (lead.overRaw) return `over ${n(c.rawMax)}: split it, or ask ${approverLabel(c)}`;
  if (lead.asks.length) return `over ${n(c.warnAbove)}: ask ${approverLabel(c)}, it touches a sensitive path`;
  if (!lead.split) return `over ${n(c.warnAbove)}: split unknown, so tests count in full`;
  return `${n(lead.weighted)} weighted, ${lead.over ? `over ${n(c.warnAbove)}: split it, or ask ${approverLabel(c)}` : `within ${n(c.warnAbove)}`}`;
};
const HEADLINES = {
  ok: (c, result) => (result.lead ? leadOutcome(c, result.lead) : `at most ${n(c.warnAbove)}`),
  warn: (c, result) => leadOutcome(c, result.lead),
  excepted: (c) => `over ${n(c.failAbove)}, allowed by an approver's \`${c.exceptionLabel}\``,
  fail: (c) => `over ${n(c.failAbove)}. Split it, or ask an approver for \`${c.exceptionLabel}\``,
};

function leadLines({ split, weighted, asks, over, overRaw }, c, level) {
  const lines = split
    ? [`Weighted size: ${n(split.code)} code + ${count(split.deletions, 'other deletion')} + ${c.testWeight} × ${count(split.tests, 'test line')} `
      + `= ${n(weighted)}, against ${n(c.warnAbove)}. Over ${n(c.rawMax)} raw changed lines requires ${approverLabel(c)}.`]
    : ["Split unknown: GitHub didn't list every file, so test lines count in full."];
  if (asks.length) {
    lines.push(`It touches ${asks.length === 1 ? 'a sensitive path' : 'sensitive paths'}, so it requires ${approverLabel(c)} whatever its size:`,
      ...asks.map((file) => `- \`${file}\``));
  } else if (over && !overRaw) {
    lines.push(`Consider splitting this PR to stay at or below ${n(c.warnAbove)} weighted lines.`);
  }
  return [...lines, level === 'ok' ? 'Within weighted limit: the check passes.' : 'A warning only: the check passes. Smaller PRs pass review sooner.', ''];
}

/** Markdown job summary; its first line is the headline. */
export function sizeReport(result, config) {
  const { size, parent, raw, level, exception, lead } = result;
  const on = parent ? ` on top of #${parent}` : '';
  const lines = [`### Size: ${n(size.counted)} changed lines${on}, ${HEADLINES[level](config, result)}`, ''];
  if (lead) lines.push(...leadLines(lead, config, level));
  if (exception) lines.push(`\`${config.exceptionLabel}\` ${exception.holds ? 'holds' : 'does not hold'}: ${exception.why}.`, '');
  lines.push(`Counted: additions and deletions in ${n(size.files)} file${size.files === 1 ? '' : 's'}${on}. Thresholds: \`${CONFIG}\`.`);
  if (size.left.length) lines.push('Left out as generated or lock files:', ...size.left.map((f) => `- \`${f.filename}\` (${n(f.lines)})`));
  if (size.listed !== undefined) lines.push(`GitHub listed only ${n(size.listed)} of them, so every line counts, generated and lock files too.`);
  lines.push('', `The merge queue's growth cap counts the PR's raw additions and deletions, ${n(raw)} here, so the two can differ.`);
  return lines.join('\n');
}

/** Minimal GitHub REST API client supporting Link-header pagination. */
export function githubApi(token, repository, base = process.env.GITHUB_API_URL || 'https://api.github.com') {
  const request = async (url) => {
    const response = await fetch(url.startsWith('https:') ? url : `${base}/repos/${repository}${url}`,
      { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } });
    if (!response.ok) throw new Error(`GET ${url}: HTTP ${response.status}`);
    return response;
  };
  const paginate = async (url, items = []) => {
    for (let next = `${url}${url.includes('?') ? '&' : '?'}per_page=100`; next;) {
      const response = await request(next);
      items.push(...await response.json());
      next = response.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    }
    return items;
  };
  return { get: async (url) => ({ data: await (await request(url)).json() }), paginate };
}

async function main() {
  const cwd = process.cwd();
  const circuitConfig = loadConfig({ cwd });
  const repo = process.env.GITHUB_REPOSITORY || circuitConfig.repo;
  if (!repo) throw new Error('Repository not configured: set GITHUB_REPOSITORY or circuit.config.json repo');
  const config = JSON.parse(fs.readFileSync(path.join(cwd, CONFIG), 'utf8'));
  const api = githubApi(process.env.GITHUB_TOKEN || process.env.GH_TOKEN, repo);
  const result = await checkSize(api, Number(process.argv[2]), config, approverIds(undefined, circuitConfig));
  const report = sizeReport(result, config);
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  const headline = report.split('\n')[0].replace(/^### /, '').replace(/%/g, '%25');
  if (result.level === 'warn') console.log(`::warning title=PR size::${headline}`);
  if (result.level === 'fail') console.log(`::error title=PR size::${headline}`);
  if (result.level === 'fail') process.exitCode = 1;
}

if (process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])) {
  main().catch((error) => {
    console.error(`PR size check failed: ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}
