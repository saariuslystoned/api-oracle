# api-oracle

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

`api-oracle` routes delegated background engineering work across **OpenAI**, **Anthropic**, and **Gemini** API credits by lane—with a local cost ledger, queue drainer, structured briefs, multi-provider roundtables, strict API key isolation, and opt-in coding-agent harness hooks—without touching the subscription logins used by interactive Claude Code, Codex, or Antigravity sessions.

Read [VISION.md](VISION.md) for design guardrails, [FEATURE_MAP.md](FEATURE_MAP.md) for the complete surface map, and [CONTRIBUTING.md](CONTRIBUTING.md) for repository rules.

## Quickstart

```bash
git clone https://github.com/saariuslystoned/api-oracle.git
cd api-oracle
npm ci
bin/verify-oracle quick
```

`bin/verify-oracle quick` runs 100% offline with zero credentials and verifies the feature map, JSON config schema, syntax, POSIX process-group guards, unit/integration test suite, hook contracts, and DeepSec templates.

## Configuration Seam (`ORACLE_CONFIG_DIR` / `~/.config/api-oracle/`)

Tracked defaults in `config/` (`providers.json`, `lanes.json`, `grants.json`) are **synthetic and inert** (`"mode": "synthetic"`, using `example-org/*` and `example.com`). By design, `api-oracle` **fails closed** on paid provider calls, remote execution, and GitHub writes whenever configuration is missing, malformed, or still in inert synthetic mode.

To enable live execution on your machine, supply a schema-validated operator overlay in either:

1. `ORACLE_CONFIG_DIR=/absolute/path/to/your/config` (explicit directory, non-symlink), or
2. `~/.config/api-oracle/` (or `$XDG_CONFIG_HOME/api-oracle/`).

An overlay directory may contain a single `oracle.json` bundle and/or individual `providers.json`, `lanes.json`, and `grants.json` files validated against [`config/oracle.schema.json`](config/oracle.schema.json):

```json
{
  "mode": "operator",
  "keys": {
    "vault": "My Ops Vault",
    "item": "api-oracle",
    "references": {
      "ORACLE_APP_ID": "op://My Ops Vault/My Oracle App/ORACLE_APP_ID",
      "ORACLE_APP_PRIVATE_KEY": "op://My Ops Vault/My Oracle App/private-key.pem"
    }
  },
  "watch": {
    "enabled": false,
    "prRepos": ["my-org/my-app"],
    "trustedAuthors": ["my-handle", "my-oracle-app[bot]"]
  },
  "comments": {
    "enabled": false,
    "lanes": [],
    "appSlug": "my-oracle-app"
  },
  "lessons": {
    "ghRepo": "my-org/api-oracle"
  },
  "proposals": {
    "inboxRepo": "my-org/api-oracle"
  }
}
```

Any overlay loaded from `ORACLE_CONFIG_DIR` or `~/.config/api-oracle/` deep-merges onto the tracked defaults and switches `"mode"` to `"operator"` (unless explicitly set to `"synthetic"`). Set `ORACLE_IGNORE_USER_CONFIG=1` (as `bin/verify-oracle quick` does) to bypass `~/.config/api-oracle/` during offline testing.

## Architecture

- **`bin/oracle`**: CLI entry point for queuing runs, inspecting status/briefs/reports, managing keys, and running specialized lanes.
- **`src/config.mjs` & `config/oracle.schema.json`**: Single schema-validated config seam (`ORACLE_CONFIG_DIR` / `~/.config/api-oracle/`) and fail-closed `assertLiveConfig()` gate for paid calls, remote execution, and GitHub writes.
- **`src/keys.mjs`**: Strict credential resolver. Keys resolve from 1Password into the machine's native secret store (`macOS Keychain`, Linux `secret-service`, or `0600` file) on workstations, or non-interactively through a verified `0400` 1Password service-account token file (`~/.config/api-oracle/1password-service-account-token` or `ORACLE_SERVICE_ACCOUNT_TOKEN_FILE`) in headless mode (`ORACLE_SERVICE_ACCOUNT_ONLY=1`). Keys are injected strictly into isolated worker children via `childEnv()` and are never printed, logged, or exported into interactive shells.
- **`src/router.mjs` & `src/ledger.mjs`**: Pure lane routing with urgent-burn prioritization, provider quota closures, expiring-first multi-key slot rotation, and local JSONL spend accounting (`state/ledger.jsonl`).
- **`src/worker.mjs` & `src/providers/`**: Isolated single-key worker child processes for OpenAI, Anthropic, Gemini, and TypeSafe Jev.
- **`src/lanes/` & `src/run.mjs`**: Input collectors, schema-constrained prompts, diff-audit deduplication, and brief rendering under `runs/<repo-slug>/<run-id>/brief.md`.
- **`src/roundtable/`**: 3-provider parallel invariant audits and resumable multi-round convergence (`oracle roundtable converge`) with hard `--max-usd` caps and optional same-model subscription fallback.
- **`src/threads/`, `src/guards/`, `src/lessons/`, `src/proposals/`**: Completed-thread redaction and decision tagging, review-to-guard extraction/synthesis, central proposal inbox, and nightly draft-PR lesson distillation.
- **`src/night-research/`**: Scrubbed daily-synthesis and public-safe on-demand Gemini Deep Research under a bounded monthly ceiling.
- **`src/gardener/deepsec*.mjs` & `templates/deepsec/`**: On-demand local-CLI DeepSec security/invariant sweeps with strict zero-API-key environment isolation.
- **`src/distill/`**: 3-frontier rejection-sampling distillation with a pluggable deterministic `--verifier` and resumable checkpointing.
- **`src/setup.mjs` & `src/hooks.mjs`**: Idempotent daemon installation (`launchd` / `systemd`) and opt-in Claude Code, Codex, and Antigravity harness hooks.

