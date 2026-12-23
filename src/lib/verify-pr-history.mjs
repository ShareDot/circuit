// The parts of scripts/verify-pr.mjs that read a pull request's history: the earlier verdicts on it,
// the open PRs it is stacked on, and what changed since its last verdict. Pure where they can be,
// and given a git runner where they cannot, so scripts/test/verify-pr-history.test.mjs can run them
// on histories it builds.

/** The `VERIFY #<n> <head>: PASS|FAIL` first lines among a PR's comment bodies, oldest first. */
export function verdictsIn(prNumber, bodies) {
  const line = new RegExp(`^VERIFY #${prNumber} ([0-9a-f]{7,40}): (PASS|FAIL)\\b`);
  return bodies
    .map((body) => (body ?? '').split('\n')[0].match(line))
    .filter(Boolean)
    .map((match) => ({ head: match[1], verdict: match[2] }));
}

/**
 * Every head a PR has had at a force push, before and after, from GraphQL's `HeadRefForcePushedEvent`
 * nodes. The before of the first one is the head the PR opened with, which the REST timeline never
 * names: #2215 opened at c916a0f and force-pushed it away, and #2216 had opened on it.
 */
export function headsInForcePushes(nodes) {
  const heads = [];
  for (const node of nodes) {
    if (node?.beforeCommit?.oid) heads.push(node.beforeCommit.oid);
    if (node?.afterCommit?.oid) heads.push(node.afterCommit.oid);
  }
  return [...new Set(heads)];
}

/**
 * The PR numbers a body declares it is built on, from lines that start `Stacked on #2215`, bold or
 * italic or as a list item: 8 of the 12 such lines in the last 300 PRs were bold
 * (`**Stacked on #2200** (queued)`).
 */
