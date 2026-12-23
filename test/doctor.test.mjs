import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runDoctor } from '../src/tools/doctor.mjs';

function makeDeps(overrides = {}) {
  const calls = [];
  const cwd = overrides.cwd ?? '/repo/worktree';
  const hookPath = resolve(cwd, '.git/hooks/pre-push');
  const files = overrides.files ?? { [hookPath]: '#!/bin/sh\ngit show origin/main:scripts/hooks/pre-push-queue-guard.mjs\n' };
  const handlers = {
    'git --version': { ok: true, stdout: 'git version 2.47.0\n', stderr: '' },
    'gh auth status': { ok: true, stdout: 'Logged in\n', stderr: '' },
    'git rev-parse --is-inside-work-tree': { ok: true, stdout: 'true\n', stderr: '' },
    'git symbolic-ref --short HEAD': { ok: true, stdout: 'agent/test/task/demo\n', stderr: '' },
    'git rev-parse --show-toplevel': { ok: true, stdout: `${cwd}\n`, stderr: '' },
    'git config --type=path --get core.hooksPath': { ok: false, stdout: '', stderr: '' },
    'git rev-parse --git-path hooks/pre-push': { ok: true, stdout: '.git/hooks/pre-push\n', stderr: '' },
    ...overrides.handlers,
  };
  let out = '';
  let err = '';
  const deps = {
    cwd,
    repo: overrides.repo,
    nodeVersion: overrides.nodeVersion ?? '22.14.0',
    nodeBin: 'node',
    exec(cmd, args) {
      calls.push([cmd, args]);
      if (cmd === 'node' && args[0]?.endsWith('circuit-token.mjs')) {
        return overrides.authResult ?? { ok: true, stdout: 'acme/app\n', stderr: '' };
      }
      return handlers[`${cmd} ${args.join(' ')}`] ?? { ok: false, stdout: '', stderr: 'unexpected' };
    },
    readFile: 'readFile' in overrides ? overrides.readFile : ((p) => (Object.hasOwn(files, p) ? files[p] : null)),
    isExecutable: 'isExecutable' in overrides ? overrides.isExecutable : (() => true),
    readState: overrides.readState ?? (async () => ({
      head: 'abc123',
      state: { version: 1, revision: 9, claims: [{ status: 'active' }, { status: 'paused' }] },
    })),
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
  };
  return { deps, calls, output: () => ({ out, err }) };
}

test('default checks pass without running builders-auth', async () => {
  const { deps, calls, output } = makeDeps();
  const res = await runDoctor([], deps);
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.deepEqual(res.checks.map((c) => c.name), ['node', 'git', 'gh', 'worktree', 'pre-push-hook', 'circuit-state']);
  assert.match(res.checks.find((c) => c.name === 'circuit-state').detail, /v1, 1 active \(2 total\) claims/);
  assert.equal(calls.some(([cmd]) => cmd === 'node'), false);
  assert.match(output().out, /\[PASS\] circuit-state:/);
});

test('--json emits structured JSON and --help exits 0', async () => {
  const jsonRun = makeDeps();
  assert.equal((await runDoctor(['--json'], jsonRun.deps)).exitCode, 0);
  const parsed = JSON.parse(jsonRun.output().out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.checks.length, 6);

  const helpRun = makeDeps();
  assert.equal((await runDoctor(['--help'], helpRun.deps)).exitCode, 0);
  assert.equal(helpRun.calls.length, 0);
  assert.match(helpRun.output().out, /usage: circuit doctor/);
});

test('unknown flags and positional args exit 2', async () => {
  for (const argv of [['--unknown'], ['extra']]) {
    const { deps, output } = makeDeps();
    const res = await runDoctor(argv, deps);
    assert.equal(res.exitCode, 2);
    assert.match(output().err, /unknown argument:/);
  }
});

test('node, git, gh, and circuit-state failures exit 1', async () => {
  const { deps } = makeDeps({
    nodeVersion: '20.11.0',
    handlers: {
      'git --version': { ok: true, stdout: 'git version 2.45.9\n', stderr: '' },
      'gh auth status': { ok: false, stdout: '', stderr: 'not logged in\n' },
    },
    readState: async () => { throw new Error('HTTP 500'); },
  });
  const res = await runDoctor([], deps);
  assert.equal(res.exitCode, 1);
  for (const name of ['node', 'git', 'gh', 'circuit-state']) {
    assert.equal(res.checks.find((c) => c.name === name).ok, false, `${name} should fail`);
  }
});

test('worktree rejects non-repo, detached HEAD, and main branch', async () => {
  const cases = [
    [{ 'git rev-parse --is-inside-work-tree': { ok: false, stdout: '', stderr: '' } }, /not inside/],
    [{ 'git symbolic-ref --short HEAD': { ok: false, stdout: '', stderr: '' } }, /detached HEAD/],
    [{ 'git symbolic-ref --short HEAD': { ok: true, stdout: 'main\n', stderr: '' } }, /on main/],
  ];
  for (const [handlers, match] of cases) {
    const res = await runDoctor([], makeDeps({ handlers }).deps);
    assert.equal(res.exitCode, 1);
    assert.match(res.checks.find((c) => c.name === 'worktree').detail, match);
  }
});

