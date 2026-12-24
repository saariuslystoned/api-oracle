# api-oracle in Claude Code cloud sessions (withdrawn 2026-10-29)

> **Status: Withdrawn** (2026-10-29 amendment).
> Kept in-tree (`src/cloud.mjs`, `templates/oracle-hook.sh`, `templates/cloud-settings.json`, `test/cloud.test.mjs`) as a tested record of what was tried and why it does not fit. Do **not** install this shim in product repositories or rely on cloud-environment provider keys.

A cloud session runs in an ephemeral sandbox. Nothing installed on a
developer machine by `oracle setup` exists there: no user-level hooks, no
Keychain, no launchd drainer, no api-oracle checkout. This page is how the
oracle works there anyway.

## How it works

1. The product repo carries a small shim at `.claude/hooks/oracle.sh`
   (copied from `templates/oracle-hook.sh`) and hooks in
   `.claude/settings.json` (merged from `templates/cloud-settings.json`).
   The shim exits at once unless `CLAUDE_CODE_REMOTE=true`, so it is inert on
   a developer machine.
2. On `SessionStart` in the sandbox the shim installs the one api-oracle
   commit pinned in its `ORACLE_REV` line into
   `$HOME/.api-oracle/<sha>`, verifies the checkout is exactly that commit
   with a clean tree (and refuses to execute anything otherwise), exports
   `ORACLE_DIR` and the `bin` path into the session through
   `CLAUDE_ENV_FILE`, and runs `oracle cloud-bootstrap`. The clone uses the
   configured `ORACLE_REPO_URL` only. Bumping `ORACLE_REV` is a reviewed
   change in the product repo, by design: the sandbox never runs code that
   the product repo did not name. Bootstrap checks the provider keys by name,
   exports the cloud flags, and starts one background drainer for the life of
   the session. It is idempotent: a second `SessionStart` (resume) finds the
   drainer's pid alive and does nothing.
3. `Stop` enqueues a diff-audit under the same rules as everywhere else.
   `UserPromptSubmit` announces new briefs once each.
4. Because the sandbox filesystem disappears, every finished run is also
   posted as a comment on the branch's open PR when one exists, with a
   fixed marker and the lane, provider, model, and cost. Nothing is posted
   when there is no PR.

## Installing the shim in a product repo

```bash
REV=$(git -C ~/Developer/repos/api-oracle rev-parse origin/main)
sed "s/__ORACLE_REV__/$REV/" ~/Developer/repos/api-oracle/templates/oracle-hook.sh > .claude/hooks/oracle.sh
chmod +x .claude/hooks/oracle.sh
```

Then merge `templates/cloud-settings.json` into `.claude/settings.json`.
To pick up a newer oracle, repeat with the new SHA and open a PR.

## One-time cloud environment setup (owner)

Set these on the cloud environment:

| Variable | Value |
| --- | --- |
| `OPENAI_API_KEY` | the api-oracle key from your configured 1Password item |
| `ANTHROPIC_API_KEY` | same item |
| `GEMINI_API_KEY` | same item |

`oracle cloud-bootstrap` exports the rest itself: `ORACLE_KEYS_FROM_ENV=1`,
`ORACLE_NO_PROMPT=1`, `ORACLE_NO_WATCH=1` (the workstation drainer owns CI
triage; a sandbox must not duplicate it), `ORACLE_PR_COMMENTS=1`.

The sandbox must be able to clone the configured `ORACLE_REPO_URL`
repository. Attach it to the session or grant the environment read access.
When the clone fails, the session still starts and the SessionStart context
says delegated audits are unavailable.

Setting `ANTHROPIC_API_KEY` in a cloud environment does not change how the
interactive session itself authenticates; that stays on the subscription.

## Known limits

- Cost is logged in the sandbox's own ledger, which dies with it. The PR
  comment carries the cost, but the monthly report on the Mac does not see
  cloud spend. The provider refusal floor still applies because it is
  enforced server-side.
- Rating a brief that exists only as a PR comment is not supported yet; rate
  from a session that still has the brief, or leave it unrated.
- Codex and Antigravity cloud surfaces are not covered by this page.
