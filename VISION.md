# Vision — `saariuslystoned/api-oracle`

## Why This Exists

`api-oracle` routes delegated background engineering work across OpenAI, Anthropic, and Gemini API credits by lane—turning expiring developer API grants into concrete, verifiable engineering output without touching the subscription logins used by interactive coding agents.

Credits that expire unused are wasted value, and credits spent on noisy output nobody reads are wasted too. `api-oracle` sits between those two failures with deterministic lane routing, local cost accounting, strict key isolation, and usefulness feedback.

## In Scope

- **Lane-based background work**: diff audits, PR audits, CI triage, cross-repo contract checks, synthesis, deep concurrency/state reasoning, architecture checkpoints, cached verification loops, UX review, vendor-doc checks, and web-grounded research briefs defined in `config/lanes.json`.
- **Non-blocking delivery**: results land as structured markdown briefs under `runs/` read on request with `oracle briefs`, with optional opt-in harness hooks (`oracle setup --with-hooks`).
- **Multi-provider roundtables & convergence**: 3-provider adversarial architecture/invariant audits and multi-round convergence protocols (`oracle roundtable`, `oracle roundtable converge`) with hard USD caps and resumable checkpoints.
- **Compounding lessons & guard synthesis**: completed-thread decision tagging (`oracle threads`), review-to-guard extraction/synthesis (`oracle guards`), central proposal inbox (`oracle proposals`), and nightly draft-PR lesson distillation (`oracle lessons`).
- **Local-only security sweeps**: on-demand DeepSec sweeps (`oracle deepsec`) strictly bounded to local CLI allotments with zero gateway billing.
- **Bounded distillation**: pluggable-verifier 3-frontier rejection-sampling distillation (`oracle distill`) with hard `--max-usd` caps and resumable checkpoints.

## Out Of Scope

- Spending credits for their own sake without usefulness tracking.
- Blocking interactive coding sessions (hooks enqueue or print; they never call providers).
- Exporting API keys into interactive shells or coding harness environments.
- Merging, deploying, or self-approving pull requests—generated PRs stay drafts and require human approval.

## Guardrails

- **Keys stay in the worker.** Only `src/keys.mjs` resolves credentials, and only into isolated worker children via an allowlisted environment.
- **Fail-closed configuration.** Tracked defaults in `config/` are synthetic and inert (`"mode": "synthetic"`). Missing, malformed, or unconfigured synthetic defaults fail closed before any paid provider call, remote execution, or GitHub write.
- **Prepaid floors and hard caps hold.** Provider quota refusals close the provider automatically; Gemini enforces a local monthly cap; roundtables, distill runs, and grant pilots enforce explicit USD ceilings.
- **Offline verification is canonical.** `bin/verify-oracle quick` proves routing, schema, hooks, subprocess bounds, and feature-map parity completely offline with zero credentials.