export function declaredParents(body) {
  return [...(body ?? '').matchAll(/^[ \t]*(?:[-*+][ \t]+)?(?:[*_]{1,3}[ \t]*)?stacked on #(\d+)(?!\d)/gim)]
    .map((match) => Number(match[1]));
}

/**
 * The open PRs `child` is stacked on, and the ones history cannot settle. A PR is a parent when the
 * child's body declares it (`Stacked on #<n>`), when the child carries one of its heads (current,
 * or before or after any force push; the first push's before is the head it opened with), or when
 * the two share a commit off main that nothing else accounts for: no other open PR has had it as a
 * head, and GitHub associates it with these two PRs alone. That last case is a parent that
 * plain-pushed past the commit the child opened on. When a third PR shares the commit, as siblings
 * on one parent do, history cannot say who built on whom: nothing is inferred, and `unclear` names
 * the PR, so the verdict can ask for the declaration. `carriesCurrent` says whether the child
 * carries the parent's current head; one built on an earlier head has to be restacked.
 *
 * `isAncestor(a, b)` answers whether commit a is in b's history, false for an unknown commit;
 * `mergeBase(a, b)` gives their best common ancestor or null; `associated(commit)` lists the PR
 * numbers GitHub associates with a commit, open or merged, or null when the lookup failed, which
 * infers nothing from that commit. A parent found only through the declaration, which history
 * did not settle, has `declaredOnly`.
 */
export function stackParents({ child, open, headsOf, isAncestor, onMain, mergeBase, associated, declared = [] }) {
  const unclear = new Set();
  const exact = (pr, into) => headsOf(pr).some((head) => !onMain(head) && isAncestor(head, into.head));
  const shared = (pr, into, record) => headsOf(pr).some((head) => {
    const commit = mergeBase(head, into.head);
    if (!commit || onMain(commit)) return false;
    const heldElsewhere = open.some((other) =>
      other.number !== pr.number && other.number !== into.number && headsOf(other).includes(commit));
    const pulls = associated(commit);
    const associatedElsewhere = pulls === null || pulls.some((number) => number !== pr.number && number !== into.number);
    if (heldElsewhere || associatedElsewhere) {
      if (record) unclear.add(pr.number);
      return false;
    }
    return true;
  });
  const carried = (pr, into, record = false) => exact(pr, into) || shared(pr, into, record);
  const inferred = open
    .filter((pr) => pr.number !== child.number)
    // Explicit direction settles ambiguous historical overlap, not actual current-head code.
    .filter((pr) => isAncestor(pr.head, child.head) || !declaredParents(pr.body).includes(child.number))
    // A PR that carries the child's head is the child's child.
    .filter((pr) => !isAncestor(child.head, pr.head))
    .filter((pr) => carried(pr, child, true))
    // A child on the PR's current head waits for it, whichever is older. Two PRs that each carry
    // only an earlier head of the other wait on the older one, so they never wait on each other.
    .filter((pr) => isAncestor(pr.head, child.head) || !(pr.number > child.number && carried(child, pr)));
  const declaredOpen = open.filter((pr) => pr.number !== child.number && declared.includes(pr.number));
  const inferredNumbers = new Set(inferred.map((pr) => pr.number));
  const parents = [...new Map([...declaredOpen, ...inferred].map((pr) => [pr.number, pr])).values()]
    .map((pr) => ({
      number: pr.number,
      head: pr.head,
      carriesCurrent: isAncestor(pr.head, child.head),
      ...(inferredNumbers.has(pr.number) ? {} : { declaredOnly: true }),
    }));
  // A declaration settles it: nothing is left unclear for the builder to declare.
  const settled = declaredOpen.length > 0;
  return {
    parents,
    unclear: settled ? [] : [...unclear].filter((number) => !parents.some((parent) => parent.number === number)),
  };
}

/**
 * A parent's verdict read the way the merge queue reads its own gate (diy-merge-queue.mjs
 * `verifyGate`): along `chain`, the parent's current head and then each head the queue made it
 * from by merging main in (`verdictHeads`), the nearest head with a verdict decides. #2246 passed
 * at d3188bc and the queue moved it to ffb8b43, which has no status of its own; its children
 * waited on it until it merged. `stateOf(sha)` gives the head's `verify` state: `success`,
 * `failure`, `error`, `pending`, or `none`; anything else, such as a failed read, decides as
 * not passed.
 */
export function chainVerdict(chain, stateOf) {
  for (const head of chain) {
    const state = stateOf(head);
    if (state === 'none' || state === 'pending') continue;
    return { state, head };
  }
  return { state: 'none', head: chain[0] };
}

/**
 * The nearest head in a parent's `chain` that the child's history carries, or null. A child built
 * on the head that passed, before the queue merged main into it, carries the parent's code as
 * verified; its own commits are the ones after that head.
 */
export function carriedHead(chain, childHead, isAncestor) {
  return chain.find((head) => isAncestor(head, childHead)) ?? null;
}

/**
 * What the author changed since the last verdict, with main's own movement taken out: the last
 * head's changes are replayed onto this head's base with `git merge-tree`, and the result is
 * compared with this head. A queue update that only merged main in comes out empty (#2214's
 * 7d5c84f to 6f68040), and a rebase counts the author's edits only. When the replay conflicts, the
 * PR's own files are compared with the last head instead, and `exact` is false.
 *
 * `git(args)` returns `{ ok, stdout }`. Returns null when the last head is not in this clone.
 */
export function sinceLastVerdict(git, { lastHead, base, head = 'HEAD', main = 'origin/main', prFiles = [] }) {
  const known = git(['rev-parse', '--verify', '--quiet', `${lastHead}^{commit}`]);
  if (!known.ok) return null;
  const last = known.stdout.trim();
  const lastBase = git(['merge-base', last, main]).stdout.trim();
  let tree = last;
  if (lastBase !== base) {
    const replay = git(['merge-tree', '--write-tree', `--merge-base=${lastBase}`, base, last]);
    if (!replay.ok) {
      const stat = git(['diff', '--shortstat', last, head, '--', ...prFiles]).stdout.trim();
      return { since: stat, range: `git diff ${last.slice(0, 7)} ${head} -- <the PR's files>`, exact: false, replayed: true };
    }
    tree = replay.stdout.split('\n')[0].trim();
  }
  const stat = git(['diff', '--shortstat', tree, head]).stdout.trim();
  return { since: stat, range: `git diff ${tree.slice(0, 10)} ${head}`, exact: true, replayed: lastBase !== base };
}
