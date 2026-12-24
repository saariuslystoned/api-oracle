# Agent Contract

`api-oracle` routes delegated background API work across OpenAI, Anthropic, and Gemini by lane. Read [VISION.md](VISION.md) for scope and guardrails, and [FEATURE_MAP.md](FEATURE_MAP.md) to locate the exact surface and verifier for any change.

## Using `api-oracle` from Any Repository

- Prefer `oracle ask <lane>` for diff audits, PR audits, CI triage, large-input synthesis, state/concurrency reasoning, architecture checkpoints, cross-repo contract verification, repeated verification loops, screenshot UX review, vendor-doc checks, web-grounded `research-brief`, or public-safe external `deep-research` queries (`--q` only, no files or private slugs).
- Never block on background runs unless `--now` is explicitly requested.
- Rate acted-on briefs with `oracle rate <id> useful` and discarded briefs with `oracle rate <id> noise`.
- Do not edit `runs/` or `state/` by hand.
- `oracle fix` is retired and prints a tombstone (exit 2). Approved guards become code only through ordinary reviewed pull requests.
- Nightly `oracle lessons` pull requests are always drafts; never mark them ready or merge them automatically.

## Rules for Changing This Repository

- **Single config seam (fail-closed):** Tracked `config/*.json` files must remain synthetic, inert, and schema-valid (`"mode": "synthetic"`, `example-org/*`, `example.com`). Real operator overlays load from `ORACLE_CONFIG_DIR` or `~/.config/api-oracle/` and validate against `config/oracle.schema.json`. Missing, malformed, or inert synthetic config must fail closed on paid provider calls, remote execution, and GitHub writes.
- **Strict key isolation:** Only `src/keys.mjs` resolves credentials, only into isolated worker children (`src/worker.mjs`) via `childEnv()`. No other file reads a key, and no code path prints, logs, or exports keys into an interactive shell or harness environment. `ORACLE_KEYS_FROM_ENV=1` is a verification escape hatch, not a runtime mode.
- **Hooks never call providers.** They enqueue tickets or print unread brief context.
- **Feature map parity:** Any change that adds, moves, or removes a file under `src/`, `test/`, `bin/`, `scripts/`, `config/`, `templates/`, or `.github/workflows/`—or changes lanes in `config/lanes.json`—must update `FEATURE_MAP.md` in the same pull request.
- **Offline verification:** `bin/verify-oracle quick` is the single CI entry point and runs completely offline with `ORACLE_NO_PROMPT=1` and `ORACLE_IGNORE_USER_CONFIG=1` (no provider keys, no network). `bin/verify-oracle live` is operator-only and never runs in CI.
- **Public-safe hygiene:** Keep tracked source, config, templates, tests, and docs free of private hostnames, personal filesystem paths, private org/repo defaults, and credentials.
