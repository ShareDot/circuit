#!/usr/bin/env node
// Local environment and Circuit health check CLI (`circuit doctor`).
import { execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from '../config.mjs';
import { github, Store } from '../coordination/github.mjs';

const MIN_NODE_MAJOR = 22;
const MIN_GIT = [2, 46];
const TOKEN_CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../../bin/circuit-token.mjs');
const USAGE = 'usage: circuit doctor [--auth] [--json] [--repo <owner/repo>] [--help]';
const firstLine = (text, fallback) => (text || fallback).trim().split('\n')[0];

function defaultExec(cmd, args, { cwd } = {}) {
  try {
    return { ok: true, stdout: execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' };
  } catch (err) {
    return { ok: false, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? err.message ?? '') };
  }
}

function defaultReadFile(filePath) {
  try { return readFileSync(filePath, 'utf8'); } catch { return null; }
}

function defaultIsExecutable(filePath) {
  try { accessSync(filePath, constants.X_OK); return true; } catch { return false; }
}

function parseFlags(argv) {
  const flags = { auth: false, json: false, help: false, repo: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--auth') flags.auth = true;
    else if (arg === '--json') flags.json = true;
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg === '--repo') {
      flags.repo = argv[++i] ?? '';
      if (!flags.repo) return { error: '--repo requires a value' };
    } else return { error: `unknown argument: ${arg}` };
  }
  return flags;
}

function checkNode(nodeVersion) {
  const clean = String(nodeVersion).replace(/^v/, '');
  const major = Number(clean.split('.')[0]);
  const ok = Number.isInteger(major) && major >= MIN_NODE_MAJOR;
  return { name: 'node', ok, detail: ok ? `v${clean} (>= ${MIN_NODE_MAJOR})` : `v${clean} (need >= ${MIN_NODE_MAJOR})` };
}

function checkGit(exec, cwd) {
  const res = exec('git', ['--version'], { cwd });
  const match = res.ok ? /git version (\d+)\.(\d+)/.exec(res.stdout) : null;
  if (!match) return { name: 'git', ok: false, detail: firstLine(res.stderr, 'git not found') };
  const [major, minor] = [Number(match[1]), Number(match[2])];
  const ok = major > MIN_GIT[0] || (major === MIN_GIT[0] && minor >= MIN_GIT[1]);
  return { name: 'git', ok, detail: ok ? `${major}.${minor} (>= ${MIN_GIT.join('.')})` : `${major}.${minor} (need >= ${MIN_GIT.join('.')})` };
}

function checkGh(exec, cwd) {
  const res = exec('gh', ['auth', 'status'], { cwd });
  return { name: 'gh', ok: res.ok, detail: res.ok ? 'authenticated' : firstLine(res.stderr || res.stdout, 'gh auth status failed') };
}

function checkWorktree(exec, cwd, defaultBranch) {
  const inside = exec('git', ['rev-parse', '--is-inside-work-tree'], { cwd });
  if (!inside.ok || inside.stdout.trim() !== 'true') return { name: 'worktree', ok: false, detail: 'not inside a git worktree' };
  const sym = exec('git', ['symbolic-ref', '--short', 'HEAD'], { cwd });
  const branch = sym.ok ? sym.stdout.trim() : '';
  if (!branch) return { name: 'worktree', ok: false, detail: 'detached HEAD; switch to a task branch' };
  if (branch === defaultBranch) return { name: 'worktree', ok: false, detail: `on ${defaultBranch}; use an assigned task branch` };
  return { name: 'worktree', ok: true, detail: `branch ${branch}` };
}

