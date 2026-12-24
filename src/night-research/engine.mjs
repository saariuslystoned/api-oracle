// Shared Gemini Interactions Deep Research state machine, ledger reservation/
// settlement helpers, and ceiling routing used by both scheduled `night-research`
// topics and on-demand `deep-research` jobs.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNS_DIR, loadConfig, repoSlug } from "../config.mjs";
import { appendLedger, costFromIterations, isQuotaRefusal, monthStartIso, spendSince } from "../ledger.mjs";
import { route } from "../router.mjs";
import { nextRenewal } from "../run.mjs";
import { writeBrief } from "../brief.mjs";
import { DEFAULT_DEEP_RESEARCH_AGENT, MAX_DEEP_RESEARCH_AGENT } from "../providers/gemini.mjs";
import { NIGHT_RESEARCH_DIR } from "./collect.mjs";
import { sanitizePublicResearchPrompt } from "./synthesize.mjs";

export const NIGHTS_FILE = join(NIGHT_RESEARCH_DIR, "nights.json");
export const LOCK_FILE = join(NIGHT_RESEARCH_DIR, "lock");
export const PASS_LOG_FILE = join(NIGHT_RESEARCH_DIR, "pass.log");
export const LOCK_MAX_AGE_MS = 2 * 3_600_000;
export const TERMINAL_NIGHT = new Set(["completed", "empty", "skipped", "failed", "needs-reconciliation", "awaiting-approval"]);
export const TERMINAL_TOPIC = new Set(["completed", "incomplete", "budget_exceeded", "failed", "cancelled", "canceled", "timed_out", "skipped", "submission_unknown", "awaiting_approval"]);
export const TERMINAL_REMOTE_STATE = new Set(["completed", "incomplete", "budget_exceeded", "failed", "cancelled", "canceled"]);
export const CONFIRMED_PRE_ACCEPTANCE_STATUS = new Set([400, 401, 402, 403, 404, 422, 429]);
export const MAX_CANCEL_ATTEMPTS = 3;
export const VALID_RECONCILE_OUTCOMES = ["completed", "incomplete", "cancelled", "failed"];

export function nightResearchSettings(cfg = loadConfig()) {
  const s = (cfg?.nightResearch && Object.keys(cfg.nightResearch).length ? cfg.nightResearch : cfg?.providers?.nightResearch) ?? {};
  return {
    enabled: s.enabled === true,
    autoSubmit: s.autoSubmit === true,
    hour: Number.isInteger(s.hour) ? s.hour : 23,
    model: s.model ?? cfg?.providers?.gemini?.model ?? "gemini-4-neon",
    thinkingLevel: s.thinkingLevel ?? cfg?.providers?.gemini?.thinkingLevel ?? "high",
    fallbackModel: s.fallbackModel ?? cfg?.providers?.gemini?.fallbackModel ?? "gemini-4-hydrogen",
    deepResearchAgent: s.deepResearchAgent ?? DEFAULT_DEEP_RESEARCH_AGENT,
    maxAgent: s.maxAgent ?? MAX_DEEP_RESEARCH_AGENT,
    maxTopics: Number.isInteger(s.maxTopics) && s.maxTopics >= 1 ? Math.min(s.maxTopics, 5) : 2,
    minSignals: Number.isInteger(s.minSignals) && s.minSignals >= 0 ? s.minSignals : 1,
    maxWaitMinutes: Number.isFinite(s.maxWaitMinutes) && s.maxWaitMinutes > 0 ? s.maxWaitMinutes : 45,
    dedupeDays: Number.isInteger(s.dedupeDays) && s.dedupeDays >= 1 ? s.dedupeDays : 7,
    maxInputChars: Number.isInteger(s.maxInputChars) && s.maxInputChars >= 2000 ? s.maxInputChars : 24_000,
    maxArchiveSessions: Number.isInteger(s.maxArchiveSessions) && s.maxArchiveSessions > 0 ? Math.min(s.maxArchiveSessions, 100) : 15,
    includeArchiveConversations: s.includeArchiveConversations === true,
    archiveDbPath: s.archiveDbPath ?? null,
    standardReserveUsd: Number.isFinite(s.standardReserveUsd) && s.standardReserveUsd > 0 ? s.standardReserveUsd : 4,
    maxReserveUsd: Number.isFinite(s.maxReserveUsd) && s.maxReserveUsd > 0 ? s.maxReserveUsd : 8,
    monthlyCeilingUsd: Number.isFinite(s.monthlyCeilingUsd) && s.monthlyCeilingUsd > 0 ? s.monthlyCeilingUsd : 80,
    requestTimeoutMs: Number.isFinite(s.requestTimeoutMs) && s.requestTimeoutMs > 0 ? s.requestTimeoutMs : 60_000,
  };
}