test('pre-push-hook respects core.hooksPath without fallback and requires executable bit', async () => {
  assert.equal((await runDoctor([], makeDeps({ files: {} }).deps)).checks.find((c) => c.name === 'pre-push-hook').ok, false);
  const wrongPath = resolve('/repo/worktree', '.git/hooks/pre-push');
  assert.equal((await runDoctor([], makeDeps({ files: { [wrongPath]: '#!/bin/sh\necho custom\n' } }).deps)).checks.find((c) => c.name === 'pre-push-hook').ok, false);

  // core.hooksPath set to an empty dir must FAIL even when .git/hooks/pre-push exists
  const emptyHooksPath = makeDeps({
    handlers: { 'git config --type=path --get core.hooksPath': { ok: true, stdout: '/repo/empty-hooks\n', stderr: '' } },
  });
  const emptyRes = await runDoctor([], emptyHooksPath.deps);
  assert.equal(emptyRes.checks.find((c) => c.name === 'pre-push-hook').ok, false);

  // Non-executable hook fails (mocked and real 0644 vs 0755 via default isExecutable)
  const nonExec = await runDoctor([], makeDeps({ isExecutable: () => false }).deps);
  assert.equal(nonExec.checks.find((c) => c.name === 'pre-push-hook').ok, false);
  assert.match(nonExec.checks.find((c) => c.name === 'pre-push-hook').detail, /not executable/);

  const dir = mkdtempSync(join(tmpdir(), 'circuit-doctor-'));
  try {
    const hook = join(dir, 'pre-push');
    writeFileSync(hook, '#!/bin/sh\n# scripts/hooks/pre-push\n');
    chmodSync(hook, 0o644);
    const fsHandlers = { 'git config --type=path --get core.hooksPath': { ok: true, stdout: `${dir}\n`, stderr: '' } };
    const mode644 = await runDoctor([], makeDeps({ handlers: fsHandlers, readFile: undefined, isExecutable: undefined }).deps);
    assert.equal(mode644.checks.find((c) => c.name === 'pre-push-hook').ok, false);

    chmodSync(hook, 0o755);
    const mode755 = await runDoctor([], makeDeps({ handlers: fsHandlers, readFile: undefined, isExecutable: undefined }).deps);
    assert.equal(mode755.checks.find((c) => c.name === 'pre-push-hook').ok, true);

    // Real git repo: relative core.hooksPath resolved from repo root even when cwd is mobile/,
    // and ~/hooks expanded via git config --type=path.
    const repoDir = join(dir, 'repo');
    const subDir = join(repoDir, 'mobile');
    const relHooks = join(repoDir, 'custom-hooks');
    const homeDir = join(dir, 'fake-home');
    const tildeHooks = join(homeDir, 'hooks');
    mkdirSync(subDir, { recursive: true });
    mkdirSync(relHooks, { recursive: true });
    mkdirSync(tildeHooks, { recursive: true });
    execFileSync('git', ['init', '-b', 'agent/test/task/hooks', repoDir], { stdio: 'ignore' });
    writeFileSync(join(relHooks, 'pre-push'), '#!/bin/sh\n# pre-push-queue-guard\n');
    chmodSync(join(relHooks, 'pre-push'), 0o755);
    writeFileSync(join(tildeHooks, 'pre-push'), '#!/bin/sh\n# pre-push-queue-guard\n');
    chmodSync(join(tildeHooks, 'pre-push'), 0o755);

    const realExec = (cmd, args, opts) => {
      if (cmd === 'gh') return { ok: true, stdout: 'Logged in\n', stderr: '' };
      try {
        const stdout = execFileSync(cmd, args, { cwd: opts?.cwd, env: { ...process.env, HOME: homeDir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        return { ok: true, stdout, stderr: '' };
      } catch (e) {
        return { ok: false, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
      }
    };
    const baseReal = { exec: realExec, readFile: undefined, isExecutable: undefined, readState: makeDeps().deps.readState, stdout: () => {}, stderr: () => {} };

    execFileSync('git', ['-C', repoDir, 'config', 'core.hooksPath', 'custom-hooks'], { stdio: 'ignore' });
    const relRes = await runDoctor([], { ...baseReal, cwd: subDir });
    assert.equal(relRes.checks.find((c) => c.name === 'pre-push-hook').ok, true);

    execFileSync('git', ['-C', repoDir, 'config', 'core.hooksPath', '~/hooks'], { stdio: 'ignore' });
    const tildeRes = await runDoctor([], { ...baseReal, cwd: subDir });
    assert.equal(tildeRes.checks.find((c) => c.name === 'pre-push-hook').ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--auth invokes builders role, compares repo case-insensitively, and handles failures', async () => {
  const pass = makeDeps({ repo: 'acme/app', authResult: { ok: true, stdout: 'Acme/App\n', stderr: '' } });
  const res = await runDoctor(['--auth'], pass.deps);
  assert.equal(res.ok, true);
  const authCalls = pass.calls.filter(([cmd]) => cmd === 'node');
  assert.equal(authCalls.length, 1);
  assert.equal(authCalls[0][1][1], 'builders');
  assert.equal(authCalls[0][1][2], '--');

  const wrong = await runDoctor(['--auth'], makeDeps({ repo: 'acme/app', authResult: { ok: true, stdout: 'acme/other\n', stderr: '' } }).deps);
  assert.equal(wrong.checks.find((c) => c.name === 'builders-auth').ok, false);

  const failed = await runDoctor(['--auth'], makeDeps({ repo: 'acme/app', authResult: { ok: false, stdout: '', stderr: 'token error\n' } }).deps);
  assert.equal(failed.checks.find((c) => c.name === 'builders-auth').ok, false);
});
