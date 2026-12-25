# Circuit

**Circuit** is an open-source, zero-dependency, repository-agnostic software factory for AI coding agents — built on Node.js 22 ESM and native GitHub Actions.

**Zero servers to host. Zero vendor lock-in. 100% user-owned GitHub Apps.**

```
Agent claims paths (CAS) ──▶ Opens PR + CI runs ──▶ Independent Verifier (PASS/FAIL)
                                                            │
  delivery-v1.jsonl ◀── Squash Merge ◀── Human applies `merge-queue` label
```

## What Circuit Gives Any GitHub Repo

1. **Atomic Multi-Agent Coordination (`bin/circuit.mjs`):** Optimistic-concurrency (CAS) file-path claims on an orphan `circuit/active-state` branch, live Radar issue view, open-PR overlap scanning, and stale/merged claim auditing (`reap-report`).
2. **Independent Isolated Verifier (`src/verifier/review-api.mjs`):** Reviews PR diffs read-only without executing untrusted PR code. Supports **5 backends**:
   - **Cloud API-key BYOK (`ubuntu-latest`):** `anthropic` (`ANTHROPIC_API_KEY`) or `openai` (`OPENAI_API_KEY`).
   - **Local / Self-Hosted Subscription CLIs:** `codex-cli`, `claude-cli`, or `antigravity-cli` (`agy`) — running in a read-only temp directory with all GitHub/API secrets stripped from the child environment.
3. **Human-Gated DIY Merge Queue (`src/merge-queue/index.mjs`):** Serializes branch updates, enforces the `verify` gate + required CI checks + `max(1.5×, +300)` post-approval growth cap, and squash-merges PRs **only** when a human approver applies `merge-queue`.
4. **Delivery Records (`src/delivery/records.mjs`):** Emits `delivery-v1.jsonl` on every PR close/merge with linked issues, delivery surfaces, Verifier rounds, raw LOC, and time-to-merge.

---

## 5-Minute Quickstart

