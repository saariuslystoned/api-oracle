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

import { ROUNDTABLE_PROVIDERS, callWorkerChild, collectFreshRemoteFiles, mainCheckoutFor, resolveRoundtableSeats, resolveRoundtableTimeoutMs, resolveTargetRepo, roundtableCost, roundtableProfile, seatSummary } from "./core.mjs";
export { CANONICAL_ROUNDTABLE_SEATS, ROUNDTABLE_PROVIDERS, WORKER_SETTLEMENT_GRACE_MS, collectFreshRemoteFiles, normalizeRepoRelativePath, parseSeatModelOverrides, resolveRoundtableSeats, resolveRoundtableTimeoutMs } from "./core.mjs";
export const DEFAULT_ROUNDTABLE_MAX_TOKENS = 65_536;
export const MAX_ROUNDTABLE_MAX_TOKENS = 128_000;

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

export function synthesizeRoundtable({ runId, ghRepo, base, baseSha, files = [], inputBudget = null, results = [], skippedProviders = [], openGithub = {}, adjudication = null, seats = null } = {}) {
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
  const auditCost = results.reduce((a, r) => a + (r.costUsd ?? 0), 0);
  const adjCost = adjudication?.costUsd ?? 0;
  const totalCost = auditCost + adjCost;

  const verdict = !succeeded.length
    ? `roundtable ${runId}: 0 providers completed`
    : `${consensus.length} consensus finding(s), ${single.length} single-model finding(s) across ${succeeded.length} model(s) on ${baseSha.slice(0, 7)}`;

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
    ...(openGithub.skipped ? [`github-open-work (${openGithub.skipped})`] : []),
    ...(adjudication?.skipped && adjudication.skipped.startsWith("no provider open") ? [`adjudication (${adjudication.skipped})`] : []),
    ...(adjudication && !adjudication.skipped && !adjudication.ok ? [`adjudication (${adjudication.error ?? "failed"})`] : []),
  ];
  L.push("", `SKIPPED: ${skippedNotes.length ? skippedNotes.join("; ") : "nothing"}`, "");
  L.push("## Source", `- target: ${ghRepo ?? "(local)"} @ origin/${base} (\`${baseSha}\`)`, `- files: ${files.join(", ")}`);
  if (seats?.length) L.push(`- ${seatSummary(seats).text}`);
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
    const status = r.ok ? "ok" : r.quotaRefusal ? "quota-refusal" : (r.errorCode ?? "error");
    L.push(`| ${r.provider} | ${r.model} | ${status} | $${(r.costUsd ?? 0).toFixed(4)} | ${fCount} | ${String(r.parsed?.verdict ?? r.error ?? "").slice(0, 120)} |`);
  }
  if (adjudication && !adjudication.skipped) {
    const adjStatus = adjudication.ok ? "ok" : adjudication.quotaRefusal ? "quota-refusal" : (adjudication.errorCode ?? "error");
    const adjSummary = adjudication.ok
      ? `${consensus.length} consensus group(s) from ${rawFindings.length} finding(s)`
      : String(adjudication.error ?? "adjudication failed").slice(0, 120);
    L.push(`| ${adjudication.provider} (adjudicator) | ${adjudication.model} | ${adjStatus} | $${(adjudication.costUsd ?? 0).toFixed(4)} | ${consensus.length} | ${adjSummary} |`);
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

  return { verdict, clusters, consensus, single, totalCostUsd: +totalCost.toFixed(6), text: L.join("\n") };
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
  dryRun = false,
  cfg = loadConfig(),
  log = () => {},
  deps = {},
} = {}) {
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
  for (const p of requested) {
    const prof = roundtableProfile(cfg, p, seatModelFor[p]);
    const open = providerOpen(p, { closures, entries, providers: cfg.providers ?? {}, now });
    if (!open.open) {
      skippedProviders.push({ provider: p, model: prof.model, reason: open.reason });
      continue;
    }
    if (dryRun) {
      planned.push({ provider: p, profile: prof, key: null });
      continue;
    }
    try {
      const key = resolveFirstProviderKey(cfg, p, { entries, now, resolve: resolveKeyFn });
      planned.push({ provider: p, profile: prof, key });
    } catch (e) {
      skippedProviders.push({ provider: p, model: prof.model, reason: `key unavailable (${String(e.message).split("\n")[0]})` });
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
    return {
      ok: planned.length > 0,
      dryRun: true,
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
        maxTokens: resolveRoundtableMaxTokens({ rcfg, provider: x.provider, profile: x.profile, maxTokens }),
        timeoutMs: resolveRoundtableTimeoutMs({ rcfg, provider: x.provider, profile: x.profile, timeoutMs }),
      })),
      skippedProviders,
    };
  }

  const runId = (deps.newId ?? newId)();
  const defaultTimeoutMs = resolveRoundtableTimeoutMs({ rcfg, timeoutMs });
  const callFn = deps.callProvider ?? ((p, pcfg, keyVal, payload) => callWorkerChild(p, pcfg.keyField, keyVal, payload, { timeoutMs: payload.timeoutMs ?? defaultTimeoutMs, cfg }));

  log(`roundtable ${runId} · ${gh ?? repoRoot} @ origin/${collected.base} (${collected.baseSha.slice(0, 7)}) · ~${inputBudget.estimatedTotalTokens} est tok · ${seatInfo.text} · providers ${planned.map((x) => `${x.provider}/${x.profile.model}`).join(", ") || "none"}`);
  if (inputBudget.exceedsWarning) {
    log(inputBudget.warning);
  }

  const settled = await Promise.all(planned.map(async ({ provider, profile, key }) => {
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
    let activeKey = key;
    const keySlots = keySlotsForProvider(cfg, provider, { entries, now });
    let currentField = key?.field ?? keySlots[0] ?? pcfg.keyField;
    let priorUsage = null;
    const exhaustedSlots = new Set();
    let rawRes;
    let res;
    try {
      rawRes = await callFn(provider, pcfg, activeKey.value, payload);
    } catch (e) {
      rawRes = { ok: false, status: 0, error: String(e?.message ?? e) };
    }
    res = rawRes;
    // Multi-key slot rotation: exhaust the active slot and retry the next
    // resolvable backup BEFORE any provider closure, so roundtable never
    // closes OpenAI while OPENAI_API_KEY_B is usable. Reported usage sums
    // across attempts; only all-slots-exhausted closes below.
    const rotateDeps = { resolveKey: resolveKeyFn };
    while (!res?.ok && isQuotaRefusal(res?.status ?? 0, res?.error ?? "")) {
      exhaustedSlots.add(currentField);
      let next = null;
      for (const candidate of keySlots) {
        if (candidate === currentField || exhaustedSlots.has(candidate)) continue;
        const resolved = tryResolveBackupKey(cfg, provider, candidate, rotateDeps);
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
          priorUsage = priorUsage
            ? { input: (priorUsage.input ?? 0) + (quotaUsage?.input ?? 0), cachedInput: (priorUsage.cachedInput ?? 0) + (quotaUsage?.cachedInput ?? 0), output: (priorUsage.output ?? 0) + (quotaUsage?.output ?? 0) }
            : quotaUsage;
          res = { ok: false, status: 0, statusLabel: "admission_unreadable", error: "admission unreadable", admissionRefused: true, backupRefused: true, priorUsage };
          break;
        }
        const freshClosures = admission.closures;
        const freshEntries = admission.entries;
        const freshOpen = providerOpen(provider, { closures: freshClosures, entries: freshEntries, providers: cfg.providers ?? {}, now });
        if (!freshOpen.open) {
          // Refuse backup dispatch, settle known spend, no duplicate closure.
          const quotaUsage = res?.usage ?? null;
          priorUsage = priorUsage
            ? { input: (priorUsage.input ?? 0) + (quotaUsage?.input ?? 0), cachedInput: (priorUsage.cachedInput ?? 0) + (quotaUsage?.cachedInput ?? 0), output: (priorUsage.output ?? 0) + (quotaUsage?.output ?? 0) }
            : quotaUsage;
          res = { ok: false, status: 0, statusLabel: "provider_closed", error: `provider closed: ${freshOpen.reason}`, admissionRefused: true, backupRefused: true, priorUsage };
          break;
        }
      }
      const quotaUsage = res?.usage ?? null;
      priorUsage = priorUsage
        ? { input: (priorUsage.input ?? 0) + (quotaUsage?.input ?? 0), cachedInput: (priorUsage.cachedInput ?? 0) + (quotaUsage?.cachedInput ?? 0), output: (priorUsage.output ?? 0) + (quotaUsage?.output ?? 0) }
        : quotaUsage;
      currentField = next.candidate;
      activeKey = next.resolved;
      try {
        rawRes = await callFn(provider, pcfg, activeKey.value, payload);
      } catch (e) {
        rawRes = { ok: false, status: 0, error: String(e?.message ?? e) };
      }
      res = rawRes;
    }
    const attemptUsage = res?.usage ?? {};
    const usage = priorUsage
      ? { input: (priorUsage.input ?? 0) + (attemptUsage.input ?? 0), cachedInput: (priorUsage.cachedInput ?? 0) + (attemptUsage.cachedInput ?? 0), output: (priorUsage.output ?? 0) + (attemptUsage.output ?? 0) }
      : attemptUsage;
    const costUsd = roundtableCost(pcfg, profile, usage);
    const quotaRefusal = Boolean(!res?.ok && !res?.backupRefused && isQuotaRefusal(res?.status ?? 0, res?.error ?? ""));
    if (quotaRefusal) {
      // Fail CLOSED before writing a closure: unreadable admission settles
      // without closing.
      const terminalAdmission = tryReadAdmission(readClosuresFn, readLedgerFn);
      if (terminalAdmission.ok) {
        const freshClosures2 = terminalAdmission.closures;
        const freshEntries2 = terminalAdmission.entries;
        const freshOpen2 = providerOpen(provider, { closures: freshClosures2, entries: freshEntries2, providers: cfg.providers ?? {}, now });
        if (freshOpen2.open) {
          closeProviderFn(provider, "quota", (deps.nextRenewal ?? nextRenewal)(cfg, provider));
        }
      }
    }
    let parsed = res?.json ?? null;
    if (!parsed && res?.ok && res?.text) {
      try { parsed = JSON.parse(res.text); } catch { parsed = null; }
    }
    const ok = Boolean(res?.ok && parsed);
    const failure = ok || quotaRefusal ? { errorCode: null, error: null } : classifyRoundtableFailure(res, payload.maxTokens);
    const entry = {
      id: `${runId}-${provider}`,
      at: now.toISOString(),
      lane: "roundtable",
      roundtableId: runId,
      repo: repoRoot,
      ghRepo: gh,
      baseSha: collected.baseSha,
      provider,
      model: profile.model,
      ...(seatSourceFor[provider] === "override" ? { seatSource: "override" } : {}),
      ...(profile.serviceTier ? { serviceTier: profile.serviceTier } : {}),
      ...(profile.speed ? { speed: profile.speed } : {}),
      usage,
      costUsd,
      keySource: activeKey.source,
      keySlot: currentField,
      ...(quotaRefusal ? { refusal: true, terminal: true, error: res.status || "quota" } : {}),
      ok,
      ...(!ok && !quotaRefusal && failure.errorCode ? { errorCode: failure.errorCode } : {}),
      ...(!ok && !quotaRefusal ? { error: !res?.ok ? (res?.status ?? failure.error) : failure.error } : {}),
    };
    appendLedgerFn(entry);
    return {
      provider,
      model: profile.model,
      ok,
      quotaRefusal,
      status: res?.status ?? null,
      errorCode: failure.errorCode,
      error: failure.error,
      usage,
      costUsd,
      parsed,
      raw: res,
    };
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
      if (freshOpen.open) {
        adjPlan = cand;
        break;
      }
      adjClosedReasons.push(`${cand.provider} (${freshOpen.reason})`);
    }
    if (!adjPlan) {
      adjudication = {
        skipped: `no provider open for adjudication: ${adjClosedReasons.join("; ") || "none eligible"}`,
        costUsd: 0,
      };
    } else {
      const { provider, profile, key } = adjPlan;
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
      let adjActiveKey = key;
      const adjKeySlots = keySlotsForProvider(cfg, provider, { entries: readLedgerFn(), now: adjNow });
      let adjCurrentField = key?.field ?? adjKeySlots[0] ?? pcfg.keyField;
      let adjPriorUsage = null;
      const adjExhaustedSlots = new Set();
      let res;
      try {
        res = await callFn(provider, pcfg, adjActiveKey.value, adjPayload);
      } catch (e) {
        res = { ok: false, status: 0, error: String(e?.message ?? e) };
      }
      const adjRotateDeps = { resolveKey: resolveKeyFn };
      while (!res?.ok && isQuotaRefusal(res?.status ?? 0, res?.error ?? "")) {
        adjExhaustedSlots.add(adjCurrentField);
        let next = null;
        for (const candidate of adjKeySlots) {
          if (candidate === adjCurrentField || adjExhaustedSlots.has(candidate)) continue;
          const resolved = tryResolveBackupKey(cfg, provider, candidate, adjRotateDeps);
          if (!resolved) continue;
          next = { candidate, resolved };
          break;
        }
        if (!next) break;
        {
          const admission = tryReadAdmission(readClosuresFn, readLedgerFn);
          if (!admission.ok) {
            const quotaUsage = res?.usage ?? null;
            adjPriorUsage = adjPriorUsage
              ? { input: (adjPriorUsage.input ?? 0) + (quotaUsage?.input ?? 0), cachedInput: (adjPriorUsage.cachedInput ?? 0) + (quotaUsage?.cachedInput ?? 0), output: (adjPriorUsage.output ?? 0) + (quotaUsage?.output ?? 0) }
              : quotaUsage;
            res = { ok: false, status: 0, statusLabel: "admission_unreadable", error: "admission unreadable", admissionRefused: true, backupRefused: true, priorUsage: adjPriorUsage };
            break;
          }
          const freshClosures = admission.closures;
          const freshEntries = admission.entries;
          const freshOpen = providerOpen(provider, { closures: freshClosures, entries: freshEntries, providers: cfg.providers ?? {}, now: adjNow });
          if (!freshOpen.open) {
            const quotaUsage = res?.usage ?? null;
            adjPriorUsage = adjPriorUsage
              ? { input: (adjPriorUsage.input ?? 0) + (quotaUsage?.input ?? 0), cachedInput: (adjPriorUsage.cachedInput ?? 0) + (quotaUsage?.cachedInput ?? 0), output: (adjPriorUsage.output ?? 0) + (quotaUsage?.output ?? 0) }
              : quotaUsage;
            res = { ok: false, status: 0, statusLabel: "provider_closed", error: `provider closed: ${freshOpen.reason}`, admissionRefused: true, backupRefused: true, priorUsage: adjPriorUsage };
            break;
          }
        }
        const quotaUsage = res?.usage ?? null;
        adjPriorUsage = adjPriorUsage
          ? { input: (adjPriorUsage.input ?? 0) + (quotaUsage?.input ?? 0), cachedInput: (adjPriorUsage.cachedInput ?? 0) + (quotaUsage?.cachedInput ?? 0), output: (adjPriorUsage.output ?? 0) + (quotaUsage?.output ?? 0) }
          : quotaUsage;
        adjCurrentField = next.candidate;
        adjActiveKey = next.resolved;
        try {
          res = await callFn(provider, pcfg, adjActiveKey.value, adjPayload);
        } catch (e) {
          res = { ok: false, status: 0, error: String(e?.message ?? e) };
        }
      }
      const adjAttemptUsage = res?.usage ?? {};
      const usage = adjPriorUsage
        ? { input: (adjPriorUsage.input ?? 0) + (adjAttemptUsage.input ?? 0), cachedInput: (adjPriorUsage.cachedInput ?? 0) + (adjAttemptUsage.cachedInput ?? 0), output: (adjPriorUsage.output ?? 0) + (adjAttemptUsage.output ?? 0) }
        : adjAttemptUsage;
      const costUsd = roundtableCost(pcfg, profile, usage);
      const quotaRefusal = Boolean(!res?.ok && !res?.backupRefused && isQuotaRefusal(res?.status ?? 0, res?.error ?? ""));
      if (quotaRefusal) {
        const terminalAdmission = tryReadAdmission(readClosuresFn, readLedgerFn);
        if (terminalAdmission.ok) {
          const freshClosures2 = terminalAdmission.closures;
          const freshEntries2 = terminalAdmission.entries;
          const freshOpen2 = providerOpen(provider, { closures: freshClosures2, entries: freshEntries2, providers: cfg.providers ?? {}, now: adjNow });
          if (freshOpen2.open) closeProviderFn(provider, "quota", (deps.nextRenewal ?? nextRenewal)(cfg, provider));
        }
      }
      let parsed = res?.json ?? null;
      if (!parsed && res?.ok && res?.text) {
        try { parsed = JSON.parse(res.text); } catch { parsed = null; }
      }
      const ok = Boolean(res?.ok && parsed && Array.isArray(parsed.consensus_groups));
      const failure = ok || quotaRefusal
        ? { errorCode: null, error: null }
        : classifyRoundtableFailure(res, adjPayload.maxTokens);
      const errCode = failure.errorCode;
      const errMsg = ok
        ? null
        : res?.ok && failure.errorCode === null && res?.json
          ? "invalid adjudication JSON output"
          : (failure.error ?? (res?.ok ? "invalid adjudication JSON output" : "adjudication failed"));
      appendLedgerFn({
        id: `${runId}-adjudicate-${provider}`,
        at: adjNow.toISOString(),
        lane: "roundtable",
        roundtableId: runId,
        phase: "adjudicate",
        repo: repoRoot,
        ghRepo: gh,
        baseSha: collected.baseSha,
        provider,
        model: profile.model,
        ...(seatSourceFor[provider] === "override" ? { seatSource: "override" } : {}),
        ...(profile.serviceTier ? { serviceTier: profile.serviceTier } : {}),
        ...(profile.speed ? { speed: profile.speed } : {}),
        usage,
        costUsd,
        keySource: adjActiveKey.source,
        keySlot: adjCurrentField,
        ...(quotaRefusal ? { refusal: true, terminal: true, error: res.status || "quota" } : {}),
        ok,
        ...(!ok && !quotaRefusal && errCode ? { errorCode: errCode } : {}),
        ...(!ok && !quotaRefusal ? { error: errMsg } : {}),
      });
      adjudication = {
        ok,
        provider,
        model: profile.model,
        quotaRefusal,
        errorCode: errCode,
        error: errMsg,
        usage,
        costUsd,
        parsed: ok ? parsed : null,
        raw: res,
      };
    }
  } else {
    adjudication = { skipped: "fewer than 2 providers returned findings", costUsd: 0 };
  }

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
  });

  const allBilled = [...settled, ...(adjudication && !adjudication.skipped ? [adjudication] : [])];
  const sumField = (k) => allBilled.reduce((a, r) => a + (r.usage?.[k] ?? 0), 0);
  const totalUsage = { input: sumField("input"), cachedInput: sumField("cachedInput"), output: sumField("output") };
  const brief = (deps.writeBrief ?? writeBrief)({
    ticket: { id: runId, lane: "roundtable", repo: repoRoot, ghRepo: gh, baseSha: collected.baseSha },
    decision: {
      provider: settled.map((r) => r.provider).join("+") || null,
      primary: "openai",
      reasons: skippedProviders.map((s) => `${s.provider}: ${s.reason}`),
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
      consensusCount: synthesis.consensus.length,
      singleCount: synthesis.single.length,
      adjudication: adjudication?.skipped
        ? { skipped: adjudication.skipped }
        : adjudication
          ? { ok: adjudication.ok, provider: adjudication.provider, model: adjudication.model, costUsd: adjudication.costUsd, errorCode: adjudication.errorCode ?? null, error: adjudication.error }
          : null,
      providers: settled.map((r) => ({ provider: r.provider, model: r.model, ok: r.ok, quotaRefusal: r.quotaRefusal, costUsd: r.costUsd, errorCode: r.errorCode ?? null, error: r.error })),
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
    runId,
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
