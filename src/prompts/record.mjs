#!/usr/bin/env node
/**
 * src/prompts/record.mjs: canonical prompt records on GitHub issues (`circuit:prompt v1`).
 *
 *   circuit prompt record \
 *     --issue <n> --kind <initial|decision|question|dispatch> [--target <t>]... \
 *     [--origin <url>] [--re <url>] [--text-mode <full|redacted|withheld>] \
 *     [--said-at <utc|unknown>] [--head <sha|unknown>] [--recovered] \
 *     [--status not-found] --file <words.md>
 *
 * Idempotent: `record()` skips posting if a trusted comment on the issue already
 * carries the same `(id, origin, re, said_at)` tuple.
 */

import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';

export const MARKER = 'circuit:prompt v1';
export const KINDS = Object.freeze(['initial', 'decision', 'question', 'dispatch']);
export const TARGET = /^(?:issue:\d+|pr:\d+|branch:\S+)$/;
export const PERMALINK = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)#issuecomment-(\d+)$/;

// A real UTC time: well formed and not rolled over (e.g. 2026-02-30 would parse as March 2).
const utc = (value) => /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z$/.test(value)
  && !Number.isNaN(Date.parse(value))
  && new Date(value).toISOString().slice(0, 16) === value.slice(0, 16);

const ATTRS = {
  origin: PERMALINK,
  re: PERMALINK,
  text: /^(?:full|redacted|withheld)$/,
  said_at: { test: (value) => value === 'unknown' || utc(value) },
  head: /^(?:[0-9a-f]{40}|unknown)$/,
  recovered: /^true$/,
  status: /^not-found$/,
};
const attr = (key) => (Object.hasOwn(ATTRS, key) ? ATTRS[key] : null);
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** Whether a comment's author may write records: the configured builders App, a configured approverId, or a repo owner/member/collaborator. */
export function trusted(comment, buildersSlug = 'circuit-builders', approverIds = []) {
  const botLogin = String(buildersSlug || 'circuit-builders').endsWith('[bot]')
    ? String(buildersSlug)
    : `${buildersSlug || 'circuit-builders'}[bot]`;
  const ids = Array.isArray(approverIds) ? approverIds : [];
  return comment?.user?.login === botLogin
    || (Number.isSafeInteger(comment?.user?.id) && ids.includes(comment.user.id))
    || TRUSTED_ASSOCIATIONS.has(comment?.author_association);
}

const LINE = new RegExp(`^<!-- ${MARKER}((?: [a-z_]+=[^\\s>]*)+) -->$`);

export const recordId = (kind, targets, words) =>
  createHash('sha256').update(JSON.stringify([kind, [...targets].sort(), words])).digest('hex').slice(0, 12);

/** Build the canonical comment body for a prompt record, or throw on invalid fields. */
export function formatRecord({ kind, targets = [], words = '', ...attrs }, { repo } = {}) {
  if (!KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(', ')}`);
  for (const target of targets) if (!TARGET.test(target)) throw new Error(`bad target ${target}`);
  if (kind !== 'initial' && !targets.length) throw new Error(`a ${kind} needs a --target`);
  if (kind === 'dispatch' && !attrs.origin) throw new Error('a dispatch needs an --origin');
  // A linked initial repeats no prompt text: its body is the origin permalink it links,
  // ensuring distinct linked initials produce distinct ids.
  if (!words.trim() && kind === 'initial' && attrs.origin) words = attrs.origin;
  if (!words.trim()) throw new Error('the record has no text');
  const pairs = Object.entries(attrs)
    .filter(([, value]) => value !== undefined && value !== false)
    .map(([key, value]) => [key, value === true ? 'true' : String(value)]);
  for (const [key, value] of pairs) {
    if (!attr(key)?.test(value)) throw new Error(`bad ${key} ${value}`);
    if (repo && attr(key) === PERMALINK && PERMALINK.exec(value)[1].toLowerCase() !== repo.toLowerCase()) {
      throw new Error(`${key} is not in ${repo}`);
    }
  }
  const id = recordId(kind, targets, words);
  const fields = [['kind', kind], ['id', id], ...targets.map((target) => ['target', target]), ...pairs];
  const encode = (key, value) => (key === 'target'
    ? value.replace(/(?<=^\w+:)(.*)$/, (name) => encodeURIComponent(name))
    : attr(key) === PERMALINK ? value : encodeURIComponent(value));
  return {
    id,
    body: `<!-- ${MARKER} ${fields.map(([key, value]) => `${key}=${encode(key, value)}`).join(' ')} -->\n${words}`,
  };
}

/** Parse a prompt record from line 1 of a comment body, or return null if absent or malformed. */
export function parseRecord(body) {
  const text = String(body ?? '');
  const end = text.indexOf('\n');
  const line = LINE.exec(end < 0 ? text : text.slice(0, end).replace(/\r$/, ''));
  if (!line) return null;
  const parsed = { targets: [], words: end < 0 ? '' : text.slice(end + 1) };
  for (const pair of line[1].trim().split(' ')) {
    const eq = pair.indexOf('=');
    const [key, raw] = [pair.slice(0, eq), pair.slice(eq + 1)];
    let value;
    try { value = decodeURIComponent(raw); } catch { return null; }
    if (key === 'target' && TARGET.test(value)) parsed.targets.push(value);
    else if ((key === 'kind' || key === 'id' || attr(key)?.test(value)) && !(key in parsed)) parsed[key] = value;
    else return null;
  }
  return KINDS.includes(parsed.kind) && /^[0-9a-f]{12}$/.test(parsed.id ?? '') ? parsed : null;
}

export function githubApi(token, repo, base = process.env.GITHUB_API_URL || 'https://api.github.com') {
  const call = async (method, url, body) => {
    const response = await fetch(url.startsWith('https:') ? url : `${base}/repos/${repo}${url}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'x-github-api-version': '2022-11-28',
      },
      body: body && JSON.stringify(body),
    });
    if (response.status === 404 && method === 'GET') return { data: null, response };
    if (!response.ok) throw new Error(`${method} ${url}: HTTP ${response.status}`);
    return { data: await response.json(), response };
  };
  const paginate = async (url, items = []) => {
    for (let next = `${url}${url.includes('?') ? '&' : '?'}per_page=100`; next;) {
      const { data, response } = await call('GET', next);
      items.push(...(data ?? []));
      next = response.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    }
    return items;
  };
  return {
    repo,
    get: async (url) => (await call('GET', url)).data,
    post: async (url, body) => (await call('POST', url, body)).data,
    paginate,
  };
}

