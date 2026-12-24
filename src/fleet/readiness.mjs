// Read-only multi-subscription fleet readiness snapshot (`oracle fleet readiness`).
//
// Combines three already-owned sources without writing state, rotating
// accounts, sending, or spending:
//   1. Antigravity quota JSON for configured hosts (default: local / worker-1 /
//      worker-2; customizable via config `fleet.agyHosts` / `fleet.hostAliases`),
//      split into Gemini and 3P buckets;
//   2. Pace status JSON for clock/tripwire subscriptions:
//      2x ChatGPT $500 (codex-1/codex-2), Muse, Cursor, Grok;
//   3. api-oracle's own local ledger view of provider admission and the
//      OpenAI grant tranches tied to the two ChatGPT $500 subscriptions.
// It emits exactly one machine-readable next-best-idle-lane recommendation.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const FLEET_SCHEMA = "oracle.fleet-readiness.v1";
export const AGY_HOSTS = ["local", "worker-1", "worker-2"];
export const AGY_BUCKETS = ["3p", "gemini"];
export const DEFAULT_MAX_AGE_HOURS = 6;
export const DEFAULT_MIN_REMAINING_PCT = 5;
// A lane that resets within this window with at least URGENT_MIN_PCT left
// would expire wasted, so it outranks the off-ramp order.
export const URGENT_WINDOW_HOURS = 24;
export const URGENT_MIN_PCT = 20;

const DEFAULT_HOST_ALIASES = new Map([
  ["local", "local"], ["workstation", "local"], ["agy-local", "local"],
  ["worker-1", "worker-1"], ["worker1", "worker-1"], ["agy-worker1", "worker-1"],
  ["worker-2", "worker-2"], ["worker2", "worker-2"], ["worker-2.local", "worker-2"], ["agy-worker2", "worker-2"],
]);
const BUCKET_ALIASES = new Map([
  ["gemini", "gemini"], ["google", "gemini"],
  ["3p", "3p"], ["third_party", "3p"], ["third-party", "3p"], ["thirdparty", "3p"],
  ["claude", "3p"], ["anthropic", "3p"], ["openai", "3p"], ["gpt", "3p"],
]);

function buildHostAliasMap(agyHosts = AGY_HOSTS, hostAliases = null) {
  const map = new Map();
  if (hostAliases && typeof hostAliases === "object") {
    for (const [k, v] of Object.entries(hostAliases)) {
      if (typeof k === "string" && typeof v === "string" && k.trim() && v.trim()) {
        map.set(k.trim().toLowerCase(), v.trim());
      }
    }
  } else {
    for (const [k, v] of DEFAULT_HOST_ALIASES.entries()) map.set(k, v);
  }
  for (const h of agyHosts) {
    const clean = String(h ?? "").trim();
    if (clean) map.set(clean.toLowerCase(), clean);
  }
  return map;
}

// Off-ramp order: Muse -> targeted ChatGPT $500 -> idle AGY 3P/Gemini hosts ->
// kept ChatGPT -> Cursor -> Grok Build.
export function laneCatalog({ offrampChatgpt = "b", agyHosts = AGY_HOSTS } = {}) {
  if (!["a", "b"].includes(offrampChatgpt)) throw new Error("fleet: --offramp-chatgpt must be a or b");
  const hosts = Array.isArray(agyHosts) && agyHosts.length ? agyHosts : AGY_HOSTS;
  const kept = offrampChatgpt === "a" ? "b" : "a";
  const chatgpt = (slot, priority, targeted) => ({
    id: `chatgpt-pro-${slot}`, label: `ChatGPT $500 #${slot === "a" ? 1 : 2}${targeted ? " (off-ramp target)" : ""}`,
    subscription: "chatgpt-500", source: "pace", paceId: slot === "a" ? "codex-1" : "codex-2",
    apiGrant: `openai-${slot}`, priority, subPriority: 0,
  });
  return [
    { id: "muse-1", label: "Muse", subscription: "muse", source: "pace", paceId: "muse-1", priority: 1, subPriority: 0 },
    chatgpt(offrampChatgpt, 2, true),
    ...hosts.flatMap((host, h) => AGY_BUCKETS.map((bucket, b) => ({
      id: `agy-${host}:${bucket}`, label: `Antigravity ${host} ${bucket === "3p" ? "3P (Claude/GPT)" : "Gemini"}`,
      subscription: "antigravity", source: "agy", host, bucket, priority: 3, subPriority: b * 10 + h,
    }))),
    chatgpt(kept, 4, false),
    { id: "cursor-1", label: "Cursor", subscription: "cursor", source: "pace", paceId: "cursor-1", priority: 5, subPriority: 0 },
    { id: "grok-1", label: "Grok Build", subscription: "grok-build", source: "pace", paceId: "grok-1", priority: 6, subPriority: 0 },
  ];
}