export function reserveUsdForAgent(agent, settings) {
  return agent === settings.maxAgent ? settings.maxReserveUsd : settings.standardReserveUsd;
}

export function mergeUsage(prev = {}, next = {}) {
  const searches = Math.max(Number(prev?.searches ?? 0), Number(next?.searches ?? 0));
  return {
    input: Math.max(Number(prev?.input ?? 0), Number(next?.input ?? 0)),
    cachedInput: Math.max(Number(prev?.cachedInput ?? 0), Number(next?.cachedInput ?? 0)),
    output: Math.max(Number(prev?.output ?? 0), Number(next?.output ?? 0)),
    ...(searches > 0 ? { searches } : {}),
  };
}

export function hasObservedUsage(usage, explicitFlag) {
  if (explicitFlag === false) return false;
  if (explicitFlag === true) return true;
  if (!usage || typeof usage !== "object") return false;
  return Number(usage.input ?? 0) > 0 || Number(usage.output ?? 0) > 0 || Number(usage.cachedInput ?? 0) > 0 || Number(usage.searches ?? 0) > 0;
}

export function priceGemini(cfg, model, usage) {
  return costFromIterations(cfg.providers.gemini, model, usage ?? {});
}

export function rollingCycleStartIso(now, days = 31) {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

export function checkGeminiRoute(cfg, {
  lane = "night-research",
  entries,
  closures,
  now,
  extraReserveUsd = 0,
  monthlyCeilingUsd = null,
  forceProvider = undefined,
} = {}) {
  const decision = route(lane, {
    lanes: cfg.lanes,
    grants: cfg.grants,
    entries,
    closures,
    providers: cfg.providers,
    policy: cfg.policy,
    now,
    extraReserveUsd,
    ...(forceProvider ? { forceProvider } : {}),
  });
  if (decision.provider === "gemini" && Number.isFinite(monthlyCeilingUsd) && monthlyCeilingUsd > 0) {
    // Google AI Ultra credits renew on the account's activation anniversary, not
    // necessarily the 1st of the calendar month. Enforce the Deep Research ceiling
    // against BOTH the calendar month AND a rolling 31-day window so back-to-back
    // spend across a month boundary cannot exceed a single renewal cycle's allocation.
    const calSpent = spendSince(entries, "gemini", monthStartIso(now));
    const rollingSpent = spendSince(entries, "gemini", rollingCycleStartIso(now, 31));
    const spent = Math.max(calSpent, rollingSpent);
    const needed = extraReserveUsd;
    if (spent + needed > monthlyCeilingUsd) {
      return {
        ...decision,
        provider: null,
        reasons: [
          ...decision.reasons,
          `${lane} 31-day/monthly ceiling $${monthlyCeilingUsd} reached ($${spent.toFixed(2)} + $${needed} estimate; preserves headroom below $100 cycle cap)`,
        ],
      };
    }
  }
  return decision;
}

export function ledgerHasReservation(entries, reservationId) {
  return entries.some((e) => e?.reservation && e.reservationId === reservationId);
}

export function ledgerHasSettlement(entries, reservationId) {
  return entries.some((e) => e?.reconcilesReservationId === reservationId);
}

const BRIEF_PRODUCED_STATES = new Set(["completed", "incomplete", "budget_exceeded"]);

// A crash after the ledger settlement and before the status checkpoint leaves
// the item `running` or `cancelling`. Adopt the settlement instead of polling
// the interaction back into `submission_unknown` and settling it again.
function outcomeFromSettlement(entry) {
  const err = entry?.error;
  if (typeof err === "string" && err.startsWith("reconciled_")) {
    const outcome = err.slice("reconciled_".length);
    if (outcome === "canceled") return "cancelled";
    if (VALID_RECONCILE_OUTCOMES.includes(outcome) || TERMINAL_TOPIC.has(outcome)) return outcome;
  }
  if (err === "timeout") return "timed_out";
  if (typeof err === "string" && TERMINAL_TOPIC.has(err)) return err === "canceled" ? "cancelled" : err;
  if (err == null || err === "" || err === "completed") return "completed";
  return "failed";
}

function statusFromSettlement(item, settledEntry) {
  if (typeof item.remoteStatus === "string" && TERMINAL_TOPIC.has(item.remoteStatus)) return item.remoteStatus;
  return outcomeFromSettlement(settledEntry);
}

function briefDirectoryForTicket(ticket, runsDir) {
  if (!ticket?.id || !runsDir) return null;
  const slug = ticket.repo == null && ticket.ghRepo == null
    ? "global"
    : repoSlug(ticket.repo ?? ticket.ghRepo ?? "global");
  return join(runsDir, slug, String(ticket.id));
}

function readJsonIfFile(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

// A crash can leave the report on disk while the checkpoint still has briefDir null.
// Point the checkpoint at that directory and copy its metadata. Never rewrite the report.
function reattachExistingBrief(item, ticket, runsDir) {
  const candidates = [];
  if (typeof item?.briefDir === "string" && item.briefDir) candidates.push(item.briefDir);
  const canonical = briefDirectoryForTicket(ticket, runsDir);
  if (canonical && !candidates.includes(canonical)) candidates.push(canonical);
  for (const dir of candidates) {
    if (!existsSync(join(dir, "brief.md"))) continue;
    const meta = readJsonIfFile(join(dir, "meta.json"));
    if (meta?.id && ticket?.id && meta.id !== ticket.id) continue;
    item.briefDir = dir;
    if (meta && typeof meta === "object") {
      if (item.citedUrlCount == null && Number.isFinite(Number(meta.citedUrlCount))) item.citedUrlCount = Number(meta.citedUrlCount);
      if (item.discoveredUrlCount == null && Number.isFinite(Number(meta.discoveredUrlCount))) item.discoveredUrlCount = Number(meta.discoveredUrlCount);
      if ((item.remoteStatus == null || item.remoteStatus === "") && typeof meta.remoteStatus === "string" && meta.remoteStatus) item.remoteStatus = meta.remoteStatus;
      if (!item.interactionId && typeof meta.interactionId === "string" && meta.interactionId) item.interactionId = meta.interactionId;
    }
    return dir;
  }
  return null;
}

function settledCostUsd(entry, item) {
  const fromEntry = Number(entry?.costUsd);
  if (entry && Number.isFinite(fromEntry) && fromEntry >= 0) return fromEntry;
  const fromItem = Number(item?.costUsd);
  if (Number.isFinite(fromItem) && fromItem >= 0) return fromItem;
  return 0;
}

export function writeTerminalBriefForItem({
  item,
  ticket,
  itemAgent,
  extraBriefMeta = {},
  writeBriefFn = writeBrief,
  errorText = null,
}) {
  if (BRIEF_PRODUCED_STATES.has(item.remoteStatus)) return null;
  if (item.status === "completed") {
    const label = String(item.title || item.researchPrompt || item.question || ticket.id).replace(/\s+/g, " ").trim().slice(0, 120);
    const target = ticket.ghRepo ?? ticket.repo ?? item.repo ?? "global";
    const cost = Number(item.costUsd ?? 0).toFixed(4);
    const body = [
      `VERDICT: Deep research reconciled as completed: ${label}`,
      ``,
      `FINDINGS:`,
      `- [medium] ${target} — Operator reconciled \`${ticket.id}\` as \`completed\` (settled $${cost}).`,
      ``,
      `SKIPPED: no remote text recovered`,
    ].join("\n");
    const brief = writeBriefFn({
      ticket,
      decision: { provider: "gemini", reasons: ["operator reconciled as completed"] },
      model: itemAgent,
      usage: item.usage ?? null,
      costUsd: item.costUsd ?? 0,
      text: body,
      keySource: "worker",
      extra: {
        ...extraBriefMeta,
        ...(item.interactionId ? { interactionId: item.interactionId } : {}),
        status: item.status,
        reconciled: true,
      },
    });
    item.briefDir = brief.dir;
    return brief;
  }
  const isSkipped = item.status === "skipped";
  const reason = errorText ?? item.error ?? item.status;
  const brief = writeBriefFn({
    ticket,
    decision: { provider: isSkipped ? null : "gemini", reasons: [String(reason)] },
    model: itemAgent,
    usage: item.usage ?? null,
    costUsd: item.costUsd ?? 0,
    error: String(reason),
    keySource: isSkipped ? undefined : "worker",
    extra: {
      ...extraBriefMeta,
      ...(item.interactionId ? { interactionId: item.interactionId } : {}),
      status: item.status,
    },
  });
  item.briefDir = brief.dir;
  return brief;
}

export async function advanceDeepResearchItem(item, ctx) {
  const {
    lane,
    ticket,
    cfg,
    settings,
    tickNow,
    readLedgerFn,
    readClosuresFn,
    appendLedgerFn,
    closeProviderFn,
    writeBriefFn,
    geminiFn,
    persistFn,
    formatBriefFn,
    briefReason,
    extraBriefMeta = {},
    privateRepos = [],
    forceProvider = undefined,
    label = `${lane} ${ticket.id}`,
    log = () => {},
    writeTerminalErrorBrief = false,
    runsDir = RUNS_DIR,
  } = ctx;

  if (TERMINAL_TOPIC.has(item.status)) return false;

  const itemAgent = item.agent ?? settings.deepResearchAgent;
  const itemReserve = Number.isFinite(item.reserveUsd) && item.reserveUsd > 0
    ? item.reserveUsd
    : reserveUsdForAgent(itemAgent, settings);
  const resPrefix = lane === "deep-research" ? "dr-res-" : "nr-res-";
  const resId = item.reservationId ?? `${resPrefix}${ticket.id}`;
  item.reservationId = resId;

  const settleItemLedger = ({ costUsd, error = null, discoveredUrlCount = null }) => {
    item.reservationId = resId;
    if (item.ledgerSettled || ledgerHasSettlement(readLedgerFn(), resId)) {
      item.ledgerSettled = true;
      return;
    }
    appendLedgerFn({
      id: ticket.id,
      lane,
      repo: ticket.repo ?? item.repo ?? null,
      provider: "gemini",
      model: itemAgent,
      ...(item.interactionId ? { interactionId: item.interactionId } : {}),
      reconcilesReservationId: resId,
      ...(discoveredUrlCount !== null ? { discoveredUrlCount } : {}),
      ...(error ? { error } : {}),
      usage: item.usage ?? null,
      costUsd,
    });
    item.ledgerSettled = true;
  };

  const maybeWriteErrorBrief = (fallbackMsg = null) => {
    if (!writeTerminalErrorBrief) return;
    writeTerminalBriefForItem({
      item,
      ticket,
      itemAgent,
      extraBriefMeta,
      writeBriefFn,
      errorText: fallbackMsg,
    });
  };

  const finalizeWithBrief = (pollRes, finalStatus = "completed") => {
    const usagePresent = hasObservedUsage(pollRes.usage, pollRes.hasUsage);
    const cost = usagePresent ? priceGemini(cfg, itemAgent, item.usage) : 0;
    const reportBody = pollRes.text || `(Interaction ended with status \`${finalStatus}\` and no final text.)`;
    const cited = Array.isArray(pollRes.citedUrls) ? pollRes.citedUrls : (pollRes.urls ?? []);
    const discovered = Array.isArray(pollRes.discoveredUrls) ? pollRes.discoveredUrls : [];
    const briefText = formatBriefFn({
      item,
      reportText: reportBody,
      urls: pollRes.urls ?? [],
      citedUrls: cited,
      discoveredUrls: discovered,
      agent: itemAgent,
      interactionId: item.interactionId,
    });
    const brief = writeBriefFn({
      ticket,
      decision: { provider: "gemini", reasons: [`${briefReason} (${finalStatus})`] },
      model: itemAgent,
      usage: item.usage,
      costUsd: cost,
      text: briefText,
      keySource: "worker",
      extra: {
        ...extraBriefMeta,
        interactionId: item.interactionId,
        citedUrlCount: cited.length,
        discoveredUrlCount: (pollRes.urls ?? []).length,
        remoteStatus: finalStatus,
        ...(usagePresent ? {} : { usageOmitted: true }),
      },
    });
    item.briefDir = brief.dir;
    item.citedUrlCount = cited.length;
    item.discoveredUrlCount = (pollRes.urls ?? []).length;
    item.finishedAt = tickNow.toISOString();
    if (usagePresent) {
      item.costUsd = cost;
      settleItemLedger({
        costUsd: cost,
        discoveredUrlCount: (pollRes.urls ?? []).length,
        ...(finalStatus !== "completed" ? { error: finalStatus } : {}),
      });
      item.status = finalStatus;
    } else {
      // Terminal response omitted final usage: preserve the brief and confirmed
      // remote outcome while retaining the reservation hold until reconciled.
      item.remoteStatus = finalStatus;
      item.status = "submission_unknown";
      item.error = `${finalStatus} interaction omitted final usage; brief written and reservation retained pending reconciliation`;
    }
    persistFn();
    log(`${label}: ${item.status}${item.slug ? ` ${item.slug}` : ""} -> ${brief.dir}/brief.md`);
  };

  // Crash during dr_start POST: outcome is unknown. Never blindly resubmit
  // and never release the held reservation at $0.
  if (item.status === "submitting" && !item.interactionId) {
    item.status = "submission_unknown";
    item.error = "process restarted while dr_start submission was in flight; reservation retained pending reconciliation";
    item.finishedAt = tickNow.toISOString();
    maybeWriteErrorBrief();
    persistFn();
    return true;
  }

  if (item.status === "pending") {
    const entriesNow = readLedgerFn();
    const alreadySettled = Boolean(item.ledgerSettled || ledgerHasSettlement(entriesNow, resId));
    if (alreadySettled) {
      const settledEntry = entriesNow.find((e) => e?.reconcilesReservationId === resId);
      item.ledgerSettled = true;
      item.costUsd = Number.isFinite(Number(settledEntry?.costUsd)) ? Number(settledEntry.costUsd) : 0;
      item.status = settledEntry?.error === "skipped_before_submit" ? "skipped" : "failed";
      item.error = settledEntry?.error
        ? `recovered settled ledger state (${settledEntry.error})`
        : "recovered settled ledger state";
      item.finishedAt = tickNow.toISOString();
      maybeWriteErrorBrief();
      persistFn();
      return true;
    }

    const hasExistingHold = ledgerHasReservation(entriesNow, resId);
    // Reuse existing hold on restart after interrupted ledger append instead of double-counting it;
    // still preserves the shared $2 Gemini buffer via extraReserveUsd.
    const extraReserveUsd = hasExistingHold ? 0 : itemReserve;
    const decision = checkGeminiRoute(cfg, {
      lane,
      entries: entriesNow,
      closures: readClosuresFn(),
      now: tickNow,
      extraReserveUsd,
      monthlyCeilingUsd: settings.monthlyCeilingUsd,
      ...(forceProvider ? { forceProvider } : {}),
    });
    if (decision.provider !== "gemini") {
      item.status = "skipped";
      item.error = decision.reasons.join("; ") || "gemini cap reached";
      item.finishedAt = tickNow.toISOString();
      if (hasExistingHold) settleItemLedger({ costUsd: 0, error: "skipped_before_submit" });
      maybeWriteErrorBrief();
      persistFn();
      return true;
    }

    const safePrompt = sanitizePublicResearchPrompt(item.researchPrompt, {
      privateRepos,
      privateRepoPrefixes: cfg?.nightResearch?.privateRepoPrefixes ?? [],
    });
    if (!safePrompt) {
      item.status = "skipped";
      item.error = "researchPrompt failed public-safe gate before submission";
      item.finishedAt = tickNow.toISOString();
      if (hasExistingHold) settleItemLedger({ costUsd: 0, error: "skipped_before_submit" });
      maybeWriteErrorBrief();
      persistFn();
      return true;
    }

    // 1. Persist deterministic reservationId + `submitting` checkpoint BEFORE
    //    appending to ledger or calling dr_start, and skip ledger append if
    //    already recorded during an earlier interrupted pass.
    item.reserveUsd = itemReserve;
    if (!hasExistingHold) {
      persistFn();
      appendLedgerFn({
        id: ticket.id,
        lane,
        repo: ticket.repo ?? item.repo ?? null,
        provider: "gemini",
        model: itemAgent,
        reservation: true,
        reservationId: resId,
        costUsd: itemReserve,
      });
    }

    item.status = "submitting";
    persistFn();

    let startRes;
    try {
      startRes = await geminiFn("dr_start", {
        prompt: safePrompt,
        agent: itemAgent,
      });
    } catch (e) {
      startRes = {
        ok: false,
        status: 0,
        error: String(e?.message ?? e),
        ...(e?.preSubmit ? { preSubmit: true } : {}),
      };
    }

    if (!startRes.ok) {
      if (isQuotaRefusal(startRes.status, startRes.error ?? "")) {
        closeProviderFn("gemini", "quota", nextRenewal(cfg, "gemini"));
      }
      const confirmedRejected = Boolean(startRes.preSubmit)
        || CONFIRMED_PRE_ACCEPTANCE_STATUS.has(Number(startRes.status))
        || isQuotaRefusal(startRes.status, startRes.error ?? "");
      if (confirmedRejected) {
        item.usage = mergeUsage(item.usage, startRes.usage);
        item.costUsd = priceGemini(cfg, itemAgent, item.usage);
        item.status = "failed";
        item.error = startRes.error ?? `dr_start HTTP ${startRes.status}`;
        item.finishedAt = tickNow.toISOString();
        settleItemLedger({
          costUsd: item.costUsd,
          error: startRes.status || (startRes.preSubmit ? "pre_submit_error" : "dr_start_rejected"),
        });
      } else {
        // Ambiguous transport/5xx failure: remote job may have been accepted.
        // Retain reservation and mark submission_unknown; do NOT resubmit or release at $0.
        item.status = "submission_unknown";
        item.error = `ambiguous dr_start outcome (${startRes.error ?? `HTTP ${startRes.status}`}); reservation retained`;
        item.finishedAt = tickNow.toISOString();
      }
      maybeWriteErrorBrief();
      persistFn();
      return true;
    }

    item.interactionId = startRes.id;
    item.startedAt = tickNow.toISOString();
    item.status = "running";
    item.usage = mergeUsage(item.usage, startRes.usage);
    persistFn();
    log(`${label}: started${item.slug ? ` ${item.slug}` : ""} (${item.interactionId})`);
    return true;
  }

  if (item.status === "running" || item.status === "cancelling") {
    const entriesNow = readLedgerFn();
    if (item.ledgerSettled || ledgerHasSettlement(entriesNow, resId)) {
      const settledEntry = entriesNow.find((e) => e?.reconcilesReservationId === resId);
      item.ledgerSettled = true;
      if (settledEntry && Number.isFinite(Number(settledEntry.costUsd))) item.costUsd = Number(settledEntry.costUsd);
      const recoveredStatus = statusFromSettlement(item, settledEntry);
      const attached = reattachExistingBrief(item, ticket, runsDir);
      item.status = recoveredStatus;
      if (!item.finishedAt) item.finishedAt = tickNow.toISOString();
      item.error = settledEntry?.error
        ? `recovered settled ledger state (${settledEntry.error})`
        : "recovered settled ledger state";
      if (!attached && !BRIEF_PRODUCED_STATES.has(item.status)) maybeWriteErrorBrief();
      persistFn();
      return true;
    }
  }

  if (item.status === "running" && item.interactionId) {
    const elapsedMs = tickNow.getTime() - new Date(item.startedAt ?? tickNow.toISOString()).getTime();
    if (elapsedMs > settings.maxWaitMinutes * 60_000) {
      item.status = "cancelling";
      item.error = `exceeded maxWaitMinutes (${settings.maxWaitMinutes}m)`;
      persistFn();
    }
  }

  if (item.status === "cancelling" && item.interactionId) {
    let cancelRes;
    try {
      cancelRes = await geminiFn("dr_cancel", { id: item.interactionId });
    } catch (e) {
      cancelRes = { ok: false, status: 0, error: String(e?.message ?? e) };
    }
    const cancelHasUsage = cancelRes.ok && hasObservedUsage(cancelRes.usage, cancelRes.hasUsage);
    if (cancelRes.ok) {
      item.usage = mergeUsage(item.usage, cancelRes.usage);
      if (TERMINAL_REMOTE_STATE.has(cancelRes.state) && cancelHasUsage) {
        item.costUsd = priceGemini(cfg, itemAgent, item.usage);
        item.status = "timed_out";
        item.finishedAt = tickNow.toISOString();
        settleItemLedger({ costUsd: item.costUsd, error: "timeout" });
        maybeWriteErrorBrief();
        persistFn();
        return true;
      }
    }
    let statusRes;
    try {
      statusRes = await geminiFn("dr_status", { id: item.interactionId });
    } catch (e) {
      statusRes = { ok: false, status: 0, error: String(e?.message ?? e) };
    }
    if (statusRes.ok) {
      const statusHasUsage = hasObservedUsage(statusRes.usage, statusRes.hasUsage);
      item.usage = mergeUsage(item.usage, statusRes.usage);
      if (statusRes.state === "completed") {
        finalizeWithBrief(statusRes, "completed");
        return true;
      }
      if (statusRes.state === "incomplete" || statusRes.state === "budget_exceeded") {
        finalizeWithBrief(statusRes, statusRes.state);
        return true;
      }
      if (TERMINAL_REMOTE_STATE.has(statusRes.state)) {
        if (statusHasUsage) {
          item.costUsd = priceGemini(cfg, itemAgent, item.usage);
          item.status = "timed_out";
          item.finishedAt = tickNow.toISOString();
          settleItemLedger({ costUsd: item.costUsd, error: "timeout" });
        } else {
          // Terminal state confirmed without final usage: retain reservation until reconciled.
          item.status = "submission_unknown";
          item.error = `cancelled interaction returned no final usage (${statusRes.state}); reservation retained pending reconciliation`;
          item.finishedAt = tickNow.toISOString();
        }
        maybeWriteErrorBrief();
        persistFn();
        return true;
      }
    } else if ((cancelRes.ok && TERMINAL_REMOTE_STATE.has(cancelRes.state)) || (Number(cancelRes.status) === 404 && Number(statusRes.status) === 404)) {
      // Cancelled without final usage, or expired/deleted (404): retain hold for reconciliation.
      item.status = "submission_unknown";
      item.error = Number(cancelRes.status) === 404
        ? "timed-out interaction returned HTTP 404 on cancel and status; reservation retained pending reconciliation"
        : "cancelled interaction omitted final usage and follow-up status failed; reservation retained pending reconciliation";
      item.finishedAt = tickNow.toISOString();
      maybeWriteErrorBrief();
      persistFn();
      return true;
    }

    item.cancelAttempts = (item.cancelAttempts ?? 0) + 1;
    item.lastCancelError = cancelRes.error ?? `dr_cancel HTTP ${cancelRes.status}`;
    const permanentAccessDenied = Number(cancelRes.status) === 403 && Number(statusRes.status) === 403;
    if (permanentAccessDenied || item.cancelAttempts >= MAX_CANCEL_ATTEMPTS) {
      item.status = "submission_unknown";
      item.error = permanentAccessDenied
        ? "timed-out interaction returned HTTP 403 on cancel and status; reservation and interactionId retained pending reconciliation"
        : `cancellation failed after ${item.cancelAttempts} attempts (${item.lastCancelError}); reservation and interactionId retained pending reconciliation`;
      item.finishedAt = tickNow.toISOString();
      maybeWriteErrorBrief();
    }
    persistFn();
    return true;
  }

  if (item.status === "running" && item.interactionId) {
    let pollRes;
    try {
      pollRes = await geminiFn("dr_status", { id: item.interactionId });
    } catch (e) {
      pollRes = { ok: false, status: 0, error: String(e?.message ?? e) };
    }
    if (!pollRes.ok) {
      if (isQuotaRefusal(pollRes.status, pollRes.error ?? "")) {
        closeProviderFn("gemini", "quota", nextRenewal(cfg, "gemini"));
      }
      if (Number(pollRes.status) === 404) {
        // HTTP 404 carries no final billing usage: retain reservation for operator reconciliation.
        item.status = "submission_unknown";
        item.error = pollRes.error ?? "dr_status HTTP 404 without final usage; reservation retained pending reconciliation";
        item.finishedAt = tickNow.toISOString();
        maybeWriteErrorBrief();
        persistFn();
        return true;
      }
      item.lastPollError = pollRes.error ?? `dr_status HTTP ${pollRes.status}`;
      persistFn();
      return true;
    }

    item.lastPollError = null;
    item.usage = mergeUsage(item.usage, pollRes.usage);
    if (pollRes.state === "completed") {
      finalizeWithBrief(pollRes, "completed");
    } else if (pollRes.state === "incomplete" || pollRes.state === "budget_exceeded") {
      finalizeWithBrief(pollRes, pollRes.state);
    } else if (["failed", "cancelled", "canceled"].includes(pollRes.state)) {
      if (hasObservedUsage(pollRes.usage, pollRes.hasUsage)) {
        const cost = priceGemini(cfg, itemAgent, item.usage);
        item.costUsd = cost;
        item.status = pollRes.state === "canceled" ? "cancelled" : pollRes.state;
        item.error = `interaction ${pollRes.state}`;
        item.finishedAt = tickNow.toISOString();
        settleItemLedger({ costUsd: cost, error: item.status });
      } else {
        item.status = "submission_unknown";
        item.error = `interaction ${pollRes.state} without final usage; reservation retained pending reconciliation`;
        item.finishedAt = tickNow.toISOString();
      }
      maybeWriteErrorBrief();
      persistFn();
    } else {
      persistFn();
    }
    return true;
  }

  return false;
}

export function reconcileDeepResearchItem(item, {
  lane,
  ticket,
  defaultAgent,
  outcome = null,
  costUsd = 0,
  appendLedgerFn = appendLedger,
  readLedgerFn = null,
  writeBriefFn = writeBrief,
  extraBriefMeta = {},
  writeTerminalErrorBrief = false,
  runsDir = RUNS_DIR,
  now = new Date(),
}) {
  if (outcome !== null && !VALID_RECONCILE_OUTCOMES.includes(outcome)) {
    throw new Error(`--outcome must be one of: ${VALID_RECONCILE_OUTCOMES.join(", ")}`);
  }
  if (!Number.isFinite(costUsd) || costUsd < 0) {
    throw new Error("--cost-usd must be a non-negative number");
  }
  if (item.status !== "submission_unknown") {
    throw new Error(`${lane === "deep-research" ? `job ${ticket.id}` : `topic ${item.slug}`} is ${item.status}, not submission_unknown`);
  }
  const settledEntry = item.reservationId && typeof readLedgerFn === "function"
    ? (readLedgerFn() ?? []).find((e) => e?.reconcilesReservationId === item.reservationId) ?? null
    : null;
  const alreadySettled = Boolean(item.ledgerSettled) || Boolean(settledEntry);
  // The ledger settlement is authoritative. A later reconcile call must not
  // replace its outcome or cost with the caller's arguments.
  const resolvedOutcome = alreadySettled
    ? (settledEntry ? outcomeFromSettlement(settledEntry) : (VALID_RECONCILE_OUTCOMES.includes(item.remoteStatus) ? item.remoteStatus : "completed"))
    : (outcome ?? (VALID_RECONCILE_OUTCOMES.includes(item.remoteStatus) ? item.remoteStatus : "cancelled"));
  const resolvedCost = alreadySettled ? settledCostUsd(settledEntry, item) : costUsd;
  if (!alreadySettled) {
    appendLedgerFn({
      id: ticket.id,
      lane,
      repo: ticket.repo ?? item.repo ?? null,
      provider: "gemini",
      model: defaultAgent,
      ...(item.reservationId ? { reconcilesReservationId: item.reservationId } : {}),
      ...(resolvedOutcome === "completed" ? {} : { error: `reconciled_${resolvedOutcome}` }),
      reconciled: true,
      usage: item.usage ?? null,
      costUsd: resolvedCost,
    });
  }
  item.ledgerSettled = true;
  item.status = resolvedOutcome;
  item.costUsd = resolvedCost;
  item.finishedAt = now.toISOString();
  item.error = resolvedOutcome === "completed" ? null : `operator reconciled as ${resolvedOutcome}`;
  const preservedBrief = alreadySettled ? reattachExistingBrief(item, ticket, runsDir) : null;
  if (writeTerminalErrorBrief && !preservedBrief) {
    writeTerminalBriefForItem({
      item,
      ticket,
      itemAgent: defaultAgent,
      extraBriefMeta,
      writeBriefFn,
      errorText: item.error ?? `operator reconciled as ${resolvedOutcome}`,
    });
  }
  return resolvedOutcome;
}
