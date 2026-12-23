import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  mintBrokerToken,
  mintInstallationToken,
  resolvePrivateKeyPem,
  resolveRoleToken,
  signAppJwt,
} from '../src/auth/token-provider.mjs';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' });

test('signAppJwt produces a verifiable RS256 GitHub App JWT', () => {
  const jwt = signAppJwt({ appId: '12345', privateKeyPem: PEM, nowSec: 1_700_000_000 });
  const [h, p, s] = jwt.split('.');
  assert.equal(JSON.parse(Buffer.from(h, 'base64url').toString('utf8')).alg, 'RS256');
  assert.equal(JSON.parse(Buffer.from(p, 'base64url').toString('utf8')).iss, '12345');
  assert.equal(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url')), true);
});

test('resolvePrivateKeyPem decodes both raw PEM and base64-encoded PEM', () => {
  assert.equal(resolvePrivateKeyPem({ pem: PEM }).includes('-----BEGIN RSA PRIVATE KEY-----'), true);
  const b64 = Buffer.from(PEM, 'utf8').toString('base64');
  assert.equal(resolvePrivateKeyPem({ pem: b64 }).includes('-----BEGIN RSA PRIVATE KEY-----'), true);
});

test('mintInstallationToken exchanges JWT for a scoped installation token (Stage B)', async () => {
  let capturedUrl = '';
  let capturedBody = null;
  const res = await mintInstallationToken({
    appId: '12345',
    installationId: '999',
    privateKeyPem: PEM,
    repositories: ['app'],
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedBody = JSON.parse(init.body);
      assert.match(init.headers.authorization, /^Bearer /);
      return { ok: true, json: async () => ({ token: 'ghs_test_token', expires_at: '2026-12-23T19:00:00Z' }) };
    },
  });
  assert.equal(capturedUrl, 'https://api.github.com/app/installations/999/access_tokens');
  assert.deepEqual(capturedBody.repositories, ['app']);
  assert.equal(res.token, 'ghs_test_token');
  assert.equal(res.source, 'github-app-pem');
});

test('mintBrokerToken exchanges OIDC token with Circuit token broker (Stage A)', async () => {
  const res = await mintBrokerToken({
    role: 'verifier',
    repo: 'acme/app',
    brokerUrl: 'https://broker.example.invalid/',
    oidcToken: 'oidc.jwt.value',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://broker.example.invalid/token');
      assert.equal(init.headers.authorization, 'Bearer oidc.jwt.value');
      assert.deepEqual(JSON.parse(init.body), { role: 'verifier', repo: 'acme/app' });
      return { ok: true, json: async () => ({ token: 'ghs_broker_token', expiresAt: '2026-12-23T19:00:00Z' }) };
    },
  });
  assert.equal(res.token, 'ghs_broker_token');
  assert.equal(res.source, 'oidc-broker');
});

test('resolveRoleToken enforces role allowlist and fails closed when unconfigured', async () => {
  await assert.rejects(() => resolveRoleToken({ role: 'admin', env: {} }), /Invalid Circuit role/);
  await assert.rejects(() => resolveRoleToken({ role: 'builders', env: {} }), /No token provider configured/);
});
