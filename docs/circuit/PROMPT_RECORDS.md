# Prompt Records & Claim Lineage

Circuit captures human intent natively on GitHub Issues using a deterministic, provider-agnostic marker (`<!-- circuit:prompt v1 ... -->`) and links it to claims (`circuit claim`) and delivery records (`delivery-v1.jsonl`).

## Why GitHub Issue Comments (Not Local Transcripts)

- Works identically across local CLIs, cloud VMs, and any AI provider (Claude, Codex, Antigravity, Cursor, etc.).
- Zero fragile transcript schema scraping.
- Human-readable audit trail alongside every issue and PR.
- Prompt text lives **only** on the GitHub Issue — `circuit/active-state/state.json` stores only lightweight `origin` permalink pointers and optional `sessionId` strings.

## Marker Format

Line 1 of an issue comment (posted by the configured `buildersSlug[bot]` App or a repo `OWNER` / `MEMBER` / `COLLABORATOR`):

```markdown
<!-- circuit:prompt v1 kind=initial id=<12-hex> [target=...] [origin=<permalink>] [re=<permalink>] [text=full|redacted|withheld] [said_at=<utc|unknown>] [head=<sha|unknown>] [recovered=true] [status=not-found] -->
> The user's exact prompt words.
```

### Record Kinds

| Kind | Meaning | Required Fields |
| :--- | :--- | :--- |
| `initial` | The prompt that originated an issue (or links an upstream `origin` permalink). | `words` or `origin` |
| `question` | An agent's clarifying question to the human. | `--target`, `words` |
| `decision` | The human's answer/decision (auto-captures open PR `head` SHA when targeting `pr:<n>`). | `--target`, `words` |
| `dispatch` | Links a specific PR/branch to its upstream prompt `origin` permalink. | `--target`, `--origin`, `words` |

## Recording a Prompt

```bash
cat <<'EOF' > /tmp/prompt.md
> Add retry backoff to the webhook dispatcher and cover it with unit tests.
EOF

circuit-token builders -- circuit prompt record \
  --issue 42 \
  --kind initial \
  --file /tmp/prompt.md
```

`circuit prompt record` is **idempotent**: retrying with the same `(kind, targets, words, origin, re, said_at)` returns the existing comment URL without double-posting.

## Linking Claims to Prompts

Pass optional `origin` (the GitHub issue comment permalink returned by `circuit prompt record`) and `sessionId` in your `circuit claim` JSON:

```json
{
  "role": "builder-api",
  "slice": "retry-backoff",
  "provider": "codex",
  "account": "dev-seat",
  "machine": "workstation-1",
  "issue": 42,
  "branch": "agent/builder-api/retry-backoff",
  "paths": ["src/webhook.mjs"],
  "origin": "https://github.com/owner/repo/issues/42#issuecomment-123456789",
  "sessionId": "session-abc-123"
}
```

Set `"prompts": { "mode": "required", "effectiveAt": "2026-12-24T00:00:00Z" }` in `circuit.config.json` to require a valid `origin` permalink on every claim and enable the `prompt-link` check on open PRs.

## Report-Only `prompt-link` Check

Copy `templates/workflows/circuit-prompt-link.yml` into `.github/workflows/circuit-prompt-link.yml`. Every 15 minutes it evaluates open PRs (`Part of #<issue>[, slice #<n>]`) and posts a `prompt-link (#<pr>)` commit status:

- **Passing:** `captured`, `linked`, `recovered`, `withheld`, `not-found`, `exempt`, `not-in-effect`
- **Failing:** `missing` (no `Part of #<issue>` or no prompt record), `conflict` (multiple initial records or broken/cyclic/PR-comment `origin` chain)
