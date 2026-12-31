// 3-provider state-machine & invariant roundtable (`oracle roundtable`).
// Always reads fresh `origin/<base>` objects (never stale local working trees),
// queries live open GitHub PRs/issues to avoid duplicate suggestions, dispatches
// open providers concurrently in isolated worker children, prices each provider
// call with its exact tier/speed multiplier, and synthesizes consensus findings.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.mjs";
import { newId } from "../queue.mjs";
import { providerOpen } from "../router.mjs";
import { appendLedger as defaultAppendLedger, closeProvider, isQuotaRefusal, readClosures, readLedger } from "../ledger.mjs";
import { resolveKey } from "../keys.mjs";
import { writeBrief } from "../brief.mjs";
import { keySlotsForProvider, nextRenewal, resolveFirstProviderKey, tryReadAdmission, tryResolveBackupKey } from "../run.mjs";

import {
  DEFAULT_GEMINI_THINKING_LEVEL, DEFAULT_ROUNDTABLE_MAX_RETRIES, MAX_ROUNDTABLE_RETRIES,
  ROUNDTABLE_PROVIDERS, callWorkerChild, collectFreshRemoteFiles, mainCheckoutFor,
  resolveRoundtableMaxRetries, resolveRoundtableSeats, resolveRoundtableTimeoutMs,
  resolveTargetRepo, roundtableCost, roundtableProfile, screen, seatSummary,
  summarizeRoundtableReviewers,
} from "./core.mjs";
import { executeSubFallback, formatSubFallbackFailed, formatSubFallbackUnavailable, subFallbackDiagnosticCode, subFallbackSpec } from "./sub-fallback.mjs";
export {
  CANONICAL_ROUNDTABLE_SEATS, DEFAULT_GEMINI_THINKING_LEVEL, DEFAULT_ROUNDTABLE_MAX_RETRIES,
  MAX_ROUNDTABLE_RETRIES, ROUNDTABLE_PROVIDERS, WORKER_SETTLEMENT_GRACE_MS,
  collectFreshRemoteFiles, normalizeRepoRelativePath, parseSeatModelOverrides,
  resolveRoundtableMaxRetries, resolveRoundtableSeats, resolveRoundtableTimeoutMs,
  summarizeRoundtableReviewers,
} from "./core.mjs";
export const DEFAULT_ROUNDTABLE_MAX_TOKENS = 65_536;
export const MAX_ROUNDTABLE_MAX_TOKENS = 128_000;
const CONTENT_REFUSAL_REASONS = ["refusal", "SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "RECITATION"];
const RETRYABLE_SUB_ERROR_CODES = new Set([
  "exit_nonzero",
  "sub_fallback_error",
  "empty_output",
  "sub_fallback_invalid_envelope",
  "worker_terminated",
]);

export const ROUNDTABLE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "states", "invariants", "findings", "skipped"],
  properties: {
    verdict: { type: "string", description: "One-sentence state-machine summary." },
    states: { type: "array", items: { type: "string" } },
    invariants: { type: "array", items: { type: "string" } },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "location", "title", "interleaving", "suggested_guard"],
        properties: {
          severity: { type: "string", enum: ["high", "medium", "low"] },
          location: { type: "string", description: "relpath:line" },
          title: { type: "string" },
          interleaving: { type: "string", description: "Exact sequence of awaits/calls in the supplied code that breaks an invariant." },
          suggested_guard: { type: "string", description: "Smallest TLA+ invariant or fast-check property to lock the fix." },
        },
      },
    },
    skipped: { type: "string" },
  },
};

export function roundtableRefusal(ticket) {
  return ticket?.lane === "roundtable"
    ? "roundtable lane runs directly; use: oracle roundtable --repo <path|owner/name> --file <relpath>..."
    : null;
}

