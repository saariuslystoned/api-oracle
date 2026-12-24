// Read-side account observations, NOT a billing ledger or admission service.
// No network, credential access, dispatch, or cap mutations in this module.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { STATE_DIR, loadConfig } from "./config.mjs";
import { effectiveLedgerEntries, readLedger } from "./ledger.mjs";
import { withApprovalsLock } from "./locks.mjs";

export const CREDITS_FILE = join(STATE_DIR, "credits.json");
const DAY = 86_400_000;
const MAX_BYTES = 1_048_576;
const SOURCES = ["openai-billing-ui", "anthropic-billing-ui", "google-billing-ui", "manual-sanitized"];
const fail = () => { throw new Error("invalid sanitized credit snapshot (see docs/credit-pacing.md)"); };
const money = v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e9;
const id = v => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(v);
const iso = v => {
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?(?:Z|[+-]\d\d:\d\d)$/.test(v) || !Number.isFinite(Date.parse(v))) return false;
  const [year, month, day, hour, minute, second] = v.slice(0, 19).split(/[-T:]/).map(Number);
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate() && hour < 24 && minute < 60 && second < 60;
};
const exact = (v, keys) => v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const unique = xs => new Set(xs).size === xs.length;
const round = v => Math.floor(Math.max(0, v) * 1e6) / 1e6;
const hash = v => createHash("sha256").update(JSON.stringify(v)).digest("hex");

export function creditAccounts(cfg) {
  const accounts = cfg.creditAccounts ?? [];
  if (!unique(accounts.map(a => a.id)) || !unique(accounts.map(a => a.provider))) throw new Error("credit accounts require one pool per provider");
  for (const a of accounts) {
    if (!id(a.id) || !["openai", "anthropic", "gemini"].includes(a.provider)
      || !Array.isArray(a.grantIds) || !unique(a.grantIds) || !a.grantIds.length
      || a.grantIds.some(g => !cfg.grants.some(x => x.id === g && x.provider === a.provider))
      || !(a.reserveUsd === null || money(a.reserveUsd))
      || !Number.isFinite(a.maxAgeHours) || a.maxAgeHours <= 0 || a.maxAgeHours > 24) throw new Error("invalid credit account configuration");
  }
  return accounts;
}

export function normalizeSnapshot(input, cfg, now = new Date()) {
  const s = structuredClone(input);
  if (!exact(s, ["schema", "accountId", "asOf", "source", "scope", "balanceKind", "remainingUsd", "coverage", "tranches", "reservations", "usage"])
    || s.schema !== "oracle.credit-snapshot.v1" || !iso(s.asOf) || Date.parse(s.asOf) > +now
    || !SOURCES.includes(s.source) || s.scope !== "account"
    || !["actual", "estimate", "unknown"].includes(s.balanceKind)
    || !(s.balanceKind === "unknown" ? s.remainingUsd === null : money(s.remainingUsd))) fail();
  const a = creditAccounts(cfg).find(a => a.id === s.accountId);
  if (!a || (s.source !== "manual-sanitized" && s.source !== `${a.provider === "gemini" ? "google" : a.provider}-billing-ui`)) fail();
  const c = s.coverage;
  if (!exact(c, ["accountWide", "commitmentsComplete", "missingMachines"]) || typeof c.accountWide !== "boolean"
    || typeof c.commitmentsComplete !== "boolean" || !Array.isArray(c.missingMachines)
    || c.missingMachines.length > 32 || !c.missingMachines.every(id) || !unique(c.missingMachines)) fail();
  if (!Array.isArray(s.tranches) || s.tranches.length > 128 || !Array.isArray(s.reservations) || s.reservations.length > 128) fail();
  for (const t of s.tranches) {
    if (!exact(t, ["id", "grantId", "issuedAt", "expiresAt", "remainingUsd", "funding", "eligibility"])
      || !id(t.id) || !a.grantIds.includes(t.grantId) || !iso(t.issuedAt) || !iso(t.expiresAt)
      || Date.parse(t.issuedAt) > Date.parse(s.asOf) || Date.parse(t.expiresAt) <= Date.parse(t.issuedAt)
      || !money(t.remainingUsd) || !["subscription", "purchased"].includes(t.funding)
      || !["verified", "unknown", "ineligible"].includes(t.eligibility)) fail();
    t.issuedAt = new Date(t.issuedAt).toISOString();
    t.expiresAt = new Date(t.expiresAt).toISOString();
  }
  if (!unique(s.tranches.map(t => t.id)) || !unique(s.tranches.map(t => `${t.grantId}:${t.issuedAt}:${t.expiresAt}`))) fail();
  for (const r of s.reservations) {
    if (!exact(r, ["id", "amountUsd", "state", "includedInBalance"]) || !id(r.id) || !money(r.amountUsd)
      || !["inflight", "settled"].includes(r.state) || typeof r.includedInBalance !== "boolean") fail();
  }
  if (!unique(s.reservations.map(r => r.id))) fail();
  if (s.usage !== null && (!exact(s.usage, ["kind", "from", "through", "costUsd"])
    || !["provider-reported", "local-estimate"].includes(s.usage.kind) || !iso(s.usage.from) || !iso(s.usage.through)
    || Date.parse(s.usage.from) > Date.parse(s.usage.through) || Date.parse(s.usage.through) > Date.parse(s.asOf) || !money(s.usage.costUsd))) fail();
  s.asOf = new Date(s.asOf).toISOString();
  s.tranches.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.id.localeCompare(b.id));
  s.reservations.sort((a, b) => a.id.localeCompare(b.id));
  s.coverage.missingMachines.sort();
  return s;
}

