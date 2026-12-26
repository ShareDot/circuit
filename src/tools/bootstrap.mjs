#!/usr/bin/env node
/**
 * src/tools/bootstrap.mjs: 1-command idempotent repository bootstrapper for Circuit.
 *
 *   circuit bootstrap [--repo owner/repo] [--builders-slug <slug>] [--verifier-slug <slug>]
 *     [--verifier-provider anthropic|openai|codex-cli|claude-cli|antigravity-cli]
 *     [--required-check <name>]... [--prompts-mode advisory|required]
 *     [--no-prompts] [--no-hooks] [--skip-github] [--force] [--dry-run] [--json]
 *
 * Automates:
 *   1. Auto-detecting `repo`, human `approverIds`, and `verifierBotId`
 *   2. Writing `circuit.config.json`
 *   3. Copying reusable caller workflows into `.github/workflows/`
 *   4. Installing the local `pre-push` merge-queue guard hook
 *   5. Ensuring queue labels, Radar issue (`<!-- circuit:radar v1 -->`), and `circuit/active-state`
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, loadConfig } from '../config.mjs';

const CIRCUIT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const TEMPLATES_DIR = join(CIRCUIT_ROOT, 'templates', 'workflows');
const HOOK_MARKER = '# managed-by: circuit-bootstrap';
const VALID_PROVIDERS = ['anthropic', 'openai', 'codex-cli', 'claude-cli', 'antigravity-cli'];
const LABELS = [
  { name: 'merge-queue', color: '0e8a16', description: 'Human approval to enqueue PR in Circuit Merge Queue' },
  { name: 'merge-queue-blocked', color: 'd93f0b', description: 'Circuit Merge Queue blocked awaiting fix' },
  { name: 'reverify', color: 'fbca04', description: 'Request a fresh Circuit Verifier pass' },
  { name: 'merge-queue-stalled', color: 'b60205', description: 'Circuit Merge Queue stalled' },
];

export const USAGE = `Usage: circuit bootstrap [options]

Options:
  --repo <owner/repo>           Target GitHub repository (auto-detected from git remote)
  --builders-slug <slug>        Builders GitHub App slug (default: circuit-builders)
  --verifier-slug <slug>        Verifier GitHub App slug (default: circuit-verifier)
  --verifier-provider <name>    anthropic | openai | codex-cli | claude-cli | antigravity-cli
  --required-check <name>       Required CI check name (repeatable; default: test)
  --prompts-mode <mode>         advisory | required (default: advisory)
  --no-prompts                  Skip circuit-prompt-link.yml workflow template
  --no-hooks                    Skip local .git/hooks/pre-push installation
  --skip-github                 Local files & hooks only (skip labels, Radar issue, active-state)
  --force                       Overwrite existing config, workflows, or hooks
  --dry-run                     Print planned actions without writing files or calling GitHub
  --json                        Output machine-readable JSON report
  --help, -h                    Show this help message`;

/** Extract `owner/repo` from an HTTPS or SSH GitHub remote URL. */
export function parseGitHubRemote(remoteUrl) {
  const s = String(remoteUrl ?? '').trim();
  const match = s.match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/);
  return match ? match[1] : '';
}

