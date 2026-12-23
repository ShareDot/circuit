import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyClaimsForReap,
  formatMarkdownReport,
  parseArgs,
  runCli,
} from '../src/tools/reap-report.mjs';

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/tools/reap-report.mjs');
const REPO = 'acme/app';
const NOW = '2026-12-12T17:00:00Z';

const CLAIMS = [
  { role: 'track-lead', slice: 'ledger', issue: 3814, branch: 'agent/lead/main', status: 'active', updatedAt: '2026-12-10T00:00:00Z', paths: [] },
  { role: 'builder-merged', slice: 's1', issue: 101, branch: 'agent/a/merged', status: 'active', updatedAt: '2026-12-11T10:00:00Z', paths: ['scripts/a.mjs'] },
  { role: 'builder-closed', slice: 's2', issue: 102, branch: 'agent/b/closed', status: 'paused', updatedAt: '2026-12-12T16:30:00Z', paths: ['scripts/b.mjs'] },
  { role: 'builder-reopened', slice: 's3', issue: 103, branch: 'agent/c/reused', status: 'active', updatedAt: '2026-12-12T16:00:00Z', paths: ['scripts/c.mjs'] },
  { role: 'builder-fork', slice: 's4', issue: 104, branch: 'agent/d/fork-name', status: 'active', updatedAt: '2026-12-11T00:00:00Z', paths: ['scripts/d.mjs'] },
  { role: 'builder-local', slice: 's5', issue: 105, branch: 'agent/e/no-pr', status: 'active', updatedAt: '2026-12-12T16:00:00Z', paths: ['scripts/e.mjs'] },
];

const PRS = [
  // Lead branch merged PR should still be ignored (paths: [])
  { number: 900, state: 'closed', merged_at: '2026-12-10T01:00:00Z', html_url: 'https://github.com/acme/app/pull/900', head: { ref: 'agent/lead/main', repo: { full_name: REPO } } },
  // Merged code claim (two historical PRs; newest merged wins)
  { number: 901, state: 'closed', merged_at: null, closed_at: '2026-12-11T08:00:00Z', html_url: 'https://github.com/acme/app/pull/901', head: { ref: 'agent/a/merged', repo: { full_name: REPO } } },
  { number: 902, state: 'closed', merged_at: '2026-12-11T12:00:00Z', closed_at: '2026-12-11T12:00:00Z', html_url: 'https://github.com/acme/app/pull/902', head: { ref: 'agent/a/merged', repo: { full_name: REPO } } },
  // Closed unmerged paused claim
  { number: 903, state: 'closed', merged_at: null, closed_at: '2026-12-12T16:00:00Z', html_url: 'https://github.com/acme/app/pull/903', head: { ref: 'agent/b/closed', repo: { full_name: REPO } } },
  // Reused branch: old merged PR + newer open PR -> NOT a reap candidate
  { number: 904, state: 'closed', merged_at: '2026-12-11T09:00:00Z', html_url: 'https://github.com/acme/app/pull/904', head: { ref: 'agent/c/reused', repo: { full_name: REPO } } },
  { number: 905, state: 'open', merged_at: null, html_url: 'https://github.com/acme/app/pull/905', head: { ref: 'agent/c/reused', repo: { full_name: REPO } } },
  // Fork PR (and deleted-fork PR with repo: null) with colliding branch name -> ignored
  { number: 906, state: 'closed', merged_at: '2026-12-11T11:00:00Z', html_url: 'https://github.com/acme/app/pull/906', head: { ref: 'agent/d/fork-name', repo: { full_name: 'someone-else/app' } } },
  { number: 907, state: 'closed', merged_at: '2026-12-11T12:00:00Z', html_url: 'https://github.com/acme/app/pull/907', head: { ref: 'agent/d/fork-name', repo: null, user: { login: 'deleted-fork-user' } } },
];

test('classifyClaimsForReap sweeps merged, closed, reopened, fork, lead, and local-only claims', () => {
  const report = classifyClaimsForReap(CLAIMS, PRS, { repo: REPO, nowIso: NOW, staleHours: 2 });
  assert.equal(report.totalClaims, 6);
  assert.equal(report.codeClaims, 5);
  assert.equal(report.mergedCandidates, 1);
  assert.equal(report.closedCandidates, 1);
  assert.deepEqual(
    report.candidates.map((c) => ({ scope: c.scope, reason: c.reason, prNumber: c.prNumber, status: c.status, stale: c.stale })),
    [
      { scope: 'builder-merged/s1', reason: 'pr_merged', prNumber: 902, status: 'active', stale: true },
      { scope: 'builder-closed/s2', reason: 'pr_closed', prNumber: 903, status: 'paused', stale: false },
    ],
  );
});

