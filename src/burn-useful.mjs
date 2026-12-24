// Useful grant burn (`oracle burn-useful`): admits work when an open provider
// has > policy.burnUsefulMinRemainingUsd ($50) expiring within
// policy.urgentWindowDays (7d) OR is behind its verified advisory daily pace
// (todaySpend < targetUsdPerDay * pacingBehindRatio). Inside the urgent window
// there is no daily cap (policy.urgentWindowUncapped); behind-pace pools stay
// under urgentDailyCapUsd. Queues bounded contract-verify runs and runs
// unsynthesized review-to-guard synthesis under lane usefulness floors. Does
// not auto-queue pr-audit (ClawSweeper + OpenClaw own PR review; 2026-12-01b).
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { QUEUE_DIR, ROOT, STATE_DIR, ensureStateDirs, loadConfig } from "./config.mjs";
import { listBriefs } from "./brief.mjs";
import { calculateCredits } from "./credits.mjs";
import { acquireLock, lockHeld, readLock } from "./locks.mjs";
import { GUARDS_DIR } from "./guards/collect.mjs";
import { readFindings } from "./guards/extract.mjs";
import { synthesizeGuards } from "./guards/index.mjs";
import { dayStartIso, readClosures, readLedger } from "./ledger.mjs";
import { enqueue, pending } from "./queue.mjs";
import { GEMINI_ONLY, eligiblePacedProviders, eligibleUrgentProviders, laneProviders, route } from "./router.mjs";

export { eligibleUrgentProviders, eligiblePacedProviders };

const LOCK_FILE = join(STATE_DIR, "burn-useful.lock");
const BURN_LOCK_MAX_AGE_MS = 2 * 3_600_000;
// Cross-repo contract groups, each verified at most once per UTC day. A group
// runs only when at least two of its repos are checked out locally. Operators
// override these via `burnUseful.contractGroups` in their config overlay.
export const CONTRACT_GROUPS = [
  { id: "core", repos: ["example-org/commerce", "example-org/payments", "example-org/ship", "example-org/storefront"] },
  { id: "customer", repos: ["example-org/commerce", "example-org/accounts", "example-org/courier", "example-org/email", "example-org/reviews"] },
  { id: "catalog", repos: ["example-org/commerce", "example-org/inventory", "example-org/coupons", "example-org/bundles", "example-org/books"] },
];
const CONTRACT_CANDIDATE_FILES = ["FEATURE_MAP.md", "package.json"];

export function acquireBurnLock(lockFile = LOCK_FILE, opts = {}) {
  ensureStateDirs();
  const res = acquireLock({ file: lockFile, maxAgeMs: BURN_LOCK_MAX_AGE_MS, ...opts });
  if (res.held) {
    return {
      acquired: false,
      holderPid: res.held.pid ?? null,
      token: null,
      owns: () => false,
      release() {},
    };
  }
  return {
    acquired: true,
    holderPid: null,
    token: res.token,
    owns: res.owns,
    renew: res.renew,
    release: res.release,
  };
}

export function laneUsefulEligible(lane, briefs, policy = {}) {
  const sampleSize = policy.demotionSampleSize ?? 10;
  const floor = policy.demotionUsefulFloor ?? 0.4;
  const rated = briefs
    .filter((b) => b.lane === lane && (b.rating === "useful" || b.rating === "noise"))
    .slice(-sampleSize);
  const useful = rated.filter((b) => b.rating === "useful").length;
  const usefulRate = rated.length ? +(useful / rated.length).toFixed(2) : null;
  if (rated.length >= sampleSize && usefulRate < floor) {
    return {
      eligible: false,
      ratedCount: rated.length,
      usefulRate,
      reason: `usefulRate ${usefulRate.toFixed(2)} < ${floor} across last ${rated.length} rated briefs`,
    };
  }
  return { eligible: true, ratedCount: rated.length, usefulRate };
}

function runningTickets(queueDir = QUEUE_DIR) {
  const dir = join(queueDir, "running");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      try { return JSON.parse(readFileSync(join(dir, f), "utf8")); } catch { return null; }
    })
    .filter(Boolean);
}

function discoverContractSpecs(reposRoot, repos = CONTRACT_GROUPS[0].repos) {
  const specs = [];
  for (const slug of repos) {
    const [org, name] = slug.split("/");
    const repoDir = join(reposRoot, org, name);
    if (!existsSync(repoDir)) continue;
    const files = CONTRACT_CANDIDATE_FILES.filter((f) => existsSync(join(repoDir, f)));
    if (files.length) specs.push({ ghRepo: slug, repo: repoDir, files });
  }
  return specs;
}

