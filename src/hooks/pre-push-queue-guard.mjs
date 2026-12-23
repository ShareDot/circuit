#!/usr/bin/env node
/**
 * pre-push-queue-guard.mjs: a Git pre-push hook for the DIY merge queue.
 *
 * Refuses a push to the configured repository that updates or deletes the
 * head branch of an open PR carrying `merge-queue` but not
 * `merge-queue-blocked`, unless GitHub
 * reports that PR CONFLICTING and the push updates its branch rather than
 * deleting it: the queue can neither update nor merge it, so its conflict fix
 * goes through. GitHub works out mergeability lazily, so a PR listed as
 * UNKNOWN is asked about once more before the push is refused. Git hands the
 * hook the exact remote refs it is about to write, after config, refspecs,
 * push.default and aliases are resolved, so no command parsing is involved.
 *
 * It catches accidents. It is not a permission check: `git push
 * --no-verify`, another clone or the REST API get past it, and the queue's
 * approval, bound to one head, is what keeps an unreviewed head from merging.
 *
 * If the list from `gh` fails or takes longer than 8 s, or holds PR_LIMIT PRs (so some may be
 * missing), it warns and lets the push through. If the second look at an UNKNOWN PR fails or takes
 * longer than 8 s, the PR counts as not conflicting and the push is refused.
 *
 * Usage: Git runs it as `pre-push <remote> <url>` with the refs on stdin.
 * QUEUE_GUARD_REMOTE and QUEUE_GUARD_URL stand in for the arguments when absent.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../config.mjs';

const REPO = loadConfig().repo;
const GH_TIMEOUT_MS = 8000;
// gh pages through up to this many labeled PRs; a list that fills it may have left some out.
export const PR_LIMIT = 1000;

// A GitHub remote URL: https, ssh or git with the host after `://` (any user, any port), or scp-like
// `[user@]github.com:`. A local path that merely has a github.com folder in it is not one.
const GITHUB_URL = new RegExp('^(?:(?:https?|ssh|git|git\\+ssh|ssh\\+git)://(?:[^@/]+@)?(?:www\\.|ssh\\.)?github\\.com(?::\\d+)?/'
  + '|(?:[^@/:]+@)?github\\.com:)/*([^/]+)/([^/]+?)(?:\\.git)?/*$', 'i');

/** Whether a remote URL names the repository, in any case, with or without .git. */
export function isRepoUrl(url) {
  const m = String(url ?? '').trim().match(GITHUB_URL);
  return Boolean(m) && `${m[1]}/${m[2]}`.toLowerCase() === REPO.toLowerCase();
}

/** The branches a push writes, from the hook's stdin lines `<local ref> <local sha> <remote ref> <remote sha>`. */
export function pushedBranches(stdin) {
  const out = new Set();
  for (const line of String(stdin).split('\n')) {
    const [, , remoteRef] = line.trim().split(/\s+/);
    if (remoteRef?.startsWith('refs/heads/')) out.add(remoteRef.slice('refs/heads/'.length));
  }
  return [...out];
}

/** The branches a push deletes: Git sends an all-zero local object name for each (`(delete) 000… <remote ref> <sha>`). */
export function deletedBranches(stdin) {
  const out = new Set();
  for (const line of String(stdin).split('\n')) {
    const [, localSha, remoteRef] = line.trim().split(/\s+/);
    if (remoteRef?.startsWith('refs/heads/') && /^0+$/.test(localSha ?? '')) out.add(remoteRef.slice('refs/heads/'.length));
  }
  return [...out];
}

/** The queued PRs among `pulls` (gh pr list --json number,headRefName,labels,isCrossRepository,mergeable) whose head is pushed. */
export function refusedPulls(pulls, branches) {
  return pulls.filter((pr) => {
    const labels = (pr.labels ?? []).map((l) => String(l.name).toLowerCase());
    return !pr.isCrossRepository && branches.includes(pr.headRefName)
      && labels.includes('merge-queue') && !labels.includes('merge-queue-blocked');
  });
}

/**
 * Splits queued PRs into those GitHub reports CONFLICTING (their conflict fix may go through) and the
 * rest. A PR whose listed state is neither CONFLICTING nor MERGEABLE (UNKNOWN, or missing) is asked
 * about once with `viewMergeable(number)`; any answer but CONFLICTING, a failure included, refuses it.
 */
export function splitConflicting(pulls, viewMergeable) {
  const conflicting = [], refused = [];
  for (const pr of pulls) {
    const state = pr.mergeable === 'CONFLICTING' || pr.mergeable === 'MERGEABLE' ? pr.mergeable : viewMergeable(pr.number);
    (state === 'CONFLICTING' ? conflicting : refused).push(pr);
  }
  return { conflicting, refused };
}

/**
 * Where a push to the remote goes, before insteadOf rewriting, from one `git config` call: its
 * pushurl values when it has any (Git then pushes only there), else its url values.
 */