test('formatMarkdownReport renders escaped table and explicit report-only notice', () => {
  const report = classifyClaimsForReap(
    [{ role: 'builder-x', slice: 's1', issue: 50, branch: 'agent/x|pipe', status: 'active', updatedAt: '2026-12-11T00:00:00Z', paths: ['a.ts'] }],
    [{ number: 51, state: 'closed', merged_at: '2026-12-11T01:00:00Z', url: 'https://api.github.com/repos/acme/app/pulls/51', html_url: 'https://github.com/acme/app/pull/51', head: { ref: 'agent/x|pipe', repo: { full_name: REPO } } }],
    { repo: REPO, nowIso: NOW },
  );
  const md = formatMarkdownReport(report);
  assert.match(md, /agent\/x&#124;pipe/);
  assert.match(md, /\[#51\]\(https:\/\/github\.com\/acme\/app\/pull\/51\)/);
  assert.match(md, /Report-only: stale and paused claims still reserve paths/);
});

test('parseArgs & runCli handle --json, --markdown, --help, and invalid flags', () => {
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseArgs(['--stale-hours', '0']), /positive number/);
  assert.throws(() => parseArgs(['--repo', 'not-a-repo']), /invalid --repo/);

  const loaderArgs = [];
  let out = '';
  let err = '';
  const codeJson = runCli(['--json', '--repo', REPO], {
    nowIso: NOW,
    loadState: () => ({ version: 1, revision: 42, claims: CLAIMS }),
    loadPrsForBranches: (_repo, branches) => { loaderArgs.push(...branches); return PRS; },
    stdout: { write(s) { out += s; } },
    stderr: { write(s) { err += s; } },
  });
  assert.equal(codeJson, 0);
  assert.equal(err, '');
  assert.equal(loaderArgs.includes('agent/lead/main'), false);
  const parsed = JSON.parse(out);
  assert.equal(parsed.revision, 42);
  assert.equal(parsed.candidates.length, 2);

  let mdOut = '';
  assert.equal(runCli(['--markdown', '--repo', REPO], {
    nowIso: NOW,
    loadState: () => ({ version: 1, revision: 42, claims: [] }),
    loadPrsForBranches: () => [],
    stdout: { write(s) { mdOut += s; } },
    stderr: { write() {} },
  }), 0);
  assert.match(mdOut, /No merged or closed PR claims found\./);

  let badErr = '';
  assert.equal(runCli(['--unknown'], { stdout: { write() {} }, stderr: { write(s) { badErr += s; } } }), 2);
  assert.match(badErr, /Usage:/);
});

test('CLI drains >20 KB JSON report completely when stdout is piped (B1)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-pipe-'));
  try {
    const manyClaims = Array.from({ length: 20 }, (_, i) => ({
      role: `builder-big-${i}`, slice: `s${i}`, issue: 1000 + i, branch: `agent/big/branch-${i}`,
      status: 'active', updatedAt: '2026-12-11T00:00:00Z',
      paths: Array.from({ length: 32 }, (_, j) => `packages/api/src/module-${i}/file-${j}.ts`),
    }));
    const stateFile = path.join(tmp, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, revision: 99, claims: manyClaims }));
    const prsFile = path.join(tmp, 'prs.json');
    fs.writeFileSync(prsFile, JSON.stringify([manyClaims.map((c, i) => ({
      number: 2000 + i, state: 'closed', merged_at: '2026-12-11T01:00:00Z',
      html_url: `https://github.com/${REPO}/pull/${2000 + i}`,
      head: { ref: c.branch, repo: { full_name: REPO } },
    }))]));
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'gh'), `#!/bin/sh\ncat "${prsFile}"\n`, { mode: 0o755 });
    const raw = execFileSync(process.execPath, [CLI_PATH, '--json', '--repo', REPO], {
      encoding: 'utf8',
      env: { ...process.env, CIRCUIT_STATE_FILE: stateFile, PATH: `${binDir}:${process.env.PATH || ''}` },
    });
    assert.ok(raw.length > 20_000, `expected >20 KB piped JSON, got ${raw.length}`);
    const parsed = JSON.parse(raw);
    assert.equal(parsed.candidates.length, 20);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