function readBounded(file) {
  const st = lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_BYTES) throw new Error("credit input must be a bounded regular non-symlink JSON file");
  return JSON.parse(readFileSync(file, "utf8"));
}
export function readCreditState(file = CREDITS_FILE) {
  if (!existsSync(file)) return { snapshots: {}, calculation: null };
  const s = readBounded(file);
  if (!exact(s, ["snapshots", "calculation"]) || !s.snapshots || typeof s.snapshots !== "object" || Array.isArray(s.snapshots)) throw new Error("invalid credit observation state");
  return s;
}
function save(file, state) {
  const text = JSON.stringify(state, null, 2) + "\n";
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error("credit observation state exceeds bound");
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

export function calculateCredits({ cfg = loadConfig(), snapshots = readCreditState().snapshots, entries = readLedger(), now = new Date() } = {}) {
  const effectiveEntries = effectiveLedgerEntries(entries);
  const completedEntries = effectiveEntries.filter(e => !e?.reservation);
  const unresolvedHolds = effectiveEntries.filter(e => Boolean(e?.reservation));
  const accounts = creditAccounts(cfg).map(a => {
    const out = { accountId: a.id, provider: a.provider, grantIds: a.grantIds, scope: "account", balanceKind: "unknown",
      remainingUsd: null, source: null, asOf: null, coverage: null, usage: null, reserveUsd: a.reserveUsd,
      freshness: { maxAgeHours: a.maxAgeHours, ageHours: null, status: "unknown" },
      postSnapshotEstimateUsd: 0, unaccountedCommitmentsUsd: 0, eligibleRemainingUsd: null,
      targetUsdPerDay: null, tranches: [], blockers: [] };
    const raw = snapshots[a.id];
    if (!raw) { out.blockers.push("missing_snapshot"); return out; }
    let s;
    try { s = normalizeSnapshot(raw, cfg, now); } catch { out.blockers.push("invalid_or_future_snapshot"); return out; }
    Object.assign(out, { balanceKind: s.balanceKind, remainingUsd: s.remainingUsd, source: s.source, asOf: s.asOf, coverage: s.coverage, usage: s.usage });
    const ageHours = (+now - Date.parse(s.asOf)) / 3_600_000;
    out.freshness = { maxAgeHours: a.maxAgeHours, ageHours, status: ageHours > a.maxAgeHours ? "stale" : "fresh" };
    if (out.freshness.status === "stale") out.blockers.push("stale_snapshot");
    if (s.balanceKind !== "actual") out.blockers.push("balance_not_actual");
    if (!s.coverage.accountWide || s.coverage.missingMachines.length) out.blockers.push("partial_coverage");
    if (!s.coverage.commitmentsComplete) out.blockers.push("unknown_commitments");
    if (a.reserveUsd === null) out.blockers.push("reserve_unset");
    if (s.tranches.some(t => t.funding === "subscription" && t.eligibility === "unknown" && t.remainingUsd > 0 && Date.parse(t.expiresAt) > +now)) out.blockers.push("unknown_grant_eligibility");
    const total = s.tranches.reduce((n, t) => n + t.remainingUsd, 0);
    if (s.remainingUsd !== null && Math.abs(total - s.remainingUsd) > 1e-6) out.blockers.push("tranche_balance_mismatch");
    if (!s.tranches.length && s.remainingUsd > 0) out.blockers.push("missing_tranche_evidence");

    // Local ledger is an estimate and may omit other machines. Only later
    // completed usage is subtracted: the snapshot already includes earlier settled spend,
    // and unresolved ledger reservations remain separate commitments until settled.
    if (effectiveEntries.some(e => e.provider === a.provider && typeof e.costUsd === "number" && (!Number.isFinite(Date.parse(e.at)) || !money(e.costUsd)))) out.blockers.push("invalid_local_cost");
    const later = completedEntries.filter(e => e.provider === a.provider && Number.isFinite(Date.parse(e.at)) && Date.parse(e.at) > Date.parse(s.asOf) && Date.parse(e.at) <= +now && typeof e.costUsd === "number");
    const byId = new Map(), beforeById = new Map(), reconciledResIds = new Set();
    const indexCompleted = (map, e) => {
      if (e.id) map.set(e.id, (map.get(e.id) ?? 0) + e.costUsd);
      if (e.reconcilesReservationId) {
        reconciledResIds.add(e.reconcilesReservationId);
        if (e.id) reconciledResIds.add(e.id);
        if (e.reconcilesReservationId !== e.id) {
          map.set(e.reconcilesReservationId, (map.get(e.reconcilesReservationId) ?? 0) + e.costUsd);
        }
      }
    };
    for (const e of later.filter(e => money(e.costUsd))) indexCompleted(byId, e);
    // Completed costs already in the snapshot still consume their matching
    // reservation (by ticket id or reconcilesReservationId). Keep this separate from post-snapshot balance debits.
    for (const e of completedEntries.filter(e => e.provider === a.provider && money(e.costUsd) && Number.isFinite(Date.parse(e.at)) && Date.parse(e.at) <= Date.parse(s.asOf))) indexCompleted(beforeById, e);
    let debit = later.filter(e => money(e.costUsd)).reduce((n, e) => n + e.costUsd, 0);
    const snapshotReservationIds = new Set();
    for (const r of s.reservations) {
      snapshotReservationIds.add(r.id);
      const settled = byId.get(r.id) ?? 0;
      const holdRemaining = Math.max(0, r.amountUsd - (beforeById.get(r.id) ?? 0));
      // Holds already in available balance aren't charged twice. For newly
      // completed work, deduct only cost above that already-accounted hold.
      // An explicit reconcilesReservationId entry closes the commitment terminally
      // (releasing any unused remainder, including $0 rejections).
      if (r.includedInBalance) debit -= Math.min(settled, holdRemaining);
      else if (r.state === "inflight" && !reconciledResIds.has(r.id)) out.unaccountedCommitmentsUsd += Math.max(0, holdRemaining - settled);
      // A settled commitment before asOf is already reflected by definition.
    }
    // Count unresolved local ledger reservations that are not already tracked in
    // snapshot reservations exactly once as unaccounted commitments (never as completed usage).
    for (const h of unresolvedHolds) {
      if (h.provider !== a.provider || !money(h.costUsd)) continue;
      const ts = Date.parse(h.at);
      if (!Number.isFinite(ts) || ts > +now) continue;
      if (snapshotReservationIds.has(h.id) || (h.reservationId && snapshotReservationIds.has(h.reservationId))) continue;
      out.unaccountedCommitmentsUsd += h.costUsd;
    }
    out.postSnapshotEstimateUsd = round(debit);
    out.unaccountedCommitmentsUsd = round(out.unaccountedCommitmentsUsd);
    // Allocate completed spend while the funds were alive, before discarding
    // expired tranches. Otherwise pre-expiry work gets charged a second time to
    // the surviving cycle after the first cycle disappears from the readout.
    const funded = s.tranches.filter(t => t.funding === "subscription" && t.eligibility === "verified").map(t => ({ ...t, postUsageEstimateUsd: t.remainingUsd }));
    const includedHolds = new Map(s.reservations.filter(r => r.includedInBalance).map(r => [r.id, Math.max(0, r.amountUsd - (beforeById.get(r.id) ?? 0))]));
    for (const e of [...later].filter(e => money(e.costUsd)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
      const holdKey = includedHolds.has(e.id) ? e.id : (e.reconcilesReservationId && includedHolds.has(e.reconcilesReservationId) ? e.reconcilesReservationId : null);
      const covered = holdKey ? Math.min(e.costUsd, includedHolds.get(holdKey) ?? 0) : 0;
      if (holdKey) includedHolds.set(holdKey, (includedHolds.get(holdKey) ?? 0) - covered);
      let cost = e.costUsd - covered;
      for (const t of funded) {
        if (Date.parse(t.expiresAt) <= Date.parse(e.at)) continue;
        const take = Math.min(cost, t.postUsageEstimateUsd);
        t.postUsageEstimateUsd -= take;
        cost -= take;
      }
    }
    let reduction = out.unaccountedCommitmentsUsd + (a.reserveUsd ?? 0);
    // Apply CURRENT reserve and outstanding holds once to surviving funds.
    // Never synthesize cycles from renewDay or nominal amountUsd.
    out.tranches = funded.filter(t => Date.parse(t.expiresAt) > +now).map(t => {
      const take = Math.min(t.postUsageEstimateUsd, reduction);
      reduction -= take;
      const availableUsd = round(t.postUsageEstimateUsd - take);
      const daysToExpiry = (Date.parse(t.expiresAt) - +now) / DAY;
      return { ...t, availableUsd, daysToExpiry, targetUsdPerDay: out.blockers.length ? null : round(availableUsd / daysToExpiry) };
    });
    out.eligibleRemainingUsd = round(out.tranches.reduce((n, t) => n + t.availableUsd, 0));
    if (!out.blockers.length) out.targetUsdPerDay = round(out.tranches.reduce((n, t) => n + t.targetUsdPerDay, 0));
    return out;
  });
  return { mode: "advisory-only", computedAt: now.toISOString(), enforcement: "none; local observations are not shared hard admission", prepaidOnly: true, purchasedFallback: false, capsChanged: false, accounts };
}

export function recalculateCredits({ cfg = loadConfig(), entries = readLedger(), now = new Date(), file = CREDITS_FILE } = {}) {
  return withApprovalsLock(file, () => {
    const state = readCreditState(file);
    const result = calculateCredits({ cfg, entries, now, snapshots: state.snapshots });
    // Daily and on usage/snapshot/config changes; also invalidate at intra-day
    // expiry/freshness boundaries. Same inputs on the same day never rewrite.
    const inputHash = hash({ day: now.toISOString().slice(0, 10), accounts: creditAccounts(cfg), snapshots: state.snapshots, entries,
      boundaries: result.accounts.map(a => [a.blockers, a.tranches.map(t => t.id)]) });
    if (state.calculation?.inputHash === inputHash) return state.calculation.result;
    save(file, { ...state, calculation: { inputHash, result } });
    return result;
  });
}

export function importCreditSnapshot(input, { cfg = loadConfig(), now = new Date(), file = CREDITS_FILE, dryRun = false, entries = readLedger() } = {}) {
  const snapshot = normalizeSnapshot(input, cfg, now);
  const apply = () => {
    const state = readCreditState(file);
    const old = state.snapshots[snapshot.accountId];
    if (old && (Date.parse(old.asOf) > Date.parse(snapshot.asOf) || (old.asOf === snapshot.asOf && hash(old) !== hash(snapshot)))) throw new Error("older or conflicting credit snapshot; supply a newer reconciliation timestamp");
    const snapshots = { ...state.snapshots, [snapshot.accountId]: snapshot };
    const result = calculateCredits({ cfg, snapshots, entries, now });
    if (!dryRun && (!old || hash(old) !== hash(snapshot))) save(file, { snapshots, calculation: null });
    return { dryRun, ...result };
  };
  return dryRun ? apply() : withApprovalsLock(file, apply);
}

export function creditsMain(sub, opts, one) {
  if (sub === "import") {
    const file = one(opts, "file");
    if (typeof file !== "string" || !file.endsWith(".json")) throw new Error("credits import needs --file <sanitized.json>");
    console.log(JSON.stringify(importCreditSnapshot(readBounded(file), { dryRun: Boolean(opts["dry-run"]) }), null, 2));
    return 0;
  }
  if (sub !== undefined && !["status", "recalculate"].includes(sub)) throw new Error("usage: oracle credits status|recalculate|import --file <sanitized.json> [--dry-run]");
  console.log(JSON.stringify(sub === "recalculate" ? recalculateCredits() : calculateCredits(), null, 2));
  return 0;
}
