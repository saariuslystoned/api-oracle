// Private-Factory-Only 3-frontier rejection-sampling distillation (`oracle distill`).
// Dispatches OpenAI (`gpt-6.3-astra`), Anthropic (`claude-fable-5-2`), and
// Gemini (`gemini-4-carbon` with one-shot fallback to `gemini-4-neon` on
// 404/model-unavailable) concurrently in isolated single-key worker children,
// gates candidates through a pluggable deterministic `--verifier <cmd>`,
// enforces per-run `--max-usd` caps and resumable `checkpoint.jsonl`, and
// emits `accepted_sft.jsonl`, `dpo_pairs.jsonl`, and `leaderboard.json`.
//
// STRICTLY PRIVATE FACTORY ONLY: never mix frontier API completions into
// public open-weight Hugging Face releases or public open-source repos.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { ROOT, RUNS_DIR, assertLiveConfig, loadConfig } from "../config.mjs";
import { providerOpen } from "../router.mjs";
import { childEnv, resolveKey } from "../keys.mjs";
import {
  appendLedger as defaultAppendLedger,
  closeProvider,
  costFromIterations,
  isQuotaRefusal,
  readClosures,
  readLedger,
} from "../ledger.mjs";
import { keySlotsForProvider, nextRenewal, resolveFirstProviderKey, tryReadAdmission, tryResolveBackupKey } from "../run.mjs";
import { newId } from "../queue.mjs";
import { callSubFallbackChild, subFallbackSpec } from "../roundtable/sub-fallback.mjs";

export const DISTILL_PROVIDERS = ["openai", "anthropic", "gemini"];
export const DEFAULT_CONCURRENCY = 6;
export const MAX_CONCURRENCY = 32;

export function distillArtifactNames(dryRun = false) {
  const prefix = dryRun ? "dry_run_" : "";
  return {
    checkpoint: `${prefix}checkpoint.jsonl`,
    sft: `${prefix}accepted_sft.jsonl`,
    dpo: `${prefix}dpo_pairs.jsonl`,
    leaderboard: `${prefix}leaderboard.json`,
  };
}

export const DEFAULT_SYSTEM_PROMPT =
  "Respond accurately, concisely, and strictly follow all prompt and output formatting constraints.";

const DEFAULT_MODELS = {
  openai: "gpt-6.3-astra",
  anthropic: "claude-opus-5-6",
  gemini: "gemini-4-carbon",
};

const DEFAULT_GEMINI_FALLBACK_MODEL = "gemini-4-neon";
const VALID_EFFORTS = new Set(["low", "medium", "high"]);

const STRIPPED_VERIFIER_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "TYPESAFE_API_KEY",
  "JEV_API_KEY",
  "OP_SERVICE_ACCOUNT_TOKEN",
  "ORACLE_APP_ID",
  "ORACLE_APP_PRIVATE_KEY",
];

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function skippedCandidate(provider, requestedModel, errorCode, error) {
  return {
    provider,
    model: requestedModel,
    requested_model: requestedModel,
    fallback_used: false,
    fallback_from: null,
    fallback_reason: null,
    api_ok: false,
    skipped: true,
    text: "",
    latency_s: 0,
    usage: {},
    cost_usd: 0,
    stop_reason: null,
    error,
    error_code: errorCode,
    quota_refusal: false,
    verified: false,
    verify_reason: errorCode,
    reward: null,
    verify_meta: {},
  };
}

export function distillRefusal(ticket) {
  return ticket?.lane === "distill"
    ? "distill lane runs directly; use: oracle distill --prompts <jsonl> --verifier <cmd> [--max-usd <n>] [--out <dir>]"
    : null;
}

export function sanitizeVerifierEnv(env = process.env) {
  const out = { ...env };
  for (const key of STRIPPED_VERIFIER_ENV_KEYS) {
    delete out[key];
  }
  return out;
}

export function isGeminiModelFallbackError(res) {
  if (!res || res.ok) return false;
  if (res.status === 404) return true;
  const msg = String(res.error ?? "");
  if (res.status === 503 && /model|unavailable|not found|not supported/i.test(msg)) return true;
  return /not[_ ]?found|model.*unavailable|unavailable.*model|is not found for api version|is not supported for generatecontent|does not exist|unknown model/i.test(msg);
}

export function classifyDistillResponse(res, maxTokens, quotaRefusal) {
  const meta = res?.meta ?? {};
  const rawUsage = meta.rawUsage ?? {};
  const usage = res?.usage ?? {};
  const stopReason = meta.stopReason ?? meta.finishReason ?? null;

  if (!res?.ok) {
    if (quotaRefusal) {
      return {
        ok: false,
        stopReason,
        errorCode: "quota_refusal",
        error: String(res?.error ?? "quota refusal").slice(0, 500),
      };
    }
    const statusCode = res?.status ? `http_${res.status}` : null;
    return {
      ok: false,
      stopReason,
      errorCode: res?.errorCode ?? statusCode ?? "provider_error",
      error: String(res?.error ?? "provider call failed").slice(0, 500),
    };
  }

  const text = typeof res.text === "string" ? res.text : "";
  const trimmed = text.trim();
  const outputTokens = Number(usage.output ?? rawUsage.output_tokens ?? 0);
  const thinkingTokens = Number(
    rawUsage.output_tokens_details?.thinking_tokens
      ?? rawUsage.output_tokens_details?.reasoning_tokens
      ?? rawUsage.thoughtsTokenCount
      ?? meta.thoughtsTokens
      ?? 0,
  );
  const thinkingNote = thinkingTokens > 0 ? `, ${thinkingTokens} thinking` : "";
  const hitMaxReason =
    stopReason === "max_tokens"
    || stopReason === "MAX_TOKENS"
    || stopReason === "max_output_tokens";
  const hitCapWithEmpty =
    Number.isInteger(maxTokens) && maxTokens > 0 && outputTokens >= maxTokens && !trimmed;

  if (hitMaxReason || hitCapWithEmpty) {
    const exhausted = !trimmed && (outputTokens > 0 || hitCapWithEmpty);
    const code = exhausted ? "thinking_budget_exhausted" : "max_tokens_truncated";
    const suffix = exhausted ? " with empty output" : "";
    return {
      ok: false,
      stopReason,
      errorCode: code,
      error: `${code}: stopped at ${stopReason ?? "output limit"} (${outputTokens} output${thinkingNote})${suffix}`,
    };
  }

  if (res.errorCode) {
    return {
      ok: false,
      stopReason,
      errorCode: res.errorCode,
      error: String(res.jsonError ?? res.error ?? res.errorCode).slice(0, 500),
    };
  }

  if (!trimmed) {
    return {
      ok: false,
      stopReason,
      errorCode: "empty_output",
      error: "empty_output: provider returned empty text",
    };
  }

  return { ok: true, stopReason, errorCode: null, error: null };
}

