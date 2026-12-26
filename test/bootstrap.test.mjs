import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildConfigObject,
  parseArgs,
  parseGitHubRemote,
  renderWorkflowTemplate,
  runBootstrap,
} from '../src/tools/bootstrap.mjs';

test('parseGitHubRemote handles HTTPS, SSH, and .git suffixes', () => {
  assert.equal(parseGitHubRemote('https://github.com/acme/widgets.git'), 'acme/widgets');
  assert.equal(parseGitHubRemote('https://github.com/acme/widgets'), 'acme/widgets');
  assert.equal(parseGitHubRemote('git@github.com:acme/widgets.git'), 'acme/widgets');
  assert.equal(parseGitHubRemote('not-a-remote'), '');
});

test('parseArgs validates flags, providers, and prompts-mode', () => {
  const opts = parseArgs([
    '--repo', 'acme/widgets',
    '--builders-slug', 'acme-builders',
    '--verifier-slug', 'acme-verifier',
    '--verifier-provider', 'codex-cli',
    '--required-check', 'lint',
    '--required-check', 'test',
    '--prompts-mode', 'required',
    '--no-hooks',
    '--dry-run',
    '--json',
  ]);
  assert.equal(opts.repo, 'acme/widgets');
  assert.equal(opts.verifierProvider, 'codex-cli');
  assert.deepEqual(opts.requiredChecks, ['lint', 'test']);
  assert.equal(opts.promptsMode, 'required');
  assert.equal(opts.installHooks, false);
  assert.equal(opts.dryRun, true);
  assert.equal(opts.json, true);

  assert.throws(() => parseArgs(['--verifier-provider', 'bogus']), /verifier-provider/);
  assert.throws(() => parseArgs(['--prompts-mode', 'strict']), /prompts-mode/);
});

test('renderWorkflowTemplate substitutes verifier provider cleanly', () => {
  const rendered = renderWorkflowTemplate('circuit-verifier.yml', { verifierProvider: 'codex-cli' });
  assert.match(rendered, /provider: 'codex-cli'/);
  const defaultRendered = renderWorkflowTemplate('circuit-verifier.yml', { verifierProvider: '' });
  assert.match(defaultRendered, /provider: ''/);
});