function readGuardLedgerCount(guardsDir = GUARDS_DIR) {
  const f = join(guardsDir, "ledger.json");
  if (!existsSync(f)) return 0;
  try {
    const j = JSON.parse(readFileSync(f, "utf8"));
    return Number.isFinite(j?.findings) ? j.findings : 0;
  } catch {
    return 0;
  }
}

// USD per day the provider must spend to use its eligible credit before the
// earliest expiry. Pools without an expiry (behind-pace) spread over 30 days.
export function burnPressureUsdPerDay(p, now = new Date()) {
  const remaining = Number.isFinite(p?.remainingUsd) ? p.remainingUsd : 0;
  const exp = p?.earliestExpires ? new Date(p.earliestExpires).getTime() : NaN;
  const days = Number.isFinite(exp) ? Math.max(0.25, (exp - now.getTime()) / 86_400_000) : 30;
  return +(remaining / days).toFixed(2);
}

export function planBurnUseful({
  cfg = loadConfig(),
  entries = readLedger(),
  closures = readClosures(),
  briefs = listBriefs(),
  queued = [...pending(), ...runningTickets()],
  credits = undefined,
  limit,
  now = new Date(),
  reposRoot = cfg.gardener?.reposRoot ?? resolve(ROOT, "..", ".."),
  findingsCount = readFindings().length,
  synthesizedFindingsCount = readGuardLedgerCount(),
} = {}) {
  const rawLimit = limit ?? cfg.policy?.burnUsefulMaxTickets ?? 4;
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 10) {
    throw new Error("--limit must be an integer between 1 and 10");
  }
  let resolvedCredits = credits;
  if (resolvedCredits === undefined) {
    try { resolvedCredits = calculateCredits({ cfg, entries, now }); } catch { resolvedCredits = null; }
  }
  const urgentCheck = eligiblePacedProviders({ cfg, entries, closures, credits: resolvedCredits, now });
  if (!urgentCheck.eligible.length) {
    return {
      admitted: false,
      now: now.toISOString(),
      maxTickets: rawLimit,
      eligibleProviders: [],
      skippedProviders: urgentCheck.skippedProviders,
      planned: [],
      skipped: [],
      stopped: `no provider inside urgentWindowDays (${urgentCheck.windowDays}d) or behind daily pace with > $${urgentCheck.minRemainingUsd} remaining and daily cap open`,
    };
  }

  const eligibleProviderSet = new Set(urgentCheck.eligible.map((p) => p.provider));
  const pressure = new Map(urgentCheck.eligible.map((p) => [p.provider, burnPressureUsdPerDay(p, now)]));
  const resolveBurnProvider = (lane) => {
    if (GEMINI_ONLY.has(lane)) return null;
    const def = cfg.lanes[lane];
    if (!def) return null;
    // Of the lane's eligible providers, burn the one whose credit is expiring
    // fastest (remaining / days left); ties keep the lane's natural order.
    const ranked = laneProviders(def)
      .filter((p) => eligibleProviderSet.has(p))
      .sort((a, b) => (pressure.get(b) ?? 0) - (pressure.get(a) ?? 0));
    const natural = route(lane, { lanes: cfg.lanes, grants: cfg.grants, entries, closures, providers: cfg.providers, policy: cfg.policy, now });
    if (natural.provider && natural.provider === ranked[0]) {
      return { provider: natural.provider, forceProvider: undefined };
    }
    const target = ranked[0];
    if (!target) return null;
    const forced = route(lane, { lanes: cfg.lanes, grants: cfg.grants, entries, closures, providers: cfg.providers, policy: cfg.policy, now, forceProvider: target });
    if (!forced.provider) return null;
    return { provider: forced.provider, forceProvider: forced.provider };
  };

  const planned = [];
  const skipped = [];
  const todayIso = dayStartIso(now);

  // 1. contract-verify across configured local checkouts, one ticket per contract
  // group per UTC day. Briefs from before groups existed count as `core`.
  if (planned.length < rawLimit) {
    const cvRoute = resolveBurnProvider("contract-verify");
    const cvCheck = laneUsefulEligible("contract-verify", briefs, cfg.policy);
    if (!cvRoute) {
      skipped.push({ lane: "contract-verify", reason: "lane does not route to an eligible urgent provider" });
    } else if (!cvCheck.eligible) {
      skipped.push({ lane: "contract-verify", reason: cvCheck.reason });
    } else {
      const groupOf = (x) => x.contractGroup ?? "core";
      const contractGroups = Array.isArray(cfg.burnUseful?.contractGroups) && cfg.burnUseful.contractGroups.length
        ? cfg.burnUseful.contractGroups
        : CONTRACT_GROUPS;
      for (const group of contractGroups) {
        if (planned.length >= rawLimit) break;
        if (queued.some((t) => t.lane === "contract-verify" && groupOf(t) === group.id)) {
          skipped.push({ lane: "contract-verify", target: group.id, reason: "already queued" });
          continue;
        }
        if (briefs.some((b) => b.lane === "contract-verify" && groupOf(b) === group.id && !b.error && b.provider && String(b.createdAt ?? "") >= todayIso)) {
          skipped.push({ lane: "contract-verify", target: group.id, reason: "already ran today" });
          continue;
        }
        const specs = discoverContractSpecs(reposRoot, group.repos);
        if (specs.length < 2) {
          skipped.push({ lane: "contract-verify", target: group.id, reason: `found ${specs.length} local contract repo(s) under ${reposRoot}; need at least 2` });
          continue;
        }
        planned.push({
          kind: "enqueue",
          lane: "contract-verify",
          provider: cvRoute.provider,
          target: `${group.id}: ${specs.map((sp) => sp.ghRepo).join(", ")}`,
          ticket: {
            lane: "contract-verify",
            repo: null,
            contractGroup: group.id,
            contracts: specs.map(({ repo, files }) => ({ repo, files })),
            question: "Do cross-repo event names, payload shapes, status enums, and surface contracts agree across these repositories?",
            provider: cvRoute.provider,
            burnUseful: true,
            burnProvider: cvRoute.provider,
            source: "burn-useful",
          },
        });
      }
    }
  }

  // 2. review-to-guard synthesis when new extracted findings exist since last ledger.
  if (planned.length < rawLimit) {
    const rtgRoute = resolveBurnProvider("review-to-guard");
    const rtgCheck = laneUsefulEligible("review-to-guard", briefs, cfg.policy);
    if (!rtgRoute) {
      skipped.push({ lane: "review-to-guard", reason: "lane does not route to an eligible urgent provider" });
    } else if (!rtgCheck.eligible) {
      skipped.push({ lane: "review-to-guard", reason: rtgCheck.reason });
    } else if (queued.some((t) => t.lane === "review-to-guard")) {
      skipped.push({ lane: "review-to-guard", reason: "already running" });
    } else if (briefs.some((b) => b.lane === "review-to-guard" && !b.error && b.provider && String(b.createdAt ?? "") >= todayIso)) {
      skipped.push({ lane: "review-to-guard", reason: "already synthesized today" });
    } else if (findingsCount <= 0 || findingsCount <= synthesizedFindingsCount) {
      skipped.push({ lane: "review-to-guard", reason: `no unsynthesized findings (${findingsCount} extracted, ${synthesizedFindingsCount} synthesized)` });
    } else {
      planned.push({
        kind: "synthesize-guards",
        lane: "review-to-guard",
        provider: rtgRoute.provider,
        burnProvider: rtgRoute.provider,
        ...(rtgRoute.forceProvider ? { forceProvider: rtgRoute.forceProvider } : {}),
        target: `${findingsCount} extracted findings`,
      });
    }
  }

  return {
    admitted: true,
    now: now.toISOString(),
    maxTickets: rawLimit,
    eligibleProviders: urgentCheck.eligible,
    skippedProviders: urgentCheck.skippedProviders,
    planned,
    skipped,
    stopped: planned.length >= rawLimit ? `reached pass limit (${rawLimit})` : (planned.length ? "candidates queued" : "no eligible candidates"),
  };
}