export function loadPrompts(promptsPath, { limit = 0 } = {}) {
  if (typeof promptsPath !== "string" || !promptsPath.trim()) {
    throw new Error("distill: --prompts <jsonl> is required");
  }
  const resolved = resolve(promptsPath);
  if (!existsSync(resolved)) {
    throw new Error(`distill: prompts file not found: ${resolved}`);
  }
  if (limit !== undefined && limit !== null) {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new Error(`distill: --limit must be a non-negative integer, got ${JSON.stringify(limit)}`);
    }
  }
  const raw = readFileSync(resolved, "utf8");
  const lines = raw.split(/\r?\n/);
  const items = [];
  const seenIds = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (e) {
      throw new Error(`distill: invalid JSON on line ${i + 1} of ${resolved}: ${e.message}`);
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`distill: line ${i + 1} of ${resolved} must be a JSON object`);
    }
    const rawId = parsed.id;
    const id = typeof rawId === "number" && Number.isFinite(rawId)
      ? String(rawId)
      : (typeof rawId === "string" ? rawId.trim() : "");
    if (!id) {
      throw new Error(`distill: line ${i + 1} of ${resolved} is missing a non-empty 'id'`);
    }
    if (seenIds.has(id)) {
      throw new Error(`distill: duplicate prompt id ${JSON.stringify(id)} on line ${i + 1} of ${resolved}`);
    }
    seenIds.add(id);
    if (typeof parsed.prompt !== "string" || !parsed.prompt.trim()) {
      throw new Error(`distill: prompt ${JSON.stringify(id)} is missing a non-empty 'prompt' string`);
    }
    items.push({ ...parsed, id });
  }
  if (limit > 0) return items.slice(0, limit);
  return items;
}

function isDryRunRecord(rec) {
  return rec?.dry_run === true;
}

function isAllSkippedRecord(rec) {
  const candidates = Array.isArray(rec?.candidates) ? rec.candidates : [];
  return candidates.length === 0 || candidates.every((c) => c?.skipped === true);
}

export function appendCheckpointRecord(checkpointPath, record) {
  let prefix = "";
  if (existsSync(checkpointPath)) {
    const st = statSync(checkpointPath);
    if (st.size > 0) {
      const fd = openSync(checkpointPath, "r");
      try {
        const lastByte = Buffer.alloc(1);
        const bytesRead = readSync(fd, lastByte, 0, 1, st.size - 1);
        if (bytesRead === 1 && lastByte[0] !== 0x0a) {
          prefix = "\n";
        }
      } finally {
        closeSync(fd);
      }
    }
  }
  appendFileSync(checkpointPath, `${prefix}${JSON.stringify(record)}\n`, "utf8");
}

export function loadCheckpoint(
  checkpointPath,
  { includeDryRun = false, includeAllSkipped = false } = {},
) {
  const records = new Map();
  if (!checkpointPath || !existsSync(checkpointPath)) return records;
  const raw = readFileSync(checkpointPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainObject(rec)) continue;
    if (!includeDryRun && isDryRunRecord(rec)) continue;
    if (!includeAllSkipped && isAllSkippedRecord(rec)) continue;
    const rawId = rec.id;
    const id = typeof rawId === "number" && Number.isFinite(rawId)
      ? String(rawId)
      : (typeof rawId === "string" ? rawId.trim() : "");
    if (!id) continue;
    records.set(id, rec);
  }
  return records;
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform !== "win32" && Number.isInteger(child.pid) && child.pid > 0) {
    try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* fall through */ }
  }
  try { child.kill("SIGKILL"); } catch { /* ignore */ }
}

