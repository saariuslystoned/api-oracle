# Contributing to `api-oracle`

Thank you for your interest in contributing to [`saariuslystoned/api-oracle`](https://github.com/saariuslystoned/api-oracle).

## Repository Contract

`api-oracle` treats offline verification and strict credential isolation as non-negotiable invariants:

1. **Offline verification (`bin/verify-oracle quick`)** is the single CI entry point. It runs with `ORACLE_NO_PROMPT=1` and `ORACLE_IGNORE_USER_CONFIG=1`, requires zero API keys or network calls, and validates:
   - `FEATURE_MAP.md` coverage against the repository tree and `config/lanes.json` (`scripts/check-feature-map.mjs`),
   - config schema and routing consistency (`scripts/check-config.mjs`),
   - module syntax (`scripts/check-syntax.mjs`),
   - POSIX process-group subprocess guards (`scripts/check-subprocess-guards.mjs`),
   - the full `node:test` suite (`npm test`),
   - harness hook contracts (`scripts/check-hooks.mjs`),
   - bundled DeepSec template integrity (`bin/oracle deepsec check --bundled`),
   - shell syntax and whitespace checks.
2. **Feature map parity**: Any change that adds, moves, or removes a file under `src/`, `test/`, `bin/`, `scripts/`, `config/`, `templates/`, or `.github/workflows/` — or adds/removes a lane in `config/lanes.json` — must update `FEATURE_MAP.md` in the same pull request.
3. **Strict API key isolation**: Only `src/keys.mjs` resolves provider or GitHub App credentials, and only into isolated child workers (`src/worker.mjs`) via `childEnv()`. Never export provider keys into interactive shells, logs, prompts, or harness environments.
4. **Schema-validated config seam**: Tracked `config/*.json` defaults must stay synthetic, inert, and fail-closed (`"mode": "synthetic"`, using `example-org/*` and `example.com`). Never commit real repository names, personal paths, private hostnames, personal grant dates, or credentials.

## Local Setup

```bash
git clone https://github.com/saariuslystoned/api-oracle.git
cd api-oracle
npm ci
bin/verify-oracle quick
```

## Pull Request Checklist

- [ ] `bin/verify-oracle quick` passes 100% locally.
- [ ] New or changed behavior has focused offline tests in `test/`.
- [ ] Any new/moved/removed verified files or lanes are reflected in `FEATURE_MAP.md`.
- [ ] No private hostnames, personal paths, real account IDs, or secrets are introduced.
- [ ] All contributions are licensed under the repository's [MIT License](LICENSE).
