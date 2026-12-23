# Circuit Coordination Protocol

Circuit coordinates multiple coding agents on a single GitHub repository using an atomic, compare-and-swap (CAS) state branch (`circuit/active-state`) and a human-readable Radar issue.

## Core Rules

1. **One worktree and one branch per task.** Never commit directly to the default branch.
2. **Claim before editing.** Run `circuit claim <input.json>` to reserve your exact file paths and branch before modifying code. Use `circuit claim --dry-run <input.json>` to check for claim or open-PR overlaps first.
3. **Heartbeat while active, release when done.** Stale or paused claims continue to reserve paths until explicitly released (`circuit release <input.json>`).
4. **Shared append-only paths.** Files listed in `circuit.config.json` under `sharedPaths` may be claimed concurrently by exact path, and open PRs that only add lines to them do not trigger overlap blocks.
5. **Inspect health anytime.**
   - `circuit status` — show live Radar table
   - `circuit doctor [--auth]` — verify Node 22+, Git, `gh`, worktree, pre-push hook, and state branch
   - `circuit my-prs [--markdown]` — view open PR verdicts and queue status
   - `circuit reap-report [--markdown]` — report-only audit of claims whose PRs have merged or closed