export function runVerifier(cmd, input, { timeoutMs = 30_000, env = process.env } = {}) {
  if (typeof cmd !== "string" || !cmd.trim()) {
    return Promise.resolve({
      pass: false,
      reason: "verifier_missing_cmd",
      reward: null,
      meta: {},
    });
  }
  const payload = {
    id: input?.id ?? null,
    prompt: input?.prompt ?? "",
    item: input?.item ?? null,
    provider: input?.provider ?? null,
    model: input?.model ?? null,
    text: input?.text ?? "",
  };
  return new Promise((resolvePromise) => {
    const child = spawn("sh", ["-c", cmd], {
      env: sanitizeVerifierEnv(env),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let out = "";
    let err = "";
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise(result);
    };
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
        killProcessTree(child);
        settle({
          pass: false,
          reason: `verifier_timeout:${timeoutMs}ms`,
          reward: null,
          meta: { timeout_ms: timeoutMs },
        });
      }, timeoutMs)
      : null;

    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.stdin.on("error", () => {});
    child.on("error", (e) => {
      settle({
        pass: false,
        reason: `verifier_spawn_error:${String(e?.message ?? e).slice(0, 200)}`,
        reward: null,
        meta: {},
      });
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        const firstErr = err.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
        settle({
          pass: false,
          reason: `verifier_exit_${code ?? signal ?? "unknown"}${firstErr ? `: ${firstErr.slice(0, 200)}` : ""}`,
          reward: null,
          meta: { exit_code: code, ...(signal ? { signal } : {}), stderr: err.slice(0, 500) },
        });
        return;
      }
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (!lines.length) {
        settle({
          pass: false,
          reason: "verifier_empty_output",
          reward: null,
          meta: {},
        });
        return;
      }
      const lastLine = lines[lines.length - 1];
      let parsed;
      try {
        parsed = JSON.parse(lastLine);
      } catch (e) {
        settle({
          pass: false,
          reason: `verifier_invalid_json:${String(e?.message ?? e).slice(0, 200)}`,
          reward: null,
          meta: {},
        });
        return;
      }
      if (!isPlainObject(parsed) || typeof parsed.pass !== "boolean") {
        settle({
          pass: false,
          reason: "verifier_invalid_pass",
          reward: null,
          meta: {},
        });
        return;
      }
      const meta = isPlainObject(parsed.meta) ? parsed.meta : {};
      const rawReward = parsed.reward !== undefined ? parsed.reward : meta.reward;
      const reward = typeof rawReward === "number" && Number.isFinite(rawReward) ? rawReward : null;
      const reason = typeof parsed.reason === "string" && parsed.reason.trim()
        ? parsed.reason.trim()
        : (parsed.pass ? "pass" : "failed");
      settle({
        pass: parsed.pass,
        reason,
        reward,
        meta,
      });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function candidateReward(cand) {
  const raw = cand?.reward !== undefined ? cand.reward : cand?.verify_meta?.reward;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

export function chooseWinner(record) {
  const passed = (record?.candidates ?? []).filter((c) => c?.api_ok && c?.verified);
  if (!passed.length) return { winner: null, passed: [] };
  passed.sort((a, b) => {
    const ra = candidateReward(a);
    const rb = candidateReward(b);
    const hasA = ra !== null ? 1 : 0;
    const hasB = rb !== null ? 1 : 0;
    if (hasA !== hasB) return hasB - hasA;
    if (hasA && ra !== rb) return rb - ra;
    const lenDiff = String(a.text ?? "").length - String(b.text ?? "").length;
    if (lenDiff !== 0) return lenDiff;
    return String(a.provider ?? "").localeCompare(String(b.provider ?? ""));
  });
  return { winner: passed[0], passed };
}

export function percentile(values, pct) {
  if (!values || !values.length) return 0;
  const ordered = [...values].sort((a, b) => a - b);
  if (ordered.length === 1) return ordered[0];
  const rank = (pct / 100) * (ordered.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return ordered[lo];
  const frac = rank - lo;
  return ordered[lo] * (1 - frac) + ordered[hi] * frac;
}

export function buildOutputsFromCheckpoint(
  checkpointRecords,
  {
    outDir = null,
    runId = "distill",
    dryRun = false,
    maxUsd = 0,
    runSpentUsd = 0,
    budgetStopped = false,
    allProvidersUnavailable = false,
    promptsTotal = null,
    now = new Date(),
  } = {},
) {
  const rawRecords = checkpointRecords instanceof Map
    ? [...checkpointRecords.values()]
    : [...(checkpointRecords ?? [])];
  const records = dryRun
    ? rawRecords
    : rawRecords.filter((rec) => !isDryRunRecord(rec) && !isAllSkippedRecord(rec));

  const sftRows = [];
  const dpoRows = [];
  const domainAcc = new Map();
  const provAcc = new Map();

  const ensureDomain = (kind) => {
    let d = domainAcc.get(kind);
    if (!d) {
      d = {
        completed: 0,
        accepted: 0,
        dpoPairs: 0,
        totalCostUsd: 0,
        winnersByProvider: new Map(),
      };
      domainAcc.set(kind, d);
    }
    return d;
  };

  const ensureProv = (provider, model) => {
    let p = provAcc.get(provider);
    if (!p) {
      p = {
        provider,
        primaryModel: model ?? DEFAULT_MODELS[provider] ?? provider,
        modelCounts: new Map(),
        fallbacks: 0,
        fallbackEvents: [],
        attempted: 0,
        apiOk: 0,
        verifiedPass: 0,
        wins: 0,
        latencies: [],
        totalCostUsd: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        failureReasons: new Map(),
      };
      provAcc.set(provider, p);
    }
    return p;
  };

  const bump = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);

  let totalCostUsd = 0;

  for (const rec of records) {
    const recId = String(rec.id);
    const kind = String(rec.verify_kind ?? "default");
    const system = String(rec.system ?? DEFAULT_SYSTEM_PROMPT);
    const prompt = String(rec.prompt ?? "");
    const recRunId = String(rec.run_id ?? runId);
    const candidates = Array.isArray(rec.candidates) ? rec.candidates : [];

    const dstat = ensureDomain(kind);
    dstat.completed += 1;

    let promptCost = 0;
    for (const cand of candidates) {
      const provider = String(cand.provider ?? "unknown");
      const model = cand.model ?? cand.requested_model ?? DEFAULT_MODELS[provider] ?? provider;
      const pstat = ensureProv(provider, model);

      const cost = Number(cand.cost_usd ?? 0) || 0;
      promptCost += cost;

      if (cand.skipped) {
        const reason = String(cand.error_code || cand.error || "skipped");
        bump(pstat.failureReasons, reason);
        continue;
      }

      pstat.attempted += 1;
      if (model) bump(pstat.modelCounts, String(model));
      if (cand.fallback_used) {
        pstat.fallbacks += 1;
        pstat.fallbackEvents.push({
          prompt_id: recId,
          fallback_used: true,
          fallback_from: cand.fallback_from ?? null,
          fallback_to: model ?? null,
          fallback_reason: cand.fallback_reason ?? null,
        });
      }
      pstat.totalCostUsd += cost;

      if (typeof cand.latency_s === "number" && Number.isFinite(cand.latency_s)) {
        pstat.latencies.push(cand.latency_s);
      }

      const usage = cand.usage ?? {};
      pstat.totalInputTokens += Number(usage.input ?? 0) + Number(usage.cachedInput ?? 0);
      pstat.totalOutputTokens += Number(usage.output ?? 0);

      if (cand.api_ok) {
        pstat.apiOk += 1;
        if (cand.verified) {
          pstat.verifiedPass += 1;
        } else {
          const reason = String(cand.verify_reason || "verify_failed");
          bump(pstat.failureReasons, reason);
        }
      } else {
        const reason = String(cand.error_code || cand.error || "api_error");
        bump(pstat.failureReasons, reason);
      }
    }

    totalCostUsd += promptCost;
    dstat.totalCostUsd += promptCost;

    const { winner, passed } = chooseWinner(rec);
    if (!winner) continue;

    dstat.accepted += 1;
    const winProv = String(winner.provider);
    bump(dstat.winnersByProvider, winProv);
    ensureProv(winProv, winner.model).wins += 1;

    const winReward = candidateReward(winner);

    sftRows.push({
      id: recId,
      verify_kind: kind,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
        { role: "assistant", content: winner.text },
      ],
      provenance: {
        winner_provider: winProv,
        winner_model: winner.model ?? null,
        requested_model: winner.requested_model ?? winner.model ?? null,
        fallback_used: Boolean(winner.fallback_used),
        ...(winner.fallback_from ? { fallback_from: winner.fallback_from } : {}),
        ...(winner.fallback_reason ? { fallback_reason: winner.fallback_reason } : {}),
        teacher_votes: passed.length,
        passed_providers: passed.map((c) => String(c.provider)),
        verify_reason: winner.verify_reason ?? null,
        reward: winReward,
        latency_s: Number(winner.latency_s ?? 0),
        cost_usd: Number(winner.cost_usd ?? 0),
        run_id: recRunId,
        lane: "distill",
      },
    });

    for (const cand of candidates) {
      if (cand === winner) continue;
      if (!cand.api_ok) continue;
      if (cand.verified) continue;
      const rejText = String(cand.text ?? "");
      if (!rejText.trim()) continue;
      dstat.dpoPairs += 1;
      dpoRows.push({
        id: recId,
        verify_kind: kind,
        system,
        prompt,
        chosen: winner.text,
        rejected: rejText,
        chosen_provider: winProv,
        chosen_model: winner.model ?? null,
        rejected_provider: cand.provider ?? null,
        rejected_model: cand.model ?? null,
        chosen_reason: winner.verify_reason ?? null,
        rejected_reason: cand.verify_reason ?? null,
        run_id: recRunId,
      });
    }
  }

  const domainsSummary = {};
  for (const kind of [...domainAcc.keys()].sort()) {
    const d = domainAcc.get(kind);
    domainsSummary[kind] = {
      completed: d.completed,
      accepted: d.accepted,
      accept_rate_pct: d.completed ? +((100 * d.accepted) / d.completed).toFixed(2) : 0,
      dpo_pairs: d.dpoPairs,
      total_cost_usd: +d.totalCostUsd.toFixed(6),
      winners_by_provider: Object.fromEntries(
        [...d.winnersByProvider.entries()].sort((a, b) => a[0].localeCompare(b[0])),
      ),
    };
  }

  const provOrder = [
    ...DISTILL_PROVIDERS,
    ...[...provAcc.keys()].filter((p) => !DISTILL_PROVIDERS.includes(p)).sort(),
  ];
  const providersSummary = [];
  for (const p of provOrder) {
    const s = provAcc.get(p);
    if (!s) continue;
    let topModel = s.primaryModel;
    let topCount = -1;
    for (const [m, cnt] of s.modelCounts.entries()) {
      if (cnt > topCount || (cnt === topCount && m.localeCompare(topModel) < 0)) {
        topModel = m;
        topCount = cnt;
      }
    }
    const lats = s.latencies;
    providersSummary.push({
      provider: p,
      model: topModel,
      fallbacks: s.fallbacks,
      fallback_events: s.fallbackEvents,
      attempted: s.attempted,
      api_ok: s.apiOk,
      verified_pass: s.verifiedPass,
      pass_rate_pct: s.attempted ? +((100 * s.verifiedPass) / s.attempted).toFixed(2) : 0,
      wins: s.wins,
      avg_latency_s: lats.length ? +(lats.reduce((a, b) => a + b, 0) / lats.length).toFixed(3) : 0,
      p50_latency_s: +percentile(lats, 50).toFixed(3),
      p95_latency_s: +percentile(lats, 95).toFixed(3),
      total_cost_usd: +s.totalCostUsd.toFixed(6),
      cost_per_verified_trace_usd: s.verifiedPass ? +(s.totalCostUsd / s.verifiedPass).toFixed(6) : null,
      total_input_tokens: s.totalInputTokens,
      total_output_tokens: s.totalOutputTokens,
      failure_reasons: Object.fromEntries(
        [...s.failureReasons.entries()].sort((a, b) => a[0].localeCompare(b[0])),
      ),
    });
  }

  const completedCount = records.length;
  const acceptedCount = sftRows.length;
  const totalCount = promptsTotal ?? completedCount;
  const generatedAt = (now instanceof Date ? now : new Date(now)).toISOString();
  const artifactNames = distillArtifactNames(Boolean(dryRun));
  const resolvedOut = outDir ? resolve(outDir) : null;
  const paths = resolvedOut
    ? {
      checkpoint_path: join(resolvedOut, artifactNames.checkpoint),
      sft_path: join(resolvedOut, artifactNames.sft),
      dpo_path: join(resolvedOut, artifactNames.dpo),
      leaderboard_path: join(resolvedOut, artifactNames.leaderboard),
    }
    : {
      checkpoint_path: null,
      sft_path: null,
      dpo_path: null,
      leaderboard_path: null,
    };

  const leaderboard = {
    run_id: runId,
    generated_at: generatedAt,
    dry_run: Boolean(dryRun),
    max_usd: Number(maxUsd),
    run_spent_usd: +Number(runSpentUsd).toFixed(6),
    total_cost_usd: +totalCostUsd.toFixed(6),
    budget_stopped: Boolean(budgetStopped),
    all_providers_unavailable: Boolean(allProvidersUnavailable),
    prompts_total: totalCount,
    prompts_completed: completedCount,
    prompts_accepted: acceptedCount,
    accept_rate_pct: completedCount ? +((100 * acceptedCount) / completedCount).toFixed(2) : 0,
    dpo_pairs: dpoRows.length,
    output_files: artifactNames,
    paths,
    domains: domainsSummary,
    providers: providersSummary,
  };

  if (resolvedOut) {
    mkdirSync(resolvedOut, { recursive: true });
    writeFileSync(
      paths.sft_path,
      sftRows.map((r) => JSON.stringify(r)).join("\n") + (sftRows.length ? "\n" : ""),
      "utf8",
    );
    writeFileSync(
      paths.dpo_path,
      dpoRows.map((r) => JSON.stringify(r)).join("\n") + (dpoRows.length ? "\n" : ""),
      "utf8",
    );
    writeFileSync(
      paths.leaderboard_path,
      JSON.stringify(leaderboard, null, 2) + "\n",
      "utf8",
    );
  }

  return { sftRows, dpoRows, leaderboard, paths };
}

function modelForProvider(cfg, provider) {
  const dm = cfg?.distill?.profiles?.[provider]?.model;
  if (typeof dm === "string" && dm.trim()) return dm.trim();
  return DEFAULT_MODELS[provider] ?? cfg?.providers?.[provider]?.model ?? null;
}

function buildProviderPayload({ provider, model, pcfg, system, user, maxTokens, effort, fastTier, timeoutMs }) {
  const payload = {
    model,
    system,
    user,
    maxTokens,
    timeoutMs,
    ...(pcfg?.apiBaseUrl ? { apiBaseUrl: pcfg.apiBaseUrl } : {}),
  };
  if (provider === "openai") {
    payload.reasoning = effort;
    if (fastTier) payload.serviceTier = "fast";
  } else if (provider === "anthropic") {
    payload.effort = effort;
    if (fastTier) payload.speed = "fast";
  } else if (provider === "gemini") {
    payload.thinkingLevel = effort;
  }
  return payload;
}

function tierOptsFor(provider, fastTier) {
  return {
    serviceTier: provider === "openai" && fastTier ? "fast" : null,
    speed: provider === "anthropic" && fastTier ? "fast" : null,
  };
}

function addUsage(a = {}, b = {}) {
  const out = {
    input: (a.input ?? 0) + (b.input ?? 0),
    cachedInput: (a.cachedInput ?? 0) + (b.cachedInput ?? 0),
    output: (a.output ?? 0) + (b.output ?? 0),
  };
  const cacheWrite = (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0);
  if (cacheWrite > 0) out.cacheWrite = cacheWrite;
  const searches = (a.searches ?? 0) + (b.searches ?? 0);
  if (searches > 0) out.searches = searches;
  return out;
}

function callWorkerChild(provider, field, value, payload, { timeoutMs = 120_000, cfg = null } = {}) {
  if (cfg !== null) assertLiveConfig(cfg, { kind: "paid-provider", apiBaseUrl: payload?.apiBaseUrl ?? null });
  return new Promise((res) => {
    const child = spawn(process.execPath, [join(ROOT, "src", "worker.mjs"), provider], {
      env: childEnv(field, value),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      res(result);
    };
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        done({
          ok: false,
          status: 0,
          errorCode: "timeout",
          error: `distill worker ${provider} timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs)
      : null;

    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.stdin.on("error", () => {});
    child.on("error", (e) => {
      done({ ok: false, status: 0, errorCode: "spawn_error", error: String(e?.message ?? e) });
    });
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        done({
          ok: false,
          status: 0,
          errorCode: "worker_exit",
          error: (err.trim() || `worker exited ${code}`).slice(0, 500),
        });
        return;
      }
      try {
        done(JSON.parse(out));
      } catch (e) {
        done({
          ok: false,
          status: 0,
          errorCode: "worker_parse_error",
          error: `worker output unparseable: ${e.message}`,
        });
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function runDistill({
  promptsPath,
  verifier = null,
  providers = DISTILL_PROVIDERS,
  maxUsd = undefined,
  outDir = null,
  effort = undefined,
  maxTokens = undefined,
  fastTier = false,
  subFallback = false,
  concurrency = undefined,
  limit = 0,
  noResume = false,
  dryRun = false,
  timeoutMs = undefined,
  verifierTimeoutMs = undefined,
  cfg = loadConfig(),
  log = () => {},
  deps = {},
} = {}) {
  const dcfg = cfg.distill ?? {};

  const requested = [...new Set(
    (Array.isArray(providers) ? providers : String(providers ?? "").split(","))
      .map((p) => String(p).trim().toLowerCase())
      .filter(Boolean),
  )];
  if (!requested.length) throw new Error("distill: at least one provider is required");
  for (const p of requested) {
    if (!DISTILL_PROVIDERS.includes(p)) throw new Error(`distill: unknown provider ${p}`);
  }

  const effectiveMaxUsd = maxUsd !== undefined && maxUsd !== null
    ? Number(maxUsd)
    : Number(dcfg.defaultMaxUsd ?? 15);
  if (!Number.isFinite(effectiveMaxUsd) || effectiveMaxUsd <= 0) {
    throw new Error(`distill: --max-usd must be a finite positive number, got ${JSON.stringify(maxUsd)}`);
  }

  const effectiveEffort = String(effort ?? dcfg.effort ?? "medium").trim().toLowerCase();
  if (!VALID_EFFORTS.has(effectiveEffort)) {
    throw new Error(`distill: --effort must be low|medium|high, got ${JSON.stringify(effort)}`);
  }

  const effectiveMaxTokens = maxTokens !== undefined && maxTokens !== null
    ? Number(maxTokens)
    : Number(dcfg.maxTokens ?? 4096);
  if (!Number.isInteger(effectiveMaxTokens) || effectiveMaxTokens <= 0) {
    throw new Error(`distill: --max-tokens must be a positive integer, got ${JSON.stringify(maxTokens)}`);
  }

  const effectiveConcurrency = concurrency !== undefined && concurrency !== null
    ? Number(concurrency)
    : Number(dcfg.concurrency ?? DEFAULT_CONCURRENCY);
  if (!Number.isInteger(effectiveConcurrency) || effectiveConcurrency < 1 || effectiveConcurrency > MAX_CONCURRENCY) {
    throw new Error(`distill: --concurrency must be an integer between 1 and ${MAX_CONCURRENCY}, got ${JSON.stringify(concurrency ?? dcfg.concurrency)}`);
  }

  const hasVerifier = typeof verifier === "string" && verifier.trim().length > 0;
  if (!dryRun && !hasVerifier) {
    throw new Error("distill: --verifier <cmd> is required for live runs");
  }

  const prompts = loadPrompts(promptsPath, { limit });

  const readLedgerFn = deps.readLedger ?? readLedger;
  const readClosuresFn = deps.readClosures ?? readClosures;
  const appendLedgerFn = deps.appendLedger ?? defaultAppendLedger;
  const closeProviderFn = deps.closeProvider ?? closeProvider;
  const resolveKeyFn = deps.resolveKey ?? resolveKey;
  const nextRenewalFn = deps.nextRenewal ?? nextRenewal;
  const newIdFn = deps.newId ?? newId;
  const getNow = () => (typeof deps.now === "function" ? deps.now() : (deps.now ?? new Date()));

  const effectiveTimeoutMs = timeoutMs ?? dcfg.timeoutMs ?? 120_000;
  const effectiveVerifierTimeoutMs = verifierTimeoutMs ?? dcfg.verifierTimeoutMs ?? 30_000;
  const geminiFallbackModel = dcfg.geminiFallbackModel ?? DEFAULT_GEMINI_FALLBACK_MODEL;

  const callFn = deps.callProvider
    ?? ((p, pcfg, keyVal, payload) => callWorkerChild(p, pcfg.keyField, keyVal, payload, { timeoutMs: effectiveTimeoutMs, cfg }));
  const subFallbackFn = deps.callSubFallback
    ?? (async (provider, model, payload, opts) => {
      const spec = subFallbackSpec(provider, model, cfg);
      const res = await callSubFallbackChild(spec, payload, { timeoutMs: opts?.timeoutMs ?? effectiveTimeoutMs });
      return { ...res, transport: res?.transport ?? spec.transport };
    });
  const verifyFn = deps.runVerifier
    ?? ((cmd, input) => runVerifier(cmd, input, { timeoutMs: effectiveVerifierTimeoutMs }));

  const runId = newIdFn();
  const resolvedOutDir = outDir
    ? resolve(outDir)
    : (dryRun ? null : join(deps.runsDir ?? RUNS_DIR, "distill", runId));

  const initialNow = getNow();
  const initialEntries = readLedgerFn();
  const initialClosures = readClosuresFn();
  const planned = [];
  const skippedProviders = [];
  for (const p of requested) {
    const model = modelForProvider(cfg, p);
    const open = providerOpen(p, {
      closures: initialClosures,
      entries: initialEntries,
      providers: cfg.providers ?? {},
      now: initialNow,
    });
    if (!open.open) {
      if (subFallback) {
        planned.push({
          provider: p,
          model,
          effort: effectiveEffort,
          transport: "sub-fallback",
          fallback_reason: open.reason,
        });
        continue;
      }
      skippedProviders.push({ provider: p, model, reason: open.reason });
      continue;
    }
    planned.push({
      provider: p,
      model,
      effort: effectiveEffort,
      ...(p === "openai" && fastTier ? { serviceTier: "fast" } : {}),
      ...(p === "anthropic" && fastTier ? { speed: "fast" } : {}),
    });
  }

  if (dryRun) {
    const dryNames = distillArtifactNames(true);
    let checkpointPath = null;
    let checkpointById = new Map();
    if (resolvedOutDir) {
      checkpointPath = join(resolvedOutDir, dryNames.checkpoint);
      if (noResume) {
        mkdirSync(resolvedOutDir, { recursive: true });
        writeFileSync(checkpointPath, "", "utf8");
      } else {
        checkpointById = loadCheckpoint(checkpointPath, {
          includeDryRun: true,
          includeAllSkipped: true,
        });
      }
    }

    let newlyCompleted = 0;
    let skippedResumed = 0;
    if (hasVerifier) {
      for (const item of prompts) {
        const promptId = item.id;
        if (checkpointById.has(promptId)) {
          skippedResumed += 1;
          continue;
        }
        if (typeof item.dry_run_response !== "string") continue;

        const system = String(item.system ?? DEFAULT_SYSTEM_PROMPT);
        const userPrompt = item.prompt;
        const candidates = [];
        for (let idx = 0; idx < planned.length; idx++) {
          const plan = planned[idx];
          const useRejected = typeof item.dry_run_rejected === "string" && planned.length >= 2 && idx === 1;
          const text = useRejected ? item.dry_run_rejected : item.dry_run_response;
          const ver = await verifyFn(verifier, {
            id: promptId,
            prompt: userPrompt,
            item,
            provider: plan.provider,
            model: plan.model,
            text,
          });
          candidates.push({
            provider: plan.provider,
            model: plan.model,
            requested_model: plan.model,
            fallback_used: false,
            fallback_from: null,
            fallback_reason: null,
            api_ok: true,
            skipped: false,
            text,
            latency_s: 0,
            usage: { input: 0, cachedInput: 0, output: 0 },
            cost_usd: 0,
            stop_reason: "dry_run",
            error: null,
            error_code: null,
            quota_refusal: false,
            verified: Boolean(ver?.pass),
            verify_reason: ver?.reason ?? (ver?.pass ? "pass" : "failed"),
            reward: typeof ver?.reward === "number" && Number.isFinite(ver.reward) ? ver.reward : null,
            verify_meta: isPlainObject(ver?.meta) ? ver.meta : {},
          });
        }
        const record = {
          id: promptId,
          verify_kind: String(item.verify_kind ?? "default"),
          system,
          prompt: userPrompt,
          run_id: runId,
          lane: "distill",
          dry_run: true,
          completed_at: getNow().toISOString(),
          candidates,
        };
        if (checkpointPath) {
          mkdirSync(resolvedOutDir, { recursive: true });
          appendCheckpointRecord(checkpointPath, record);
        }
        checkpointById.set(promptId, record);
        newlyCompleted += 1;
      }
    }

    const outputs = buildOutputsFromCheckpoint(checkpointById, {
      outDir: resolvedOutDir,
      runId,
      dryRun: true,
      maxUsd: effectiveMaxUsd,
      runSpentUsd: 0,
      budgetStopped: false,
      promptsTotal: prompts.length,
      now: getNow(),
    });

    return {
      ok: planned.length > 0,
      dry_run: true,
      run_id: runId,
      out_dir: resolvedOutDir,
      checkpoint_path: checkpointPath,
      sft_path: outputs.paths.sft_path,
      dpo_path: outputs.paths.dpo_path,
      leaderboard_path: outputs.paths.leaderboard_path,
      verifier_executed: hasVerifier && newlyCompleted > 0,
      newly_completed: newlyCompleted,
      skipped_resumed: skippedResumed,
      planned,
      skipped_providers: skippedProviders,
      leaderboard: outputs.leaderboard,
    };
  }

  // Live run
  mkdirSync(resolvedOutDir, { recursive: true });
  const checkpointPath = join(resolvedOutDir, distillArtifactNames(false).checkpoint);
  let checkpointById;
  if (noResume) {
    checkpointById = new Map();
    writeFileSync(checkpointPath, "", "utf8");
  } else {
    checkpointById = loadCheckpoint(checkpointPath, {
      includeDryRun: false,
      includeAllSkipped: false,
    });
  }

  log(`distill ${runId} · ${prompts.length} prompt(s) · concurrency=${effectiveConcurrency} · maxUsd=$${effectiveMaxUsd} · providers=${planned.map((p) => `${p.provider}/${p.model}${p.transport === "sub-fallback" ? "[sub]" : ""}`).join(",") || "none"} · out=${resolvedOutDir}`);

  let runSpentUsd = 0;
  let budgetStopped = false;
  let allProvidersUnavailable = false;
  let newlyCompleted = 0;
  let skippedResumed = 0;

  const pendingPrompts = [];
  for (const item of prompts) {
    if (checkpointById.has(item.id)) {
      skippedResumed += 1;
      continue;
    }
    pendingPrompts.push(item);
  }

  async function processPrompt(item) {
    const promptId = item.id;
    const promptNow = getNow();
    const freshEntries = readLedgerFn();
    const freshClosures = readClosuresFn();
    const system = String(item.system ?? DEFAULT_SYSTEM_PROMPT);
    const userPrompt = item.prompt;

    const candidates = await Promise.all(requested.map(async (provider) => {
      const pcfg = cfg.providers?.[provider] ?? {};
      const requestedModel = modelForProvider(cfg, provider);
      const t0 = performance.now();

      const runSubFallbackAttempt = async ({ reason, priorCostUsd = 0, priorUsage = null, closeApiReason = null, apiWasUnavailable = false }) => {
        if (closeApiReason) {
          const terminalAdmission = tryReadAdmission(readClosuresFn, readLedgerFn);
          if (terminalAdmission.ok) {
            const freshOpen2 = providerOpen(provider, { closures: terminalAdmission.closures, entries: terminalAdmission.entries, providers: cfg.providers ?? {}, now: getNow() });
            if (freshOpen2.open) closeProviderFn(provider, closeApiReason, nextRenewalFn(cfg, provider));
          }
        }
        let subRes;
        try {
          subRes = await subFallbackFn(provider, requestedModel, { system, user: userPrompt }, { timeoutMs: effectiveTimeoutMs });
        } catch (e) {
          subRes = { ok: false, unavailable: true, errorCode: "sub_fallback_error", error: String(e?.message ?? e) };
        }
        const latencyS = +((performance.now() - t0) / 1000).toFixed(3);
        if (!subRes?.ok && apiWasUnavailable && subRes?.unavailable) {
          return skippedCandidate(provider, requestedModel, subRes?.errorCode || "sub_fallback_unavailable", subRes?.error || "subscription fallback unavailable");
        }
        const usage = priorUsage ? addUsage(priorUsage, subRes?.usage ?? {}) : (subRes?.usage ?? {});
        const costUsd = +(priorCostUsd).toFixed(9);
        const classified = classifyDistillResponse(subRes, effectiveMaxTokens, false);
        const text = typeof subRes?.text === "string" ? subRes.text : "";
        const transport = typeof subRes?.transport === "string" && subRes.transport
          ? subRes.transport
          : "sub-fallback";

        appendLedgerFn({
          id: `${runId}-${promptId}-${provider}`,
          at: promptNow.toISOString(),
          lane: "distill",
          runId,
          promptId,
          provider,
          model: requestedModel,
          requestedModel,
          fallbackUsed: true,
          fallbackFrom: requestedModel,
          fallbackReason: reason,
          transport,
          usage,
          costUsd,
          keySource: "sub-fallback",
          ok: classified.ok,
          errorCode: classified.errorCode,
          error: classified.error,
          refusal: Boolean(closeApiReason),
        });

        let verified = false;
        let verifyReason = classified.errorCode ?? classified.error ?? "sub_fallback_failed";
        let reward = null;
        let verifyMeta = {};
        if (classified.ok) {
          const ver = await verifyFn(verifier, {
            id: promptId,
            prompt: userPrompt,
            item,
            provider,
            model: requestedModel,
            text,
          });
          verified = Boolean(ver?.pass);
          verifyReason = ver?.reason ?? (verified ? "pass" : "failed");
          reward = typeof ver?.reward === "number" && Number.isFinite(ver.reward) ? ver.reward : null;
          verifyMeta = isPlainObject(ver?.meta) ? ver.meta : {};
        }

        return {
          provider,
          model: requestedModel,
          requested_model: requestedModel,
          fallback_used: true,
          fallback_from: requestedModel,
          fallback_reason: reason,
          transport,
          api_ok: classified.ok,
          skipped: false,
          text,
          latency_s: latencyS,
          usage,
          cost_usd: costUsd,
          stop_reason: classified.stopReason,
          error: classified.error,
          error_code: classified.errorCode,
          quota_refusal: Boolean(closeApiReason),
          verified,
          verify_reason: verifyReason,
          reward,
          verify_meta: verifyMeta,
        };
      };

      const open = providerOpen(provider, {
        closures: freshClosures,
        entries: freshEntries,
        providers: cfg.providers ?? {},
        now: promptNow,
      });
      if (!open.open) {
        if (subFallback) {
          return runSubFallbackAttempt({ reason: open.reason ?? "provider_closed", apiWasUnavailable: true });
        }
        return skippedCandidate(provider, requestedModel, "provider_closed", open.reason ?? "provider closed");
      }

      let key;
      try {
        key = resolveFirstProviderKey(cfg, provider, { entries: freshEntries, now: promptNow, resolve: resolveKeyFn });
        if (!key?.value) throw new Error(`empty key for ${provider}`);
      } catch (e) {
        const msg = String(e?.message ?? e).split("\n")[0];
        if (subFallback) {
          return runSubFallbackAttempt({ reason: `key_unavailable: ${msg}`, apiWasUnavailable: true });
        }
        return skippedCandidate(provider, requestedModel, "key_unavailable", `key unavailable: ${msg}`);
      }

      let actualModel = requestedModel;
      let activeKey = key;
      let fallbackUsed = false;
      let fallbackFrom = null;
      let fallbackReason = null;
      let fallbackRefused = false;
      let priorCostUsd = 0;
      let priorUsage = null;
      const tierOpts = tierOptsFor(provider, fastTier);
      const payloadFor = (model) => buildProviderPayload({
        provider,
        model,
        pcfg,
        system,
        user: userPrompt,
        maxTokens: effectiveMaxTokens,
        effort: effectiveEffort,
        fastTier,
        timeoutMs: effectiveTimeoutMs,
      });

      let res;
      try {
        res = await callFn(provider, pcfg, activeKey.value, payloadFor(actualModel));
      } catch (e) {
        res = { ok: false, status: 0, errorCode: "call_error", error: String(e?.message ?? e) };
      }

      // Multi-key slot rotation: exhaust the active slot on quota/429 and
      // retry the next resolvable backup BEFORE any provider closure, so
      // distill never closes OpenAI while OPENAI_API_KEY_B is usable. Only
      // all-slots-exhausted closes below. Reported usage sums across slots
      // into priorUsage/priorCostUsd so settlement prices all spend.
      const keySlots = keySlotsForProvider(cfg, provider, { entries: freshEntries, now: promptNow });
      let activeKeySlot = activeKey?.field ?? keySlots[0] ?? pcfg?.keyField ?? null;
      const slotRotateDeps = { resolveKey: resolveKeyFn };
      const exhaustedSlots = new Set();
      while (!res?.ok && isQuotaRefusal(res?.status ?? 0, res?.error ?? "")) {
        exhaustedSlots.add(activeKeySlot);
        let next = null;
        for (const candidate of keySlots) {
          if (candidate === activeKeySlot || exhaustedSlots.has(candidate)) continue;
          const resolved = tryResolveBackupKey(cfg, provider, candidate, slotRotateDeps);
          if (!resolved) continue;
          next = { candidate, resolved };
          break;
        }
        if (!next) break;
        // Refresh provider admission before EVERY backup dispatch.
        // Fail CLOSED: unreadable admission refuses the backup.
        {
          const admission = tryReadAdmission(readClosuresFn, readLedgerFn);
          if (!admission.ok) {
            const quotaUsage = res?.usage ?? null;
            const quotaCost = quotaUsage ? costFromIterations(pcfg, actualModel, quotaUsage, null, tierOpts) : 0;
            priorUsage = priorUsage ? addUsage(priorUsage, quotaUsage ?? {}) : quotaUsage;
            priorCostUsd = +(priorCostUsd + quotaCost).toFixed(9);
            res = { ok: false, status: 0, errorCode: "admission_unreadable", error: "backup refused: admission unreadable", admissionRefused: true, backupRefused: true, priorUsage };
            break;
          }
          const freshOpen = providerOpen(provider, { closures: admission.closures, entries: admission.entries, providers: cfg.providers ?? {}, now: getNow() });
          if (!freshOpen.open) {
            const quotaUsage = res?.usage ?? null;
            const quotaCost = quotaUsage ? costFromIterations(pcfg, actualModel, quotaUsage, null, tierOpts) : 0;
            priorUsage = priorUsage ? addUsage(priorUsage, quotaUsage ?? {}) : quotaUsage;
            priorCostUsd = +(priorCostUsd + quotaCost).toFixed(9);
            res = { ok: false, status: 0, errorCode: "provider_closed", error: `backup refused: ${freshOpen.reason ?? "provider closed"}`, admissionRefused: true, backupRefused: true, priorUsage };
            break;
          }
        }
        const quotaUsage = res?.usage ?? null;
        const quotaCost = quotaUsage
          ? costFromIterations(pcfg, actualModel, quotaUsage, null, tierOpts)
          : 0;
        priorUsage = priorUsage ? addUsage(priorUsage, quotaUsage ?? {}) : quotaUsage;
        priorCostUsd = +(priorCostUsd + quotaCost).toFixed(9);
        activeKeySlot = next.candidate;
        activeKey = next.resolved;
        try {
          res = await callFn(provider, pcfg, activeKey.value, payloadFor(actualModel));
        } catch (e) {
          res = { ok: false, status: 0, errorCode: "call_error", error: String(e?.message ?? e) };
        }
      }

      const firstQuotaRefusal = Boolean(!res?.ok && !res?.backupRefused && isQuotaRefusal(res?.status ?? 0, res?.error ?? ""));
      if (
        provider === "gemini"
        && requestedModel !== geminiFallbackModel
        && !res?.ok
        && !firstQuotaRefusal
        && isGeminiModelFallbackError(res)
      ) {
        const primaryUsage = res?.usage ?? null;
        const primaryCostUsd = primaryUsage
          ? costFromIterations(pcfg, actualModel, primaryUsage, null, tierOpts)
          : 0;
        const fallbackNow = getNow();
        const fallbackEntries = primaryCostUsd > 0
          ? [...readLedgerFn(), { at: fallbackNow.toISOString(), provider, costUsd: primaryCostUsd }]
          : readLedgerFn();
        const fallbackOpen = providerOpen(provider, {
          closures: readClosuresFn(),
          entries: fallbackEntries,
          providers: cfg.providers ?? {},
          now: fallbackNow,
        });
        if (!fallbackOpen.open) {
          fallbackRefused = true;
          res = {
            ok: false,
            status: res?.status ?? 0,
            errorCode: "provider_closed",
            error: `fallback refused: ${fallbackOpen.reason ?? "provider closed"}`,
            usage: res?.usage,
            meta: res?.meta,
          };
        } else {
          let fallbackKey = null;
          try {
            fallbackKey = activeKeySlot
              ? resolveKeyFn(cfg, provider, { field: activeKeySlot })
              : resolveFirstProviderKey(cfg, provider, { entries: fallbackEntries, now: fallbackNow, resolve: resolveKeyFn });
            if (!fallbackKey?.value) throw new Error(`empty key for ${provider}`);
          } catch (e) {
            const msg = String(e?.message ?? e).split("\n")[0];
            fallbackRefused = true;
            res = {
              ok: false,
              status: res?.status ?? 0,
              errorCode: "key_unavailable",
              error: `fallback key unavailable: ${msg}`,
              usage: res?.usage,
              meta: res?.meta,
            };
          }
          if (fallbackKey) {
            activeKey = fallbackKey;
            activeKeySlot = fallbackKey.field ?? activeKeySlot;
            priorUsage = primaryUsage;
            priorCostUsd = primaryCostUsd;
            fallbackUsed = true;
            fallbackFrom = requestedModel;
            fallbackReason = `status=${res?.status ?? 0}: ${String(res?.error ?? "model unavailable").slice(0, 200)}`;
            actualModel = geminiFallbackModel;
            try {
              res = await callFn(provider, pcfg, activeKey.value, payloadFor(actualModel));
            } catch (e) {
              res = { ok: false, status: 0, errorCode: "call_error", error: String(e?.message ?? e) };
            }
          }
        }
      }

      const latencyS = +((performance.now() - t0) / 1000).toFixed(3);
      const attemptUsage = res?.usage ?? {};
      const usage = priorUsage ? addUsage(priorUsage, attemptUsage) : attemptUsage;
      const attemptCostUsd = res?.usage
        ? costFromIterations(pcfg, actualModel, res.usage, null, tierOpts)
        : 0;
      const costUsd = +(priorCostUsd + attemptCostUsd).toFixed(9);
      const quotaRefusal = !fallbackRefused && !res?.backupRefused && Boolean(!res?.ok && isQuotaRefusal(res?.status ?? 0, res?.error ?? ""));
      if (quotaRefusal && subFallback) {
        return runSubFallbackAttempt({
          reason: `quota_refusal: ${String(res?.error ?? "quota").slice(0, 160)}`,
          priorCostUsd: costUsd,
          priorUsage: usage,
          closeApiReason: "quota",
          apiWasUnavailable: false,
        });
      }
      if (quotaRefusal) {
        // Fail CLOSED before writing a closure: unreadable admission settles
        // without closing.
        const terminalAdmission = tryReadAdmission(readClosuresFn, readLedgerFn);
        if (terminalAdmission.ok) {
          const freshClosures2 = terminalAdmission.closures;
          const freshEntries2 = terminalAdmission.entries;
          const freshOpen2 = providerOpen(provider, { closures: freshClosures2, entries: freshEntries2, providers: cfg.providers ?? {}, now: getNow() });
          if (freshOpen2.open) closeProviderFn(provider, "quota", nextRenewalFn(cfg, provider));
        }
      }

      const classified = classifyDistillResponse(res, effectiveMaxTokens, quotaRefusal);
      const text = typeof res?.text === "string" ? res.text : "";

      appendLedgerFn({
        id: `${runId}-${promptId}-${provider}`,
        at: promptNow.toISOString(),
        lane: "distill",
        runId,
        promptId,
        provider,
        model: actualModel,
        requestedModel,
        fallbackUsed,
        ...(fallbackFrom ? { fallbackFrom } : {}),
        ...(fallbackReason ? { fallbackReason } : {}),
        ...(provider === "openai" && fastTier ? { serviceTier: "fast" } : {}),
        ...(provider === "anthropic" && fastTier ? { speed: "fast" } : {}),
        usage,
        costUsd,
        keySource: activeKey.source,
        ...(activeKeySlot ? { keySlot: activeKeySlot } : {}),
        ok: classified.ok,
        errorCode: classified.errorCode,
        error: classified.error,
        refusal: quotaRefusal,
      });

      let verified = false;
      let verifyReason = classified.errorCode ?? classified.error ?? "api_failed";
      let reward = null;
      let verifyMeta = {};

      if (classified.ok) {
        const ver = await verifyFn(verifier, {
          id: promptId,
          prompt: userPrompt,
          item,
          provider,
          model: actualModel,
          text,
        });
        verified = Boolean(ver?.pass);
        verifyReason = ver?.reason ?? (verified ? "pass" : "failed");
        reward = typeof ver?.reward === "number" && Number.isFinite(ver.reward) ? ver.reward : null;
        verifyMeta = isPlainObject(ver?.meta) ? ver.meta : {};
      }

      return {
        provider,
        model: actualModel,
        requested_model: requestedModel,
        fallback_used: fallbackUsed,
        fallback_from: fallbackFrom,
        fallback_reason: fallbackReason,
        api_ok: classified.ok,
        skipped: false,
        text,
        latency_s: latencyS,
        usage,
        cost_usd: costUsd,
        stop_reason: classified.stopReason,
        error: classified.error,
        error_code: classified.errorCode,
        quota_refusal: quotaRefusal,
        verified,
        verify_reason: verifyReason,
        reward,
        verify_meta: verifyMeta,
      };
    }));

    if (candidates.length === 0 || candidates.every((c) => c.skipped)) {
      allProvidersUnavailable = true;
      return;
    }

    const promptCost = candidates.reduce((s, c) => s + (c.cost_usd ?? 0), 0);
    const record = {
      id: promptId,
      verify_kind: String(item.verify_kind ?? "default"),
      system,
      prompt: userPrompt,
      run_id: runId,
      lane: "distill",
      dry_run: false,
      completed_at: getNow().toISOString(),
      candidates,
    };
    appendCheckpointRecord(checkpointPath, record);
    checkpointById.set(promptId, record);
    newlyCompleted += 1;
    runSpentUsd = +(runSpentUsd + promptCost).toFixed(9);
  }

  let nextIdx = 0;
  const workerCount = Math.min(effectiveConcurrency, pendingPrompts.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      if (budgetStopped || allProvidersUnavailable) break;
      if (runSpentUsd >= effectiveMaxUsd) {
        budgetStopped = true;
        break;
      }
      if (nextIdx >= pendingPrompts.length) break;
      const item = pendingPrompts[nextIdx++];
      await processPrompt(item);
    }
  });
  await Promise.all(workers);

  const orderedCheckpoint = new Map();
  for (const item of prompts) {
    if (checkpointById.has(item.id)) orderedCheckpoint.set(item.id, checkpointById.get(item.id));
  }
  for (const [k, v] of checkpointById.entries()) {
    if (!orderedCheckpoint.has(k)) orderedCheckpoint.set(k, v);
  }

  const outputs = buildOutputsFromCheckpoint(orderedCheckpoint, {
    outDir: resolvedOutDir,
    runId,
    dryRun: false,
    maxUsd: effectiveMaxUsd,
    runSpentUsd,
    budgetStopped,
    allProvidersUnavailable,
    promptsTotal: prompts.length,
    now: getNow(),
  });

  return {
    ok: !allProvidersUnavailable && (prompts.length === 0 || outputs.leaderboard.prompts_accepted > 0 || budgetStopped),
    dry_run: false,
    run_id: runId,
    out_dir: resolvedOutDir,
    checkpoint_path: checkpointPath,
    sft_path: outputs.paths.sft_path,
    dpo_path: outputs.paths.dpo_path,
    leaderboard_path: outputs.paths.leaderboard_path,
    all_providers_unavailable: allProvidersUnavailable,
    newly_completed: newlyCompleted,
    skipped_resumed: skippedResumed,
    planned,
    skipped_providers: skippedProviders,
    leaderboard: outputs.leaderboard,
  };
}