export function fetchOpenGithubWork({ ghRepo, execFn = execFileSync } = {}) {
  if (!ghRepo) return { openPrs: [], openIssues: [], skipped: "no GitHub slug resolved" };
  try {
    const prsRaw = execFn("gh", ["pr", "list", "--repo", ghRepo, "--state", "open", "--limit", "30", "--json", "number,title,headRefName"], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
    const issuesRaw = execFn("gh", ["issue", "list", "--repo", ghRepo, "--state", "open", "--limit", "30", "--json", "number,title"], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
    return {
      openPrs: JSON.parse(String(prsRaw || "[]")),
      openIssues: JSON.parse(String(issuesRaw || "[]")),
      skipped: null,
    };
  } catch (e) {
    return { openPrs: [], openIssues: [], skipped: String(e.message).split("\n")[0].slice(0, 140) };
  }
}

export function estimateTokens(text = "") {
  return Math.ceil(String(text ?? "").length / 4);
}

function formatApproxTokens(tokens) {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

export function analyzeRoundtableInputBudget(fileContents = [], { warnTokens = 40_000 } = {}) {
  const rows = (fileContents ?? []).map((f) => {
    const content = String(f?.content ?? "");
    const chars = content.length;
    const estimatedTokens = estimateTokens(content);
    return {
      file: f?.file ?? "unknown",
      bytes: Number(f?.bytes ?? Buffer.byteLength(content, "utf8")),
      chars,
      estimatedTokens,
      sharePct: 0,
      truncated: Boolean(f?.truncated),
    };
  });
  const estimatedTotalTokens = rows.reduce((sum, r) => sum + r.estimatedTokens, 0);
  const files = rows
    .map((r) => ({
      ...r,
      sharePct: estimatedTotalTokens > 0 ? Math.round((r.estimatedTokens / estimatedTotalTokens) * 100) : 0,
    }))
    .sort((a, b) => (b.estimatedTokens - a.estimatedTokens) || a.file.localeCompare(b.file));
  const exceedsWarning = Number.isFinite(warnTokens) && warnTokens > 0 && estimatedTotalTokens > warnTokens;
  const breakdown = files.map((f) => `${f.file}: ~${formatApproxTokens(f.estimatedTokens)} tok (${f.sharePct}%)`).join(", ");
  const warning = exceedsWarning
    ? `WARNING: roundtable input is ~${estimatedTotalTokens.toLocaleString("en-US")} est. tokens (>${Number(warnTokens).toLocaleString("en-US")} threshold; ${breakdown}). Consider splitting large emitter/generated files from state-machine files before spending.`
    : null;
  return {
    estimatedTotalTokens,
    warnThresholdTokens: warnTokens,
    exceedsWarning,
    files,
    warning,
  };
}

export function classifyRoundtableFailure(res, maxTokens = null) {
  const meta = res?.meta ?? {};
  const rawUsage = meta.rawUsage ?? {};
  const usage = res?.usage ?? {};
  const text = typeof res?.text === "string" ? res.text.trim() : "";
  const stopReason = meta.stopReason ?? meta.finishReason ?? null;
  const outputTokens = Number(usage.output ?? rawUsage.output_tokens ?? 0);
  const thinkingTokens = Number(
    rawUsage.output_tokens_details?.thinking_tokens
    ?? rawUsage.output_tokens_details?.reasoning_tokens
    ?? (meta.thoughtsTokens > 0 ? meta.thoughtsTokens : null)
    ?? rawUsage.thoughtsTokenCount
    ?? meta.thoughtsTokens
    ?? 0,
  );
  const thinkingNote = thinkingTokens > 0 ? `, ${thinkingTokens} thinking` : "";
  const hitMaxReason = stopReason === "max_tokens" || stopReason === "MAX_TOKENS" || stopReason === "max_output_tokens";
  const hitCapWithEmpty = Number.isInteger(maxTokens) && maxTokens > 0 && outputTokens >= maxTokens && !text;
  if (hitMaxReason || hitCapWithEmpty) {
    const emptyExhausted = !text && (outputTokens > 0 || hitCapWithEmpty);
    const errorCode = emptyExhausted
      ? "thinking_budget_exhausted"
      : (res?.errorCode || "max_tokens_truncated");
    const detail = res?.jsonError && res.jsonError.startsWith(errorCode)
      ? res.jsonError
      : `${errorCode}: stopped at ${stopReason ?? "output limit"} (${outputTokens} output${thinkingNote})${!text ? " with empty JSON output" : " before completing JSON"}`;
    return { errorCode, error: detail };
  }
  if (res?.errorCode) {
    const rawErr = res?.jsonError ?? res?.error ?? "";
    const detail = rawErr.startsWith(res.errorCode)
      ? rawErr
      : `${res.errorCode}: stopped at ${stopReason ?? "output limit"} (${outputTokens} output${thinkingNote})${!text ? " with empty JSON output" : " before completing JSON"}`;
    return { errorCode: res.errorCode, error: detail };
  }
  if (res?.ok) {
    return { errorCode: null, error: res?.jsonError ?? "invalid JSON output" };
  }
  const errMsg = String(res?.error ?? "failed");
  const status = res?.status ?? 0;
  if ((status === 0 || status === 408 || status === 504) && /\btimed out\b|\btimeout\b|aborted due to timeout/i.test(errMsg)) {
    return { errorCode: "timeout", error: errMsg };
  }
  return { errorCode: null, error: errMsg };
}

export function buildRoundtablePrompt({ ghRepo, base, baseSha, fileContents, openPrs = [], openIssues = [], question = null, maxFindings = 12, maxTokens = DEFAULT_ROUNDTABLE_MAX_TOKENS } = {}) {
  const system = [
    "You perform an explicit state-machine and invariant audit on the exact files supplied from origin/" + base + ".",
    "First extract the explicit and implicit state variables, persisted fields, async awaits/callbacks, and legal transitions.",
    "Then enumerate concurrency interleavings, stale-snapshot races, non-atomic read-modify-write windows, or eviction/cap bugs proven ONLY by lines present in these files.",
    "Do NOT speculate about unshown callers. Skip bugs already covered by the listed open PRs or issues.",
    `Return structured JSON matching the schema with at most ${maxFindings} concrete findings, each with <file>:<line> location, exact interleaving, and smallest TLA+ invariant or fast-check property.`,
  ].join(" ");

  const openBlock = [
    `Open PRs (${openPrs.length}):`,
    ...(openPrs.length ? openPrs.map((p) => `- #${p.number}: ${p.title} (${p.headRefName ?? ""})`) : ["- none"]),
    `Open Issues (${openIssues.length}):`,
    ...(openIssues.length ? openIssues.map((i) => `- #${i.number}: ${i.title}`) : ["- none"]),
  ].join("\n");

  const codeBlock = (fileContents ?? []).map((f) => `### ${f.file}\n\`\`\`\n${f.content}\n\`\`\``).join("\n\n");
  const user = [
    `Target: ${ghRepo ?? "(local)"} @ origin/${base} (${baseSha})`,
    question ? `Focus question: ${question}` : null,
    openBlock,
    codeBlock,
  ].filter(Boolean).join("\n\n");

  return { system, user, schema: ROUNDTABLE_SCHEMA, maxTokens };
}

const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };

export const ADJUDICATION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["consensus_groups", "notes"],
  properties: {
    consensus_groups: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["finding_ids", "severity", "location", "title", "interleaving", "suggested_guard", "rationale"],
        properties: {
          finding_ids: { type: "array", items: { type: "string" } },
          severity: { type: "string", enum: ["high", "medium", "low"] },
          location: { type: "string" },
          title: { type: "string" },
          interleaving: { type: "string" },
          suggested_guard: { type: "string" },
          rationale: { type: "string" },
        },
      },
    },
    notes: { type: "string" },
  },
};

export function collectRoundtableFindings(results = []) {
  const rawFindings = [];
  for (const r of results) {
    if (!r?.ok || !r.parsed) continue;
    for (const f of r.parsed.findings ?? []) {
      rawFindings.push({
        id: `F${rawFindings.length + 1}`,
        provider: r.provider,
        model: r.model,
        severity: f.severity ?? "medium",
        location: f.location,
        title: f.title,
        interleaving: f.interleaving,
        suggested_guard: f.suggested_guard,
      });
    }
  }
  return rawFindings;
}

export function buildAdjudicationPrompt({ ghRepo, base, baseSha, rawFindings = [], maxTokens = 16_384 } = {}) {
  const system = [
    "You adjudicate independent state-machine and invariant audit findings returned by multiple frontier models.",
    "Group finding IDs into a consensus group ONLY when two or more DIFFERENT providers describe the exact same underlying bug, root cause, and failure interleaving.",
    "Never group findings merely because they are in the same file, near the same line number, or share keywords.",
    "Never place two findings from the same provider into the same group, and never place a finding ID in more than one group.",
    "Leave every distinct or questionable finding ungrouped so nothing is hidden or falsely marked as consensus.",
    "Return JSON matching ADJUDICATION_SCHEMA.",
  ].join(" ");

  const list = rawFindings.map((f) => [
    `- ${f.id} [provider=${f.provider}, model=${f.model}, severity=${f.severity}] ${f.location} — ${f.title}`,
    `  Interleaving: ${f.interleaving}`,
    `  Guard: ${f.suggested_guard}`,
  ].join("\n")).join("\n");

  const user = [
    `Target: ${ghRepo ?? "(local)"} @ origin/${base} (${baseSha})`,
    `Candidate findings (${rawFindings.length}):`,
    list || "- none",
  ].join("\n\n");

  return { system, user, schema: ADJUDICATION_SCHEMA, maxTokens };
}

export function collectRoundtableSubFallbackSeats(rows = []) {
  const byProvider = new Map();
  for (const r of rows) {
    if (r?.payer !== "subscription") continue;
    const prev = byProvider.get(r.provider) ?? {
      provider: r.provider,
      model: r.model,
      payer: "subscription",
      transport: r.transport,
      ...(r.subAuth ? { subAuth: r.subAuth } : {}),
      ...(r.fallbackReason ? { reason: r.fallbackReason } : {}),
      attempts: 0,
    };
    prev.attempts += 1;
    if (!prev.subAuth && r.subAuth) prev.subAuth = r.subAuth;
    byProvider.set(r.provider, prev);
  }
  return [...byProvider.values()];
}

