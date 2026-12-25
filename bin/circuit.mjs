#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ATOMIC_VERSION, change, emptyState, key, need, pathClaim, radar, slug } from '../src/coordination/state.mjs';
import { github, Store, syncRadar } from '../src/coordination/github.mjs';
import { atomicReceipt, readReceipt, receiptName } from '../src/coordination/local.mjs';
import { activate, artifactAt, project, transition } from '../src/coordination/handoff.mjs';
import { findOpenPrOverlaps } from '../src/coordination/pr-overlap.mjs';
import { loadConfig } from '../src/config.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export function canonicalPath(path, repoRoot = root) {
  path = pathClaim(path);
  const directory = path.endsWith('/');
  let existing = resolve(repoRoot, path), tail = [];
  while (true) {
    try { lstatSync(existing); break; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    tail.unshift(existing.slice(dirname(existing).length + 1)); existing = dirname(existing);
  }
  const result = relative(realpathSync(repoRoot), resolve(realpathSync(existing), ...tail)).split(sep).join('/');
  const normalized = pathClaim(result + (directory ? '/' : ''));
  let cursor = realpathSync(repoRoot);
  for (const part of result.split('/')) {
    if (existsSync(cursor)) { const names = readdirSync(cursor); need(names.includes(part) || !existsSync(resolve(cursor, part)) && !names.some((n) => n.normalize('NFC') === part.normalize('NFC')), 'filesystem spelling differs; claim the exact directory entry'); }
    cursor = resolve(cursor, part);
  }
  const target = resolve(repoRoot, result), directories = existsSync(target) && statSync(target).isDirectory() ? [target] : [];
  let entries = 0;
  while (directories.length) {
    for (const entry of readdirSync(directories.pop(), { withFileTypes: true })) {
      need(++entries <= 20000, 'directory too large; claim narrower paths');
      need(!entry.isSymbolicLink(), 'directory contains symlink aliases; claim explicit files or narrower resolved directories');
      if (entry.isDirectory()) directories.push(resolve(entry.parentPath, entry.name));
    }
  }
  return normalized;
}
const usage = `Circuit (Node 22+): circuit <command> [args]
Commands:
  status [--json]
  bootstrap [--repo <owner/repo>] [--dry-run] [--skip-github] [--force]
  doctor [--auth] [--json] [--repo <owner/repo>]
  setup-apps [--role builders|verifier|both] [--org <org>] [--print-manifests]
  my-prs [--json|--markdown] [--role <role>] [--branch <branch>] [--all]
  reap-report [--json|--markdown] [--stale-hours <n>]
  prompt record --issue <n> --kind <kind> [--target <t>]... [--origin <url>] --file <words.md>
  prompt-link [--effective-at <iso>] [--trial-pr <n>]...
  stats <delivery-v1.jsonl> [--markdown|--json] [--merged-only] [--since <iso>]
  watch-verifier --repos <a/b,...> --provider <name> [--once] [--dry-run] [--interval <sec>]
  check-prs [--json] [--exclude-branch <branch>] <path...>
  sync | init <existing-radar-number> | activate <coordination-head>
  claim [--dry-run] <input.json> | heartbeat | release | handoff | resume <input.json>
  latest|project <role> <slice>
Configure target repository in circuit.config.json or CIRCUIT_REPO=owner/repo.`;

