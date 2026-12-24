# bundles

## What this codebase does

ExampleShop Bundles (`@example-org/bundles`) is the planned mix-and-match product
extension for ExampleShop Commerce on EmDash (`README.md`, `package.json`). At
its current stage (`0.0.0`, `"private": true`), the repository is a public
design stub containing the planned product boundary, CI workflows, and
ClawSweeper comment-admission script (`scripts/clawsweeper-comment-admission.mjs`
and `tests/workflows/clawsweeper-comment-admission.test.mjs`). No installable
EmDash plugin or npm package is published yet.

## Auth shape

- No runtime Commerce/EmDash plugin routes exist yet.
- CI comment admission (`scripts/clawsweeper-comment-admission.mjs`) enforces
  strict admission on `issue_comment` events: requires `action === "created"`,
  exact `TARGET_REPOSITORY` (`example-org/bundles`), `TARGET_REPOSITORY_ID`
  (`1307843885`), `TARGET_DEFAULT_BRANCH` (`main`), PR-only issue, non-bot
  actor login (`LOGIN` regex), single-line `^@clawsweeper (review|re-review|re-run)$`
  command, and `MAINTAINER_ASSOCIATIONS` (`OWNER`, `MEMBER`, `COLLABORATOR`).
- `.github/workflows/clawsweeper-dispatch.yml` gates dispatch on
  `vars.CLAWSWEEPER_SPARK_ENABLED == 'true'` and pinned reusable workflow calls.

## Threat model

- Privileged CI abuse (`pull_request_target` / `issue_comment`): bypassing
  `author_association`, `actor.type === "Bot"`, repository ID/name binding, or
  40-char SHA validation in `scripts/clawsweeper-comment-admission.mjs` or
  `.github/workflows/clawsweeper-dispatch.yml` could trigger unauthorized
  workflow execution or secret exposure.
- Public template & package safety: removing `"private": true` in
  `package.json` before release readiness, or leaking internal tokens/shortcuts
  in `AGENTS.md` / `README.md`.
- Future runtime bundle invariants: component pricing allocation summing
  exactly to bundle total in integer minor units (no rounding drift or negative
  prices), immutable purchased bundle snapshots, and atomic multi-SKU inventory
  reservation/release across all bundle components.

## Project-specific patterns to flag

- Relaxing checks in `scripts/clawsweeper-comment-admission.mjs` (widening
  `MAINTAINER_ASSOCIATIONS`, dropping `TARGET_REPOSITORY_ID` or `Bot` checks,
  accepting unvalidated PR head SHAs, or multi-command comment bodies).
- `.github/workflows/*.yml` changes introducing unpinned `uses:` tags,
  `${{ github.event.* }}` inside `run:`, or `permissions: write-all`.
- `package.json` removing `"private": true` prematurely or adding unreviewed
  external dependencies.
- Any future `src/` pricing/allocation logic using floating-point math instead
  of integer minor units or omitting non-negative quantity/price checks.

## Known false-positives

- Absence of `src/` runtime plugin files is intentional while `@example-org/bundles`
  remains at `0.0.0` (`README.md`).
- Hardcoded `TARGET_REPOSITORY`, `TARGET_REPOSITORY_ID`, and `TARGET_DEFAULT_BRANCH`
  in `scripts/clawsweeper-comment-admission.mjs` are deliberate repository
  binding pins, not secrets.
- `tests/workflows/` contains unit tests exercising spoofed/non-maintainer
  comment payloads against `commentCandidate`.
