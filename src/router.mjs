// Picks the provider for a lane from the locked routing table, provider
// closures, the Gemini cap, and urgent-burn grants. Pure: takes state in,
// returns a decision with reasons.
import { effectiveLedgerEntries, spendSince, monthStartIso, dayStartIso } from "./ledger.mjs";

// Locked rule 3 (amended 2026-10-30, 2026-11-22, and 2026-11-24): multimodal and
// Gemini Interactions API Deep Research never leave Gemini. vendor-doc-check may
// fall back to Claude web search. Enforced here, not only in config, so a config
// edit cannot quietly add a fallback to ux-explore, night-research, or deep-research.
export const GEMINI_ONLY = new Set(["ux-explore", "night-research", "deep-research"]);

// A Gemini call is refused when logged spend plus this reserve would cross
// the cap, so a single large call cannot push past it onto the card. Worst-case
// gemini-4-neon (1,048,576 input @ $3/1M + 65,536 output @ $15/1M = $4.13)
// fits inside $5.
export const GEMINI_CALL_RESERVE_USD = 5;

function daysUntil(iso, now) {
  if (!iso) return Infinity;
  return (new Date(iso).getTime() - now.getTime()) / 86_400_000;
}

export function grantPeriodStart(grant, now = new Date()) {
  if (grant.renewDay) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), grant.renewDay));
    if (d > now) d.setUTCMonth(d.getUTCMonth() - 1);
    return d;
  }
  if (grant.issuedAt) {
    const issued = new Date(grant.issuedAt);
    if (Number.isFinite(issued.getTime())) return issued;
  }
  // Non-renewing grants without issuedAt use a stable lifetime window so
  // historical charges prior to expiry remain counted across calendar months.
  return new Date(0);
}

// Effective expiry: a renewing grant expires at its next renewal, whatever
// a stale `expires` field says. Stacking grants never expire.
export function grantExpiry(grant, now = new Date()) {
  if (grant.stacks) return null;
  if (grant.renewDay) {
    const s = grantPeriodStart(grant, now);
    s.setUTCMonth(s.getUTCMonth() + 1);
    return s.toISOString();
  }
  return grant.expires ?? null;
}

