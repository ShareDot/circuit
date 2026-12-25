#!/usr/bin/env node
/**
 * src/delivery/stats.mjs: Prompt->Outcome scorecard generator from `delivery-v1.jsonl`.
 *
 *   circuit stats <delivery-v1.jsonl> [--markdown|--json] [--merged-only] [--since <iso>]
 *
 * Computes first-pass Verifier rate, average Verifier rounds, median/p90 time-to-merge,
 * prompt coverage, regression rate, per-surface breakdowns, and prompt-linked vs.
 * unlinked PR outcomes.
 */

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const USAGE = `Usage: circuit stats <delivery-v1.jsonl> [options]

Options:
  --markdown       Render Markdown scorecard (default)
  --json           Output machine-readable JSON stats
  --merged-only    Include only merged PRs
  --since <iso>    Include only PRs created on or after this ISO UTC timestamp
  --help, -h       Show this help message`;

export function parseDeliveryJsonl(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, i) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`Invalid JSON on line ${i + 1}: ${err.message}`);
      }
    });
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo));
}

function summarizeGroup(records) {
  const prs = records.length;
  const merged = records.filter((r) => r.state === 'merged');
  const verified = records.filter((r) => Number(r.verifier_rounds) > 0);
  const firstPass = verified.filter((r) => r.first_verdict === 'PASS');
  const linked = records.filter((r) => Boolean(r.prompt_origin) || (Array.isArray(r.prompt_records) && r.prompt_records.length > 0));
  const regressions = records.filter((r) => Array.isArray(r.regressions) && r.regressions.length > 0);

  const mergeTimes = merged
    .map((r) => r.time_to_merge_s)
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  const locs = records
    .map((r) => r.raw_loc)
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);

  const totalRounds = verified.reduce((sum, r) => sum + Number(r.verifier_rounds || 0), 0);

  return {
    prs,
    merged_prs: merged.length,
    verified_prs: verified.length,
    first_pass_count: firstPass.length,
    first_pass_rate: verified.length ? Number((firstPass.length / verified.length).toFixed(4)) : null,
    avg_verifier_rounds: verified.length ? Number((totalRounds / verified.length).toFixed(2)) : null,
    median_time_to_merge_s: quantile(mergeTimes, 0.5),
    p90_time_to_merge_s: quantile(mergeTimes, 0.9),
    median_raw_loc: quantile(locs, 0.5),
    prompt_linked_prs: linked.length,
    prompt_coverage_rate: prs ? Number((linked.length / prs).toFixed(4)) : null,
    regression_prs: regressions.length,
    regression_rate: merged.length ? Number((regressions.length / merged.length).toFixed(4)) : null,
  };
}

/** Compute delivery and prompt->outcome metrics from `delivery-v1` records. */
export function computeDeliveryStats(records, { mergedOnly = false, since = null } = {}) {
  const sinceMs = since ? Date.parse(since) : null;
  if (since && !Number.isFinite(sinceMs)) throw new Error(`Invalid --since timestamp: ${since}`);

  const filtered = (Array.isArray(records) ? records : []).filter((r) => {
    if (mergedOnly && r.state !== 'merged') return false;
    if (sinceMs !== null) {
      const created = Date.parse(r.created_at || '');
      if (!Number.isFinite(created) || created < sinceMs) return false;
    }
    return true;
  });

  const summary = summarizeGroup(filtered);
  const openPrs = filtered.filter((r) => r.state === 'open').length;
  const closedUnmerged = filtered.filter((r) => r.state === 'closed').length;

  const surfaceBuckets = new Map();
  for (const r of filtered) {
    const surfaces = Array.isArray(r.surfaces) && r.surfaces.length ? r.surfaces : ['(unmapped)'];
    for (const s of surfaces) {
      if (!surfaceBuckets.has(s)) surfaceBuckets.set(s, []);
      surfaceBuckets.get(s).push(r);
    }
  }
  const bySurface = {};
  for (const surface of [...surfaceBuckets.keys()].sort()) {
    bySurface[surface] = summarizeGroup(surfaceBuckets.get(surface));
  }

  const linked = filtered.filter((r) => Boolean(r.prompt_origin) || (Array.isArray(r.prompt_records) && r.prompt_records.length > 0));
  const unlinked = filtered.filter((r) => !r.prompt_origin && (!Array.isArray(r.prompt_records) || r.prompt_records.length === 0));

  return {
    repo: filtered[0]?.repo ?? null,
    filters: { mergedOnly, since: since ?? null },
    ...summary,
    open_prs: openPrs,
    closed_unmerged_prs: closedUnmerged,
    by_surface: bySurface,
    by_prompt_linkage: {
      linked: summarizeGroup(linked),
      unlinked: summarizeGroup(unlinked),
    },
  };
}