export async function run(argv, { api = null, cwd = process.cwd(), output = console.log } = {}) {
  const [command, arg] = argv;
  if (!command || command === '--help' || command === '-h') { output(usage); return; }
  if (command === 'bootstrap') {
    const { runBootstrap } = await import('../src/tools/bootstrap.mjs');
    const res = await runBootstrap(argv.slice(1), { cwd, output });
    if (res.exitCode) process.exitCode = res.exitCode;
    return;
  }
  if (command === 'doctor') {
    const { runDoctor } = await import('../src/tools/doctor.mjs');
    const res = await runDoctor(argv.slice(1), { cwd });
    if (res.exitCode) process.exitCode = res.exitCode;
    return;
  }
  if (command === 'setup-apps') {
    const { runCli } = await import('../src/tools/setup-apps.mjs');
    const code = await runCli(argv.slice(1));
    if (code) process.exitCode = code;
    return;
  }
  if (command === 'my-prs') {
    const { runCli } = await import('../src/tools/my-prs.mjs');
    const code = await runCli(argv.slice(1));
    if (code) process.exitCode = code;
    return;
  }
  if (command === 'reap-report') {
    const { runCli } = await import('../src/tools/reap-report.mjs');
    const code = runCli(argv.slice(1));
    if (code) process.exitCode = code;
    return;
  }
  if (command === 'prompt') {
    const { runCli } = await import('../src/prompts/record.mjs');
    const code = await runCli(argv.slice(1), { cwd, output });
    if (code) process.exitCode = code;
    return;
  }
  if (command === 'prompt-link') {
    const { runCli } = await import('../src/prompts/link.mjs');
    const code = await runCli(argv.slice(1), { cwd, log: output });
    if (code) process.exitCode = code;
    return;
  }
  if (command === 'stats') {
    const { runCli } = await import('../src/delivery/stats.mjs');
    const code = runCli(argv.slice(1), { output });
    if (code) process.exitCode = code;
    return;
  }
  if (command === 'watch-verifier') {
    const { runWatchVerifier } = await import('../src/verifier/watch.mjs');
    const res = await runWatchVerifier(argv.slice(1), { cwd, output });
    if (res.exitCode) process.exitCode = res.exitCode;
    return;
  }
  const cfg = loadConfig({ cwd });
  const repo = cfg.repo;
  if (!api) need(repo, 'Set repo in circuit.config.json or CIRCUIT_REPO=owner/repo');
  const gh = api ?? github(repo);
  const store = new Store(gh);
  const canonical = (ref) => `https://github.com/${repo || 'owner/repo'}/blob/${ref}/state.json`;
  const at = execFileSync('date', ['-u', '+%Y-%m-%dT%H:%M:%SZ'], { encoding: 'utf8' }).trim();
  if (command === 'status') { const value = await store.read(); output(arg === '--json' ? JSON.stringify(value, null, 2) : radar(value.state, at, canonical(value.head))); return; }
  if (command === 'check-prs') {
    let json = false, excludeBranch;
    const rawPaths = [];
    for (let i = 1; i < argv.length; i++) {
      const token = argv[i];
      if (token === '--json') json = true;
      else if (token === '--exclude-branch') { need(i + 1 < argv.length && !argv[i + 1].startsWith('-'), 'check-prs --exclude-branch needs a branch name'); excludeBranch = argv[++i]; }
      else if (token.startsWith('--exclude-branch=')) { excludeBranch = token.slice('--exclude-branch='.length); need(excludeBranch, 'check-prs --exclude-branch needs a branch name'); }
      else { need(!token.startsWith('-'), usage); rawPaths.push(token); }
    }
    need(rawPaths.length > 0, usage);
    const repoRoot = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    const paths = rawPaths.map((p) => canonicalPath(p, repoRoot));
    const openPrOverlaps = await findOpenPrOverlaps(gh, paths, { excludeBranch });
    const ok = openPrOverlaps.length === 0;
    if (json) output(JSON.stringify({ ok, paths, excludeBranch: excludeBranch ?? null, openPrOverlaps }, null, 2));
    else if (ok) output(`No open PR overlaps for ${paths.join(', ')}.`);
    else output(`Open PR overlaps (${openPrOverlaps.length}):\n${openPrOverlaps.map((p) => `- #${p.number}${p.draft ? ' [draft]' : ''} (${p.branch}): ${p.title} — ${p.paths.join(', ')}${p.url ? ` (${p.url})` : ''}`).join('\n')}`);
    need(ok, `open PR overlap: ${openPrOverlaps.map((p) => `#${p.number} (${p.branch})`).join(', ')}`);
    return;
  }
  if (command === 'sync') { await syncRadar(store, (s) => radar(s, at, canonical(store.ref))); output('Radar synchronized.'); return; }
  if (command === 'activate') { const value = await activate(store, arg); output(JSON.stringify({ committed: true, version: value.state.version, canonical: canonical(value.head) })); return; }
  if (command === 'latest' || command === 'project') {
    const value = await store.read(), artifact = artifactAt(value.state, arg, argv[2]);
    output(JSON.stringify(command === 'project' ? { handoff: artifact ? await project(gh, artifact) : null } : { canonical: canonical(value.head), artifact, historical: !value.state.claims.some((c) => c.handoffId === artifact?.id && key(c) === `${arg}/${argv[2]}`) }, null, 2)); return;
  }
  if (command === 'init') {
    let registered;
    try { registered = await store.read(); } catch (e) { if (e.status !== 404) throw e; }
    const number = registered?.state.radarIssue ?? Number(arg);
    need(Number.isSafeInteger(number) && number > 0, 'init needs an existing marked radar issue number');
    const issue = await gh('GET', `issues/${number}`);
    need(!issue.pull_request && issue.body?.startsWith('<!-- circuit:radar v1 -->'), 'refusing an unrelated radar issue');
    if (!registered) await store.init(emptyState(number, ATOMIC_VERSION));
    await syncRadar(store, (s) => radar(s, at, canonical(store.ref))); output(`Radar ready: ${issue.html_url}; a maintainer can pin it.`); return;
  }
  const dryRun = command === 'claim' && argv.length === 3 && (argv[1] === '--dry-run' || argv[2] === '--dry-run');
  const inputFile = dryRun ? (argv[1] === '--dry-run' ? argv[2] : argv[1]) : arg;
  need(['claim', 'heartbeat', 'release', 'handoff', 'resume'].includes(command) && inputFile && inputFile !== '--dry-run' && argv.length === (dryRun ? 3 : 2), usage);
  const input = JSON.parse(readFileSync(inputFile, 'utf8'));
  need(slug(input.role) && slug(input.slice), 'role and slice must be task-based slugs');
  const gitPath = (name) => resolve(cwd, execFileSync('git', ['-C', cwd, 'rev-parse', '--git-path', name], { encoding: 'utf8' }).trim());
  const receiptPath = gitPath(receiptName(input));
  const receipt = readReceipt(receiptPath, gitPath(`circuit-${input.role}-${input.slice}.json`), input, command);
  const payload = { ...input, generation: input.generation ?? receipt.generation };
  if (command === 'claim') {
    const repoRoot = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    payload.paths = (input.paths ?? []).map((p) => canonicalPath(p, repoRoot));
    const branch = execFileSync('git', ['-C', cwd, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
    need(payload.branch === branch, 'claim branch must match this worktree');
  }
  const claimOpts = { requireOrigin: cfg.prompts.mode === 'required', repo };
  if (dryRun) {
    const { state } = await store.read();
    let claimError = null;
    try { change(state, 'claim', payload, at, randomUUID(), claimOpts); }
    catch (error) { claimError = error.message; }
    const openPrOverlaps = await findOpenPrOverlaps(gh, payload.paths, { excludeBranch: payload.branch });
    const ok = !claimError && openPrOverlaps.length === 0;
    output(JSON.stringify({ dryRun: true, ok, branch: payload.branch, paths: payload.paths, claimError, openPrOverlaps }, null, 2));
    need(ok, claimError || `open PR overlap: ${openPrOverlaps.map((p) => `#${p.number} (${p.branch})`).join(', ')}`);
    return;
  }
  const generation = randomUUID();
  const result = ['handoff', 'resume'].includes(command) ? await transition(store, command, payload, at, cwd) : await store.update((s) => change(s, command, payload, at, generation, claimOpts));
  const { state } = result;
  const current = state.claims.find((c) => key(c) === key(input));
  // Save the ownership receipt before the optional view update. A view failure
  // cannot strand the caller without its generation or turn a claim into a retry.
  let receiptStatus = 'saved';
  try { atomicReceipt(receiptPath, { role: input.role, slice: input.slice, generation: current?.generation, released: !current }); }
  catch { receiptStatus = 'not saved; recover generation from status --json and supply it explicitly'; }
  let projection = 'synchronized';
  let handoff;
  if (command === 'handoff') { try { handoff = await project(api, result.artifact); } catch (e) { handoff = `${e.message}; canonical artifact is safe, retry project ${input.role} ${input.slice}`; } }
  try { await syncRadar(store, (s) => radar(s, at, canonical(store.ref))); } catch (e) { projection = `${e.message}; run sync`; }
  output(JSON.stringify({ committed: true, canonical: canonical(result.head), claim: current ?? null, artifact: result.artifact, checkout: result.checkout, handoff, receipt: receiptStatus, radar: projection }, null, 2));
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  run(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