export async function runBurnUseful({ dryRun = false, limit, deps = {} } = {}) {
  if (dryRun) {
    const plan = planBurnUseful({ ...deps, limit });
    return { ...plan, dryRun: true, enqueued: [], synthesized: null };
  }
  const lock = (deps.acquireLock ?? acquireBurnLock)(deps.lockFile);
  if (!lock.acquired) {
    return {
      admitted: false,
      dryRun: false,
      now: (deps.now ?? new Date()).toISOString(),
      maxTickets: limit ?? 4,
      eligibleProviders: [],
      skippedProviders: [],
      planned: [],
      skipped: [],
      enqueued: [],
      synthesized: null,
      stopped: `another burn-useful pass is active${lock.holderPid ? ` (pid ${lock.holderPid})` : ""}`,
    };
  }
  try {
    const plan = planBurnUseful({ ...deps, limit });
    if (!plan.admitted || !plan.planned.length) {
      return { ...plan, dryRun: false, enqueued: [], synthesized: null };
    }
    const enqueueFn = deps.enqueue ?? enqueue;
    const synthesizeFn = deps.synthesizeGuards ?? synthesizeGuards;
    const enqueued = [];
    let synthesized = null;
    for (const item of plan.planned) {
      if (item.kind === "enqueue") {
        const q = enqueueFn(item.ticket);
        enqueued.push({ id: q.id, lane: q.lane, target: item.target });
      } else if (item.kind === "synthesize-guards") {
        synthesized = await synthesizeFn({
          provider: item.burnProvider ?? item.provider,
          burnUseful: true,
          burnProvider: item.burnProvider ?? item.provider,
        });
      }
    }
    return { ...plan, dryRun: false, enqueued, synthesized };
  } finally {
    lock.release();
  }
}