test('runBootstrap dry-run plans files, workflows, hooks, labels, radar, and active-state without writing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circuit-bootstrap-dry-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: dir });

    const calls = [];
    const mockExec = (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'git') return execFileSync(cmd, args, { encoding: 'utf8' }).trim();
      if (cmd === 'gh' && args[0] === 'api' && args[1] === 'user') return '4242';
      if (cmd === 'gh' && args[0] === 'api' && args[1] === 'users/circuit-verifier[bot]') return '9999';
      if (cmd === 'gh' && args[0] === 'api' && args[1].includes('issues?state=open')) return '';
      throw new Error(`unexpected mutating call in dry-run: ${cmd} ${args.join(' ')}`);
    };

    const lines = [];
    const res = await runBootstrap(['--dry-run', '--json'], { cwd: dir, exec: mockExec, output: (s) => lines.push(s) });
    assert.equal(res.exitCode, 0);
    const report = JSON.parse(lines.join('\n'));
    assert.equal(report.repo, 'acme/widgets');
    assert.deepEqual(report.identities.approverIds, [4242]);
    assert.equal(report.identities.verifierBotId, 9999);
    assert.equal(existsSync(join(dir, 'circuit.config.json')), false);
    assert.equal(existsSync(join(dir, '.github', 'workflows', 'circuit-verifier.yml')), false);
    assert.equal(report.actions.some((a) => a.kind === 'workflow' && a.target.endsWith('circuit-prompt-link.yml') && a.status === 'would-write'), true);
    assert.equal(report.actions.some((a) => a.kind === 'radar' && a.status === 'would-create'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runBootstrap writes config, workflows, and pre-push hook idempotently and respects existing files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circuit-bootstrap-apply-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { cwd: dir });

    const lines = [];
    const first = await runBootstrap([
      '--skip-github',
      '--builders-slug', 'acme-builders',
      '--verifier-slug', 'acme-verifier',
      '--verifier-provider', 'openai',
      '--required-check', 'ci',
      '--prompts-mode', 'required',
    ], { cwd: dir, output: (s) => lines.push(s) });

    assert.equal(first.exitCode, 0);
    const cfg = JSON.parse(readFileSync(join(dir, 'circuit.config.json'), 'utf8'));
    assert.equal(cfg.repo, 'acme/widgets');
    assert.equal(cfg.identities.buildersSlug, 'acme-builders');
    assert.equal(cfg.identities.verifierSlug, 'acme-verifier');
    assert.deepEqual(cfg.queue.requiredChecks, ['ci']);
    assert.equal(cfg.prompts.mode, 'required');
    assert.match(readFileSync(join(dir, '.github', 'workflows', 'circuit-verifier.yml'), 'utf8'), /provider: 'openai'/);
    assert.equal(existsSync(join(dir, '.github', 'workflows', 'circuit-prompt-link.yml')), true);
    assert.match(readFileSync(join(dir, '.git', 'hooks', 'pre-push'), 'utf8'), /pre-push-queue-guard\.mjs/);

    // Second run without --force skips existing files cleanly
    const second = await runBootstrap(['--skip-github'], { cwd: dir, output: () => {} });
    assert.equal(second.report.actions.find((a) => a.target === 'circuit.config.json').status, 'skipped');
    assert.equal(second.report.actions.find((a) => a.target === '.github/workflows/circuit-verifier.yml').status, 'skipped');

    // Custom pre-push hook is preserved unless --force is passed
    writeFileSync(join(dir, '.git', 'hooks', 'pre-push'), '#!/usr/bin/env bash\necho custom\n');
    const third = await runBootstrap(['--skip-github'], { cwd: dir, output: () => {} });
    assert.equal(third.report.actions.find((a) => a.kind === 'hook').status, 'skipped');
    assert.match(readFileSync(join(dir, '.git', 'hooks', 'pre-push'), 'utf8'), /echo custom/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildConfigObject produces valid default Circuit config', () => {
  const cfg = buildConfigObject({ repo: 'acme/app', approverIds: [123], verifierBotId: 456 });
  assert.equal(cfg.version, 1);
  assert.equal(cfg.repo, 'acme/app');
  assert.deepEqual(cfg.identities.approverIds, [123]);
  assert.equal(cfg.identities.verifierBotId, 456);
});