function parseTime(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const t = Date.parse(String(raw));
  return Number.isFinite(t) ? t : null;
}

function pct(v) {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

function remainingOf(entry) {
  const direct = pct(entry?.remaining_pct ?? entry?.remainingPct ?? entry?.est_remaining_pct);
  if (direct !== null) return direct;
  const frac = entry?.remaining_fraction ?? entry?.remainingFraction;
  if (typeof frac === "number" && Number.isFinite(frac) && frac >= 0 && frac <= 1) return +(frac * 100).toFixed(2);
  return null;
}

// Normalize agy-session quota JSON into per-(host,bucket) readings. Unknown
// hosts/buckets and malformed rows are reported, never guessed.
export function normalizeAgyQuota(doc, { agyHosts = AGY_HOSTS, hostAliases = null } = {}) {
  const readings = [];
  const rejected = [];
  if (!doc || typeof doc !== "object") return { readings, rejected, docObservedAt: null };
  const aliasMap = buildHostAliasMap(agyHosts, hostAliases);
  const docObservedAt = parseTime(doc.observed_at ?? doc.generated_at ?? doc.generatedAt ?? doc.at);
  const accounts = Array.isArray(doc.accounts) ? doc.accounts : Array.isArray(doc.hosts) ? doc.hosts : [];
  for (const [i, acct] of accounts.entries()) {
    const host = aliasMap.get(String(acct?.host ?? acct?.id ?? "").trim().toLowerCase());
    if (!host) { rejected.push({ index: i, reason: "unknown_host" }); continue; }
    const observedAt = parseTime(acct.observed_at ?? acct.observedAt) ?? docObservedAt;
    const rows = [];
    if (acct.buckets && typeof acct.buckets === "object" && !Array.isArray(acct.buckets)) {
      for (const [name, b] of Object.entries(acct.buckets)) rows.push({ name, b });
    } else if (Array.isArray(acct.buckets)) {
      for (const b of acct.buckets) rows.push({ name: b?.bucket ?? b?.name, b });
    } else if (acct.bucket !== undefined) {
      rows.push({ name: acct.bucket, b: acct });
    } else {
      rows.push({ name: null, b: acct });
    }
    for (const { name, b } of rows) {
      const remainingPct = remainingOf(b);
      if (remainingPct === null) { rejected.push({ index: i, host, reason: "invalid_remaining_pct" }); continue; }
      const resetAt = parseTime(b.reset_at ?? b.resetAt ?? acct.reset_at ?? acct.resetAt);
      const at = parseTime(b.observed_at ?? b.observedAt) ?? observedAt;
      if (name === null || name === undefined) {
        // No bucket split: the same account reading bounds both buckets.
        for (const bucket of AGY_BUCKETS) readings.push({ host, bucket, remainingPct, resetAt, observedAt: at, basis: "combined-no-bucket-split" });
        continue;
      }
      const bucket = BUCKET_ALIASES.get(String(name).trim().toLowerCase());
      if (!bucket) { rejected.push({ index: i, host, reason: `unknown_bucket:${String(name).slice(0, 24)}` }); continue; }
      readings.push({ host, bucket, remainingPct, resetAt, observedAt: at, basis: "agy-quota" });
    }
  }
  return { readings, rejected, docObservedAt };
}

function iso(t) { return t === null || t === undefined ? null : new Date(t).toISOString(); }
function hoursUntil(t, now) { return t === null ? null : +((t - now) / 3_600_000).toFixed(2); }

function evaluateAgyLane(lane, agy, now, { maxAgeHours }) {
  if (!agy) return { observed: false, reason: "agy_quota_not_supplied" };
  const hits = agy.readings.filter((r) => r.host === lane.host && r.bucket === lane.bucket);
  if (!hits.length) return { observed: false, reason: "no_agy_reading" };
  // Conservative: when several readings exist, trust the lowest remaining.
  const r = hits.reduce((a, b) => (b.remainingPct < a.remainingPct ? b : a));
  const base = { observed: true, remainingPct: r.remainingPct, resetAt: iso(r.resetAt), hoursToReset: hoursUntil(r.resetAt, now), observedAt: iso(r.observedAt), basis: r.basis };
  if (r.observedAt === null) return { ...base, stale: true, reason: "no_observed_at" };
  if (now - r.observedAt > maxAgeHours * 3_600_000) return { ...base, stale: true, reason: `observation_older_than_${maxAgeHours}h` };
  if (r.resetAt !== null && r.resetAt <= now) return { ...base, stale: true, reason: "reset_elapsed_reobserve" };
  return { ...base, stale: false };
}

function evaluatePaceLane(lane, pace, now, { maxAgeHours }) {
  if (!pace) return { observed: false, reason: "pace_status_not_supplied" };
  const sub = pace.subscriptions.find((s) => s?.id === lane.paceId);
  if (!sub) return { observed: false, reason: `pace_subscription_missing:${lane.paceId}` };
  const remainingPct = pct(sub.est_remaining_pct);
  const rawEvaluatedAt = pace.evaluated_at ?? pace.evaluatedAt;
  const evaluatedAt = parseTime(rawEvaluatedAt);
  const rawObservedAt = sub.observed_at ?? sub.observedAt;
  const observedAt = parseTime(rawObservedAt);
  const rawResetAt = sub.reset_at_resolved ?? sub.reset_at;
  const resetAt = parseTime(rawResetAt);
  const base = {
    observed: true, remainingPct, resetAt: iso(resetAt), hoursToReset: hoursUntil(resetAt, now),
    observedAt: iso(observedAt), basis: `pace:${sub.tracking ?? "unknown"}`,
  };
  if (remainingPct === null) return { ...base, stale: true, reason: "invalid_remaining_pct" };
  if (sub.clamped_429) return { ...base, stale: false, clamped: true, reason: "clamped_429_no_auto_rotate" };
  if (sub.observation_stale) return { ...base, stale: true, reason: "pace_observation_stale" };
  const hasRaw = (v) => v !== undefined && v !== null && String(v).trim() !== "";
  if (!hasRaw(rawEvaluatedAt)) return { ...base, stale: true, reason: "no_pace_evaluated_at" };
  if (evaluatedAt === null) return { ...base, stale: true, reason: "invalid_pace_evaluated_at" };
  if (now - evaluatedAt > maxAgeHours * 3_600_000) return { ...base, stale: true, reason: `pace_snapshot_older_than_${maxAgeHours}h` };
  if (hasRaw(rawObservedAt)) {
    if (observedAt === null) return { ...base, stale: true, reason: "invalid_observed_at" };
    if (now - observedAt > maxAgeHours * 3_600_000) return { ...base, stale: true, reason: `observation_older_than_${maxAgeHours}h` };
  }
  if (hasRaw(rawResetAt) && resetAt === null) return { ...base, stale: true, reason: "invalid_reset_at" };
  if (resetAt !== null && resetAt <= now) return { ...base, stale: true, reason: "reset_elapsed_reobserve" };
  if (resetAt === null) return { ...base, stale: false, reason: "reset_clock_unset" };
  return { ...base, stale: false };
}

export function rankLanes(lanes) {
  const key = (l) => [l.urgent ? 0 : 1, l.priority, l.hoursToReset ?? Number.POSITIVE_INFINITY, -(l.remainingPct ?? 0), l.subPriority, l.id];
  return [...lanes].sort((a, b) => {
    const ka = key(a), kb = key(b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] < kb[i]) return -1;
      if (ka[i] > kb[i]) return 1;
    }
    return 0;
  });
}

