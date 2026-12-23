import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/coordination/github.mjs';

export function gitApi(t) {
  const dir = mkdtempSync(join(tmpdir(), 'circuit-cas-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args, input) => execFileSync('git', ['-C', dir, ...args], { input, encoding: 'utf8', maxBuffer: 8 << 20, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 'Circuit test', GIT_AUTHOR_EMAIL: 'circuit@example.invalid', GIT_COMMITTER_NAME: 'Circuit test', GIT_COMMITTER_EMAIL: 'circuit@example.invalid' } }).trim();
  git(['init', '--bare', '-q']);
  let loseResponse = false;
  const api = async (method, path, body) => {
    await new Promise((resolve) => setImmediate(resolve));
    if (path.startsWith('git/ref/heads/')) {
      try { return { object: { sha: git(['rev-parse', '--verify', 'refs/heads/circuit/active-state']) } }; }
      catch { throw Object.assign(new Error('missing'), { status: 404 }); }
    }
    if (path.startsWith('contents/')) {
      const ref = `${path.split('ref=')[1]}:state.json`, content = git(['show', ref]), large = Buffer.byteLength(content) > 1000000;
      return { sha: git(['rev-parse', ref]), encoding: large ? 'none' : 'base64', content: large ? '' : Buffer.from(content).toString('base64') };
    }
    if (path.startsWith('git/blobs/')) return { content: Buffer.from(git(['cat-file', 'blob', path.split('/').at(-1)])).toString('base64') };
    if (path === 'git/trees') {
      const blob = git(['hash-object', '-w', '--stdin'], body.tree[0].content);
      return { sha: git(['mktree'], `100644 blob ${blob}\tstate.json\n`) };
    }
    if (path === 'git/commits') return { sha: git(['commit-tree', body.tree, ...body.parents.flatMap((p) => ['-p', p])], body.message) };
    if (path === 'git/refs') {
      git(['update-ref', body.ref, body.sha, '0'.repeat(40)]); return {};
    }
    if (method === 'PATCH') {
      assert.equal(body.force, false);
      const ref = 'refs/heads/circuit/active-state', old = git(['rev-parse', ref]);
      try { git(['merge-base', '--is-ancestor', old, body.sha]); git(['update-ref', ref, body.sha, old]); }
      catch { throw Object.assign(new Error('not a fast forward'), { status: 422 }); }
      if (loseResponse) { loseResponse = false; throw new Error('lost response'); }
      return {};
    }
    assert.fail(`${method} ${path}`);
  };
  return { store: new Store(api), loseNextResponse: () => { loseResponse = true; } };
}
