# books

## What this codebase does

ExampleShop Books (`@example-org/books`) is the chartered open-source bookkeeping
and double-entry reconciliation ledger for ExampleShop Commerce stores
(`docs/CHARTER.md`, `src/ledger/README.md`). At its current stage (`0.0.0`,
`private: true`), the repository holds the charter, competitor/tax/payroll
research (`docs/research/*`), GrillTrack decision ledger (`.grilltrack/*`), and
the repository contract verifier (`scripts/verify-repo.mjs`,
`tests/verify-repo.test.mjs`). Runtime TypeScript ledger modules under
`src/ledger/` are staged behind GrillTrack Cycle 2A before any installable
plugin or hosted service ships.

## Auth shape

- No runtime HTTP routes, Cloudflare Workers, or EmDash plugin endpoints are
  implemented yet (`0.0.0` charter/scaffold state).
- Repository automation relies on GitHub Actions (`.github/workflows/ci.yml`
  and `.github/workflows/clawsweeper-dispatch.yml`) where comment-triggered
  dispatch must admit only maintainer `author_association` (`OWNER`, `MEMBER`,
  `COLLABORATOR`) and exact repository identity.
- Once `src/ledger/` lands, ledger mutations must authenticate through the
  store/account boundary and keep `src/ledger/index.ts` as the sole public
  boundary (`src/ledger/README.md`).

## Threat model

- Privileged CI & workflow injection: `clawsweeper-dispatch.yml` runs on
  `pull_request_target` and `issue_comment`; untrusted PR titles/branches or
  non-maintainer comment actors must never reach privileged steps or secrets.
- Public repository & agent-instruction hygiene: `AGENTS.md`, `README.md`,
  `docs/CHARTER.md`, and `docs/research/*` are immediately public; accidental
  credential/token strings, private infrastructure pointers, or premature
  package publication (`"private": true` flipped in `package.json`) are risks.
- Future ledger invariants (`src/ledger/`): double-entry conservation
  (`sum(debits) === sum(credits)`, `trial_balance_delta === 0`), exact integer
  minor-unit arithmetic (never floating-point), immutable posted journal
  entries, and idempotent ingestion from Commerce/Payments/Ship/Inventory.

## Project-specific patterns to flag

- `.github/workflows/*.yml` changes that add `pull_request_target`,
  `workflow_run`, unpinned third-party `uses:` tags, or `${{ github.event.* }}`
  interpolation inside `run:` shell blocks.
- `package.json` removing `"private": true` or adding publish/deploy scripts
  before runtime implementation and release gates are approved.
- `scripts/verify-repo.mjs` weakening checks on `CHARTER.md`, `src/ledger/`, or
  repository invariants.
- Any `src/**/*.ts` / `src/**/*.mjs` financial or ledger code introducing
  floating-point arithmetic (`Number(...) *` / `parseFloat`) for money instead
  of integer minor units / `BigInt`, or mutating posted ledger rows in place.

## Known false-positives

- Missing `src/` runtime implementation files and the empty `src/ledger/`
  scaffold are intentional at the `0.0.0` charter stage (`proof/grill-charter-20261025/`).
- `docs/research/*.md` contains competitor and accounting-platform notes
  (Xero, QuickBooks, TaxJar, Numeral, Gusto, Finaloop, Found/Relay/Puzzle) for
  product design, not executable code or credentials.
- `tests/` and `proof/` contain repository verification tests and GrillTrack
  review artifacts rather than production runtime paths.