export function synthesizeRoundtable({ runId, ghRepo, base, baseSha, files = [], inputBudget = null, results = [], skippedProviders = [], openGithub = {}, adjudication = null, seats = null, subFallbackSeats = null, requestedProviders = null } = {}) {
  const rawFindings = collectRoundtableFindings(results);
  const byId = new Map(rawFindings.map((f) => [f.id, f]));
  const claimedIds = new Set();
  const consensus = [];

  for (const grp of adjudication?.parsed?.consensus_groups ?? []) {
    const entries = [];
    const providers = [];
    const seenGroupProviders = new Set();
    for (const fid of grp?.finding_ids ?? []) {
      const f = byId.get(String(fid));
      if (!f || claimedIds.has(f.id) || seenGroupProviders.has(f.provider)) continue;
      seenGroupProviders.add(f.provider);
      providers.push(f.provider);
      entries.push(f);
    }
    if (providers.length < 2) continue;
    for (const e of entries) claimedIds.add(e.id);
    let worstSeverity = grp.severity ?? "medium";
    for (const e of entries) {
      if ((SEVERITY_RANK[e.severity] ?? 9) < (SEVERITY_RANK[worstSeverity] ?? 9)) worstSeverity = e.severity;
    }
    consensus.push({
      severity: worstSeverity,
      location: grp.location || entries[0].location,
      title: grp.title || entries[0].title,
      interleaving: grp.interleaving || entries[0].interleaving,
      suggested_guard: grp.suggested_guard || entries[0].suggested_guard,
      rationale: grp.rationale || "",
      providers,
      entries,
    });
  }

  const single = rawFindings
    .filter((f) => !claimedIds.has(f.id))
    .map((f) => ({
      severity: f.severity,
      location: f.location,
      title: f.title,
      interleaving: f.interleaving,
      suggested_guard: f.suggested_guard,
      providers: [f.provider],
      entries: [f],
    }));

  const bySeverity = (a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
  consensus.sort((a, b) => (b.providers.length - a.providers.length) || bySeverity(a, b));
  single.sort(bySeverity);
  const clusters = [...consensus, ...single];

  const succeeded = results.filter((r) => r.ok);
  const auditCost = results.reduce((a, r) => a + (r.costUsd ?? 0) + (r.apiCostUsd ?? 0), 0);
  const adjCost = (adjudication?.costUsd ?? 0) + (adjudication?.apiCostUsd ?? 0);
  const totalCost = auditCost + adjCost;
  const resolvedSubSeats = subFallbackSeats ?? collectRoundtableSubFallbackSeats([
    ...results,
    ...(adjudication && !adjudication.skipped ? [adjudication] : []),
  ]);
  const reviewers = summarizeRoundtableReviewers({
    requested: requestedProviders ?? (seats?.length ? seats.length : null),
    results,
    skippedProviders,
  });

  const verdict = reviewers.completed === 0
    ? `DEGRADED (0/${reviewers.requested} reviewers completed, ${reviewers.failed} failed): roundtable ${runId}: 0 providers completed`
    : reviewers.status === "degraded"
      ? `DEGRADED (${reviewers.completed}/${reviewers.requested} reviewers completed, ${reviewers.failed} failed; below ${reviewers.quorum}-reviewer quorum — not a converged multi-lab review): ${consensus.length} consensus finding(s), ${single.length} single-model finding(s) on ${baseSha.slice(0, 7)}`
      : `${consensus.length} consensus finding(s), ${single.length} single-model finding(s) across ${reviewers.completed}/${reviewers.requested} reviewer(s) (${reviewers.failed} failed) on ${baseSha.slice(0, 7)}`;

  const L = [];
  L.push(`VERDICT: ${verdict}`, "");
  L.push("FINDINGS:");
  if (!clusters.length) {
    L.push("- [low] none:0 — No invariant violations found by completed models.");
  } else {
    for (const c of clusters) {
      const tag = c.providers.length >= 2 ? `CONSENSUS (${c.providers.join("+")})` : c.providers[0];
      L.push(`- [${c.severity}] ${c.location} — [${tag}] ${c.title}: ${c.interleaving} Guard: ${c.suggested_guard}`);
      if (c.providers.length >= 2) {
        if (c.rationale) L.push(`  - Equivalence rationale: ${c.rationale}`);
        for (const e of c.entries) {
          L.push(`  - [${e.provider}] \`${e.location}\` **${e.title}**: ${e.interleaving} (Guard: ${e.suggested_guard})`);
        }
      }
    }
  }
  const skippedNotes = [
    ...skippedProviders.map((s) => `${s.provider} (${s.reason})`),
    ...results.filter((r) => !r.ok && r.errorCode === "timeout").map((r) => `${r.provider} (timeout)`),
    ...results.filter((r) => !r.ok && r.payer === "subscription" && r.errorCode !== "timeout").map((r) => `${r.provider} (${r.errorCode ?? "sub-fallback failed"})`),
    ...(openGithub.skipped ? [`github-open-work (${openGithub.skipped})`] : []),
    ...(adjudication?.skipped && adjudication.skipped.startsWith("no provider open") ? [`adjudication (${adjudication.skipped})`] : []),
    ...(adjudication && !adjudication.skipped && !adjudication.ok ? [`adjudication (${adjudication.error ?? "failed"})`] : []),
  ];
  L.push("", `SKIPPED: ${skippedNotes.length ? skippedNotes.join("; ") : "nothing"}`, "");
  L.push("## Source", `- target: ${ghRepo ?? "(local)"} @ origin/${base} (\`${baseSha}\`)`, `- files: ${files.join(", ")}`);
  L.push(`- reviewers: requested=${reviewers.requested}, completed=${reviewers.completed}, failed=${reviewers.failed}, quorum=${reviewers.quorum}, status=${reviewers.status}`);
  if (seats?.length) L.push(`- ${seatSummary(seats).text}`);
  if (resolvedSubSeats.length) {
    L.push(`- subscription fallback ($0 API): ${resolvedSubSeats.map((s) => `${s.provider}=${s.model} via ${s.transport}${s.subAuth ? ` (${s.subAuth})` : ""}`).join(", ")}`);
  }
  if (inputBudget) {
    const breakdown = (inputBudget.files ?? [])
      .map((f) => `${f.file} ~${formatApproxTokens(f.estimatedTokens)} (${f.sharePct}%)`)
      .join(", ");
    L.push(`- estimated input: ~${inputBudget.estimatedTotalTokens} tokens${breakdown ? ` (${breakdown})` : ""}`);
    if (inputBudget.warning) L.push(`- budget warning: ${inputBudget.warning}`);
  }
  L.push("");
  L.push("## Providers", "", "| Provider | Model | Status | Cost USD | Findings | Verdict |", "|---|---|---|---|---:|---|");
  for (const r of results) {
    const fCount = r.parsed?.findings?.length ?? 0;
    const isSub = r.payer === "subscription";
    const status = isSub
      ? (r.ok ? `ok (${r.transport})` : `${r.errorCode ?? "error"} (${r.transport})`)
      : (r.ok ? "ok" : r.quotaRefusal ? "quota-refusal" : (r.errorCode ?? "error"));
    const rowCost = (r.costUsd ?? 0) + (r.apiCostUsd ?? 0);
    L.push(`| ${r.provider} | ${r.model} | ${status} | $${rowCost.toFixed(4)} | ${fCount} | ${String(r.parsed?.verdict ?? r.error ?? "").slice(0, 120)} |`);
  }
  if (adjudication && !adjudication.skipped) {
    const adjIsSub = adjudication.payer === "subscription";
    const adjStatus = adjIsSub
      ? (adjudication.ok ? `ok (${adjudication.transport})` : `${adjudication.errorCode ?? "error"} (${adjudication.transport})`)
      : (adjudication.ok ? "ok" : adjudication.quotaRefusal ? "quota-refusal" : (adjudication.errorCode ?? "error"));
    const adjRowCost = (adjudication.costUsd ?? 0) + (adjudication.apiCostUsd ?? 0);
    const adjSummary = adjudication.ok
      ? `${consensus.length} consensus group(s) from ${rawFindings.length} finding(s)`
      : String(adjudication.error ?? "adjudication failed").slice(0, 120);
    L.push(`| ${adjudication.provider} (adjudicator) | ${adjudication.model} | ${adjStatus} | $${adjRowCost.toFixed(4)} | ${consensus.length} | ${adjSummary} |`);
  }
  for (const s of skippedProviders) {
    L.push(`| ${s.provider} | ${s.model ?? "-"} | skipped | $0.0000 | 0 | ${s.reason} |`);
  }
  L.push("", `Total cost: $${totalCost.toFixed(4)}`, "");

  if (consensus.length) {
    L.push("## Consensus Findings (2+ models)", "");
    for (const c of consensus) {
      L.push(`### [${c.severity}] ${c.location} — ${c.title} (${c.providers.join(" + ")})`, "", `- Interleaving: ${c.interleaving}`, `- Suggested guard: ${c.suggested_guard}`);
      if (c.rationale) L.push(`- Equivalence rationale: ${c.rationale}`);
      for (const e of c.entries) {
        L.push(`- **${e.provider}** (\`${e.location}\`, **${e.title}**): ${e.interleaving} (_Guard:_ ${e.suggested_guard})`);
      }
      L.push("");
    }
  }
  if (single.length) {
    L.push("## Single-Model Findings", "");
    for (const c of single) {
      L.push(`- [${c.severity}] (${c.providers[0]}) \`${c.location}\` **${c.title}** — ${c.interleaving} (_Guard:_ ${c.suggested_guard})`);
    }
    L.push("");
  }
  for (const r of succeeded) {
    L.push(`## ${r.provider} (${r.model}) states & invariants`, "");
    L.push(`States: ${(r.parsed?.states ?? []).join("; ") || "(none)"}`);
    L.push(`Invariants: ${(r.parsed?.invariants ?? []).join("; ") || "(none)"}`, "");
  }

  return {
    verdict,
    status: reviewers.status,
    degraded: reviewers.degraded,
    reviewers,
    clusters,
    consensus,
    single,
    totalCostUsd: +totalCost.toFixed(6),
    text: L.join("\n"),
  };
}

export function resolveRoundtableMaxTokens({ rcfg = {}, provider = null, profile = null, maxTokens = null } = {}) {
  const pick = (v) => (Number.isSafeInteger(v) && v > 0 ? Math.min(v, MAX_ROUNDTABLE_MAX_TOKENS) : null);
  return (
    pick(maxTokens)
    ?? pick(profile?.maxTokens)
    ?? pick(provider ? rcfg?.providerMaxTokens?.[provider] : null)
    ?? pick(rcfg?.maxTokens)
    ?? DEFAULT_ROUNDTABLE_MAX_TOKENS
  );
}

async function runSubFallbackAttempt({
  cfg, deps, provider, profile, payload, phase, attemptId, subSpec = null, validateParsed = null,
}) {
  let resolvedSpec = subSpec;
  if (!resolvedSpec) {
    try {
      resolvedSpec = subFallbackSpec(provider, profile.model, cfg);
    } catch {
      return {
        ok: false,
        payer: "subscription",
        transport: null,
        subAuth: null,
        unavailable: true,
        contentRefusal: false,
        errorCode: "sub_fallback_unavailable",
        error: formatSubFallbackUnavailable(provider, null, { screenFn: screen }),
        usage: { input: 0, cachedInput: 0, output: 0 },
        costUsd: 0,
        parsed: null,
        raw: { ok: false, unavailable: true, errorCode: "sub_fallback_unavailable" },
      };
    }
  }
  const { res, refused, subAuth } = await executeSubFallback({
    provider,
    model: profile.model,
    phase,
    payload,
    spec: resolvedSpec,
    cfg,
    timeoutMs: payload.timeoutMs,
    attemptId,
    deps,
  });
  const usage = {
    input: Number(res?.usage?.input ?? 0) || 0,
    cachedInput: Number(res?.usage?.cachedInput ?? 0) || 0,
    output: Number(res?.usage?.output ?? 0) || 0,
  };
  let parsed = res?.json ?? null;
  if (!parsed && res?.ok && res?.text) {
    try { parsed = JSON.parse(res.text); } catch { parsed = null; }
  }
  const validShape = Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed) && (!validateParsed || validateParsed(parsed)));
  const unavailable = Boolean(res?.unavailable);
  const ok = Boolean(res?.ok && !refused && !res?.timeout && !unavailable && validShape);
  let errorCode = null;
  let error = null;
  if (!ok) {
    if (unavailable) {
      errorCode = subFallbackDiagnosticCode(res?.errorCode, screen) ?? "sub_auth_not_subscription";
      error = formatSubFallbackUnavailable(provider, resolvedSpec, { screenFn: screen });
    } else if (refused) {
      errorCode = "refusal";
      error = `${provider} subscription fallback refused (${subFallbackDiagnosticCode(res?.meta?.stopReason, screen) ?? "refusal"})`;
    } else if (res?.ok && !validShape) {
      const f = classifyRoundtableFailure(res, payload.maxTokens);
      errorCode = f.errorCode;
      error = f.errorCode === null && res?.json && phase === "adjudicate"
        ? "invalid adjudication JSON output"
        : f.error;
    } else {
      errorCode = subFallbackDiagnosticCode(res?.errorCode, screen) ?? (res?.timeout ? "timeout" : "sub_fallback_error");
      const stopReason = subFallbackDiagnosticCode(res?.meta?.stopReason, screen);
      error = formatSubFallbackFailed(
        provider,
        phase,
        { errorCode, stopReason, transport: resolvedSpec.transport },
        { screenFn: screen },
      );
    }
  }
  return {
    ok,
    payer: "subscription",
    transport: resolvedSpec.transport,
    subAuth,
    unavailable,
    contentRefusal: refused,
    errorCode,
    error,
    usage,
    costUsd: 0,
    parsed: ok ? parsed : null,
    raw: res ?? { ok: false, errorCode, error },
  };
}