function checkPrePushHook(exec, readFile, isExecutable, cwd) {
  const configured = exec('git', ['config', '--type=path', '--get', 'core.hooksPath'], { cwd });
  let hookPath = null;
  if (configured.ok && configured.stdout.trim()) {
    const top = exec('git', ['rev-parse', '--show-toplevel'], { cwd });
    const baseDir = top.ok && top.stdout.trim() ? top.stdout.trim() : cwd;
    hookPath = resolve(baseDir, configured.stdout.trim(), 'pre-push');
  } else {
    const gitPath = exec('git', ['rev-parse', '--git-path', 'hooks/pre-push'], { cwd });
    if (gitPath.ok && gitPath.stdout.trim()) hookPath = resolve(cwd, gitPath.stdout.trim());
  }
  if (!hookPath) return { name: 'pre-push-hook', ok: false, detail: 'missing pre-push hook; install pre-push-queue-guard' };
  const content = readFile(hookPath);
  if (content === null) return { name: 'pre-push-hook', ok: false, detail: `missing pre-push hook at ${hookPath}` };
  if (!/pre-push-queue-guard|hooks\/pre-push/.test(content)) return { name: 'pre-push-hook', ok: false, detail: `${hookPath} does not reference pre-push-queue-guard` };
  if (!isExecutable(hookPath)) return { name: 'pre-push-hook', ok: false, detail: `${hookPath} is not executable` };
  return { name: 'pre-push-hook', ok: true, detail: hookPath };
}

async function checkCircuitState(readState) {
  try {
    const { state } = await readState();
    const active = state.claims.filter((c) => c.status === 'active').length;
    return { name: 'circuit-state', ok: true, detail: `v${state.version}, ${active} active (${state.claims.length} total) claims` };
  } catch (err) {
    return { name: 'circuit-state', ok: false, detail: firstLine(String(err?.message || err), 'failed to read circuit/active-state') };
  }
}

function checkBuildersAuth(exec, cwd, repo, nodeBin, tokenCli = TOKEN_CLI) {
  const args = [tokenCli, 'builders', '--', 'gh', 'api', '/installation/repositories', '--jq', '.repositories[].full_name'];
  const res = exec(nodeBin, args, { cwd });
  if (!res.ok) return { name: 'builders-auth', ok: false, detail: firstLine(res.stderr || res.stdout, 'builders token check failed') };
  const repos = res.stdout.split(/\r?\n/).map((line) => line.trim().toLowerCase()).filter(Boolean);
  const ok = repos.includes(repo.toLowerCase());
  return { name: 'builders-auth', ok, detail: ok ? `builders App authorized for ${repo}` : `${repo} not in installation repositories` };
}

export async function runDoctor(argv = [], deps = {}) {
  const parsed = parseFlags(argv);
  const stdout = deps.stdout ?? ((text) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text) => process.stderr.write(text));
  if (parsed.error) { stderr(`${parsed.error}\n${USAGE}\n`); return { ok: false, exitCode: 2, checks: [] }; }
  if (parsed.help) { stdout(`${USAGE}\n`); return { ok: true, exitCode: 0, checks: [] }; }

  const cwd = deps.cwd ?? process.cwd();
  const cfg = loadConfig({ cwd });
  const repo = parsed.repo || deps.repo || cfg.repo;
  const defaultBranch = deps.defaultBranch ?? cfg.defaultBranch;
  const exec = deps.exec ?? defaultExec;
  const readFile = deps.readFile ?? defaultReadFile;
  const isExecutable = deps.isExecutable ?? defaultIsExecutable;
  const readState = deps.readState ?? (() => {
    if (!repo) throw new Error('repository not configured (set circuit.config.json repo or CIRCUIT_REPO)');
    return new Store(github(repo)).read();
  });
  const checks = [
    checkNode(deps.nodeVersion ?? process.versions.node),
    checkGit(exec, cwd),
    checkGh(exec, cwd),
    checkWorktree(exec, cwd, defaultBranch),
    checkPrePushHook(exec, readFile, isExecutable, cwd),
    await checkCircuitState(readState),
  ];
  if (parsed.auth) checks.push(checkBuildersAuth(exec, cwd, repo, deps.nodeBin ?? process.execPath, deps.tokenCli ?? TOKEN_CLI));

  const ok = checks.every((c) => c.ok);
  if (parsed.json) stdout(`${JSON.stringify({ ok, checks }, null, 2)}\n`);
  else for (const c of checks) stdout(`[${c.ok ? 'PASS' : 'FAIL'}] ${c.name}: ${c.detail}\n`);
  return { ok, exitCode: ok ? 0 : 1, checks };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  process.exitCode = (await runDoctor(process.argv.slice(2))).exitCode;
}