export function buildFleetReadiness({
  agyQuota = null,
  paceStatus = null,
  oracle = null,
  agyHosts = AGY_HOSTS,
  hostAliases = null,
  now = new Date(),
  offrampChatgpt = "b",
  maxAgeHours = DEFAULT_MAX_AGE_HOURS,
  minRemainingPct = DEFAULT_MIN_REMAINING_PCT,
  inputs = {},
} = {}) {
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0 || maxAgeHours > 168) throw new Error("fleet: --max-age-hours must be in (0, 168]");
  if (!Number.isFinite(minRemainingPct) || minRemainingPct < 0 || minRemainingPct > 100) throw new Error("fleet: --min-remaining-pct must be 0..100");
  const nowMs = now.getTime();
  const catalog = laneCatalog({ offrampChatgpt, agyHosts });
  const agy = agyQuota ? normalizeAgyQuota(agyQuota, { agyHosts, hostAliases }) : null;
  const pace = paceStatus && Array.isArray(paceStatus.subscriptions) ? paceStatus : null;
  const grantsById = new Map((oracle?.grants ?? []).map((g) => [g.id, g]));

  const lanes = catalog.map((lane) => {
    const ev = lane.source === "agy" ? evaluateAgyLane(lane, agy, nowMs, { maxAgeHours }) : evaluatePaceLane(lane, pace, nowMs, { maxAgeHours });
    const remaining = ev.remainingPct ?? null;
    let eligible = Boolean(ev.observed && !ev.stale && !ev.clamped && remaining !== null && remaining >= minRemainingPct && remaining > 0);
    let reason = ev.reason ?? null;
    if (ev.observed && !ev.stale && !ev.clamped && remaining !== null && remaining < Math.max(minRemainingPct, Number.MIN_VALUE)) {
      eligible = false;
      reason = remaining <= 0 ? "exhausted" : `below_min_remaining_${minRemainingPct}pct`;
    }
    const urgent = eligible && ev.hoursToReset !== null && ev.hoursToReset > 0 && ev.hoursToReset < URGENT_WINDOW_HOURS && remaining >= URGENT_MIN_PCT;
    const grant = lane.apiGrant ? grantsById.get(lane.apiGrant) ?? null : null;
    return {
      id: lane.id, label: lane.label, subscription: lane.subscription, priority: lane.priority, subPriority: lane.subPriority,
      ...(lane.host ? { host: lane.host, bucket: lane.bucket } : {}),
      ...(lane.paceId ? { paceId: lane.paceId } : {}),
      remainingPct: remaining, resetAt: ev.resetAt ?? null, hoursToReset: ev.hoursToReset ?? null,
      observedAt: ev.observedAt ?? null, basis: ev.basis ?? null,
      eligible, urgent, reason: eligible ? (urgent ? "urgent_reset_lt24h_with_surplus" : null) : reason,
      ...(lane.apiGrant ? { apiGrant: grant ? { id: grant.id, expires: grant.expires ?? null, estRemainingUsd: grant.estRemainingUsd ?? null, basis: grant.balanceBasis ?? null } : { id: lane.apiGrant, missing: true } } : {}),
    };
  });

  const ranked = rankLanes(lanes.filter((l) => l.eligible));
  const top = ranked[0] ?? null;
  const recommendation = top ? {
    lane: top.id,
    label: top.label,
    subscription: top.subscription,
    ...(top.host ? { host: top.host, bucket: top.bucket } : {}),
    remainingPct: top.remainingPct,
    resetAt: top.resetAt,
    hoursToReset: top.hoursToReset,
    why: top.urgent
      ? `resets in ${top.hoursToReset}h with ${top.remainingPct}% left (would expire wasted)`
      : `highest off-ramp priority (${top.priority}) among eligible lanes; earliest reset then highest remaining breaks ties`,
    runnersUp: ranked.slice(1, 4).map((l) => l.id),
  } : null;

  const apiGrants = (oracle?.grants ?? []).filter((g) => g.provider === "openai").map((g) => {
    const exp = parseTime(g.expires);
    return { id: g.id, expires: g.expires ?? null, daysToExpiry: exp === null ? null : +((exp - nowMs) / 86_400_000).toFixed(2), estRemainingUsd: g.estRemainingUsd ?? null, basis: g.balanceBasis ?? "nominal-minus-local-estimate" };
  });

  return {
    ok: Boolean(recommendation),
    schema: FLEET_SCHEMA,
    readOnly: true,
    evaluatedAt: now.toISOString(),
    policy: {
      offRampOrder: catalog.map((l) => l.id),
      urgent: `reset < ${URGENT_WINDOW_HOURS}h and remaining >= ${URGENT_MIN_PCT}% outranks off-ramp order`,
      tiebreak: "earliest reset, then highest remaining %",
      maxAgeHours, minRemainingPct, offrampChatgpt,
      noAutoRotate: "consumer accounts are never rotated past rate limits; a clamped lane is skipped, not replaced",
    },
    inputs: {
      agyQuota: agyQuota ? { ...inputs.agyQuota, readings: agy.readings.length, rejected: agy.rejected } : { supplied: false },
      paceStatus: pace ? { ...inputs.paceStatus, subscriptions: pace.subscriptions.length, evaluatedAt: pace.evaluated_at ?? null } : { supplied: false },
      oracle: oracle ? { source: "api-oracle local ledger (no network)", providers: Object.keys(oracle.providers ?? {}).length } : { supplied: false },
    },
    recommendation,
    noRecommendationReason: recommendation ? null : "no eligible lane: supply fresh --agy-quota-json and --pace-status-json, or every observed lane is stale/clamped/exhausted",
    lanes,
    apiProviders: oracle?.providers ?? null,
    apiGrants,
    gates: ["read-only: no state writes, sends, spend or account rotation", "OpenAI grant pilot spend stays WAITING_FOR_HUMAN (oracle grant pilot)"],
  };
}