async function executeRoundtableSeat({
  cfg,
  deps,
  callFn,
  provider,
  profile,
  key,
  payload,
  phase,
  subFallbackEnabled,
  initialSubFallback = false,
  subSpec = null,
  fallbackReason = null,
  runId,
  attemptAt,
  slotEntries,
  repoRoot,
  ghRepo,
  baseSha,
  seatSource,
  readLedgerFn,
  readClosuresFn,
  appendLedgerFn,
  closeProviderFn,
  resolveKeyFn,
  validateParsed = null,
}) {
  const pcfg = cfg.providers?.[provider] ?? {};
  const maxRetries = resolveRoundtableMaxRetries({ rcfg: cfg.roundtable, provider, profile });
  const retryDelay = deps.retryDelay ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const retryDelayMs = Number.isFinite(payload?.timeoutMs) && payload.timeoutMs < 1000 ? 0 : 250;
  const mergeUsage = (a, b) => (a || b
    ? {
        input: (a?.input ?? 0) + (b?.input ?? 0),
        cachedInput: (a?.cachedInput ?? 0) + (b?.cachedInput ?? 0),
        output: (a?.output ?? 0) + (b?.output ?? 0),
      }
    : { input: 0, cachedInput: 0, output: 0 });
  const ledgerIdBase = phase === "adjudicate" ? `${runId}-adjudicate-${provider}` : `${runId}-${provider}`;
  const seatMeta = {
    lane: "roundtable",
    roundtableId: runId,
    ...(phase === "adjudicate" ? { phase: "adjudicate" } : {}),
    repo: repoRoot,
    ghRepo,
    baseSha,
    provider,
    model: profile.model,
    ...(seatSource === "override" ? { seatSource: "override" } : {}),
  };
  const recordSub = async ({ reason, priorApiCostUsd = 0, priorApiUsage = null, apiQuotaRefusal = false } = {}) => {
    const maxSubAttempts = 1 + maxRetries;
    let subAttempts = 0;
    let subRes;
    let subUsage = null;
    while (subAttempts < maxSubAttempts) {
      subAttempts += 1;
      subRes = await runSubFallbackAttempt({
        cfg,
        deps,
        provider,
        profile,
        payload,
        phase,
        attemptId: subAttempts === 1 ? `${runId}-${phase}-${provider}` : `${runId}-${phase}-${provider}-r${subAttempts}`,
        subSpec,
        validateParsed,
      });
      subUsage = mergeUsage(subUsage, subRes.usage);
      const retryableSub = Boolean(
        !subRes.ok
        && !subRes.unavailable
        && !subRes.contentRefusal
        && subRes.errorCode !== "model_mismatch"
        && subRes.errorCode !== "thinking_budget_exhausted"
        && subRes.errorCode !== "max_tokens_truncated"
        && (
          subRes.errorCode === "timeout"
          || subRes.raw?.timeout
          || RETRYABLE_SUB_ERROR_CODES.has(subRes.errorCode)
        )
      );
      if (!retryableSub || subAttempts >= maxSubAttempts) break;
      await retryDelay(retryDelayMs);
    }
    appendLedgerFn({
      id: ledgerIdBase,
      at: attemptAt.toISOString(),
      ...seatMeta,
      payer: "subscription",
      transport: subRes.transport,
      ...(subRes.subAuth ? { subAuth: subRes.subAuth } : {}),
      ...(reason ? { fallbackReason: reason } : {}),
      attempts: subAttempts,
      ...(subAttempts > 1 ? { retried: true } : {}),
      usage: subUsage,
      costUsd: 0,
      keySource: "sub-fallback",
      keySlot: null,
      ok: subRes.ok,
      refusal: false,
      ...(subRes.contentRefusal ? { contentRefusal: true } : {}),
      ...(!subRes.ok && subRes.errorCode ? { errorCode: subRes.errorCode } : {}),
      ...(!subRes.ok ? { error: subRes.error } : {}),
    });
    return {
      provider,
      model: profile.model,
      payer: "subscription",
      transport: subRes.transport,
      ...(subRes.subAuth ? { subAuth: subRes.subAuth } : {}),
      ...(reason ? { fallbackReason: reason } : {}),
      attempts: subAttempts,
      ...(subAttempts > 1 ? { retried: true } : {}),
      ok: subRes.ok,
      quotaRefusal: false,
      ...(apiQuotaRefusal ? { apiQuotaRefusal: true } : {}),
      ...(priorApiCostUsd > 0 ? { apiCostUsd: priorApiCostUsd } : {}),
      ...(priorApiUsage ? { apiUsage: priorApiUsage } : {}),
      status: subRes.raw?.status ?? null,
      errorCode: subRes.errorCode,
      error: subRes.error,
      usage: subUsage,
      costUsd: 0,
      parsed: subRes.parsed,
      raw: subRes.raw,
    };
  };

  if (initialSubFallback) return recordSub({ reason: fallbackReason });

  let activeKey = key;
  const keySlots = keySlotsForProvider(cfg, provider, { entries: slotEntries, now: attemptAt });
  let currentField = key?.field ?? keySlots[0] ?? pcfg.keyField;
  let priorUsage = null;
  const exhaustedSlots = new Set();
  const addPriorUsage = (quotaUsage) => (priorUsage
    ? {
        input: (priorUsage.input ?? 0) + (quotaUsage?.input ?? 0),
        cachedInput: (priorUsage.cachedInput ?? 0) + (quotaUsage?.cachedInput ?? 0),
        output: (priorUsage.output ?? 0) + (quotaUsage?.output ?? 0),
      }
    : quotaUsage);
  const callApi = async (keyVal) => {
    try { return await callFn(provider, pcfg, keyVal, payload); }
    catch (e) { return { ok: false, status: 0, error: String(e?.message ?? e) }; }
  };

  const maxApiAttempts = 1 + maxRetries;
  let apiAttempts = 0;
  let res;
  const rotateDeps = { resolveKey: resolveKeyFn };
  while (apiAttempts < maxApiAttempts) {
    apiAttempts += 1;
    res = await callApi(activeKey.value);
    while (!res?.ok && isQuotaRefusal(res?.status ?? 0, res?.error ?? "")) {
      exhaustedSlots.add(currentField);
      let next = null;
      for (const candidate of keySlots) {
        if (candidate === currentField || exhaustedSlots.has(candidate)) continue;
        const resolved = tryResolveBackupKey(cfg, provider, candidate, rotateDeps);
        if (resolved) { next = { candidate, resolved }; break; }
      }
      if (!next) break;
      // Refresh provider admission before EVERY backup dispatch (fail CLOSED).
      const admission = tryReadAdmission(readClosuresFn, readLedgerFn);
      if (!admission.ok) {
        priorUsage = addPriorUsage(res?.usage ?? null);
        res = { ok: false, status: 0, statusLabel: "admission_unreadable", error: "admission unreadable", admissionRefused: true, backupRefused: true, priorUsage };
        break;
      }
      const freshOpen = providerOpen(provider, { closures: admission.closures, entries: admission.entries, providers: cfg.providers ?? {}, now: attemptAt });
      if (!freshOpen.open) {
        priorUsage = addPriorUsage(res?.usage ?? null);
        res = { ok: false, status: 0, statusLabel: "provider_closed", error: `provider closed: ${freshOpen.reason}`, admissionRefused: true, backupRefused: true, priorUsage };
        break;
      }
      priorUsage = addPriorUsage(res?.usage ?? null);
      currentField = next.candidate;
      activeKey = next.resolved;
      res = await callApi(activeKey.value);
    }
    const attemptQuotaRefusal = Boolean(!res?.ok && !res?.backupRefused && isQuotaRefusal(res?.status ?? 0, res?.error ?? ""));
    const attemptContentRefusal = Boolean(res?.refusal || CONTENT_REFUSAL_REASONS.includes(res?.meta?.stopReason));
    const attemptFailure = res?.ok ? { errorCode: null, error: null } : classifyRoundtableFailure(res, payload.maxTokens);
    const attemptStatus = res?.status ?? 0;
    const retryableApi = Boolean(
      !res?.ok
      && !attemptQuotaRefusal
      && !attemptContentRefusal
      && !res?.admissionRefused
      && !res?.backupRefused
      && attemptFailure.errorCode !== "thinking_budget_exhausted"
      && attemptFailure.errorCode !== "max_tokens_truncated"
      && (
        attemptFailure.errorCode === "timeout"
        || attemptStatus === 0
        || attemptStatus === 408
        || attemptStatus === 429
        || attemptStatus >= 500
      )
    );
    if (!retryableApi || apiAttempts >= maxApiAttempts) break;
    priorUsage = addPriorUsage(res?.usage ?? null);
    const retryAdmission = tryReadAdmission(readClosuresFn, readLedgerFn);
    if (!retryAdmission.ok) {
      const { usage: _ignoredUsage, ...restRes } = res ?? {};
      res = { ...restRes, statusLabel: "admission_unreadable", error: res?.error || "admission unreadable", admissionRefused: true, priorUsage };
      break;
    }
    const retryOpen = providerOpen(provider, { closures: retryAdmission.closures, entries: retryAdmission.entries, providers: cfg.providers ?? {}, now: attemptAt });
    if (!retryOpen.open) {
      const { usage: _ignoredUsage, ...restRes } = res ?? {};
      res = { ...restRes, statusLabel: "provider_closed", error: res?.error || `provider closed: ${retryOpen.reason}`, admissionRefused: true, priorUsage };
      break;
    }
    await retryDelay(retryDelayMs);
  }

  const attemptUsage = res?.usage ?? {};
  const usage = priorUsage
    ? {
        input: (priorUsage.input ?? 0) + (attemptUsage.input ?? 0),
        cachedInput: (priorUsage.cachedInput ?? 0) + (attemptUsage.cachedInput ?? 0),
        output: (priorUsage.output ?? 0) + (attemptUsage.output ?? 0),
      }
    : attemptUsage;
  const costUsd = roundtableCost(pcfg, profile, usage);
  const quotaRefusal = Boolean(!res?.ok && !res?.backupRefused && isQuotaRefusal(res?.status ?? 0, res?.error ?? ""));
  const providerClosedMidRun = Boolean(!res?.ok && res?.statusLabel === "provider_closed");
  if (quotaRefusal) {
    const terminalAdmission = tryReadAdmission(readClosuresFn, readLedgerFn);
    if (terminalAdmission.ok) {
      const freshOpen2 = providerOpen(provider, { closures: terminalAdmission.closures, entries: terminalAdmission.entries, providers: cfg.providers ?? {}, now: attemptAt });
      if (freshOpen2.open) closeProviderFn(provider, "quota", (deps.nextRenewal ?? nextRenewal)(cfg, provider));
    }
  }
  const tierFields = {
    ...(profile.serviceTier ? { serviceTier: profile.serviceTier } : {}),
    ...(profile.speed ? { speed: profile.speed } : {}),
  };
  if ((quotaRefusal || providerClosedMidRun) && subFallbackEnabled) {
    appendLedgerFn({
      id: `${ledgerIdBase}-api-refusal`,
      at: attemptAt.toISOString(),
      ...seatMeta,
      ...tierFields,
      attempts: apiAttempts,
      ...(apiAttempts > 1 ? { retried: true } : {}),
      usage,
      costUsd,
      keySource: activeKey.source,
      keySlot: currentField,
      refusal: true,
      error: res?.status || "quota",
      ok: false,
    });
    return recordSub({
      reason: quotaRefusal ? "quota_refusal" : "provider_closed",
      priorApiCostUsd: costUsd,
      priorApiUsage: usage,
      apiQuotaRefusal: quotaRefusal,
    });
  }

  let parsed = res?.json ?? null;
  if (!parsed && res?.ok && res?.text) {
    try { parsed = JSON.parse(res.text); } catch { parsed = null; }
  }
  const ok = Boolean(res?.ok && parsed && (!validateParsed || validateParsed(parsed)));
  const failure = ok || quotaRefusal ? { errorCode: null, error: null } : classifyRoundtableFailure(res, payload.maxTokens);
  const errCode = failure.errorCode;
  const errMsg = ok
    ? null
    : phase === "adjudicate"
      ? (res?.ok && errCode === null && res?.json ? "invalid adjudication JSON output" : (failure.error ?? (res?.ok ? "invalid adjudication JSON output" : "adjudication failed")))
      : (!res?.ok ? (res?.status ?? failure.error) : failure.error);
  appendLedgerFn({
    id: ledgerIdBase,
    at: attemptAt.toISOString(),
    ...seatMeta,
    ...tierFields,
    attempts: apiAttempts,
    ...(apiAttempts > 1 ? { retried: true } : {}),
    usage,
    costUsd,
    keySource: activeKey.source,
    keySlot: currentField,
    ...(quotaRefusal ? { refusal: true, terminal: true, error: res.status || "quota" } : {}),
    ok,
    ...(!ok && !quotaRefusal && errCode ? { errorCode: errCode } : {}),
    ...(!ok && !quotaRefusal ? { error: errMsg } : {}),
  });
  return {
    provider,
    model: profile.model,
    payer: "api",
    attempts: apiAttempts,
    ...(apiAttempts > 1 ? { retried: true } : {}),
    ok,
    quotaRefusal,
    status: res?.status ?? null,
    errorCode: errCode,
    error: phase === "adjudicate" ? errMsg : failure.error,
    usage,
    costUsd,
    parsed: ok ? parsed : null,
    raw: res,
  };
}

