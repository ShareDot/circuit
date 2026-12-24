import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAppManifest,
  convertManifestCode,
  manifestRegistrationUrl,
  parseArgs,
  renderManifestFormHtml,
  runCli,
} from '../src/tools/setup-apps.mjs';

test('buildAppManifest creates least-privilege manifests with webhooks disabled for builders and verifier', () => {
  const builders = buildAppManifest({ role: 'builders', prefix: 'acme-circuit' });
  assert.equal(builders.name, 'acme-circuit-builders');
  assert.equal(builders.public, false);
  assert.equal(builders.hook_attributes.active, false);
  assert.equal(builders.default_permissions.contents, 'write');
  assert.equal(builders.default_permissions.statuses, undefined);

  const verifier = buildAppManifest({ role: 'verifier', prefix: 'acme-circuit' });
  assert.equal(verifier.name, 'acme-circuit-verifier');
  assert.equal(verifier.hook_attributes.active, false);
  assert.equal(verifier.default_permissions.contents, 'read');
  assert.equal(verifier.default_permissions.statuses, 'write');
  assert.equal(verifier.default_permissions.checks, 'write');

  assert.throws(() => buildAppManifest({ role: 'admin' }), /Invalid role/);
});

test('manifestRegistrationUrl targets personal or organization settings with CSRF state', () => {
  assert.equal(manifestRegistrationUrl({ state: 'abc' }), 'https://github.com/settings/apps/new?state=abc');
  assert.equal(manifestRegistrationUrl({ org: 'acme', state: 'xyz' }), 'https://github.com/organizations/acme/settings/apps/new?state=xyz');
});

test('convertManifestCode exchanges GitHub manifest code for App ID and PEM key', async () => {
  const app = await convertManifestCode({
    code: 'temp_code_123',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.github.com/app-manifests/temp_code_123/conversions');
      assert.equal(init.method, 'POST');
      return {
        ok: true,
        json: async () => ({
          id: 98765,
          slug: 'acme-circuit-verifier',
          name: 'acme-circuit-verifier',
          html_url: 'https://github.com/apps/acme-circuit-verifier',
          client_id: 'Iv1.test',
          pem: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----\n',
        }),
      };
    },
  });
  assert.equal(app.id, 98765);
  assert.equal(app.slug, 'acme-circuit-verifier');
  assert.match(app.pem, /BEGIN RSA PRIVATE KEY/);
});

test('renderManifestFormHtml escapes manifest JSON and runCli --print-manifests prints both roles', async () => {
  const manifest = buildAppManifest({ role: 'verifier', prefix: 'demo' });
  const html = renderManifestFormHtml({ role: 'verifier', actionUrl: 'https://github.com/settings/apps/new', manifest });
  assert.match(html, /Create Circuit verifier GitHub App/);
  assert.match(html, /&quot;statuses&quot;:&quot;write&quot;/);

  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--role', 'bogus']), /invalid --role/);

  let out = '';
  const code = await runCli(['--print-manifests', '--prefix', 'demo'], {
    config: { repo: 'acme/demo' },
    stdout: { write(s) { out += s; } },
    stderr: { write() {} },
  });
  assert.equal(code, 0);
  const parsed = JSON.parse(out);
  assert.equal(parsed.builders.name, 'demo-builders');
  assert.equal(parsed.verifier.name, 'demo-verifier');
});

test('bin/circuit.mjs runs setup-apps when invoked through a symlinked path', async () => {
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'circuit-symlink-'));
  try {
    const link = path.join(dir, 'circuit-link.mjs');
    fs.symlinkSync(path.resolve('bin/circuit.mjs'), link);
    const out = execFileSync(process.execPath, [link, 'setup-apps', '--print-manifests', '--prefix', 'sym'], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.equal(parsed.builders.name, 'sym-builders');
    assert.equal(parsed.verifier.name, 'sym-verifier');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
