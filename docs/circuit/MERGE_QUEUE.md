# Circuit Merge Queue & Delivery Records

## DIY Merge Queue (`src/merge-queue/index.mjs`)

1. **Human Enrollment Only:** A PR enters the queue only when a human user listed in `identities.approverIds` applies `queue.mergeLabel` (`merge-queue`). Bot actors are rejected.
2. **Growth Cap:** If a queued PR grows beyond `max(1.5×, +300)` raw changed lines after enrollment, the queue blocks it (`merge-queue-blocked`) until a human re-approves.
3. **Verifier Gate:** The queue requires a `verify` commit status of `success` posted by `identities.verifierBotId` on the PR head (or an ancestor head connected solely by queue-authored `transition` merges with the default branch).
4. **Required Checks:** Read from the repository's default-branch ruleset, falling back to `queue.requiredChecks` in `circuit.config.json` on repositories without GitHub Rulesets (such as private free-plan repositories).
5. **Pre-Push Guard:** Install `src/hooks/pre-push-queue-guard.mjs` as the git `pre-push` hook to block accidental pushes to an actively queued PR.

## Delivery Records (`src/delivery/records.mjs`)

`delivery-v1` emits one JSONL record per PR capturing linked issues, delivery surfaces (`delivery.surfaces`), raw LOC, Verifier rounds (`first_verdict`, `final_verdict`, excluding `INCOMPLETE`), merge latency (`time_to_merge_s`), and linked regressions.
