# `oracle distill` — 3-Frontier Rejection-Sampling Distillation

> **CLEAN-ROOM BOUNDARY**
>
> Frontier-API distilled baselines produced by `oracle distill` are intended
> for private internal evaluation and fine-tuning only.
> **NEVER** mix frontier API completions, `accepted_sft.jsonl`, `dpo_pairs.jsonl`,
> `checkpoint.jsonl`, or weights derived from them into clean-room public
> open-weight releases.

`oracle distill` runs multi-provider rejection-sampling distillation across
OpenAI (`gpt-6.3-astra`), Anthropic (`claude-opus-5-6`), and Gemini
(`gemini-4-carbon`, with explicit one-shot fallback to `gemini-4-neon` only on
HTTP 404 or model-not-found/unavailable errors), gating every candidate through
a pluggable deterministic `--verifier <cmd>` while reusing `api-oracle`'s
isolated single-key workers, quota closures, Gemini monthly cap, spend
ledger (`lane: "distill"`), and same-model subscription fallback (`sub-fallback`,
enabled by default on CLI runs unless `--no-sub-fallback`).

`distill` never runs from `oracle ask` or the background ticket queue
(`distillRefusal`).

## CLI Usage

```bash
oracle distill \
  --prompts <path.jsonl> \
  --verifier "<cmd>" \
  [--providers openai,anthropic,gemini] \
  [--max-usd <n>] \
  [--concurrency <n>] \
  [--out <dir>] \
  [--effort low|medium|high] \
  [--max-tokens <n>] \
  [--fast-tier] \
  [--no-sub-fallback] \
  [--limit <n>] \
  [--no-resume] \
  [--dry-run] \
  [--json]
```

### Flags

| Flag | Default | Description |
| --- | --- | --- |
| `--prompts <jsonl>` | required | Input prompt suite JSONL. Each non-empty line is a JSON object with a unique non-empty `id` and non-empty `prompt` string (optional `system`, `verify_kind`, `dry_run_response`, `dry_run_rejected`, plus any verifier-specific metadata fields). |
| `--verifier <cmd>` | required on live runs | Shell command executed via `sh -c <cmd>` to deterministically judge each completion. Optional in `--dry-run`: when omitted in `--dry-run`, plans without running the verifier; when supplied in `--dry-run`, executes against prompts containing `dry_run_response`. |
| `--providers <list>` | `openai,anthropic,gemini` | Comma-separated subset of `openai`, `anthropic`, `gemini`. |
| `--max-usd <n>` | `15` (`distill.defaultMaxUsd`) | Hard per-run USD budget cap (must be a finite positive number). Checked **before** claiming each prompt (`runSpentUsd >= maxUsd` halts new claims cleanly with `budget_stopped: true`). Use `--concurrency 1` for strict serial budget stops. |
| `--concurrency <n>` | `6` (`distill.concurrency`) | Maximum number of prompts dispatched concurrently (`1..32`). |
| `--no-sub-fallback` | `false` | Disable automatic same-model subscription fallback when an API lane is closed, keyless, or hits terminal quota refusal. |
| `--out <dir>` | `runs/distill/<runId>` (live); none (`--dry-run`) | Output directory for live artifacts (`checkpoint.jsonl`, `accepted_sft.jsonl`, `dpo_pairs.jsonl`, `leaderboard.json`). In `--dry-run`, omitting `--out` writes zero files anywhere on disk; passing `--out <dir>` writes preview files strictly under `dry_run_*` names (`dry_run_checkpoint.jsonl`, `dry_run_accepted_sft.jsonl`, `dry_run_dpo_pairs.jsonl`, `dry_run_leaderboard.json`) and never overwrites live training artifacts. |
| `--effort <level>` | `medium` (`distill.effort`) | Reasoning/thinking effort (`low`, `medium`, `high`). Maps to OpenAI `reasoning`, Anthropic `effort`, and Gemini `thinkingLevel`. |
| `--max-tokens <n>` | `4096` (`distill.maxTokens`) | Positive integer output token ceiling per provider call. |
| `--fast-tier` | `false` | Opt in to OpenAI `serviceTier: "fast"` and Anthropic `speed: "fast"` (`2x` pricing). Off by default (`1x` standard pricing). |
| `--limit <n>` | `0` (all) | Cap the number of prompts processed from the input JSONL (`0` = no limit). |
| `--no-resume` | `false` | Ignore and truncate any existing `<out>/checkpoint.jsonl` and start fresh. |
| `--dry-run` | `false` | Offline preview/verifier check ($0.00). Never creates `state/`, never writes `state/ledger.jsonl` or `state/closures.json`, and makes zero provider API calls. |
| `--json` | `false` | Print structured JSON result to stdout. |