export function parseArgs(argv) {
  const opts = {
    repo: '',
    buildersSlug: '',
    verifierSlug: '',
    verifierProvider: 'anthropic',
    requiredChecks: [],
    promptsMode: 'advisory',
    withPrompts: true,
    installHooks: true,
    skipGithub: false,
    force: false,
    dryRun: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${flag} requires a value`);
      return argv[(i += 1)];
    };
    if (flag === '--help' || flag === '-h') opts.help = true;
    else if (flag === '--repo') opts.repo = next();
    else if (flag === '--builders-slug') opts.buildersSlug = next();
    else if (flag === '--verifier-slug') opts.verifierSlug = next();
    else if (flag === '--verifier-provider') opts.verifierProvider = next();
    else if (flag === '--required-check') opts.requiredChecks.push(next());
    else if (flag === '--prompts-mode') opts.promptsMode = next();
    else if (flag === '--no-prompts') opts.withPrompts = false;
    else if (flag === '--with-prompts') opts.withPrompts = true;
    else if (flag === '--no-hooks') opts.installHooks = false;
    else if (flag === '--install-hooks') opts.installHooks = true;
    else if (flag === '--skip-github') opts.skipGithub = true;
    else if (flag === '--force') opts.force = true;
    else if (flag === '--dry-run') opts.dryRun = true;
    else if (flag === '--json') opts.json = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  if (!VALID_PROVIDERS.includes(opts.verifierProvider)) {
    throw new Error(`--verifier-provider must be one of: ${VALID_PROVIDERS.join(', ')}`);
  }
  if (!['advisory', 'required'].includes(opts.promptsMode)) {
    throw new Error('--prompts-mode must be advisory or required');
  }
  return opts;
}

/** Build a clean `circuit.config.json` object from detected values and options. */
export function buildConfigObject({
  repo,
  defaultBranch = 'main',
  buildersSlug = DEFAULT_CONFIG.identities.buildersSlug,
  verifierSlug = DEFAULT_CONFIG.identities.verifierSlug,
  verifierBotId = null,
  approverIds = [],
  requiredChecks = ['test'],
  promptsMode = 'advisory',
  effectiveAt = '',
}) {
  return {
    version: 1,
    repo,
    defaultBranch,
    sharedPaths: [],
    exemptBranches: [...DEFAULT_CONFIG.exemptBranches],
    identities: {
      buildersSlug,
      verifierSlug,
      verifierBotId,
      approverIds,
    },
    queue: {
      mergeLabel: DEFAULT_CONFIG.queue.mergeLabel,
      blockedLabel: DEFAULT_CONFIG.queue.blockedLabel,
      reverifyLabel: DEFAULT_CONFIG.queue.reverifyLabel,
      stallLabel: DEFAULT_CONFIG.queue.stallLabel,
      requiredChecks: requiredChecks.length ? requiredChecks : ['test'],
      queueOnlyChecks: [],
      checkWorkflows: {},
    },
    delivery: {
      surfaces: {
        app: ['src/**'],
      },
      releaseIssue: null,
    },
    prompts: {
      mode: promptsMode,
      effectiveAt,
    },
  };
}

/** Render a workflow template from `templates/workflows/` with optional verifier provider override. */
export function renderWorkflowTemplate(filename, { verifierProvider = '' } = {}) {
  const raw = readFileSync(join(TEMPLATES_DIR, filename), 'utf8');
  if (filename === 'circuit-verifier.yml' && verifierProvider) {
    return raw.replace(/^(\s*provider:\s*)''$/m, `$1'${verifierProvider}'`);
  }
  return raw;
}

/** Build the executable `.git/hooks/pre-push` shim script. */
export function renderPrePushHook(guardScriptPath) {
  return `#!/usr/bin/env bash
${HOOK_MARKER}
set -euo pipefail
if [ -f "${guardScriptPath}" ]; then
  exec node "${guardScriptPath}" "$@"
fi
`;
}

function defaultExec(cmd, args, { cwd, env } = {}) {
  return execFileSync(cmd, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export async function runBootstrap(
  argv = [],
  {
    cwd = process.cwd(),
    env = process.env,
    exec = defaultExec,
    output = console.log,
  } = {},
) {
  const opts = parseArgs(argv);
  if (opts.help) {
    output(USAGE);
    return { exitCode: 0, help: true };
  }

  let existingCfg = null;
  try {
    const loaded = loadConfig({ cwd, env });
    if (loaded.configPath && resolve(dirname(loaded.configPath)) === resolve(cwd)) {
      existingCfg = loaded;
    }
  } catch { /* ignore invalid existing config when bootstrapping */ }

  let repo = opts.repo || existingCfg?.repo || env.CIRCUIT_REPO || '';
  if (!repo) {
    try {
      repo = parseGitHubRemote(exec('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { cwd, env }));
    } catch { /* non-git or no origin */ }
  }
  if (!repo) throw new Error('Could not detect repository. Pass --repo <owner/repo> or set a GitHub origin remote.');

  const buildersSlug = opts.buildersSlug || existingCfg?.identities?.buildersSlug || DEFAULT_CONFIG.identities.buildersSlug;
  const verifierSlug = opts.verifierSlug || existingCfg?.identities?.verifierSlug || DEFAULT_CONFIG.identities.verifierSlug;
  const requiredChecks = opts.requiredChecks.length
    ? opts.requiredChecks
    : (existingCfg?.queue?.requiredChecks?.length ? existingCfg.queue.requiredChecks : ['test']);

  let approverIds = existingCfg?.identities?.approverIds?.length ? [...existingCfg.identities.approverIds] : [];
  let verifierBotId = existingCfg?.identities?.verifierBotId ?? null;

  if (!opts.skipGithub) {
    if (!approverIds.length) {
      try {
        const id = Number(exec('gh', ['api', 'user', '--jq', '.id'], { cwd, env }));
        if (Number.isSafeInteger(id) && id > 0) approverIds = [id];
      } catch { /* gh not signed in or offline */ }
    }
    if (!verifierBotId) {
      try {
        const id = Number(exec('gh', ['api', `users/${verifierSlug}[bot]`, '--jq', '.id'], { cwd, env }));
        if (Number.isSafeInteger(id) && id > 0) verifierBotId = id;
      } catch { /* verifier App not created yet */ }
    }
  }

  const actions = [];
  const nextSteps = [];
  const recordAction = (kind, target, status, detail = '') => actions.push({ kind, target, status, detail });

  // 1. circuit.config.json
  const configPath = join(cwd, 'circuit.config.json');
  const configObj = buildConfigObject({
    repo,
    defaultBranch: existingCfg?.defaultBranch || 'main',
    buildersSlug,
    verifierSlug,
    verifierBotId,
    approverIds,
    requiredChecks,
    promptsMode: opts.promptsMode,
    effectiveAt: existingCfg?.prompts?.effectiveAt || (opts.withPrompts ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') : ''),
  });
  if (existsSync(configPath) && !opts.force) {
    recordAction('file', 'circuit.config.json', 'skipped', 'already exists (pass --force to overwrite)');
  } else {
    if (!opts.dryRun) writeFileSync(configPath, `${JSON.stringify(configObj, null, 2)}\n`, 'utf8');
    recordAction('file', 'circuit.config.json', opts.dryRun ? 'would-write' : 'written');
  }
  if (!verifierBotId) {
    nextSteps.push(`Run \`circuit setup-apps\` to create ${verifierSlug}, then set identities.verifierBotId in circuit.config.json.`);
  }

  // 2. Workflow templates
  const workflows = [
    'circuit-verifier.yml',
    'circuit-merge-queue.yml',
    'circuit-delivery.yml',
    ...(opts.withPrompts ? ['circuit-prompt-link.yml'] : []),
  ];
  const workflowsDir = join(cwd, '.github', 'workflows');
  for (const wf of workflows) {
    const rel = `.github/workflows/${wf}`;
    const dest = join(workflowsDir, wf);
    if (existsSync(dest) && !opts.force) {
      recordAction('workflow', rel, 'skipped', 'already exists');
      continue;
    }
    const content = renderWorkflowTemplate(wf, { verifierProvider: opts.verifierProvider });
    if (!opts.dryRun) {
      mkdirSync(workflowsDir, { recursive: true });
      writeFileSync(dest, content, 'utf8');
    }
    recordAction('workflow', rel, opts.dryRun ? 'would-write' : 'written');
  }

  // 3. Local pre-push git hook
  if (opts.installHooks) {
    let hooksDir = '';
    try {
      const gitCommonDir = exec('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { cwd, env });
      hooksDir = resolve(cwd, gitCommonDir, 'hooks');
    } catch { /* not a git repo */ }
    if (!hooksDir) {
      recordAction('hook', '.git/hooks/pre-push', 'skipped', 'not a git repository');
    } else {
      const hookPath = join(hooksDir, 'pre-push');
      const existing = existsSync(hookPath) ? readFileSync(hookPath, 'utf8') : '';
      const isManaged = existing.includes(HOOK_MARKER);
      if (existing && !isManaged && !opts.force) {
        recordAction('hook', '.git/hooks/pre-push', 'skipped', 'custom hook exists (pass --force to overwrite)');
      } else {
        const guardScript = join(CIRCUIT_ROOT, 'src', 'hooks', 'pre-push-queue-guard.mjs');
        if (!opts.dryRun) {
          mkdirSync(hooksDir, { recursive: true });
          writeFileSync(hookPath, renderPrePushHook(guardScript), 'utf8');
          chmodSync(hookPath, 0o755);
        }
        recordAction('hook', '.git/hooks/pre-push', opts.dryRun ? 'would-write' : 'written');
      }
    }
  }

  // 4. GitHub labels, Radar issue, and circuit/active-state
  if (!opts.skipGithub) {
    for (const label of LABELS) {
      if (opts.dryRun) {
        recordAction('label', label.name, 'would-ensure');
      } else {
        exec('gh', ['label', 'create', label.name, '-R', repo, '--color', label.color, '--description', label.description, '--force'], { cwd, env });
        recordAction('label', label.name, 'ensured');
      }
    }

    let radarIssue = null;
    try {
      const existingRadar = exec('gh', [
        'api', `repos/${repo}/issues?state=open&per_page=100`,
        '--jq', '[.[] | select((.pull_request | not) and ((.body // "") | startswith("<!-- circuit:radar v1 -->")))][0].number // empty',
      ], { cwd, env });
      if (existingRadar) radarIssue = Number(existingRadar);
    } catch { /* unable to list issues */ }

    if (radarIssue) {
      recordAction('radar', `#${radarIssue}`, 'exists');
    } else if (opts.dryRun) {
      recordAction('radar', 'Circuit Radar', 'would-create');
    } else {
      const createdUrl = exec('gh', [
        'issue', 'create', '-R', repo,
        '--title', 'Circuit Radar',
        '--body', '<!-- circuit:radar v1 -->',
      ], { cwd, env });
      const m = createdUrl.match(/\/issues\/(\d+)$/);
      radarIssue = m ? Number(m[1]) : null;
      recordAction('radar', radarIssue ? `#${radarIssue}` : createdUrl, 'created');
    }

    if (opts.dryRun) {
      recordAction('active-state', 'circuit/active-state', 'would-init', radarIssue ? `radar #${radarIssue}` : 'new radar');
    } else if (radarIssue) {
      const token = env.GH_TOKEN || exec('gh', ['auth', 'token'], { cwd, env });
      try {
        exec(process.execPath, [join(CIRCUIT_ROOT, 'bin', 'circuit.mjs'), 'init', String(radarIssue)], {
          cwd,
          env: { ...env, GH_TOKEN: token, CIRCUIT_REPO: repo },
        });
        recordAction('active-state', 'circuit/active-state', 'initialized', `radar #${radarIssue}`);
      } catch (err) {
        const detail = `${err?.message ?? ''}\n${err?.stderr ?? ''}\n${err?.stdout ?? ''}`;
        if (/Git Repository is empty/i.test(detail)) {
          const shellQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
          const bootstrapFiles = ['circuit.config.json', ...workflows.map((wf) => `.github/workflows/${wf}`)];
          const quotedBootstrapFiles = bootstrapFiles.map(shellQuote).join(' ');
          let pushUrls = [];
          try {
            pushUrls = exec('git', ['-C', cwd, 'remote', 'get-url', '--push', '--all', 'origin'], { cwd, env })
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
          } catch { /* no origin remote */ }
          const originMatchesOnlyTarget = pushUrls.length > 0
            && pushUrls.every((url) => parseGitHubRemote(url).toLowerCase() === repo.toLowerCase());
          let targetDefaultBranch = String(configObj.defaultBranch || 'main');
          try {
            const remoteBranch = exec('gh', ['api', `repos/${repo}`, '--jq', '.default_branch // empty'], { cwd, env }).trim();
            if (remoteBranch) targetDefaultBranch = remoteBranch;
          } catch { /* fall back to local config defaultBranch */ }
          const targetUrl = `https://github.com/${repo}.git`;
          const quotedRefspec = shellQuote(`HEAD:refs/heads/${targetDefaultBranch}`);
          const pushCmd = originMatchesOnlyTarget
            ? `git push -u origin ${quotedRefspec}`
            : `git -c ${shellQuote(`url.${targetUrl}.pushInsteadOf=${targetUrl}`)} push -u ${shellQuote(targetUrl)} ${quotedRefspec}`;
          const quotedRepo = shellQuote(repo);
          recordAction('active-state', 'circuit/active-state', 'deferred', 'empty repository; push an initial commit first');
          nextSteps.push(
            'Repository has no commits on the remote yet — commit only the bootstrap files (skip if already committed):\n'
            + `    git add -- ${quotedBootstrapFiles} && git commit --only -m "chore: bootstrap Circuit" -- ${quotedBootstrapFiles}`,
          );
          nextSteps.push(
            'Push your initial commit to seed the remote default branch:\n'
            + `    ${pushCmd}`,
          );
          nextSteps.push(
            `Then finish initializing circuit/active-state:\n    CIRCUIT_REPO=${quotedRepo} GH_TOKEN="$(gh auth token)" npx github:ShareDot/circuit init ${radarIssue}`,
          );
        } else {
          throw err;
        }
      }
    }
  }

  const report = {
    ok: true,
    dryRun: opts.dryRun,
    repo,
    identities: { buildersSlug, verifierSlug, verifierBotId, approverIds },
    actions,
    nextSteps,
  };

  if (opts.json) {
    output(JSON.stringify(report, null, 2));
  } else {
    output(`Circuit bootstrap (${opts.dryRun ? 'dry-run' : 'applied'}) for ${repo}:`);
    for (const a of actions) {
      output(`  [${a.status}] ${a.kind}: ${a.target}${a.detail ? ` (${a.detail})` : ''}`);
    }
    if (nextSteps.length) {
      output('\nNext steps:');
      for (const s of nextSteps) output(`  - ${s}`);
    }
  }
  return { exitCode: 0, report };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  runBootstrap(process.argv.slice(2)).then(
    (res) => { if (res.exitCode) process.exitCode = res.exitCode; },
    (err) => { console.error(`circuit-bootstrap: ${err.message}`); process.exitCode = 1; },
  );
}
