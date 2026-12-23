#!/usr/bin/env node
// Guard: ensures ShareDot/circuit stays 100% repository-agnostic (#4445 §4 rule 1, #4690).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN = [
  /expo-agent-inbox/i,
  /\bkirchhac\b/i,
  /sharedot-builders/i,
  /sharedot-verifier/i,
  /sharedot-diy-merge-queue/i,
  /metrics-dev\.sharedot/i,
  /\/sharedot\/agents\//i,
  /353475128/,
  /26318004/,
];

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(?:mjs|js|ts|json|yml|yaml)$/.test(e.name)) out.push(p);
  }
  return out;
}

const files = [...walk(path.join(ROOT, 'bin')), ...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'test'))];
const hits = [];
for (const f of files) {
  const rel = path.relative(ROOT, f);
  const lines = fs.readFileSync(f, 'utf8').split('\n');
  lines.forEach((line, i) => {
    for (const re of FORBIDDEN) {
      if (re.test(line)) hits.push(`${rel}:${i + 1}: matched ${re}`);
    }
  });
}

if (hits.length) {
  console.error('Repository-coupling violations found:\n' + hits.join('\n'));
  process.exit(1);
}
console.log(`check-no-repo-coupling OK: ${files.length} files scanned, 0 violations`);
