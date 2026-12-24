// Status and the monthly lane report.
import { loadConfig } from "./config.mjs";
import { readLedger, readClosures, spendSince, effectiveLedgerEntries, monthStartIso, dayStartIso } from "./ledger.mjs";
import { urgentProviders, grantRemaining, grantExpiry, providerOpen, rankKeySlots, route } from "./router.mjs";
import { listBriefs } from "./brief.mjs";
import { pending } from "./queue.mjs";
import { keyStatus, providerKeyFields } from "./keys.mjs";
import { calculateCredits } from "./credits.mjs";

// Lanes removed from config/lanes.json whose historical ledger rows and briefs
// stay reportable after retirement (2026-12-17 and 2026-12-17b amendments).
export const RETIRED_LANES = ["fix", "rail-health"];

export function status({ withKeys = false, cfg = loadConfig(), entries = readLedger(), closures = readClosures(), now = new Date(), creditSnapshots } = {}) {
  const urgent = urgentProviders(cfg.grants, entries, cfg.policy, now);
  const providers = {};
  for (const p of ["openai", "anthropic", "gemini"]) {
    const pcfg = cfg.providers[p];
    const u = urgent.get(p) ?? null;
    const burn = Boolean(u && !u.capped && pcfg.urgentBurn?.model);
    const activeModel = burn ? pcfg.urgentBurn.model : pcfg.model;
    const activeTier = burn
      ? (pcfg.urgentBurn.serviceTier ?? pcfg.urgentBurn.speed ?? pcfg.thinkingLevel ?? null)
      : (pcfg.serviceTier ?? pcfg.speed ?? pcfg.thinkingLevel ?? null);
    const activeReasoning = burn
      ? (pcfg.urgentBurn.reasoning ?? pcfg.urgentBurn.effort ?? pcfg.reasoning ?? pcfg.effort ?? null)
      : (pcfg.reasoning ?? pcfg.effort ?? null);
    const keySlots = pcfg?.keyField
      ? rankKeySlots(p, providerKeyFields(cfg, p), { grants: cfg.grants, entries, now })
      : [];
    providers[p] = {
      model: pcfg.model,
      activeModel,
      ...(activeTier ? { activeTier } : {}),
      ...(activeReasoning ? { activeReasoning } : {}),
      urgentBurnProfile: burn,
      open: providerOpen(p, { closures, entries, providers: cfg.providers, now }),
      monthSpendUsd: +spendSince(entries, p, monthStartIso(now)).toFixed(4),
      todaySpendUsd: +spendSince(entries, p, dayStartIso(now)).toFixed(4),
      cap: pcfg.monthlyCapUsd ?? null,
      urgent: u,
      keySlots,
    };
  }
  const grants = cfg.grants.map((g) => ({
    id: g.id,
    provider: g.provider,
    amountUsd: g.amountUsd,
    expires: grantExpiry(g, now)?.slice(0, 10) ?? g.expires,
    stacks: g.stacks,
    estRemainingUsd: +grantRemaining(g, entries, now, cfg.grants).toFixed(2),
    balanceBasis: "nominal-minus-local-estimate; unreconciled, not available credit",
    expiryBasis: "legacy routing projection; not evidence of issuance or renewal",
  }));
  const lanes = {};
  for (const lane of Object.keys(cfg.lanes)) {
    const d = route(lane, { lanes: cfg.lanes, grants: cfg.grants, entries, closures, providers: cfg.providers, policy: cfg.policy, now });
    lanes[lane] = { provider: d.provider, primary: d.primary, reasons: d.reasons };
  }
  const credits = calculateCredits({ cfg, entries, now, ...(creditSnapshots === undefined ? {} : { snapshots: creditSnapshots }) });
  const out = { now: now.toISOString(), providers, grants, credits, lanes, queue: pending().length, unreadBriefs: listBriefs({ unreadOnly: true }).length };
  if (withKeys) {
    const keys = keyStatus(cfg, { probeOp: false });
    for (const p of ["openai", "anthropic", "gemini"]) {
      const order = providers[p].keySlots;
      if (keys[p]) keys[p].slotOrder = order;
      order.forEach((field, idx) => {
        const row = field === cfg.providers[p]?.keyField ? keys[p] : keys[field];
        if (row) row.slotRank = idx + 1;
      });
    }
    out.keys = keys;
  }
  return out;
}