**Prerequisites:** Node.js 22+, Git 2.46+, and [`gh` CLI](https://cli.github.com/) signed in as a repo admin.

### Step 1 — Create Your Two User-Owned GitHub Apps (2 Clicks, Webhooks OFF)

Circuit separates **builder writes** (`<prefix>-builders`), **Verifier verdicts** (`<prefix>-verifier`), and **human merge approvals** (your GitHub user account). Run the local GitHub App Manifest wizard from your target repo:

```bash
npx github:ShareDot/circuit setup-apps --prefix my-app
# For an organization repo, add: --org <your-org>
```

1. Open the first `http://127.0.0.1:<port>/` URL → click **Create builders GitHub App on GitHub**.
2. Open the second `http://127.0.0.1:<port>/` URL → click **Create verifier GitHub App on GitHub**.
3. Open each App's GitHub page printed in your terminal → **Install App** → select your target repository, and note both `INSTALLATION_ID`s from the URL (`.../installations/<ID>`).

> Webhooks are disabled by default — your Apps are pure cryptographic identities. Circuit runs entirely on GitHub Actions events.

### Step 2 — Store Credentials in `main`-Restricted GitHub Environments

Never store GitHub App private keys in plain repository secrets readable by untrusted PR workflows. Create two Environments restricted to `main` and upload the secrets:

```bash
REPO="owner/repo"
BUILDERS_APP_ID=...
BUILDERS_INSTALL_ID=...
VERIFIER_APP_ID=...
VERIFIER_INSTALL_ID=...

# Create main-restricted Environments (public repos or GitHub Pro/Team/Enterprise):
for env in circuit-verifier circuit-queue; do
  gh api -X PUT "repos/$REPO/environments/$env" --input - <<< '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
  gh api -X POST "repos/$REPO/environments/$env/deployment-branch-policies" -f name=main
done

# Upload Builders App secrets (for Merge Queue)
gh secret set CIRCUIT_BUILDERS_APP_ID          -R "$REPO" --env circuit-queue    -b "$BUILDERS_APP_ID"
gh secret set CIRCUIT_BUILDERS_INSTALLATION_ID -R "$REPO" --env circuit-queue    -b "$BUILDERS_INSTALL_ID"
gh secret set CIRCUIT_BUILDERS_APP_KEY_PEM     -R "$REPO" --env circuit-queue    < .circuit-builders-private-key.pem

# Upload Verifier App secrets
gh secret set CIRCUIT_VERIFIER_APP_ID          -R "$REPO" --env circuit-verifier -b "$VERIFIER_APP_ID"
gh secret set CIRCUIT_VERIFIER_INSTALLATION_ID -R "$REPO" --env circuit-verifier -b "$VERIFIER_INSTALL_ID"
gh secret set CIRCUIT_VERIFIER_APP_KEY_PEM     -R "$REPO" --env circuit-verifier < .circuit-verifier-private-key.pem

# Add ONE LLM API key if running Verifier in GitHub Actions (ubuntu-latest):
gh secret set ANTHROPIC_API_KEY -R "$REPO" --env circuit-verifier -b "$ANTHROPIC_API_KEY"
# (or OPENAI_API_KEY — skip if using local/self-hosted codex-cli / claude-cli / antigravity-cli)

# Delete local private keys once uploaded
rm -f .circuit-builders-private-key.pem .circuit-verifier-private-key.pem
```

### Step 3 — Bootstrap Your Repo in 1 Command

From your target repository root, run `circuit bootstrap`:

```bash
npx github:ShareDot/circuit bootstrap \
  --builders-slug my-app-builders \
  --verifier-slug my-app-verifier \
  --required-check test
# Add --dry-run first to preview every action without writing anything.
```

`circuit bootstrap` is **100% idempotent** and automatically:
1. Auto-detects `repo`, your human `approverIds`, and `verifierBotId`.
2. Writes `circuit.config.json` and copies the 4 caller workflows (`circuit-verifier.yml`, `circuit-merge-queue.yml`, `circuit-delivery.yml`, `circuit-prompt-link.yml`) into `.github/workflows/`.
3. Installs the local `.git/hooks/pre-push` merge-queue guard (without overwriting custom hooks unless `--force` is passed).
4. Creates the queue labels (`merge-queue`, `merge-queue-blocked`, `reverify`, `merge-queue-stalled`), creates the `Circuit Radar` issue, and initializes the `circuit/active-state` orphan branch.

Commit and push `circuit.config.json` + `.github/workflows/circuit-*.yml` to `main` — you're live! Open any PR and CI runs, Verifier posts a clean `APPROVED` / `CHANGES_REQUESTED` review + `verify` status, `prompt-link` verifies prompt lineage, and when a human approver applies **`merge-queue`**, Circuit updates the branch, verifies green checks, squash-merges it, and emits `delivery-v1.jsonl`.

---

## Running the Verifier Locally with Your CLI Subscription

Prefer using your existing **Codex**, **Claude Code**, or **Antigravity (`agy`)** subscription instead of an API key? Run [`src/verifier/review-api.mjs`](./src/verifier/review-api.mjs) directly from your machine (or on a self-hosted runner by setting `provider: codex-cli | claude-cli | antigravity-cli` and `runs_on: '["self-hosted","macOS"]'` in `circuit-verifier.yml`):

```bash
CIRCUIT_REPO="owner/repo" \
CIRCUIT_VERIFIER_PROVIDER=codex-cli \
CIRCUIT_VERIFIER_APP_ID="$VERIFIER_APP_ID" \
CIRCUIT_VERIFIER_INSTALLATION_ID="$VERIFIER_INSTALL_ID" \
CIRCUIT_VERIFIER_APP_KEY_PEM_FILE=/path/to/verifier.pem \
  node node_modules/@sharedot/circuit/src/verifier/review-api.mjs <pr-number>
```

Switch `CIRCUIT_VERIFIER_PROVIDER` between `codex-cli`, `claude-cli`, and `antigravity-cli` (or set `CIRCUIT_CODEX_BIN` / `CIRCUIT_CLAUDE_BIN` / `CIRCUIT_AGY_BIN` if the binary is outside standard `PATH`).

---

## CLI Reference

| Command | Description |
| :--- | :--- |
| `circuit bootstrap [--dry-run] [--skip-github]` | 1-command idempotent repo setup (config, workflows, hooks, labels, Radar, active-state) |
| `circuit status [--json]` | Show the live Radar table or raw `state.json` |
| `circuit claim [--dry-run] <claim.json>` | Atomically claim file paths and branch (checks claim + open-PR overlap) |
| `circuit heartbeat <claim.json>` | Refresh claim heartbeat timestamp |
| `circuit release <claim.json>` | Release claimed paths after merge/close |
| `circuit my-prs [--markdown] [--all]` | Show open PRs, Verifier verdicts, and merge-queue state |
| `circuit reap-report [--markdown]` | Report-only audit of claims whose PRs have merged or closed |
| `circuit prompt record --issue <n> --kind <k> --file <f>` | Idempotently record a canonical `circuit:prompt v1` comment on an issue |
| `circuit prompt-link [--effective-at <iso>]` | Evaluate open PRs against issue prompt records and post `prompt-link` statuses |
| `circuit stats <delivery-v1.jsonl> [--markdown\|--json]` | Compute Prompt→Outcome scorecard (first-pass rate, rounds, merge time, surfaces) |
| `circuit doctor [--auth]` | Verify Node 22+, Git, `gh`, worktree, pre-push hook, and active-state |
| `circuit setup-apps [--org <org>] [--print-manifests]` | Local GitHub App Manifest wizard for `builders` + `verifier` Apps |
| `circuit-token <builders\|verifier> -- <cmd>` | Run a command with a short-lived scoped GitHub App token (never prints tokens) |

---

## Security & Architecture Docs

- [`docs/circuit/COORDINATION.md`](./docs/circuit/COORDINATION.md) — CAS claims, shared paths, Radar, and handoffs
- [`docs/circuit/IDENTITY.md`](./docs/circuit/IDENTITY.md) — Two-App trust boundary and pluggable `TokenProvider`
- [`docs/circuit/MERGE_QUEUE.md`](./docs/circuit/MERGE_QUEUE.md) — Human enrollment, growth cap, and delivery records
- [`docs/circuit/PROMPT_RECORDS.md`](./docs/circuit/PROMPT_RECORDS.md) — Canonical issue prompt records, claim `origin`/`sessionId` lineage, and `prompt-link`

## Development

```bash
npm test
npm run check-coupling
```

## License

[MIT](./LICENSE)