function slotGrantExpiryMs(grant, now) {
  if (!grant || typeof grant !== "object") return null;
  if (!grant.stacks && grant.renewDay) {
    const iso = grantExpiry(grant, now);
    const ms = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof grant.expires === "string" && grant.expires.trim()) {
    const ms = Date.parse(grant.expires);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function compareGrantUrgency(a, b) {
  const aFinite = a.expMs !== null;
  const bFinite = b.expMs !== null;
  if (aFinite !== bFinite) return aFinite ? -1 : 1;
  if (!aFinite) return 0;
  if (a.expMs !== b.expMs) return a.expMs - b.expMs;
  return (a.stacks ? 1 : 0) - (b.stacks ? 1 : 0);
}

function grantWindowMs(grant, now) {
  const start = grantPeriodStart(grant, now).getTime();
  const exp = grantExpiry(grant, now);
  return { start, end: exp ? new Date(exp).getTime() : Infinity };
}

// Remaining per grant: in-period charges burn the earliest-expiring grant that
// was still open at the charge time (non-stacking before stacking on ties).
// Charges carrying a `keySlot` matching a provider grant's `keyField` attribute
// to that slot's grants first; untagged charges cascade across all grants for
// the provider in expiry order. A charge at or after a grant's expiry falls
// through to a later grant; pre-expiry charges stay attributed to the grant
// that was active when charged even after `now` passes its expiry.
export function remainingByGrant(grants, entries, now = new Date()) {
  const out = new Map();
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const byProvider = new Map();
  for (const g of grants) (byProvider.get(g.provider) ?? byProvider.set(g.provider, []).get(g.provider)).push(g);
  const effective = effectiveLedgerEntries(entries ?? []);
  for (const [provider, list] of byProvider) {
    const ordered = list
      .map((g, index) => ({ g, index, expMs: slotGrantExpiryMs(g, nowDate), stacks: g.stacks === true }))
      .sort((a, b) => compareGrantUrgency(a, b) || (a.index - b.index));
    const windows = new Map(ordered.map(({ g }) => [g.id, grantWindowMs(g, nowDate)]));
    const left = new Map(ordered.map(({ g }) => [g.id, Math.max(0, Number(g.amountUsd ?? 0))]));
    const slotSet = new Set(ordered.map(({ g }) => g.keyField).filter((f) => typeof f === "string" && f));
    const charges = effective
      .filter((e) => e.provider === provider && typeof e.costUsd === "number" && e.costUsd > 0)
      .map((e, i) => ({ e, i, at: Number.isFinite(Date.parse(e.at ?? "")) ? Date.parse(e.at) : nowMs }))
      .sort((a, b) => a.at - b.at || a.i - b.i);

    const allocate = ({ e, at }, targets) => {
      let remain = e.costUsd;
      for (const { g } of targets) {
        if (remain <= 0) break;
        const w = windows.get(g.id);
        const room = left.get(g.id);
        if (room <= 0) continue;
        const duringGrant = at >= w.start && at < w.end;
        // An unsettled hold is a commitment against grants open now, even when
        // its stamp falls outside this period. It still cannot land on a grant
        // that has already expired.
        const liveHold = e.reservation === true && nowMs >= w.start && nowMs < w.end;
        if (!duringGrant && !liveHold) continue;
        const take = Math.min(remain, room);
        left.set(g.id, room - take);
        remain -= take;
      }
    };

    const tagged = [];
    const untagged = [];
    for (const c of charges) {
      if (typeof c.e.keySlot === "string" && slotSet.has(c.e.keySlot)) tagged.push(c);
      else untagged.push(c);
    }
    for (const c of tagged) {
      allocate(c, ordered.filter(({ g }) => g.keyField === c.e.keySlot));
    }
    for (const c of untagged) {
      allocate(c, ordered);
    }
    for (const { g } of ordered) out.set(g.id, Math.max(0, left.get(g.id)));
  }
  return out;
}

// Rank a provider's configured candidate key slots [keyField, ...backupKeyFields]
// by each slot's most urgent active grant (not at or past `expires` and with
// positive remaining nominal balance, if tracked):
//   1. Active finite `expires` before `expires: null` (or no grant metadata).
//   2. Earliest `expires` date first.
//   3. `stacks === false` (non-stacking) before `stacks === true` on equal expiry.
//   4. Deterministic fallback to configured candidate order on ties.
export function rankKeySlots(provider, candidateFields, { grants = [], entries = null, now = new Date() } = {}) {
  const candidates = Array.isArray(candidateFields) ? [...candidateFields] : [];
  if (candidates.length <= 1) return candidates;
  const providerGrants = (Array.isArray(grants) ? grants : []).filter((g) => g && g.provider === provider);
  if (!providerGrants.length) return candidates;

  const candidateSet = new Set(candidates);
  const slotGrants = providerGrants.filter((g) => typeof g.keyField === "string" && candidateSet.has(g.keyField));
  if (!slotGrants.length) return candidates;

  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const remaining = Array.isArray(entries) ? remainingByGrant(providerGrants, entries, nowDate) : null;

  const bestBySlot = new Map();
  for (const g of slotGrants) {
    const expMs = slotGrantExpiryMs(g, nowDate);
    if (expMs !== null && expMs <= nowMs) continue;
    if (remaining) {
      const left = remaining.get(g.id);
      if (typeof left === "number" && left <= 0) continue;
    } else if (typeof g.amountUsd === "number" && g.amountUsd <= 0) {
      continue;
    }
    const rank = { expMs, stacks: g.stacks === true };
    const prev = bestBySlot.get(g.keyField);
    if (!prev || compareGrantUrgency(rank, prev) < 0) {
      bestBySlot.set(g.keyField, rank);
    }
  }

  const noFiniteGrant = { expMs: null, stacks: true };
  return candidates
    .map((field, index) => ({ field, index, rank: bestBySlot.get(field) ?? noFiniteGrant }))
    .sort((a, b) => compareGrantUrgency(a.rank, b.rank) || (a.index - b.index))
    .map((x) => x.field);
}

export function grantRemaining(grant, entries, now = new Date(), allGrants = [grant]) {
  return remainingByGrant(allGrants, entries, now).get(grant.id) ?? grant.amountUsd;
}

// Standing rule (2026-11-26): inside a provider's urgent burn window (a grant
// with remaining credit expires within urgentWindowDays) that provider has no
// urgent daily cap. The cap returns on its own when the window ends or the
// grant runs out, because the provider then leaves the urgent set.
// urgentDailyCapUsd still bounds behind-pace (non-expiring) pools. The rule is
// on when policy.urgentWindowUncapped is true; dropping the key restores the
// old per-day cap inside the window (the safe direction).
export function urgentWindowUncapped(policy = {}) {
  return policy?.urgentWindowUncapped === true;
}

export function urgentProviders(grants, entries, policy, now = new Date()) {
  const out = new Map();
  const remaining = remainingByGrant(grants, entries, now);
  const sorted = [...grants].sort((a, b) => (grantExpiry(a, now) ?? "9999").localeCompare(grantExpiry(b, now) ?? "9999"));
  for (const g of sorted) {
    const exp = grantExpiry(g, now);
    if (!exp) continue;
    const days = daysUntil(exp, now);
    if (days < 0 || days > policy.urgentWindowDays) continue;
    const left = remaining.get(g.id) ?? 0;
    if (left <= 0) continue;
    if (out.has(g.provider)) continue; // keep the earliest-expiring grant per provider
    const todaySpend = spendSince(entries, g.provider, dayStartIso(now));
    const uncapped = urgentWindowUncapped(policy);
    out.set(g.provider, {
      grant: g.id,
      expires: exp,
      remainingUsd: left,
      todaySpendUsd: todaySpend,
      dailyCapUsd: uncapped ? null : policy.urgentDailyCapUsd,
      capped: uncapped ? false : todaySpend >= policy.urgentDailyCapUsd,
    });
  }
  return out;
}

// Remaining credit per day left before expiry for one urgentProviders entry.
export function urgentPressure(u, now = new Date()) {
  if (!u) return 0;
  const days = Math.max(0.25, daysUntil(u.expires, now));
  return u.remainingUsd / days;
}

export function eligibleUrgentProviders({ cfg, grants, providers, policy, entries, closures, now = new Date() }) {
  const grantList = grants ?? cfg?.grants ?? [];
  const provMap = providers ?? cfg?.providers ?? {};
  const pol = policy ?? cfg?.policy ?? {};
  const minRemainingUsd = pol.burnUsefulMinRemainingUsd ?? 50;
  const windowDays = pol.urgentWindowDays ?? 7;
  const dailyCapUsd = pol.urgentDailyCapUsd ?? 45;
  const uncapped = urgentWindowUncapped(pol);
  const remaining = remainingByGrant(grantList, entries, now);
  const byProvider = new Map();

  for (const g of grantList) {
    const exp = grantExpiry(g, now);
    if (!exp) continue;
    const days = daysUntil(exp, now);
    if (days < 0 || days > windowDays) continue;
    const left = remaining.get(g.id) ?? 0;
    if (left <= 0) continue;
    const cur = byProvider.get(g.provider) ?? { provider: g.provider, grants: [], earliestExpires: exp, remainingUsd: 0 };
    cur.grants.push({ id: g.id, expires: exp, remainingUsd: +left.toFixed(2) });
    if (exp < cur.earliestExpires) cur.earliestExpires = exp;
    cur.remainingUsd = +(cur.remainingUsd + left).toFixed(2);
    byProvider.set(g.provider, cur);
  }

  const eligible = [];
  const skippedProviders = [];
  for (const [provider, summary] of byProvider) {
    const open = providerOpen(provider, { closures, entries, providers: provMap, now });
    if (!open.open) {
      skippedProviders.push({ provider, reason: open.reason });
      continue;
    }
    const todaySpendUsd = +spendSince(entries, provider, dayStartIso(now)).toFixed(4);
    if (!uncapped && todaySpendUsd >= dailyCapUsd) {
      skippedProviders.push({ provider, reason: `urgentDailyCapUsd $${dailyCapUsd} reached ($${todaySpendUsd.toFixed(2)})` });
      continue;
    }
    if (summary.remainingUsd <= minRemainingUsd) {
      skippedProviders.push({ provider, reason: `remaining $${summary.remainingUsd.toFixed(2)} <= $${minRemainingUsd} floor` });
      continue;
    }
    eligible.push({
      ...summary,
      todaySpendUsd,
      // Uncapped: the only ceiling left is the grant itself, above the floor.
      uncapped,
      dailyCapUsd: uncapped ? null : dailyCapUsd,
      dailyHeadroomUsd: uncapped
        ? +Math.max(0, summary.remainingUsd - minRemainingUsd).toFixed(2)
        : +(dailyCapUsd - todaySpendUsd).toFixed(2),
    });
  }
  return { eligible, skippedProviders, minRemainingUsd, windowDays, dailyCapUsd };
}

export function eligiblePacedProviders({ cfg, grants, providers, policy, entries, closures, credits = null, now = new Date() }) {
  const urgent = eligibleUrgentProviders({ cfg, grants, providers, policy, entries, closures, now });
  const provMap = providers ?? cfg?.providers ?? {};
  const pol = policy ?? cfg?.policy ?? {};
  const minRemainingUsd = pol.burnUsefulMinRemainingUsd ?? 50;
  const dailyCapUsd = pol.urgentDailyCapUsd ?? 45;
  const pacingBehindRatio = Number.isFinite(pol.pacingBehindRatio) ? pol.pacingBehindRatio : 0.5;
  const eligible = [...urgent.eligible];
  const eligibleSet = new Set(eligible.map((p) => p.provider));
  let skippedProviders = [...urgent.skippedProviders];

  for (const a of credits?.accounts ?? []) {
    if (!a?.provider || a.provider === "gemini" || eligibleSet.has(a.provider)) continue;
    if (Array.isArray(a.blockers) && a.blockers.length > 0) continue;
    if (!Number.isFinite(a.targetUsdPerDay) || a.targetUsdPerDay <= 0) continue;
    if (!Number.isFinite(a.eligibleRemainingUsd) || a.eligibleRemainingUsd <= minRemainingUsd) continue;
    const open = providerOpen(a.provider, { closures, entries, providers: provMap, now });
    if (!open.open) continue;
    const todaySpendUsd = +spendSince(entries, a.provider, dayStartIso(now)).toFixed(4);
    if (todaySpendUsd >= dailyCapUsd) continue;
    if (todaySpendUsd >= a.targetUsdPerDay * pacingBehindRatio) continue;
    const dailyHeadroomUsd = +Math.max(0, Math.min(dailyCapUsd, a.targetUsdPerDay) - todaySpendUsd).toFixed(2);
    skippedProviders = skippedProviders.filter((s) => s.provider !== a.provider);
    eligibleSet.add(a.provider);
    eligible.push({
      provider: a.provider,
      grants: [],
      earliestExpires: a.tranches?.[0]?.expiresAt ?? null,
      remainingUsd: +a.eligibleRemainingUsd.toFixed(2),
      todaySpendUsd,
      dailyHeadroomUsd,
      reason: "behind-pace",
      targetUsdPerDay: a.targetUsdPerDay,
    });
  }
  return { ...urgent, eligible, skippedProviders };
}

export function providerOpen(provider, { closures, entries, providers, now = new Date(), unavailable, disallowed, extraReserveUsd = 0 }) {
  if (disallowed?.has(provider)) return { open: false, reason: disallowed.get(provider) };
  if (unavailable?.has(provider)) return { open: false, reason: "key unavailable" };
  const c = closures[provider];
  if (c && (!c.until || new Date(c.until) > now)) return { open: false, reason: `closed: ${c.reason} until ${c.until ?? "reopened"}` };
  const cap = providers[provider]?.monthlyCapUsd;
  if (cap) {
    const extra = Number.isFinite(extraReserveUsd) && extraReserveUsd > 0 ? extraReserveUsd : 0;
    const totalReserve = GEMINI_CALL_RESERVE_USD + extra;
    const rollingStart = new Date(now.getTime() - 31 * 86_400_000).toISOString();
    const spent = Math.max(
      spendSince(entries, provider, monthStartIso(now)),
      spendSince(entries, provider, rollingStart),
    );
    if (spent + totalReserve >= cap) return { open: false, reason: `monthly cap $${cap} reached ($${spent.toFixed(2)} + $${totalReserve} reserve)` };
  }
  return { open: true };
}

export function laneProviders(def) {
  if (!def || typeof def !== "object") return [];
  const extra = Array.isArray(def.fallbacks) ? def.fallbacks : [];
  const seen = new Set();
  const out = [];
  for (const p of [def.primary, def.fallback, ...extra]) {
    if (typeof p === "string" && p && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

export function route(lane, state) {
  const { lanes, grants, entries, closures, providers, policy, now = new Date(), unavailable, disallowed, extraReserveUsd = 0 } = state;
  const def = lanes[lane];
  if (!def) throw new Error(`unknown lane: ${lane}`);
  const hasExtraFallbacks = def.fallbacks !== undefined && (!Array.isArray(def.fallbacks) || def.fallbacks.length > 0);
  if (GEMINI_ONLY.has(lane) && (def.primary !== "gemini" || def.fallback || hasExtraFallbacks)) throw new Error(`lane ${lane} is Gemini-only by the locked decision; fix config/lanes.json`);
  const reasons = [];
  const urgent = urgentProviders(grants, entries, policy, now);
  const candidates = laneProviders(def);

  // Explicit override: only to a provider the lane lists, and only if open.
  if (state.forceProvider) {
    if (!candidates.includes(state.forceProvider)) throw new Error(`lane ${lane} does not list provider ${state.forceProvider}`);
    const o = providerOpen(state.forceProvider, { closures, entries, providers, now, unavailable, disallowed, extraReserveUsd });
    if (!o.open) return { lane, provider: null, primary: def.primary, reasons: [`${state.forceProvider} ${o.reason}`], urgent: null };
    return { lane, provider: state.forceProvider, primary: def.primary, reasons: ["forced by --provider"], urgent: urgent.get(state.forceProvider) ?? null };
  }

  // Urgent burn: a listed provider with an expiring grant moves to the front,
  // unless it already hit today's cap. When both listed providers are in
  // urgent burn, the one with the higher expiry pressure (earliest-expiring
  // grant's remaining credit per day left) goes first (2026-11-26 amendment).
  const ordered = [...candidates].sort((a, b) => {
    const ua = urgent.get(a), ub = urgent.get(b);
    const sa = ua && !ua.capped ? 1 : 0, sb = ub && !ub.capped ? 1 : 0;
    if (sa !== sb) return sb - sa;
    if (sa && sb) return urgentPressure(ub, now) - urgentPressure(ua, now);
    return 0;
  });
  if (ordered[0] !== candidates[0]) reasons.push(`urgent burn: ${ordered[0]} grant ${urgent.get(ordered[0]).grant} expires ${urgent.get(ordered[0]).expires.slice(0, 10)}`);

  for (const p of ordered) {
    const o = providerOpen(p, { closures, entries, providers, now, unavailable, disallowed, extraReserveUsd });
    if (o.open) return { lane, provider: p, primary: def.primary, reasons, urgent: urgent.get(p) ?? null };
    reasons.push(`${p} ${o.reason}`);
  }
  return { lane, provider: null, primary: def.primary, reasons, urgent: null };
}
