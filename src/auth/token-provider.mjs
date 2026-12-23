// Pluggable GitHub App token provider for Circuit (two-App model: `builders` + `verifier`).
// Supports both Stage B (local PEM / default-branch GitHub Environment secret) and Stage A
// (OIDC token broker verifying GitHub Actions `job_workflow_ref`) behind one interface.
import crypto from 'node:crypto';
import fs from 'node:fs';

export const ROLES = Object.freeze(['builders', 'verifier']);

function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/** Mint a short-lived GitHub App JWT (RS256) from an App ID and PEM private key. */
export function signAppJwt({ appId, privateKeyPem, nowSec = Math.floor(Date.now() / 1000), ttlSec = 540 }) {
  if (!appId) throw new Error('appId is required to sign a GitHub App JWT');
  if (!privateKeyPem) throw new Error('privateKeyPem is required to sign a GitHub App JWT');
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + ttlSec, iss: String(appId) }));
  const data = `${header}.${payload}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(data), privateKeyPem);
  return `${data}.${base64url(signature)}`;
}

/** Read a PEM key from either a raw PEM string, base64-encoded PEM, or a file path. */
export function resolvePrivateKeyPem({ pem = '', pemFile = '' } = {}) {
  if (pemFile) return fs.readFileSync(pemFile, 'utf8');
  const trimmed = String(pem || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('-----BEGIN')) return trimmed.replace(/\\n/g, '\n');
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
  if (decoded.includes('-----BEGIN')) return decoded;
  throw new Error('Private key is neither PEM nor base64-encoded PEM');
}

/**
 * Exchange an App JWT for a repository-scoped GitHub App installation token.
 * Stage B (local PEM or default-branch GitHub Environment secret).
 */
export async function mintInstallationToken({
  appId,
  installationId,
  privateKeyPem,
  repositories = [],
  permissions,
  apiBase = 'https://api.github.com',
  fetchImpl = fetch,
}) {
  if (!installationId) throw new Error('installationId is required to mint an installation token');
  const jwt = signAppJwt({ appId, privateKeyPem });
  const body = {};
  if (repositories.length > 0) body.repositories = repositories;
  if (permissions && typeof permissions === 'object') body.permissions = permissions;
  const response = await fetchImpl(`${apiBase}/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${jwt}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'circuit-token-provider',
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`GitHub App token mint failed: HTTP ${response.status}`);
  }
  const data = await response.json();
  if (!data?.token) throw new Error('GitHub App token response omitted token');
  return { token: data.token, expiresAt: data.expires_at ?? null, source: 'github-app-pem' };
}

/**
 * Exchange a GitHub Actions OIDC JWT (or broker bearer secret) with a Circuit Token Broker.
 * Stage A (1-click hosted App + OIDC verification of `job_workflow_ref`).
 */
export async function mintBrokerToken({
  role,
  repo,
  brokerUrl,
  oidcToken = '',
  brokerSecret = '',
  fetchImpl = fetch,
}) {
  if (!ROLES.includes(role)) throw new Error(`Unknown Circuit role: ${role}`);
  if (!brokerUrl) throw new Error('brokerUrl is required for broker token provider');
  const bearer = oidcToken || brokerSecret;
  if (!bearer) throw new Error('Either OIDC token or broker secret is required');
  const response = await fetchImpl(`${brokerUrl.replace(/\/+$/, '')}/token`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearer}`,
      'content-type': 'application/json',
      'user-agent': 'circuit-token-provider',
    },
    body: JSON.stringify({ role, repo }),
  });
  if (!response.ok) {
    throw new Error(`Circuit token broker refused ${role}: HTTP ${response.status}`);
  }
  const data = await response.json();
  if (!data?.token) throw new Error('Circuit token broker response omitted token');
  return { token: data.token, expiresAt: data.expiresAt ?? data.expires_at ?? null, source: 'oidc-broker' };
}

/**
 * Resolve a short-lived token for `role` (`builders` or `verifier`) from the configured provider:
 *   1. Direct App PEM (env vars `CIRCUIT_<ROLE>_APP_ID`, `CIRCUIT_<ROLE>_INSTALLATION_ID`,
 *      `CIRCUIT_<ROLE>_APP_KEY_PEM` or `..._FILE`) — Stage B (local / GitHub Environment).
 *   2. Token broker (`CIRCUIT_TOKEN_BROKER_URL` + OIDC or shared secret) — Stage A.
 */
export async function resolveRoleToken({ role, repo = '', env = process.env, fetchImpl = fetch } = {}) {
  if (!ROLES.includes(role)) throw new Error(`Invalid Circuit role "${role}"; expected one of: ${ROLES.join(', ')}`);
  const prefix = `CIRCUIT_${role.toUpperCase()}`;
  const appId = env[`${prefix}_APP_ID`];
  const installationId = env[`${prefix}_INSTALLATION_ID`];
  const pem = resolvePrivateKeyPem({
    pem: env[`${prefix}_APP_KEY_PEM`],
    pemFile: env[`${prefix}_APP_KEY_PEM_FILE`],
  });
  if (appId && installationId && pem) {
    const repoName = repo.includes('/') ? [repo.split('/')[1]] : [];
    return mintInstallationToken({ appId, installationId, privateKeyPem: pem, repositories: repoName, fetchImpl });
  }
  const brokerUrl = env.CIRCUIT_TOKEN_BROKER_URL;
  if (brokerUrl) {
    return mintBrokerToken({
      role,
      repo,
      brokerUrl,
      oidcToken: env.CIRCUIT_OIDC_TOKEN || '',
      brokerSecret: env.CIRCUIT_TOKEN_BROKER_SECRET || '',
      fetchImpl,
    });
  }
  throw new Error(
    `No token provider configured for role "${role}". `
    + `Set ${prefix}_APP_ID + ${prefix}_INSTALLATION_ID + ${prefix}_APP_KEY_PEM (Stage B) `
    + 'or CIRCUIT_TOKEN_BROKER_URL (Stage A).',
  );
}
