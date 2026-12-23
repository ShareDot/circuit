import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { need, validate } from './state.mjs';

export function github(repo) {
  need(/^[A-Za-z0-9][A-Za-z0-9-]*\/[\w.-]+$/.test(repo) && !['.', '..'].includes(repo.split('/')[1]), 'invalid repository');
  return async (method, path, body) => {
    need(method === 'GET' || process.env.GH_TOKEN, 'writes need an explicit GH_TOKEN; use the builders App wrapper');
    const args = ['api', '--method', method, path.startsWith('/') ? path : `repos/${repo}/${path}`];
    if (body !== undefined) args.push('--input', '-');
    try {
      const text = execFileSync('gh', args, { input: body === undefined ? undefined : JSON.stringify(body), encoding: 'utf8', timeout: 45000, maxBuffer: 8 << 20, stdio: ['pipe', 'pipe', 'pipe'] });
      return text.trim() ? JSON.parse(text) : null;
    } catch (cause) {
      const error = new Error(`GitHub ${method} ${path} failed: ${String(cause.stderr || cause.message).trim().slice(0, 350)}`);
      error.status = Number(String(cause.stderr).match(/HTTP (\d+)/)?.[1]); throw error;
    }
  };
}

// Data-only orphan branch: never merged into main, no workflows or product files.
// Each commit has exactly the observed head as parent. Non-force ref updates reject
// siblings, so overlapping claims racing on different machines cannot both win.
export class Store {
  constructor(api, ref = 'circuit/active-state') { this.api = api; this.ref = ref; }
  async read() {
    const head = (await this.api('GET', `git/ref/heads/${this.ref}`)).object.sha;
    let file = await this.api('GET', `contents/state.json?ref=${head}`);
    if (file.encoding === 'none') file = await this.api('GET', `git/blobs/${file.sha}`);
    return { head, state: validate(JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))) };
  }
  async commit(state, parent, previousBytes = 0) {
    const content = JSON.stringify(state, null, 2) + '\n', bytes = Buffer.byteLength(content);
    need(bytes <= 900000 || parent && bytes < previousBytes, 'UTF-8 registry byte limit reached; release completed claims');
    const tree = await this.api('POST', 'git/trees', { tree: [{ path: 'state.json', mode: '100644', type: 'blob', content }] });
    return (await this.api('POST', 'git/commits', { message: `Circuit coordination revision ${state.revision}`, tree: tree.sha, parents: parent ? [parent] : [] })).sha;
  }
  async init(state) {
    validate(state);
    try { await this.read(); throw new Error('Circuit state already exists'); }
    catch (e) { if (e.status !== 404) throw e; }
    const sha = await this.commit(state);
    await this.api('POST', 'git/refs', { ref: `refs/heads/${this.ref}`, sha });
  }
  async update(transform, operation = randomUUID()) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const before = await this.read();
      need(!before.state.applied.includes(operation), 'operation already applied; read status without adopting another generation');
      const state = await transform(before.state, before.head);
      state.applied = [...state.applied.slice(-127), operation];
      const sha = await this.commit(state, before.head, Buffer.byteLength(JSON.stringify(before.state, null, 2) + '\n'));
      try {
        await this.api('PATCH', `git/refs/heads/${this.ref}`, { sha, force: false });
        return { head: sha, state };
      } catch (error) {
        // A lost response can follow a successful write. Read before retrying;
        // a validation/network failure never silently releases a reservation.
        const observed = await this.read();
        if (observed.state.applied.includes(operation)) return { head: sha, state };
        if (observed.head === before.head) throw error;
      }
    }
    throw new Error('Circuit state kept changing; no ownership acquired, retry');
  }
}

export async function syncRadar(store, render) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { head, state } = await store.read();
    const issue = await store.api('GET', `issues/${state.radarIssue}`);
    need(issue.body?.startsWith('<!-- circuit:radar v1 -->'), 'refusing to overwrite an unrelated issue');
    await store.api('PATCH', `issues/${state.radarIssue}`, { body: render(state) });
    if ((await store.read()).head === head) return;
  }
  throw new Error('radar changed during rendering; run sync again (claims are safe)');
}