export function readJsonInput(path, { readFn = readFileSync } = {}) {
  if (typeof path !== "string" || !path.trim()) throw new Error("fleet: input path required");
  const raw = readFn(path === "-" ? 0 : path, "utf8");
  if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error("fleet: input larger than 4 MiB refused");
  let doc;
  try { doc = JSON.parse(raw); } catch { throw new Error(`fleet: ${path === "-" ? "stdin" : "input"} is not valid JSON`); }
  return { doc, meta: { source: path === "-" ? "stdin" : path, sha256: createHash("sha256").update(raw).digest("hex") } };
}

// Lightweight api-oracle view: provider admission and grant estimates from
// the local ledger only. No queue/brief/key reads and no state creation.
export function oracleFleetView({ cfg, entries, closures, now, providerOpen, grantRemaining, grantExpiry }) {
  const providers = {};
  for (const p of ["openai", "anthropic", "gemini"]) {
    const open = providerOpen(p, { closures, entries, providers: cfg.providers, now });
    providers[p] = { open: Boolean(open.open), reason: open.reason ?? null, keySlots: [cfg.providers[p]?.keyField, ...(cfg.providers[p]?.backupKeyFields ?? [])].filter(Boolean).length };
  }
  const grants = cfg.grants.map((g) => ({
    id: g.id, provider: g.provider, amountUsd: g.amountUsd,
    expires: grantExpiry(g, now)?.slice(0, 10) ?? g.expires,
    estRemainingUsd: +grantRemaining(g, entries, now, cfg.grants).toFixed(2),
    balanceBasis: "nominal-minus-local-estimate; unreconciled, not available credit",
  }));
  return { providers, grants };
}
