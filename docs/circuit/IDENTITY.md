# Circuit Identity & Two-App Trust Boundary

Circuit separates builder writes, Verifier verdicts, and human merge approvals into three distinct GitHub identities:

| Role | GitHub Actor | Permissions | Allowed Actions |
| :--- | :--- | :--- | :--- |
| **Builders** | `circuit-builders[bot]` (`actor.type === 'Bot'`) | Contents, Issues, Pull Requests | Push task branches, claim/release state, post reports, mark PRs ready. **Cannot** approve merges or post `verify` status. |
| **Verifier** | `circuit-verifier[bot]` (`actor.type === 'Bot'`, `identities.verifierBotId`) | Commit statuses, Checks, PR Reviews (read-only code) | Post `verify` commit status, `verifier` check run, and `VERIFY #<pr> <head7>: PASS\|FAIL` review. |
| **Human Approver** | GitHub User (`actor.type === 'User'`, listed in `identities.approverIds`) | Repository maintainer | Apply the `merge-queue` label (and `size-exception` if needed). Bot actors are rejected. |

## Key Storage & Token Providers (`src/auth/token-provider.mjs`)

Never store GitHub App private keys in plain repository Actions secrets readable by pull-request workflows.

- **Stage B (Private Dogfooding / Self-Hosted):** Store App private keys in **default-branch-restricted GitHub Environments** (`CIRCUIT_BUILDERS_APP_*`, `CIRCUIT_VERIFIER_APP_*`). Use `circuit-token <builders|verifier> -- <command>` so a failed token mint aborts instead of falling back to a personal login.
- **Stage A (Hosted OIDC Broker):** Point `CIRCUIT_TOKEN_BROKER_URL` at a Circuit token broker that validates GitHub Actions OIDC `job_workflow_ref` claims before minting short-lived installation tokens.