const pct = (v) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);
const num = (v) => (v == null ? '—' : String(v));
const dur = (s) => {
  if (s == null) return '—';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${(s / 60).toFixed(1)}m`;
  return `${(s / 3600).toFixed(1)}h`;
};

/** Render a concise Markdown scorecard from `computeDeliveryStats()` output. */
export function formatStatsMarkdown(stats) {
  const lines = [
    `# Circuit Delivery Scorecard${stats.repo ? ` — \`${stats.repo}\`` : ''}`,
    '',
    '| Metric | Value |',
    '| :--- | ---: |',
    `| Total PRs (merged / open / closed) | ${stats.prs} (${stats.merged_prs} / ${stats.open_prs} / ${stats.closed_unmerged_prs}) |`,
    `| First-pass Verifier rate | ${pct(stats.first_pass_rate)} (${stats.first_pass_count}/${stats.verified_prs}) |`,
    `| Avg Verifier rounds | ${num(stats.avg_verifier_rounds)} |`,
    `| Median / p90 time to merge | ${dur(stats.median_time_to_merge_s)} / ${dur(stats.p90_time_to_merge_s)} |`,
    `| Median raw LOC | ${num(stats.median_raw_loc)} |`,
    `| Prompt-linked coverage | ${pct(stats.prompt_coverage_rate)} (${stats.prompt_linked_prs}/${stats.prs}) |`,
    `| Regression rate | ${pct(stats.regression_rate)} (${stats.regression_prs}/${stats.merged_prs}) |`,
    '',
    '## Prompt Linkage Comparison',
    '',
    '| Cohort | PRs | First-Pass Rate | Avg Rounds | Median Merge |',
    '| :--- | ---: | ---: | ---: | ---: |',
    `| Prompt-linked | ${stats.by_prompt_linkage.linked.prs} | ${pct(stats.by_prompt_linkage.linked.first_pass_rate)} | ${num(stats.by_prompt_linkage.linked.avg_verifier_rounds)} | ${dur(stats.by_prompt_linkage.linked.median_time_to_merge_s)} |`,
    `| Unlinked | ${stats.by_prompt_linkage.unlinked.prs} | ${pct(stats.by_prompt_linkage.unlinked.first_pass_rate)} | ${num(stats.by_prompt_linkage.unlinked.avg_verifier_rounds)} | ${dur(stats.by_prompt_linkage.unlinked.median_time_to_merge_s)} |`,
  ];

  const surfaceEntries = Object.entries(stats.by_surface);
  if (surfaceEntries.length) {
    lines.push(
      '',
      '## Breakdown by Surface',
      '',
      '| Surface | PRs | First-Pass Rate | Avg Rounds | Prompt Coverage | Median Merge |',
      '| :--- | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const [surface, s] of surfaceEntries) {
      lines.push(`| ${surface} | ${s.prs} | ${pct(s.first_pass_rate)} | ${num(s.avg_verifier_rounds)} | ${pct(s.prompt_coverage_rate)} | ${dur(s.median_time_to_merge_s)} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function parseArgs(argv) {
  const opts = { file: '', format: 'markdown', mergedOnly: false, since: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--json') opts.format = 'json';
    else if (arg === '--markdown') opts.format = 'markdown';
    else if (arg === '--merged-only') opts.mergedOnly = true;
    else if (arg === '--since') {
      if (i + 1 >= argv.length) throw new Error('--since requires an ISO timestamp');
      opts.since = argv[(i += 1)];
    } else if (!arg.startsWith('-') && !opts.file) {
      opts.file = arg;
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  return opts;
}

export function runCli(argv = process.argv.slice(2), { output = console.log } = {}) {
  const opts = parseArgs(argv);
  if (opts.help || !opts.file) {
    output(USAGE);
    return opts.help ? 0 : 1;
  }
  const records = parseDeliveryJsonl(readFileSync(opts.file, 'utf8'));
  const stats = computeDeliveryStats(records, { mergedOnly: opts.mergedOnly, since: opts.since });
  output(opts.format === 'json' ? JSON.stringify(stats, null, 2) : formatStatsMarkdown(stats));
  return 0;
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  try {
    const code = runCli();
    if (code) process.exitCode = code;
  } catch (err) {
    console.error(`circuit-stats: ${err.message}`);
    process.exitCode = 1;
  }
}
