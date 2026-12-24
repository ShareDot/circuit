#!/usr/bin/env node
// GitHub App Manifest Setup Wizard (`circuit setup-apps`).
// Creates user-owned, least-privilege `builders` and `verifier` GitHub Apps with webhooks
// disabled via GitHub's official App Manifest flow (`POST /app-manifests/{code}/conversions`).
// Zero third-party servers required — runs locally on 127.0.0.1 and shuts down after conversion.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';

export const USAGE = [
  'Usage: circuit setup-apps [options]',
  '  --role <builders|verifier|both>  Which App(s) to create (default: both)',
  '  --org <org>                      Create App under a GitHub organization instead of personal account',
  '  --prefix <name>                  App name prefix (default: <repo-name>-circuit or "circuit")',
  '  --print-manifests                Print the pre-filled GitHub App Manifest JSON and exit',
  '  --port <port>                    Local callback port (default: 0 = ephemeral)',
  '  --help                           Show this help message',
].join('\n');

/** Build the minimal least-privilege GitHub App manifest for `builders` or `verifier`. */
export function buildAppManifest({ role, prefix = 'circuit', homepageUrl = 'https://github.com', callbackUrl = 'http://127.0.0.1:0/callback' }) {
  if (role !== 'builders' && role !== 'verifier') {
    throw new Error(`Invalid role "${role}"; expected "builders" or "verifier"`);
  }
  const base = {
    name: `${prefix}-${role}`.slice(0, 34),
    url: homepageUrl,
    redirect_url: callbackUrl,
    public: false,
    // Webhooks are disabled: Circuit runs natively on GitHub Actions events.
    hook_attributes: {
      url: 'https://example.invalid/circuit-webhooks-disabled',
      active: false,
    },
    default_events: [],
  };

  if (role === 'builders') {
    return {
      ...base,
      description: 'Circuit Builders identity: pushes task branches, claims paths, and posts reports without merge approval rights.',
      default_permissions: {
        contents: 'write',
        issues: 'write',
        pull_requests: 'write',
        metadata: 'read',
      },
    };
  }

  return {
    ...base,
    description: 'Circuit Verifier identity: posts independent verify commit statuses, check runs, and PR reviews.',
    default_permissions: {
      contents: 'read',
      checks: 'write',
      statuses: 'write',
      pull_requests: 'write',
      issues: 'write',
      metadata: 'read',
    },
  };
}

/** GitHub's manifest registration target URL (personal account vs. organization). */
export function manifestRegistrationUrl({ org = '', state = '' } = {}) {
  const base = org
    ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new`
    : 'https://github.com/settings/apps/new';
  return state ? `${base}?state=${encodeURIComponent(state)}` : base;
}

/** Exchange the temporary manifest `code` for the newly created App's ID, slug, and PEM key. */
export async function convertManifestCode({ code, apiBase = 'https://api.github.com', fetchImpl = fetch }) {
  if (!code) throw new Error('Manifest conversion code is required');
  const res = await fetchImpl(`${apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: 'POST',
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'circuit-setup-apps',
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub App manifest conversion failed: HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data?.id || !data?.pem) {
    throw new Error('GitHub App manifest conversion response missing id or pem');
  }
  return {
    id: data.id,
    slug: data.slug,
    name: data.name,
    htmlUrl: data.html_url,
    clientId: data.client_id,
    pem: data.pem,
  };
}

/** Render a minimal local HTML page that POSTs the manifest JSON directly to GitHub. */
export function renderManifestFormHtml({ role, actionUrl, manifest }) {
  const escaped = JSON.stringify(manifest)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><title>Circuit App Setup</title></head>',
    '<body style="font-family:system-ui,sans-serif;max-width:640px;margin:48px auto;padding:0 16px;">',
    `<h1>Create Circuit ${role} GitHub App</h1>`,
    '<p>This registers a private, user-owned GitHub App with webhooks disabled and least-privilege permissions.</p>',
    `<form method="post" action="${actionUrl}">`,
    `<input type="hidden" name="manifest" value="${escaped}" />`,
    `<button type="submit" style="font-size:16px;padding:10px 18px;cursor:pointer;">Create ${role} GitHub App on GitHub</button>`,
    '</form>',
    '</body></html>',
  ].join('\n');
}