function configuredUrls(remote) {
  if (!remote) return [];
  const res = spawnSync('git', ['config', '--null', '--list'], { encoding: 'utf8' });
  const values = (key) => String(res.stdout ?? '').split('\0').flatMap((entry) => {
    // Entries are `key\nvalue`; a key keeps the remote name's case and lowercases the rest.
    const at = entry.indexOf('\n');
    return at > 0 && entry.slice(0, at) === key ? [entry.slice(at + 1)] : [];
  });
  const push = values(`remote.${remote}.pushurl`);
  return push.length ? push : values(`remote.${remote}.url`);
}

/**
 * Returns { code, message }: 1 refuses the push, 0 lets it through (with a warning when one is set).
 * A push with no branch refs costs nothing more; one whose URL or remote name already names the
 * repository costs no `git config` call; any other costs one (remoteUrls). Only a push to this
 * repository calls gh (listPulls), and a pushed queued PR listed as UNKNOWN one more time (viewMergeable).
 */
export function check({ remote, url, stdin, listPulls, viewMergeable = () => undefined, remoteUrls = configuredUrls }) {
  const branches = pushedBranches(stdin);
  if (!branches.length) return { code: 0 };
  if (!isRepoUrl(url) && !isRepoUrl(remote) && !remoteUrls(remote).some(isRepoUrl)) return { code: 0 };
  const listed = listPulls();
  if (listed.error) {
    return { code: 0, message: `queue-guard: could not list queued PRs (${listed.error}); the push was not checked against the merge queue.` };
  }
  const queued = refusedPulls(listed.pulls, branches);
  if (!queued.length && listed.pulls.length >= PR_LIMIT) {
    return { code: 0, message: `queue-guard: gh listed ${PR_LIMIT} PRs with \`merge-queue\`, its limit, so some may be missing; the push was not checked against them.` };
  }
  // Deleting a queued PR's branch is never its conflict fix (#3141 round 1, B1): it is refused before the exception.
  const deleted = deletedBranches(stdin);
  const split = splitConflicting(queued.filter((pr) => !deleted.includes(pr.headRefName)), viewMergeable);
  const conflicting = split.conflicting, hits = [...queued.filter((pr) => deleted.includes(pr.headRefName)), ...split.refused];
  const names = (pulls) => pulls.map((pr) => `#${pr.number} (${pr.headRefName})`).join(', ');
  if (!hits.length) {
    if (!conflicting.length) return { code: 0 };
    return { code: 0, message: `queue-guard: ${names(conflicting)} ${conflicting.length === 1 ? 'is' : 'are'} queued but conflicting, `
      + 'so this push goes through as the conflict fix. Push the fix only (AGENTS.md, Pull Requests item 5).' };
  }
  return {
    code: 1,
    message: `queue-guard: refusing the push: ${names(hits)} ${hits.length === 1 ? 'is' : 'are'} in the merge queue (\`merge-queue\`). `
      + 'A push to a queued PR voids its approval and blocks it; only a PR GitHub reports as conflicting takes one, its conflict fix. '
      + 'Put the change on a new branch from origin/main and open a '
      + 'follow-up PR, or ask Drew to take the PR out of the queue (AGENTS.md, Pull Requests item 5).',
  };
}

function ghPulls() {
  const res = spawnSync('gh', ['pr', 'list', '--repo', REPO, '--state', 'open', '--label', 'merge-queue', '--limit', String(PR_LIMIT),
    '--json', 'number,headRefName,labels,isCrossRepository,mergeable'], { encoding: 'utf8', timeout: GH_TIMEOUT_MS });
  if (res.error) return { error: res.error.code === 'ETIMEDOUT' ? `gh took longer than ${GH_TIMEOUT_MS / 1000}s` : res.error.message };
  if (res.status !== 0) return { error: (res.stderr.trim().split('\n').pop() || `gh exited ${res.status}`).slice(0, 200) };
  try {
    return { pulls: JSON.parse(res.stdout) };
  } catch {
    return { error: 'unreadable gh output' };
  }
}

/** One PR's mergeability now (MERGEABLE, CONFLICTING or UNKNOWN), or undefined when gh fails or takes longer than 8 s. */
function ghMergeable(number) {
  const res = spawnSync('gh', ['pr', 'view', String(number), '--repo', REPO, '--json', 'mergeable', '--jq', '.mergeable'],
    { encoding: 'utf8', timeout: GH_TIMEOUT_MS });
  return res.error || res.status !== 0 ? undefined : String(res.stdout).trim();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href || process.env.QUEUE_GUARD_RUN === '1') {
  const [remote = process.env.QUEUE_GUARD_REMOTE, url = process.env.QUEUE_GUARD_URL] = process.argv.slice(2);
  let stdin = '';
  try { stdin = readFileSync(0, 'utf8'); } catch { /* no refs */ }
  const { code, message } = check({ remote, url, stdin, listPulls: ghPulls, viewMergeable: ghMergeable });
  if (message) console.error(message);
  process.exit(code);
}