## Pluggable `--verifier <cmd>` Contract

For every successful API completion (and for `dry_run_response` items during
`--dry-run` when `--verifier` is supplied), `oracle distill` spawns
`sh -c <cmd>` with a **sanitized environment** that explicitly strips
`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `TYPESAFE_API_KEY`,
`JEV_API_KEY`, `OP_SERVICE_ACCOUNT_TOKEN`, `ORACLE_APP_ID`, and
`ORACLE_APP_PRIVATE_KEY`.

### Stdin (JSON object)

```json
{
  "id": "p001",
  "prompt": "Write a C11 ring buffer push function...",
  "item": { "id": "p001", "verify_kind": "c11_compile", "prompt": "..." },
  "provider": "openai",
  "model": "gpt-6.2-astra",
  "text": "```c\n...\n```"
}
```

### Stdout (last non-empty JSON line)

```json
{
  "pass": true,
  "reason": "pass_c11_compile",
  "reward": 0.94,
  "meta": { "compiled_bytes": 1024 }
}
```

- `pass` (**required**, must be a JSON boolean): determines acceptance.
- `reason` (optional string): concise verdict label recorded in outputs and failure stats.
- `reward` (optional finite number): used for winner selection across multiple passing providers.
- `meta` (optional JSON object): arbitrary diagnostic metadata stored in `checkpoint.jsonl`.

### Fail-Closed Guarantees

The verifier **always fails closed** (`pass: false`) on:
- non-zero exit code or terminating signal;
- timeout (`distill.verifierTimeoutMs`, default `30000ms`);
- empty stdout or malformed JSON on the last non-empty stdout line;
- non-object JSON or non-boolean `pass`.

## Output Artifacts (`--out <dir>`)

Every live run/resume deterministically rebuilds `accepted_sft.jsonl`,
`dpo_pairs.jsonl`, and `leaderboard.json` from the full `checkpoint.jsonl`.
When `--dry-run --out <dir>` is used (with or without `--verifier`), preview
artifacts are written strictly to separate `dry_run_*` filenames
(`dry_run_checkpoint.jsonl`, `dry_run_accepted_sft.jsonl`,
`dry_run_dpo_pairs.jsonl`, and `dry_run_leaderboard.json`) and reported in the
returned `*_path` fields and `leaderboard.paths`, so live training exports are
never touched or overwritten.

1. **`checkpoint.jsonl`** (preview: `dry_run_checkpoint.jsonl`): append-only JSONL written immediately after each
   completed live prompt (one line per prompt with all provider candidates,
   usage, costs, fallback metadata, and verifier verdicts). Before appending,
   `appendCheckpointRecord` checks the final byte and prepends `\n` if a prior
   crash left a torn non-newline-terminated tail, so subsequent resumes skip
   corrupt lines and recover newly appended paid records. Dry-run checkpoints
   write strictly to `dry_run_checkpoint.jsonl`, and live resume/export always
   exclude any `dry_run: true` or all-skipped/empty-candidate records. When
   every requested provider for a live prompt is closed or key-unavailable, the
   prompt is never marked completed and the loop halts cleanly with
   `all_providers_unavailable: true` (`ok: false`) so unattempted prompts stay
   eligible for resume once credentials or quota recover. On restart (default
   unless `--no-resume`), any genuinely completed live `id` already present in
   `checkpoint.jsonl` is skipped without calling providers or re-billing.
2. **`accepted_sft.jsonl`** (preview: `dry_run_accepted_sft.jsonl`): one winning verified trace per prompt:
   - Schema: `{ id, verify_kind, messages: [{ role: "system", content }, { role: "user", content }, { role: "assistant", content }], provenance: { winner_provider, winner_model, requested_model, fallback_used, teacher_votes, passed_providers, verify_reason, reward, latency_s, cost_usd, run_id, lane: "distill" } }`.
   - Winner tie-breaker among verified passing candidates: highest finite numeric `reward` first, then shortest response text, then provider name.
3. **`dpo_pairs.jsonl`** (preview: `dry_run_dpo_pairs.jsonl`): for every prompt with a verified winner and one or
   more non-empty verifier-rejected API completions, emits one preference pair:
   - Schema: `{ id, verify_kind, system, prompt, chosen, rejected, chosen_provider, chosen_model, rejected_provider, rejected_model, chosen_reason, rejected_reason, run_id }`.
4. **`leaderboard.json`** (preview: `dry_run_leaderboard.json`): run summary (`run_id`, `generated_at`, `dry_run`,
   `max_usd`, `run_spent_usd`, `total_cost_usd`, `budget_stopped`,
   `all_providers_unavailable`, `prompts_total`, `prompts_completed`,
   `prompts_accepted`, `accept_rate_pct`, `dpo_pairs`, `output_files`,
   `paths`), per-domain stats
   (`domains`), and per-provider metrics
   (`providers`: `provider`, `model`, `fallbacks`, `fallback_events`,
   `attempted`, `api_ok`, `verified_pass`, `pass_rate_pct`, `wins`,
   `avg_latency_s`, `p50_latency_s`, `p95_latency_s`, `total_cost_usd`,
   `cost_per_verified_trace_usd`, `total_input_tokens`, `total_output_tokens`,
   `failure_reasons`).

## Spend Controls, Fallbacks, and Key Isolation

- **Single-key worker isolation**: every live provider call spawns
  `src/worker.mjs <provider>` with `childEnv(keyField, keyValue)`. Keys are
  never placed in the parent environment, printed, logged, or passed to
  `--verifier` subprocesses.
- **Per-prompt re-check**: `providerOpen` is re-evaluated before each prompt
  against fresh ledger and closure state so mid-run Gemini `$100/mo` cap hits
  or quota closures (`closeProvider`) take effect immediately on the next prompt.
- **Hard `--max-usd` cap**: enforced before dispatching each prompt; stops
  cleanly with `budget_stopped: true` while preserving all completed prompts in
  `checkpoint.jsonl` and rebuilt outputs.
- **Gemini one-shot fallback with fresh authority revalidation**: when Gemini
  is configured for `gemini-4-carbon` and returns HTTP `404` or a
  model-not-found/unavailable error, `oracle distill` re-checks `providerOpen`
  against fresh ledger/closure state and re-resolves the Gemini key via
  `resolveKey` before dispatching `gemini-4-neon`. If Gemini closed mid-flight
  or credential authority was revoked (e.g. `0400` service-account token
  removed), it fails closed (`provider_closed` / `key_unavailable`) with zero
  fallback requests while keeping the primary ledger entry intact; if the key
  rotated, the fallback worker uses the freshly resolved secret and records
  `fallbackUsed: true`, `fallbackFrom: "gemini-4-carbon"`, and `fallbackReason`
  in `state/ledger.jsonl`, `checkpoint.jsonl`, and `leaderboard.json`.
