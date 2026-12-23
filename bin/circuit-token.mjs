#!/usr/bin/env node
// Run a command with a short-lived Circuit GitHub App token (`builders` or `verifier`)
// injected into GH_TOKEN / GITHUB_TOKEN without ever printing the token.
// Usage: circuit-token <builders|verifier> -- <command...>
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { loadConfig } from '../src/config.mjs';
import { ROLES, resolveRoleToken } from '../src/auth/token-provider.mjs';

const USAGE = 'Usage: circuit-token <builders|verifier> -- <command...>';

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    console.log(USAGE);
    return;
  }
  const role = argv[0];
  const sep = argv.indexOf('--');
  if (!ROLES.includes(role) || sep !== 1 || argv.length < 3) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const [cmd, ...args] = argv.slice(sep + 1);
  const cfg = loadConfig();
  const { token } = await resolveRoleToken({ role, repo: cfg.repo });
  const result = spawnSync(cmd, args, {
    stdio: 'inherit',
    env: {
      ...process.env,
      GH_TOKEN: token,
      GITHUB_TOKEN: token,
    },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

main().catch((err) => {
  console.error(`circuit-token: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