## Common Commands

```bash
# Status, reporting, and credit pacing
oracle status                                      # lanes, grants, spend, urgent providers
oracle credits status                              # advisory daily pacing readout (offline)
oracle report                                      # monthly lane spend & usefulness report

# Delegated lanes
oracle ask diff-audit                              # queue diff audit of current branch
oracle ask pr-audit --pr 42 --gh my-org/my-app --now
oracle ask arch-checkpoint --file docs/plan.md --q "What breaks first?"
oracle ask deep-reasoning --file src/state.mjs --q "Check concurrency invariants"
oracle ask research-brief --q "Compare WebAuthn Conditional UI failure modes"
oracle ask deep-research --q "Compare HTTP/3 connection migration patterns" --dry-run

# Reading & rating briefs
oracle briefs                                      # unread briefs across checkouts
oracle show <id>                                   # read a brief and mark it read
oracle rate <id> useful|noise                      # record usefulness for monthly reports

# Multi-provider roundtables
oracle roundtable --repo . --file src/state.mjs --dry-run --json
oracle roundtable converge --brief plan.md --max-usd 5 --dry-run --json

# Keys & local setup
oracle keys status                                 # non-secret cache/service-account status
oracle keys sync                                   # sync 1Password keys into local secret store
oracle setup                                       # install background queue drainer (hooks opt-in)
oracle setup --with-hooks                          # also install Claude/Codex/Antigravity hooks
oracle setup --service-account-only                # headless daemon using 0400 token file

# DeepSec, lessons, guards, proposals, distill
oracle deepsec check --bundled                     # validate bundled threat-model templates offline
oracle threads status                              # completed-thread tagging stats
oracle guards report                               # show synthesized guard ledger
oracle proposals list                              # offline proposal inbox
oracle lessons run --dry-run                       # preview nightly lessons digest ($0)
oracle distill --prompts p.jsonl --verifier "./v.sh" --dry-run --json
```

## Canonical Data Roots

State and briefs default to checkout-local gitignored `state/` and `runs/`. To share an existing installation's data across isolated source checkouts, set both `ORACLE_STATE_DIR` and `ORACLE_RUNS_DIR` to existing non-symlink absolute directories. See [docs/canonical-data-roots.md](docs/canonical-data-roots.md).

## Additional Documentation

- [docs/canonical-data-roots.md](docs/canonical-data-roots.md) — shared `ORACLE_STATE_DIR` / `ORACLE_RUNS_DIR` validation and rollback
- [docs/credit-pacing.md](docs/credit-pacing.md) — account credit snapshots and daily pacing advisories
- [docs/distill.md](docs/distill.md) — 3-frontier distillation CLI, verifier contract, and artifact schemas
- [docs/machine-health.md](docs/machine-health.md) — bounded macOS process/memory sampling
- [docs/maintenance-reporting.md](docs/maintenance-reporting.md) — deterministic maintenance receipt reporting
- [docs/proposal-inbox.md](docs/proposal-inbox.md) — human-gated proposal inbox workflow
- [docs/cloud-sessions.md](docs/cloud-sessions.md) — withdrawn cloud-session shim record

## License

[MIT](LICENSE) © 2026 Ryan Saari (`saariuslystoned`).