export function parseArgs(argv, cfg = loadConfig()) {
  const defaultPrefix = cfg.repo ? `${cfg.repo.split('/')[1]}-circuit` : 'circuit';
  const opts = { help: false, role: 'both', org: '', prefix: defaultPrefix, printManifests: false, port: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--print-manifests') { opts.printManifests = true; continue; }
    if (a === '--role') { opts.role = argv[++i] ?? ''; continue; }
    if (a === '--org') { opts.org = argv[++i] ?? ''; continue; }
    if (a === '--prefix') { opts.prefix = argv[++i] ?? ''; continue; }
    if (a === '--port') { opts.port = Number(argv[++i]); continue; }
    throw new Error(`unknown argument: ${a}`);
  }
  if (!['builders', 'verifier', 'both'].includes(opts.role)) {
    throw new Error(`invalid --role "${opts.role}"; expected builders, verifier, or both`);
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw new Error(`invalid --port "${opts.port}"`);
  }
  return opts;
}

/** Run one local manifest flow exchange for a single role, returning the created App credentials. */
export async function runLocalManifestFlow({ role, org = '', prefix = 'circuit', port = 0, stdout = process.stdout, fetchImpl = fetch }) {
  const state = crypto.randomBytes(16).toString('hex');
  return new Promise((resolvePromise, rejectPromise) => {
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url, `http://127.0.0.1:${server.address().port}`);
        if (url.pathname === '/') {
          const callbackUrl = `http://127.0.0.1:${server.address().port}/callback`;
          const manifest = buildAppManifest({ role, prefix, callbackUrl });
          const actionUrl = manifestRegistrationUrl({ org, state });
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(renderManifestFormHtml({ role, actionUrl, manifest }));
          return;
        }
        if (url.pathname === '/callback') {
          if (url.searchParams.get('state') !== state) {
            res.writeHead(400, { 'content-type': 'text/plain' });
            res.end('State mismatch; aborting.');
            return;
          }
          const code = url.searchParams.get('code');
          const app = await convertManifestCode({ code, fetchImpl });
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(`<h1>Created ${app.name} (App ID: ${app.id})</h1><p>Return to your terminal. You can close this tab.</p>`);
          server.close(() => resolvePromise(app));
          return;
        }
        res.writeHead(404);
        res.end('Not found');
      } catch (err) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(String(err.message || err));
        server.close(() => rejectPromise(err));
      }
    });
    server.listen(port, '127.0.0.1', () => {
      const boundPort = server.address().port;
      stdout.write(`Open http://127.0.0.1:${boundPort}/ in your browser to create your "${role}" GitHub App.\n`);
    });
    server.on('error', rejectPromise);
  });
}

export async function runCli(argv, deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  let opts;
  try { opts = parseArgs(argv, deps.config ?? loadConfig()); }
  catch (err) { stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { stdout.write(`${USAGE}\n`); return 0; }

  const roles = opts.role === 'both' ? ['builders', 'verifier'] : [opts.role];
  if (opts.printManifests) {
    const out = Object.fromEntries(roles.map((r) => [r, buildAppManifest({ role: r, prefix: opts.prefix })]));
    stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }

  for (const role of roles) {
    const app = await runLocalManifestFlow({ role, org: opts.org, prefix: opts.prefix, port: opts.port, stdout, fetchImpl: deps.fetchImpl });
    const envPrefix = `CIRCUIT_${role.toUpperCase()}`;
    const keyFile = path.resolve(process.cwd(), `.circuit-${role}-private-key.pem`);
    fs.writeFileSync(keyFile, app.pem, { mode: 0o600 });
    stdout.write([
      `\nCreated ${role} App: ${app.name} (${app.htmlUrl})`,
      `  ${envPrefix}_APP_ID=${app.id}`,
      `  Private key saved (0600, DO NOT COMMIT): ${keyFile}`,
      `  Next: install the App on your repo, store ${envPrefix}_APP_KEY_PEM in a default-branch-restricted GitHub Environment, and delete ${keyFile}.\n`,
    ].join('\n'));
  }
  return 0;
}

if (process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])) {
  runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