/** Post the record unless the issue already holds the same record; returns `{ id, url, posted }`. */
export async function record(api, issue, fields, { buildersSlug = 'circuit-builders', approverIds = [] } = {}) {
  if (fields.kind === 'decision' && fields.head === undefined) {
    const heads = [];
    for (const target of fields.targets ?? []) {
      const pr = target.startsWith('pr:') ? await api.get(`/pulls/${target.slice(3)}`) : null;
      if (pr?.state === 'open') heads.push(pr.head.sha);
    }
    if (heads.length) fields = { ...fields, head: heads.length === 1 ? heads[0] : 'unknown' };
  }
  const { id, body } = formatRecord(fields, { repo: api.repo });
  const same = (found) => found?.id === id && ['origin', 're', 'said_at'].every((key) => found[key] === fields[key]);
  const existing = (await api.paginate(`/issues/${issue}/comments`))
    .find((comment) => trusted(comment, buildersSlug, approverIds) && same(parseRecord(comment.body)));
  if (existing) return { id, url: existing.html_url, posted: false };
  const comment = await api.post(`/issues/${issue}/comments`, { body });
  return { id, url: comment.html_url, posted: true };
}

export function parseArgs(argv) {
  const fields = { targets: [] };
  let issue;
  let file;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => argv[(index += 1)];
    if (flag === '--issue') issue = Number(value());
    else if (flag === '--file') file = value();
    else if (flag === '--target') fields.targets.push(value());
    else if (flag === '--text-mode') fields.text = value();
    else if (flag === '--recovered') fields.recovered = true;
    else if (/^--(?:kind|origin|re|said-at|head|status)$/.test(flag)) fields[flag.slice(2).replace('-', '_')] = value();
    else throw new Error(`unknown argument ${flag}`);
  }
  if (!Number.isInteger(issue) || issue < 1) throw new Error('--issue <n> is required');
  if (!file) throw new Error('--file <words.md> is required');
  return { issue, file, fields };
}

/** Exact words from a file: only the file's single trailing line ending is dropped. */
export const wordsFromFile = (text) => text.replace(/\r?\n$/, '');

export async function runCli(argv = process.argv.slice(2), { cwd = process.cwd(), env = process.env, output = console.log } = {}) {
  if (argv[0] !== 'record') {
    throw new Error('usage: circuit prompt record --issue <n> --kind <kind> [--target <t>]... [--origin <url>] --file <words.md>');
  }
  const cfg = loadConfig({ cwd, env });
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (!token) throw new Error('no GH_TOKEN: run under circuit-token builders -- ...');
  if (!cfg.repo) throw new Error('Set repo in circuit.config.json or CIRCUIT_REPO=owner/repo');
  const api = githubApi(token, cfg.repo, env.GITHUB_API_URL || 'https://api.github.com');
  const { issue, file, fields } = parseArgs(argv.slice(1));
  const result = await record(
    api,
    issue,
    { ...fields, words: wordsFromFile(readFileSync(file, 'utf8')) },
    { buildersSlug: cfg.identities.buildersSlug, approverIds: cfg.identities.approverIds },
  );
  output(`${result.posted ? 'recorded' : 'already recorded'} ${result.id}: ${result.url}`);
  return 0;
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  runCli().then(
    (code) => { process.exitCode = code; },
    (error) => { console.error(`circuit-prompt: ${error.message}`); process.exitCode = 1; },
  );
}
