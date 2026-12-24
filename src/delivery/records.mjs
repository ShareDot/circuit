// Repository-agnostic `delivery-v1` record builder for Circuit.
// Produces one JSONL record per PR capturing verdicts, review rounds, merge timing,
// and surface mapping (configured via `circuit.config.json`).
import { verdictsIn } from '../lib/verify-pr-history.mjs';
import { globToRegExp } from '../tools/pr-size-and-areas.mjs';
import { parseRecord, trusted } from '../prompts/record.mjs';

export const DELIVERY_SCHEMA = 'delivery-v1';

/** Extract linked issue numbers from a PR body (`Part of #123`, `Fixes #456`, etc.). */
export function extractLinkedIssues(body) {
  const seen = new Set();
  for (const match of String(body ?? '').matchAll(/\b(?:part of|fixes|closes|resolves|slice)\s+#(\d+)\b/gi)) {
    const num = Number(match[1]);
    if (Number.isSafeInteger(num) && num > 0) seen.add(num);
  }
  return [...seen].sort((a, b) => a - b);
}

/** Map changed file paths to configured delivery surface names. */
export function classifySurfaces(files, surfaceGlobs = {}) {
  const matched = [];
  const entries = Object.entries(surfaceGlobs).map(([surface, globs]) => [
    surface,
    (Array.isArray(globs) ? globs : []).map(globToRegExp),
  ]);
  for (const [surface, regexes] of entries) {
    if (files.some((file) => regexes.some((re) => re.test(typeof file === 'string' ? file : file.filename)))) {
      matched.push(surface);
    }
  }
  return matched.sort();
}

/** Extract prompt lineage (`prompt_origin` and `prompt_records`) from trusted issue comments and optional claim origin. */
export function extractPromptLineage({ issueComments = [], claimOrigin = null, buildersSlug = 'circuit-builders', approverIds = [] } = {}) {
  const records = [];
  const seen = new Set();
  const sorted = (Array.isArray(issueComments) ? issueComments : [])
    .filter((c) => trusted(c, buildersSlug, approverIds))
    .sort((a, b) => String(a?.created_at || '').localeCompare(String(b?.created_at || '')));

  for (const comment of sorted) {
    const parsed = parseRecord(comment?.body);
    if (!parsed) continue;
    const url = comment?.html_url ?? null;
    const dedupeKey = `${parsed.id}:${url ?? ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    records.push({
      id: parsed.id,
      kind: parsed.kind,
      url,
      origin: parsed.origin ?? null,
      text: parsed.text ?? 'full',
      ...(parsed.status ? { status: parsed.status } : {}),
    });
  }

  const dispatchWithOrigin = records.find((r) => r.kind === 'dispatch' && r.origin);
  const initial = records.find((r) => r.kind === 'initial' && r.status !== 'not-found');
  const promptOrigin = claimOrigin
    || dispatchWithOrigin?.origin
    || initial?.origin
    || initial?.url
    || null;

  return { prompt_origin: promptOrigin, prompt_records: records };
}

/** Build a canonical `delivery-v1` record for a single PR from GitHub REST payloads. */
export function buildDeliveryRecord({
  repo,
  pr,
  files = [],
  comments = [],
  issueComments = [],
  claimOrigin = null,
  buildersSlug = 'circuit-builders',
  approverIds = [],
  verifierBotId = null,
  surfaceGlobs = {},
  regressions = [],
}) {
  const trustedComments = (Array.isArray(comments) ? comments : [])
    .filter((c) => verifierBotId == null || c?.user?.id === verifierBotId)
    .sort((a, b) =>
      String(a?.created_at || a?.submitted_at || '').localeCompare(String(b?.created_at || b?.submitted_at || '')));

  const verdicts = [];
  const seen = new Set();
  for (const c of trustedComments) {
    const body = String(c?.body ?? '').trim();
    for (const v of verdictsIn(pr.number, [body])) {
      if (v.verdict === 'INCOMPLETE') continue;
      const dedupeKey = `${v.head}:${v.verdict}:${body}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      verdicts.push({
        verdict: v.verdict,
        head: v.head,
        at: c.created_at ?? c.submitted_at ?? null,
      });
    }
  }

  const createdMs = Date.parse(pr.created_at || '');
  const mergedMs = Date.parse(pr.merged_at || '');
  const timeToMergeSeconds = Number.isFinite(createdMs) && Number.isFinite(mergedMs) && mergedMs >= createdMs
    ? Math.round((mergedMs - createdMs) / 1000)
    : null;

  const filenames = files.map((f) => (typeof f === 'string' ? f : f.filename)).filter(Boolean);
  const additions = Number.isFinite(pr.additions) ? pr.additions : files.reduce((s, f) => s + (f.additions || 0), 0);
  const deletions = Number.isFinite(pr.deletions) ? pr.deletions : files.reduce((s, f) => s + (f.deletions || 0), 0);
  const promptLineage = extractPromptLineage({ issueComments, claimOrigin, buildersSlug, approverIds });

  return {
    schema: DELIVERY_SCHEMA,
    repo,
    pr: pr.number,
    title: pr.title ?? '',
    url: pr.html_url ?? '',
    head_branch: pr.head?.ref ?? '',
    head_sha: pr.head?.sha ?? '',
    merge_commit_sha: pr.merge_commit_sha ?? null,
    state: pr.merged_at ? 'merged' : String(pr.state || 'open').toLowerCase(),
    created_at: pr.created_at ?? null,
    merged_at: pr.merged_at ?? null,
    closed_at: pr.closed_at ?? null,
    time_to_merge_s: timeToMergeSeconds,
    linked_issues: extractLinkedIssues(pr.body),
    prompt_origin: promptLineage.prompt_origin,
    prompt_records: promptLineage.prompt_records,
    surfaces: classifySurfaces(filenames, surfaceGlobs),
    changed_files: filenames.length || pr.changed_files || 0,
    additions,
    deletions,
    raw_loc: additions + deletions,
    verifier_rounds: verdicts.length,
    first_verdict: verdicts[0]?.verdict ?? null,
    final_verdict: verdicts.at(-1)?.verdict ?? null,
    verdicts,
    regressions: [...regressions],
  };
}

/** Serialize an array of delivery records to deterministic JSONL. */
export function formatDeliveryJsonl(records) {
  return records
    .slice()
    .sort((a, b) => a.pr - b.pr)
    .map((r) => JSON.stringify(r))
    .join('\n') + (records.length ? '\n' : '');
}