export function formatStatus(s) {
  const L = [];
  L.push(`api-oracle status @ ${s.now}`);
  for (const [p, v] of Object.entries(s.providers)) {
    const u = v.urgent ? ` URGENT: grant ${v.urgent.grant} expires ${v.urgent.expires}, est $${v.urgent.remainingUsd.toFixed(2)} left, today $${v.urgent.todaySpendUsd.toFixed(2)}${v.urgent.capped ? " (daily cap hit)" : v.urgent.dailyCapUsd === null ? " (no daily cap in urgent window)" : ""}` : "";
    const tierBits = [v.activeReasoning, v.activeTier].filter(Boolean).join("/");
    const modelLabel = v.urgentBurnProfile && v.activeModel !== v.model
      ? `${v.model} → urgent ${v.activeModel}${tierBits ? ` (${tierBits})` : ""}`
      : `${v.model}${tierBits ? ` (${tierBits})` : ""}`;
    L.push(`  ${p.padEnd(9)} ${v.open.open ? "open  " : "CLOSED"} month $${v.monthSpendUsd.toFixed(2)}${v.cap ? `/${v.cap}` : ""} today $${v.todaySpendUsd.toFixed(2)} model ${modelLabel}${v.open.open ? "" : ` · ${v.open.reason}`}${u}`);
  }
  L.push("grants (nominal minus LOCAL estimate; NOT verified available balances; expiry is legacy routing projection):");
  for (const g of s.grants) L.push(`  ${g.id.padEnd(20)} $${String(g.amountUsd).padEnd(7)} ${g.stacks ? "stacks" : `expires ${g.expires}`}  est remaining $${g.estRemainingUsd}`);
  if (s.credits) {
    L.push("account credit pacing — ADVISORY ONLY; caps unchanged; no shared hard admission:");
    for (const a of s.credits.accounts) L.push(`  ${a.accountId}: ${a.balanceKind} remaining ${a.remainingUsd === null ? "UNKNOWN" : `$${a.remainingUsd}`} · target ${a.targetUsdPerDay === null ? "UNKNOWN" : `$${a.targetUsdPerDay}/day`} · source ${a.source ?? "missing"} as-of ${a.asOf ?? "unknown"}${a.blockers.length ? ` · ${a.blockers.join(", ")}` : ""}`);
    L.push("  refresh: oracle credits import --file <sanitized.json> (docs/credit-pacing.md)");
  }
  L.push("lanes:");
  for (const [lane, v] of Object.entries(s.lanes)) L.push(`  ${lane.padEnd(17)} → ${v.provider ?? "SKIP"}${v.provider !== v.primary ? ` (primary ${v.primary})` : ""}${v.reasons.length ? `  [${v.reasons.join("; ")}]` : ""}`);
  L.push(`queue: ${s.queue} pending · unread briefs: ${s.unreadBriefs}`);
  if (s.keys) {
    L.push("keys:");
    const slotOrders = Object.entries(s.providers ?? {})
      .filter(([, v]) => Array.isArray(v?.keySlots) && v.keySlots.length > 1)
      .map(([p, v]) => `${p} ${v.keySlots.join(" → ")}`);
    if (slotOrders.length) L.push(`  slot order: ${slotOrders.join(" · ")}`);
    for (const [p, k] of Object.entries(s.keys)) {
      const cacheLabel = k.cached ? "ok" : k.serviceAccount === "ok" ? "bypassed (service-account ok)" : "missing (run: oracle keys sync)";
      const saLabel = k.serviceAccount && k.serviceAccount !== "none" ? ` · service-account ${k.serviceAccount}` : "";
      L.push(`  ${p.padEnd(9)} cache(${k.backend}) ${cacheLabel}${saLabel} · env ${k.envPresent ? "present (should be absent in interactive shells)" : "absent"}`);
    }
  }
  return L.join("\n");
}

export function monthlyReport(month = new Date().toISOString().slice(0, 7), { entries: injectedEntries = null, briefs: injectedBriefs = null } = {}) {
  const cfg = loadConfig();
  const effective = effectiveLedgerEntries(injectedEntries ?? readLedger());
  const entries = effective.filter((e) => !e.reservation && e.at.startsWith(month));
  const holds = effective.filter((e) => Boolean(e.reservation) && e.at.startsWith(month));
  const briefs = (injectedBriefs ?? listBriefs()).filter((b) => b.createdAt.startsWith(month));
  const lanes = {};
  // A retired lane gets a row (marked `retired`) only in a month that has its
  // historical entries, holds or briefs, so old spend stays attributed.
  const retired = RETIRED_LANES.filter((lane) => !cfg.lanes[lane] && [...entries, ...holds, ...briefs].some((x) => x.lane === lane));
  for (const lane of [...Object.keys(cfg.lanes), ...retired]) {
    const le = entries.filter((e) => e.lane === lane);
    const lh = holds.filter((e) => e.lane === lane);
    const lb = briefs.filter((b) => b.lane === lane);
    const rated = lb.filter((b) => b.rating);
    const useful = rated.filter((b) => b.rating === "useful").length;
    lanes[lane] = {
      ...(retired.includes(lane) ? { retired: true } : {}),
      runs: le.filter((e) => typeof e.costUsd === "number").length,
      costUsd: +le.reduce((a, e) => a + (e.costUsd ?? 0), 0).toFixed(9),
      ...(lh.length ? { unresolvedCommitmentsUsd: +lh.reduce((a, e) => a + (e.costUsd ?? 0), 0).toFixed(9) } : {}),
      rated: rated.length,
      usefulRate: rated.length ? +(useful / rated.length).toFixed(2) : null,
      refusals: le.filter((e) => e.refusal).length,
      skipped: le.filter((e) => e.skipped).length,
    };
  }
  const rawByProvider = {};
  for (const e of entries) if (typeof e.costUsd === "number") rawByProvider[e.provider] = (rawByProvider[e.provider] ?? 0) + e.costUsd;
  const byProvider = Object.fromEntries(Object.entries(rawByProvider).map(([p, v]) => [p, +v.toFixed(9)]));
  const rawHoldsByProvider = {};
  for (const h of holds) if (typeof h.costUsd === "number") rawHoldsByProvider[h.provider] = (rawHoldsByProvider[h.provider] ?? 0) + h.costUsd;
  const unresolvedCommitmentsByProvider = Object.fromEntries(Object.entries(rawHoldsByProvider).map(([p, v]) => [p, +v.toFixed(9)]));
  const firstMonth = !entries.length || entries[0].at.slice(0, 7) === month;
  return { month, byProvider, unresolvedCommitmentsByProvider, lanes, demotionActive: !firstMonth, policy: cfg.policy };
}