export async function runRoundtable({
  repo = process.cwd(),
  ghRepo = null,
  base = "main",
  files = [],
  question = null,
  providers = ROUNDTABLE_PROVIDERS,
  seatModels = null,
  timeoutMs = null,
  maxTokens = null,
  includeGithub = true,
  subFallback = true,
  dryRun = false,
  cfg = loadConfig(),
  log = () => {},
  deps = {},
} = {}) {
  const subFallbackEnabled = subFallback !== false;
  if (timeoutMs !== null && timeoutMs !== undefined) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error(`roundtable: timeoutMs must be a positive integer, got ${JSON.stringify(timeoutMs)}`);
    }
  }
  if (maxTokens !== null && maxTokens !== undefined) {
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > MAX_ROUNDTABLE_MAX_TOKENS) {
      throw new Error(`roundtable: maxTokens must be an integer between 1 and ${MAX_ROUNDTABLE_MAX_TOKENS}, got ${JSON.stringify(maxTokens)}`);
    }
  }
  const requested = [...new Set(providers.map((p) => String(p).trim().toLowerCase()).filter(Boolean))];
  if (!requested.length) throw new Error("roundtable: at least one provider is required");
  for (const p of requested) {
    if (!ROUNDTABLE_PROVIDERS.includes(p)) throw new Error(`roundtable: unknown provider ${p}`);
  }
  // Resolve and validate every seat before any fetch, key lookup or spend.
  const seats = resolveRoundtableSeats(cfg, { providers: requested, seatModels });
  const seatModelFor = Object.fromEntries(seats.map((s) => [s.provider, s.model]));
  const seatSourceFor = Object.fromEntries(seats.map((s) => [s.provider, s.source]));
  const seatInfo = seatSummary(seats);
  const rcfg = cfg.roundtable ?? {};
  const home = deps.home ?? homedir();
  const { repoRoot, gh } = resolveTargetRepo({
    repo,
    ghRepo,
    home,
    mainCheckoutFn: deps.mainCheckoutFor ?? mainCheckoutFor,
  });

  const collected = (deps.collectFreshRemoteFiles ?? collectFreshRemoteFiles)({
    repo: repoRoot,
    base,
    files,
    maxFiles: rcfg.maxFiles ?? 12,
    maxFileChars: rcfg.maxFileChars ?? 60_000,
    maxTotalChars: rcfg.maxTotalChars ?? 240_000,
    ...(deps.execFn ? { execFn: deps.execFn } : {}),
  });

  const openGithub = includeGithub
    ? (deps.fetchOpenGithubWork ?? fetchOpenGithubWork)({ ghRepo: gh, ...(deps.execFn ? { execFn: deps.execFn } : {}) })
    : { openPrs: [], openIssues: [], skipped: "disabled via --no-github" };

  const readLedgerFn = deps.readLedger ?? readLedger;
  const readClosuresFn = deps.readClosures ?? readClosures;
  const appendLedgerFn = deps.appendLedger ?? defaultAppendLedger;
  const closeProviderFn = deps.closeProvider ?? closeProvider;
  const resolveKeyFn = deps.resolveKey ?? resolveKey;
  const now = typeof deps.now === "function" ? deps.now() : (deps.now ?? new Date());
  const entries = readLedgerFn();
  const closures = readClosuresFn();

  const planned = [];
  const skippedProviders = [];
  const planSubFallbackSeat = (p, prof, reason) => {
    let subSpec;
    try {
      subSpec = subFallbackSpec(p, prof.model, cfg);
    } catch {
      throw new Error(`roundtable: ${formatSubFallbackUnavailable(p, null, { screenFn: screen })}`);
    }
    planned.push({
      provider: p,
      profile: prof,
      key: null,
      subFallback: true,
      subSpec,
      fallbackReason: reason,
    });
  };
  for (const p of requested) {
    const prof = roundtableProfile(cfg, p, seatModelFor[p]);
    const open = providerOpen(p, { closures, entries, providers: cfg.providers ?? {}, now });
    if (!open.open) {
      if (subFallbackEnabled) {
        planSubFallbackSeat(p, prof, open.reason);
      } else {
        skippedProviders.push({ provider: p, model: prof.model, reason: open.reason });
      }
      continue;
    }
    if (dryRun) {
      planned.push({ provider: p, profile: prof, key: null, subFallback: false, subSpec: null, fallbackReason: null });
      continue;
    }
    try {
      const key = resolveFirstProviderKey(cfg, p, { entries, now, resolve: resolveKeyFn });
      planned.push({ provider: p, profile: prof, key, subFallback: false, subSpec: null, fallbackReason: null });
    } catch (e) {
      const reason = `key unavailable (${String(e.message).split("\n")[0]})`;
      if (subFallbackEnabled) {
        planSubFallbackSeat(p, prof, reason);
      } else {
        skippedProviders.push({ provider: p, model: prof.model, reason });
      }
    }
  }

  const inputBudget = analyzeRoundtableInputBudget(collected.fileContents, {
    warnTokens: rcfg.warnInputTokens ?? 40_000,
  });

  const prompt = buildRoundtablePrompt({
    ghRepo: gh,
    base: collected.base,
    baseSha: collected.baseSha,
    fileContents: collected.fileContents,
    openPrs: openGithub.openPrs,
    openIssues: openGithub.openIssues,
    question,
    maxFindings: rcfg.maxFindings ?? 12,
    maxTokens: resolveRoundtableMaxTokens({ rcfg, maxTokens }),
  });

  if (dryRun) {
    const subFallbackSeats = planned
      .filter((x) => x.subFallback)
      .map((x) => ({
        provider: x.provider,
        model: x.profile.model,
        payer: "subscription",
        transport: x.subSpec.transport,
        reason: x.fallbackReason,
      }));
    return {
      ok: planned.length > 0,
      dryRun: true,
      subFallback: subFallbackEnabled,
      repo: repoRoot,
      ghRepo: gh,
      base: collected.base,
      baseSha: collected.baseSha,
      files: collected.fileContents.map((f) => ({ file: f.file, bytes: f.bytes, truncated: f.truncated })),
      inputBudget,
      openGithub,
      seatRoster: seatInfo.roster,
      seats,
      planned: planned.map((x) => ({
        provider: x.provider,
        ...x.profile,
        payer: x.subFallback ? "subscription" : "api",
        ...(x.subFallback ? { transport: x.subSpec.transport, fallbackReason: x.fallbackReason } : {}),
        maxTokens: resolveRoundtableMaxTokens({ rcfg, provider: x.provider, profile: x.profile, maxTokens }),
        timeoutMs: resolveRoundtableTimeoutMs({ rcfg, provider: x.provider, profile: x.profile, timeoutMs }),
      })),
      ...(subFallbackSeats.length ? { subFallbackSeats } : {}),
      skippedProviders,
    };
  }

  const runId = (deps.newId ?? newId)();
  const defaultTimeoutMs = resolveRoundtableTimeoutMs({ rcfg, timeoutMs });
  const callFn = deps.callProvider ?? ((p, pcfg, keyVal, payload) => callWorkerChild(p, pcfg.keyField, keyVal, payload, { timeoutMs: payload.timeoutMs ?? defaultTimeoutMs, cfg }));

  log(`roundtable ${runId} · ${gh ?? repoRoot} @ origin/${collected.base} (${collected.baseSha.slice(0, 7)}) · ~${inputBudget.estimatedTotalTokens} est tok · ${seatInfo.text} · providers ${planned.map((x) => `${x.provider}/${x.profile.model}${x.subFallback ? `[sub:${x.subSpec.transport}]` : ""}`).join(", ") || "none"}`);
  if (inputBudget.exceedsWarning) {
    log(inputBudget.warning);
  }

  const settled = await Promise.all(planned.map(async ({ provider, profile, key, subFallback: initialSubFallback, subSpec, fallbackReason }) => {
    const pcfg = cfg.providers?.[provider] ?? {};
    const workerTimeoutMs = resolveRoundtableTimeoutMs({ rcfg, provider, profile, timeoutMs });
    const workerMaxTokens = resolveRoundtableMaxTokens({ rcfg, provider, profile, maxTokens });
    const payload = {
      model: profile.model,
      system: prompt.system,
      user: prompt.user,
      schema: prompt.schema,
      maxTokens: workerMaxTokens,
      timeoutMs: workerTimeoutMs,
      ...(profile.reasoning ? { reasoning: profile.reasoning } : {}),
      ...(profile.serviceTier ? { serviceTier: profile.serviceTier } : {}),
      ...(profile.effort ? { effort: profile.effort } : {}),
      ...(profile.speed ? { speed: profile.speed } : {}),
      ...(profile.thinkingLevel ? { thinkingLevel: profile.thinkingLevel } : {}),
      ...(pcfg.apiBaseUrl ? { apiBaseUrl: pcfg.apiBaseUrl } : {}),
    };
    return executeRoundtableSeat({
      cfg,
      deps,
      callFn,
      provider,
      profile,
      key,
      payload,
      phase: "audit",
      subFallbackEnabled,
      initialSubFallback,
      subSpec,
      fallbackReason,
      runId,
      attemptAt: now,
      slotEntries: entries,
      repoRoot,
      ghRepo: gh,
      baseSha: collected.baseSha,
      seatSource: seatSourceFor[provider],
      readLedgerFn,
      readClosuresFn,
      appendLedgerFn,
      closeProviderFn,
      resolveKeyFn,
    });
  }));

  const rawFindings = collectRoundtableFindings(settled);
  const providersWithFindings = [...new Set(rawFindings.map((f) => f.provider))];
  let adjudication = null;
  if (providersWithFindings.length >= 2) {
    const adjNow = typeof deps.now === "function" ? deps.now() : (deps.now ?? new Date());
    const freshEntries = readLedgerFn();
    const freshClosures = readClosuresFn();
    const adjCandidates = [
      ...planned.filter((p) => settled.some((s) => s.provider === p.provider && s.ok)),
      ...planned.filter((p) => settled.some((s) => s.provider === p.provider && !s.ok)),
    ];
    const adjClosedReasons = [];
    let adjPlan = null;
    for (const cand of adjCandidates) {
      const freshOpen = providerOpen(cand.provider, {
        closures: freshClosures,
        entries: freshEntries,
        providers: cfg.providers ?? {},
        now: adjNow,
      });
      if (!freshOpen.open) {
        adjClosedReasons.push(`${cand.provider} (${freshOpen.reason})`);
        continue;
      }
      let adjKey = cand.key;
      if (!adjKey) {
        try {
          adjKey = resolveFirstProviderKey(cfg, cand.provider, { entries: freshEntries, now: adjNow, resolve: resolveKeyFn });
        } catch {
          adjClosedReasons.push(`${cand.provider} (key unavailable)`);
          adjKey = null;
        }
      }
      if (adjKey) {
        adjPlan = { ...cand, key: adjKey, useSubFallback: false };
        break;
      }
    }
    if (!adjPlan && subFallbackEnabled && adjCandidates.length) {
      const cand = adjCandidates[0];
      adjPlan = {
        ...cand,
        key: null,
        useSubFallback: true,
        fallbackReason: cand.fallbackReason ?? adjClosedReasons[0] ?? "api_unavailable",
      };
    }
    if (!adjPlan) {
      adjudication = {
        skipped: `no provider open for adjudication: ${adjClosedReasons.join("; ") || "none eligible"}`,
        costUsd: 0,
      };
    } else {
      const { provider, profile, key, useSubFallback, subSpec: adjSubSpec, fallbackReason: adjFallbackReason } = adjPlan;
      const pcfg = cfg.providers?.[provider] ?? {};
      const adjPrompt = buildAdjudicationPrompt({
        ghRepo: gh,
        base: collected.base,
        baseSha: collected.baseSha,
        rawFindings,
        maxTokens: rcfg.adjudicationMaxTokens ?? 16_384,
      });
      const adjTimeoutMs = resolveRoundtableTimeoutMs({ rcfg, provider, profile, timeoutMs });
      const adjPayload = {
        op: "roundtable-adjudicate",
        model: profile.model,
        system: adjPrompt.system,
        user: adjPrompt.user,
        schema: adjPrompt.schema,
        maxTokens: profile.adjudicationMaxTokens ?? adjPrompt.maxTokens,
        timeoutMs: adjTimeoutMs,
        ...(profile.reasoning ? { reasoning: profile.reasoning } : {}),
        ...(profile.serviceTier ? { serviceTier: profile.serviceTier } : {}),
        ...(profile.effort ? { effort: profile.effort } : {}),
        ...(profile.speed ? { speed: profile.speed } : {}),
        ...(profile.thinkingLevel ? { thinkingLevel: profile.thinkingLevel } : {}),
        ...(pcfg.apiBaseUrl ? { apiBaseUrl: pcfg.apiBaseUrl } : {}),
      };
      adjudication = await executeRoundtableSeat({
        cfg,
        deps,
        callFn,
        provider,
        profile,
        key,
        payload: adjPayload,
        phase: "adjudicate",
        subFallbackEnabled,
        initialSubFallback: useSubFallback,
        subSpec: adjSubSpec,
        fallbackReason: adjFallbackReason,
        runId,
        attemptAt: adjNow,
        slotEntries: readLedgerFn(),
        repoRoot,
        ghRepo: gh,
        baseSha: collected.baseSha,
        seatSource: seatSourceFor[provider],
        readLedgerFn,
        readClosuresFn,
        appendLedgerFn,
        closeProviderFn,
        resolveKeyFn,
        validateParsed: (p) => Array.isArray(p.consensus_groups),
      });
    }
  } else {
    adjudication = { skipped: "fewer than 2 providers returned findings", costUsd: 0 };
  }

  const subFallbackSeats = collectRoundtableSubFallbackSeats([
    ...settled,
    ...(adjudication && !adjudication.skipped ? [adjudication] : []),
  ]);
  const synthesis = synthesizeRoundtable({
    runId,
    ghRepo: gh,
    base: collected.base,
    baseSha: collected.baseSha,
    files: collected.fileContents.map((f) => f.file),
    inputBudget,
    results: settled,
    skippedProviders,
    openGithub,
    adjudication,
    seats,
    subFallbackSeats,
    requestedProviders: requested,
  });

  const allBilled = [
    ...settled,
    ...settled.filter((r) => r.apiUsage).map((r) => ({ usage: r.apiUsage })),
    ...(adjudication && !adjudication.skipped ? [adjudication] : []),
    ...(adjudication?.apiUsage ? [{ usage: adjudication.apiUsage }] : []),
  ];
  const sumField = (k) => allBilled.reduce((a, r) => a + (r.usage?.[k] ?? 0), 0);
  const totalUsage = { input: sumField("input"), cachedInput: sumField("cachedInput"), output: sumField("output") };
  const brief = (deps.writeBrief ?? writeBrief)({
    ticket: { id: runId, lane: "roundtable", repo: repoRoot, ghRepo: gh, baseSha: collected.baseSha },
    decision: {
      provider: settled.map((r) => r.provider).join("+") || null,
      primary: "openai",
      reasons: [
        ...skippedProviders.map((s) => `${s.provider}: ${s.reason}`),
        ...subFallbackSeats.map((s) => `${s.provider}: payer=subscription (${s.transport})`),
      ],
    },
    model: settled.map((r) => r.model).join("+") || "none",
    usage: totalUsage,
    costUsd: synthesis.totalCostUsd,
    text: synthesis.text,
    extra: {
      base: collected.base,
      baseSha: collected.baseSha,
      files: collected.fileContents.map((f) => f.file),
      inputBudget,
      openGithub,
      subFallback: subFallbackEnabled,
      ...(subFallbackSeats.length ? { subFallbackSeats } : {}),
      status: synthesis.status,
      degraded: synthesis.degraded,
      reviewers: synthesis.reviewers,
      consensusCount: synthesis.consensus.length,
      singleCount: synthesis.single.length,
      adjudication: adjudication?.skipped
        ? { skipped: adjudication.skipped }
        : adjudication
          ? {
              ok: adjudication.ok,
              provider: adjudication.provider,
              model: adjudication.model,
              payer: adjudication.payer ?? "api",
              ...(adjudication.transport ? { transport: adjudication.transport } : {}),
              ...(adjudication.subAuth ? { subAuth: adjudication.subAuth } : {}),
              costUsd: adjudication.costUsd,
              errorCode: adjudication.errorCode ?? null,
              error: adjudication.error,
            }
          : null,
      providers: settled.map((r) => ({
        provider: r.provider,
        model: r.model,
        payer: r.payer ?? "api",
        ...(r.transport ? { transport: r.transport } : {}),
        ...(r.subAuth ? { subAuth: r.subAuth } : {}),
        ...(r.fallbackReason ? { fallbackReason: r.fallbackReason } : {}),
        attempts: r.attempts ?? 1,
        ok: r.ok,
        quotaRefusal: r.quotaRefusal,
        costUsd: r.costUsd,
        errorCode: r.errorCode ?? null,
        error: r.error,
      })),
      skippedProviders,
      seatRoster: seatInfo.roster,
      seats,
    },
  });
  for (const r of settled) {
    mkdirSync(brief.dir, { recursive: true });
    writeFileSync(join(brief.dir, `raw-${r.provider}.json`), JSON.stringify(r.raw, null, 2));
  }
  if (adjudication && !adjudication.skipped) {
    mkdirSync(brief.dir, { recursive: true });
    writeFileSync(join(brief.dir, `raw-adjudicate-${adjudication.provider}.json`), JSON.stringify(adjudication.raw, null, 2));
  }

  return {
    ok: settled.some((r) => r.ok),
    status: synthesis.status,
    degraded: synthesis.degraded,
    reviewers: synthesis.reviewers,
    runId,
    subFallback: subFallbackEnabled,
    ...(subFallbackSeats.length ? { subFallbackSeats } : {}),
    repo: repoRoot,
    ghRepo: gh,
    base: collected.base,
    baseSha: collected.baseSha,
    inputBudget,
    seatRoster: seatInfo.roster,
    seats,
    results: settled,
    adjudication,
    skippedProviders,
    synthesis,
    brief,
  };
}