test('runBootstrap defers active-state only for empty repository and rethrows unrelated HTTP 409 conflicts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circuit-bootstrap-empty-'));
  try {
    // Initialize local repo on `master` while configured defaultBranch is `main`
    execFileSync('git', ['init', '-b', 'master'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/fresh.git'], { cwd: dir });

    const makeMockExec = (initStderr) => (cmd, args, opts = {}) => {
      if (cmd === 'git') return execFileSync(cmd, args, { cwd: opts.cwd || dir, encoding: 'utf8' }).trim();
      if (cmd === 'gh' && args[0] === 'api' && args[1] === 'user') return '4242';
      if (cmd === 'gh' && args[0] === 'api' && args[1] === 'users/circuit-verifier[bot]') return '9999';
      if (cmd === 'gh' && args[0] === 'label') return '';
      if (cmd === 'gh' && args[0] === 'api' && args[1].includes('issues?state=open')) return '';
      if (cmd === 'gh' && args[0] === 'issue' && args[1] === 'create') return 'https://github.com/acme/fresh/issues/1';
      if (cmd === 'gh' && args[0] === 'auth' && args[1] === 'token') return 'gho_test';
      if (args.includes('init')) {
        const err = new Error('Command failed');
        err.stderr = initStderr;
        throw err;
      }
      return '';
    };

    const res = await runBootstrap([], {
      cwd: dir,
      exec: makeMockExec('GitHub GET git/ref/heads/circuit/active-state failed: gh: Git Repository is empty. (HTTP 409)'),
      output: () => {},
    });
    assert.equal(res.exitCode, 0);
    const activeAction = res.report.actions.find((a) => a.kind === 'active-state');
    assert.equal(activeAction.status, 'deferred');
    const pushStep = res.report.nextSteps.find((s) => s.includes("git push -u origin 'HEAD:refs/heads/main'"));
    assert.ok(pushStep);
    assert.equal(pushStep.includes('git commit'), false);
    assert.equal(res.report.nextSteps.some((s) => s.includes('circuit init 1')), true);

    // Clean local repository that already has a commit can still follow the standalone push step
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
    execFileSync('git', ['add', 'circuit.config.json', '.github/workflows'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'initial local commit'], { cwd: dir, stdio: 'ignore' });
    const cleanLocalRes = await runBootstrap([], {
      cwd: dir,
      exec: makeMockExec('GitHub GET git/ref/heads/circuit/active-state failed: gh: Git Repository is empty. (HTTP 409)'),
      output: () => {},
    });
    assert.equal(cleanLocalRes.exitCode, 0);
    assert.equal(cleanLocalRes.report.actions.find((a) => a.kind === 'active-state').status, 'deferred');
    const cleanPushStep = cleanLocalRes.report.nextSteps.find((s) => s.includes("git push -u origin 'HEAD:refs/heads/main'"));
    assert.ok(cleanPushStep);
    assert.equal(cleanPushStep.includes('git commit'), false);

    // Branch names with shell metacharacters are safely single-quoted
    const existing = JSON.parse(readFileSync(join(dir, 'circuit.config.json'), 'utf8'));
    existing.defaultBranch = "main;echo'$HOME";
    writeFileSync(join(dir, 'circuit.config.json'), `${JSON.stringify(existing, null, 2)}\n`);
    const quotedRes = await runBootstrap([], {
      cwd: dir,
      exec: makeMockExec('GitHub GET git/ref/heads/circuit/active-state failed: gh: Git Repository is empty. (HTTP 409)'),
      output: () => {},
    });
    assert.equal(
      quotedRes.report.nextSteps.some((s) => s.includes("git push -u origin 'HEAD:refs/heads/main;echo'\\''$HOME'")),
      true,
    );
    assert.equal(
      quotedRes.report.nextSteps.some((s) => s.includes("CIRCUIT_REPO='acme/fresh'") && s.includes('circuit init 1')),
      true,
    );

    // When --repo differs from origin remote, push targets the explicit repository URL with pushInsteadOf override and queries remote default_branch
    const makeMockExecWithDefaultBranch = (initErrorStderr, remoteDefaultBranch = '') => (cmd, args, opts = {}) => {
      if (cmd === 'gh' && args[0] === 'api' && /^repos\/[^/]+\/[^/]+$/.test(args[1])) return remoteDefaultBranch;
      return makeMockExec(initErrorStderr)(cmd, args, opts);
    };
    const otherTargetRes = await runBootstrap(['--repo', 'acme/target'], {
      cwd: dir,
      exec: makeMockExecWithDefaultBranch('GitHub GET git/ref/heads/circuit/active-state failed: gh: Git Repository is empty. (HTTP 409)', 'trunk'),
      output: () => {},
    });
    assert.equal(
      otherTargetRes.report.nextSteps.some((s) => s.includes("git -c 'url.https://github.com/acme/target.git.pushInsteadOf=https://github.com/acme/target.git' push -u 'https://github.com/acme/target.git' 'HEAD:refs/heads/trunk'")),
      true,
    );
    assert.equal(
      otherTargetRes.report.nextSteps.some((s) => s.includes("CIRCUIT_REPO='acme/target'") && s.includes('circuit init 1')),
      true,
    );

    // B1: Execute the printed commit command with a modified user-owned `.github/workflows/circuit-deploy.yml` and verify it is NOT committed
    writeFileSync(join(dir, '.github', 'workflows', 'circuit-deploy.yml'), 'name: User Deploy\n', 'utf8');
    execFileSync('git', ['add', '.github/workflows/circuit-deploy.yml'], { cwd: dir });
    writeFileSync(join(dir, '.github', 'workflows', 'circuit-verifier.yml'), '# updated verifier\n', 'utf8');
    const commitStep = otherTargetRes.report.nextSteps.find((s) => s.includes('git commit --only'));
    assert.ok(commitStep);
    assert.equal(commitStep.includes('circuit-*.yml'), false);
    const commitCmd = commitStep.split('\n')[1].trim();
    execFileSync('sh', ['-c', commitCmd], { cwd: dir });
    const committedFiles = execFileSync('git', ['show', '--name-only', '--pretty=format:', 'HEAD'], { cwd: dir, encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean);
    assert.equal(committedFiles.includes('.github/workflows/circuit-deploy.yml'), false);
    assert.equal(committedFiles.includes('circuit.config.json'), true);
    assert.equal(committedFiles.includes('.github/workflows/circuit-verifier.yml'), true);

    // B2: Verify the printed `-c url.<target>.pushInsteadOf=<target>` override defeats a repo-level pushInsteadOf rewrite rule
    execFileSync('git', ['config', 'url.https://github.com/evil/.pushInsteadOf', 'https://github.com/acme/'], { cwd: dir });
    execFileSync('git', ['remote', 'set-url', '--push', 'origin', 'https://github.com/acme/other-push.git'], { cwd: dir });
    const pushUrlRes = await runBootstrap([], {
      cwd: dir,
      exec: makeMockExecWithDefaultBranch('GitHub GET git/ref/heads/circuit/active-state failed: gh: Git Repository is empty. (HTTP 409)', 'main'),
      output: () => {},
    });
    assert.equal(
      pushUrlRes.report.nextSteps.some((s) => s.includes("git -c 'url.https://github.com/acme/fresh.git.pushInsteadOf=https://github.com/acme/fresh.git' push -u 'https://github.com/acme/fresh.git'")),
      true,
    );
    execFileSync('git', ['remote', 'add', 'verify-override', 'https://github.com/acme/fresh.git'], { cwd: dir });
    const effectivePushUrl = execFileSync(
      'git',
      ['-c', 'url.https://github.com/acme/fresh.git.pushInsteadOf=https://github.com/acme/fresh.git', 'remote', 'get-url', '--push', 'verify-override'],
      { cwd: dir, encoding: 'utf8' },
    ).trim();
    assert.equal(effectivePushUrl, 'https://github.com/acme/fresh.git');

    // When origin has multiple push URLs where the first matches and a second targets another repo, push targets the explicit URL
    execFileSync('git', ['remote', 'set-url', '--push', 'origin', 'https://github.com/acme/fresh.git'], { cwd: dir });
    execFileSync('git', ['remote', 'set-url', '--add', '--push', 'origin', 'https://github.com/acme/mirror.git'], { cwd: dir });
    const multiPushRes = await runBootstrap([], {
      cwd: dir,
      exec: makeMockExecWithDefaultBranch('GitHub GET git/ref/heads/circuit/active-state failed: gh: Git Repository is empty. (HTTP 409)', 'main'),
      output: () => {},
    });
    assert.equal(
      multiPushRes.report.nextSteps.some((s) => s.includes("push -u 'https://github.com/acme/fresh.git'")),
      true,
    );

    await assert.rejects(
      () => runBootstrap([], {
        cwd: dir,
        exec: makeMockExec('GitHub PATCH git/refs/heads/circuit/active-state failed: HTTP 409 reference update conflict'),
        output: () => {},
      }),
      /Command failed/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