export const BURN_LOG_FILE = join(STATE_DIR, "burn-useful.log");

// The daemon never runs burn-useful inline (contract discovery and synthesis can block
// queue drains): spawn a detached pass guarded by burn-useful.lock.
export function spawnBurnUsefulPass({ oracle = join(ROOT, "bin", "oracle"), logFile = BURN_LOG_FILE, lockFile = LOCK_FILE, spawnFn = spawn } = {}) {
  const existing = readLock(lockFile);
  if (lockHeld(existing)) return { spawned: false, pid: existing?.pid ?? null, why: `pass already running (pid ${existing?.pid ?? "?"})` };
  mkdirSync(dirname(logFile), { recursive: true });
  const fd = openSync(logFile, "a");
  try {
    const child = spawnFn(process.execPath, [oracle, "burn-useful"], { detached: true, stdio: ["ignore", fd, fd], env: process.env });
    child.unref();
    return { spawned: true, pid: child.pid ?? null, logFile };
  } finally {
    closeSync(fd);
  }
}

export function formatBurnUseful(res) {
  const L = [`burn-useful @ ${res.now}${res.dryRun ? " (dry run)" : ""}`];
  if (res.eligibleProviders.length) {
    for (const p of res.eligibleProviders) {
      const exp = p.earliestExpires ? ` expiring by ${p.earliestExpires.slice(0, 10)}` : "";
      const pace = p.reason === "behind-pace" && Number.isFinite(p.targetUsdPerDay) ? ` · target $${p.targetUsdPerDay.toFixed(2)}/day` : "";
      const kind = p.reason === "behind-pace" ? "pace" : "urgent";
      const cap = p.uncapped
        ? `no daily cap in urgent window; $${p.dailyHeadroomUsd.toFixed(2)} above floor`
        : `$${p.dailyHeadroomUsd.toFixed(2)} cap headroom`;
      L.push(`  ${kind} ${p.provider}: est $${p.remainingUsd.toFixed(2)}${exp}${pace} · today $${p.todaySpendUsd.toFixed(2)} (${cap})`);
    }
  }
  for (const sp of res.skippedProviders ?? []) L.push(`  skip provider ${sp.provider}: ${sp.reason}`);
  if (res.dryRun) {
    L.push(res.planned.length ? "planned:" : "planned: none");
    for (const item of res.planned) L.push(`  - ${item.lane}: ${item.target}`);
  } else {
    for (const q of res.enqueued ?? []) L.push(`  queued ${q.lane} ${q.id} (${q.target})`);
    if (res.synthesized) {
      L.push(`  ${res.synthesized.ok ? "✓" : "✗"} review-to-guard ${res.synthesized.id}${typeof res.synthesized.costUsd === "number" ? ` $${res.synthesized.costUsd.toFixed(4)}` : ""}`);
    }
  }
  for (const sk of res.skipped ?? []) L.push(`  skip ${sk.lane}${sk.target ? ` (${sk.target})` : ""}: ${sk.reason}`);
  L.push(`stopped: ${res.stopped}`);
  return L.join("\n");
}
