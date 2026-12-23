// Repository-agnostic configuration loader for Circuit (`circuit.config.json`).
// Resolves target repository, branch rules, shared paths, verifier/approver
// identities, and delivery surface maps without hardcoding any host repo.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  repo: '',
  defaultBranch: 'main',
  sharedPaths: [],
  exemptBranches: ['automation/*', 'dependabot/*', 'renovate/*'],
  identities: {
    buildersSlug: 'circuit-builders',
    verifierSlug: 'circuit-verifier',
    verifierBotId: null,
    approverIds: [],
  },
  queue: {
    mergeLabel: 'merge-queue',
    blockedLabel: 'merge-queue-blocked',
    reverifyLabel: 'reverify',
    stallLabel: 'merge-queue-stalled',
    requiredChecks: [],
    queueOnlyChecks: [],
    checkWorkflows: {},
  },
  delivery: {
    surfaces: {},
    releaseIssue: null,
  },
  prompts: {
    mode: 'advisory',
    effectiveAt: '',
  },
});

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function findConfigFile(startDir = process.cwd()) {
  if (process.env.CIRCUIT_CONFIG) {
    const p = path.resolve(process.env.CIRCUIT_CONFIG);
    if (!fs.existsSync(p)) throw new Error(`CIRCUIT_CONFIG not found: ${p}`);
    return p;
  }
  let dir = path.resolve(startDir);
  for (let i = 0; i < 12; i += 1) {
    const candidate = path.join(dir, 'circuit.config.json');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const parseIdList = (raw) => String(raw ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map(Number)
  .filter((n) => Number.isSafeInteger(n) && n > 0);

/** Load and validate `circuit.config.json`, merged with standard environment overrides. */
export function loadConfig({ cwd = process.cwd(), configPath = null, env = process.env } = {}) {
  const file = configPath ? path.resolve(configPath) : findConfigFile(cwd);
  const raw = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const repo = String(env.CIRCUIT_REPO || raw.repo || env.GITHUB_REPOSITORY || '').trim();
  if (repo && !REPO_RE.test(repo)) throw new Error(`Invalid repository slug in Circuit config: ${repo}`);

  const envVerifierBotId = env.CIRCUIT_VERIFIER_BOT_ID ? Number(env.CIRCUIT_VERIFIER_BOT_ID) : null;
  const rawVerifierBotId = raw.identities?.verifierBotId ?? null;
  const verifierBotId = Number.isSafeInteger(envVerifierBotId) && envVerifierBotId > 0
    ? envVerifierBotId
    : (Number.isSafeInteger(rawVerifierBotId) && rawVerifierBotId > 0 ? rawVerifierBotId : null);

  const envApprovers = parseIdList(env.MERGE_QUEUE_APPROVERS || env.CIRCUIT_APPROVER_IDS);
  const rawApprovers = Array.isArray(raw.identities?.approverIds)
    ? raw.identities.approverIds.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0)
    : [];

  const envSharedPaths = String(env.CIRCUIT_SHARED_PATHS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    version: raw.version ?? DEFAULT_CONFIG.version,
    configPath: file,
    repo,
    defaultBranch: String(env.MERGE_QUEUE_BASE_BRANCH || raw.defaultBranch || DEFAULT_CONFIG.defaultBranch),
    sharedPaths: envSharedPaths.length
      ? envSharedPaths
      : (Array.isArray(raw.sharedPaths) ? [...raw.sharedPaths] : [...DEFAULT_CONFIG.sharedPaths]),
    exemptBranches: Array.isArray(raw.exemptBranches) ? [...raw.exemptBranches] : [...DEFAULT_CONFIG.exemptBranches],
    identities: {
      buildersSlug: String(raw.identities?.buildersSlug || DEFAULT_CONFIG.identities.buildersSlug),
      verifierSlug: String(raw.identities?.verifierSlug || DEFAULT_CONFIG.identities.verifierSlug),
      verifierBotId,
      approverIds: envApprovers.length ? envApprovers : rawApprovers,
    },
    queue: {
      mergeLabel: String(env.MERGE_QUEUE_LABEL || raw.queue?.mergeLabel || DEFAULT_CONFIG.queue.mergeLabel),
      blockedLabel: String(env.MERGE_QUEUE_BLOCKED_LABEL || raw.queue?.blockedLabel || DEFAULT_CONFIG.queue.blockedLabel),
      reverifyLabel: String(raw.queue?.reverifyLabel || DEFAULT_CONFIG.queue.reverifyLabel),
      stallLabel: String(raw.queue?.stallLabel || DEFAULT_CONFIG.queue.stallLabel),
      requiredChecks: Array.isArray(raw.queue?.requiredChecks) ? [...raw.queue.requiredChecks] : [],
      queueOnlyChecks: Array.isArray(raw.queue?.queueOnlyChecks) ? [...raw.queue.queueOnlyChecks] : [],
      checkWorkflows: raw.queue?.checkWorkflows && typeof raw.queue.checkWorkflows === 'object' ? { ...raw.queue.checkWorkflows } : {},
    },
    delivery: {
      surfaces: raw.delivery?.surfaces && typeof raw.delivery.surfaces === 'object' ? { ...raw.delivery.surfaces } : {},
      releaseIssue: Number.isSafeInteger(raw.delivery?.releaseIssue) ? raw.delivery.releaseIssue : null,
    },
    prompts: {
      mode: String(raw.prompts?.mode || DEFAULT_CONFIG.prompts.mode),
      effectiveAt: String(raw.prompts?.effectiveAt || ''),
    },
  };
}
