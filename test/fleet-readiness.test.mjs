import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, loadConfig } from "../src/config.mjs";
import { FLEET_SCHEMA, buildFleetReadiness, laneCatalog, normalizeAgyQuota, oracleFleetView } from "../src/fleet/readiness.mjs";
import { grantExpiry, grantRemaining, providerOpen } from "../src/router.mjs";

const NOW = new Date("2026-12-14T03:00:00Z");
const h = (hours) => new Date(NOW.getTime() + hours * 3_600_000).toISOString();

function agy(overrides = {}) {
  return {
    generated_at: h(-0.5),
    accounts: [
      { host: "workstation", buckets: { gemini: { remaining_pct: 80, reset_at: h(100) }, "3p": { remaining_pct: 60, reset_at: h(90) } } },
      { host: "worker-1", buckets: { gemini: { remaining_pct: 50, reset_at: h(40) }, "3p": { remaining_pct: 30, reset_at: h(30) } } },
      { host: "worker-2", buckets: { gemini: { remaining_pct: 100, reset_at: h(160) }, "3p": { remaining_pct: 100, reset_at: h(160) } } },
      ...(overrides.extra ?? []),
    ],
  };
}

function pace(subs = {}) {
  const base = {
    "codex-1": { est_remaining_pct: 70, reset_at_resolved: h(60) },
    "codex-2": { est_remaining_pct: 40, reset_at_resolved: h(80) },
    "muse-1": { est_remaining_pct: 90, reset_at_resolved: h(120) },
    "cursor-1": { est_remaining_pct: 100, reset_at_resolved: h(200) },
    "grok-1": { est_remaining_pct: 100, reset_at_resolved: h(200) },
    "claude-1": { est_remaining_pct: 100, reset_at_resolved: h(200) },
  };
  return {
    evaluated_at: NOW.toISOString(),
    subscriptions: Object.entries({ ...base, ...subs }).filter(([, v]) => v).map(([id, v]) => ({ id, tracking: "clock_tripwire", clamped_429: false, observation_stale: false, ...v })),
  };
}

test("lane catalog follows the owner off-ramp order and covers all 8 subscriptions (AGY split Gemini/3P)", () => {
  const ids = laneCatalog().map((l) => l.id);
  assert.deepEqual(ids, [
    "muse-1", "chatgpt-pro-b",
    "agy-local:3p", "agy-local:gemini", "agy-worker-1:3p", "agy-worker-1:gemini", "agy-worker-2:3p", "agy-worker-2:gemini",
    "chatgpt-pro-a", "cursor-1", "grok-1",
  ]);
  assert.equal(new Set(laneCatalog().map((l) => l.subscription === "antigravity" ? `agy-${l.host}` : l.id)).size, 8);
  assert.deepEqual(laneCatalog({ offrampChatgpt: "a" }).map((l) => l.id).slice(0, 2), ["muse-1", "chatgpt-pro-a"]);
  assert.throws(() => laneCatalog({ offrampChatgpt: "c" }), /offramp-chatgpt/);
});

test("normalizeAgyQuota maps host aliases and buckets, applies unsplit readings to both buckets, and rejects unknowns", () => {
  const n = normalizeAgyQuota({
    generated_at: NOW.toISOString(),
    accounts: [
      { host: "agy-local", remaining_pct: 42, reset_at: h(5) },
      { host: "WORKER1", bucket: "claude", remaining_pct: "33" },
      { host: "worker-2", buckets: [{ bucket: "google", remaining_fraction: 0.25 }] },
      { host: "workstation-a", remaining_pct: 50 },
      { host: "worker-1", bucket: "mystery", remaining_pct: 50 },
      { host: "worker-1", bucket: "gemini", remaining_pct: 140 },
    ],
  });
  assert.deepEqual(n.readings.map((r) => `${r.host}:${r.bucket}:${r.remainingPct}:${r.basis}`), [
    "local:3p:42:combined-no-bucket-split", "local:gemini:42:combined-no-bucket-split",
    "worker-1:3p:33:agy-quota", "worker-2:gemini:25:agy-quota",
  ]);
  assert.deepEqual(n.rejected.map((r) => r.reason), ["unknown_host", "unknown_bucket:mystery", "invalid_remaining_pct"]);
});

test("Muse wins by off-ramp priority when every lane is fresh and nothing is urgent", () => {
  const r = buildFleetReadiness({ agyQuota: agy(), paceStatus: pace(), now: NOW });
  assert.equal(r.schema, FLEET_SCHEMA);
  assert.equal(r.readOnly, true);
  assert.equal(r.ok, true);
  assert.equal(r.recommendation.lane, "muse-1");
  assert.deepEqual(r.recommendation.runnersUp, ["chatgpt-pro-b", "agy-worker-1:3p", "agy-worker-1:gemini"]);
  assert.equal(r.lanes.length, 11);
});

test("a lane resetting in <24h with >=20% left outranks off-ramp order (zero wasted resets)", () => {
  const r = buildFleetReadiness({ agyQuota: agy({ extra: [{ host: "worker-2", bucket: "gemini", remaining_pct: 55, reset_at: h(6) }] }), paceStatus: pace(), now: NOW });
  assert.equal(r.recommendation.lane, "agy-worker-2:gemini");
  assert.match(r.recommendation.why, /resets in 6h with 55% left/);
  const urgentLow = buildFleetReadiness({ agyQuota: agy({ extra: [{ host: "worker-2", bucket: "gemini", remaining_pct: 10, reset_at: h(6) }] }), paceStatus: pace(), now: NOW });
  assert.equal(urgentLow.recommendation.lane, "muse-1", "below the urgent surplus the reading is conservative (min of readings) and not urgent");
  // Two urgent lanes share the urgent band: off-ramp priority first, then earliest reset.
  const two = buildFleetReadiness({ agyQuota: agy({ extra: [{ host: "worker-1", bucket: "3p", remaining_pct: 25, reset_at: h(3) }] }), paceStatus: pace({ "muse-1": { est_remaining_pct: 50, reset_at_resolved: h(20) } }), now: NOW });
  assert.equal(two.recommendation.lane, "muse-1");
  assert.deepEqual(two.lanes.filter((l) => l.urgent).map((l) => l.id).sort(), ["agy-worker-1:3p", "muse-1"]);
});

test("ties inside the AGY tier break by earliest reset, then highest remaining", () => {
  const r = buildFleetReadiness({ agyQuota: agy(), paceStatus: pace({ "muse-1": null, "codex-2": { est_remaining_pct: 0, reset_at_resolved: h(80) } }), now: NOW });
  assert.equal(r.recommendation.lane, "agy-worker-1:3p");
  assert.equal(r.lanes.find((l) => l.id === "muse-1").reason, "pace_subscription_missing:muse-1");
  assert.equal(r.lanes.find((l) => l.id === "chatgpt-pro-b").reason, "exhausted");
});

test("clamped, stale, elapsed-reset and old observations are skipped, never rotated around", () => {
  const r = buildFleetReadiness({
    agyQuota: { generated_at: h(-10), accounts: agy().accounts },
    paceStatus: pace({
      "muse-1": { est_remaining_pct: 0, clamped_429: true, reset_at_resolved: h(50) },
      "codex-2": { est_remaining_pct: 40, observation_stale: true },
      "codex-1": { est_remaining_pct: 70, reset_at_resolved: null },
    }),
    now: NOW,
  });
  const reason = (id) => r.lanes.find((l) => l.id === id).reason;
  assert.equal(reason("muse-1"), "clamped_429_no_auto_rotate");
  assert.equal(reason("chatgpt-pro-b"), "pace_observation_stale");
  assert.match(reason("agy-worker-1:3p"), /observation_older_than_6h/);
  assert.equal(r.lanes.find((l) => l.id === "chatgpt-pro-a").eligible, true);
  assert.equal(reason("chatgpt-pro-a"), null);
  assert.equal(r.recommendation.lane, "chatgpt-pro-a");
  const elapsed = buildFleetReadiness({ agyQuota: { generated_at: h(-1), accounts: [{ host: "worker-1", bucket: "3p", remaining_pct: 90, reset_at: h(-0.5) }] }, now: NOW });
  assert.equal(elapsed.lanes.find((l) => l.id === "agy-worker-1:3p").reason, "reset_elapsed_reobserve");
  assert.equal(elapsed.ok, false);
  assert.match(elapsed.noRecommendationReason, /no eligible lane/);
});

test("pace snapshot freshness is validated at consumption time against now, maxAgeHours, and elapsed resets", () => {
  // Snapshot saved on Dec 14 with observation_stale=false is rejected on Dec 16.
  const dec16 = new Date("2026-12-16T03:00:00Z");
  const dec14Snap = pace({ "muse-1": { est_remaining_pct: 90, reset_at_resolved: "2026-12-15T12:00:00Z" } });
  const aged = buildFleetReadiness({ paceStatus: dec14Snap, now: dec16 });
  assert.equal(aged.ok, false);
  assert.equal(aged.recommendation, null);
  assert.equal(aged.lanes.find((l) => l.id === "muse-1").reason, "pace_snapshot_older_than_6h");

  // Even when maxAgeHours covers evaluated_at, an elapsed reset is rejected until refreshed.
  const elapsedReset = buildFleetReadiness({ paceStatus: dec14Snap, now: dec16, maxAgeHours: 72 });
  assert.equal(elapsedReset.lanes.find((l) => l.id === "muse-1").eligible, false);
  assert.equal(elapsedReset.lanes.find((l) => l.id === "muse-1").reason, "reset_elapsed_reobserve");
  assert.notEqual(elapsedReset.recommendation?.lane, "muse-1");
  const elapsedOnly = buildFleetReadiness({
    paceStatus: {
      evaluated_at: NOW.toISOString(),
      subscriptions: [{ id: "muse-1", tracking: "clock_tripwire", clamped_429: false, observation_stale: false, est_remaining_pct: 90, reset_at_resolved: "2026-12-15T12:00:00Z" }],
    },
    now: dec16,
    maxAgeHours: 72,
  });
  assert.equal(elapsedOnly.ok, false);
  assert.equal(elapsedOnly.lanes.find((l) => l.id === "muse-1").reason, "reset_elapsed_reobserve");

  // Fresh evaluated_at with a stale per-subscription observed_at is rejected.
  const staleObs = buildFleetReadiness({
    paceStatus: pace({
      "muse-1": { est_remaining_pct: 90, observed_at: h(-8), reset_at_resolved: h(40) },
      "codex-2": { est_remaining_pct: 40, observed_at: h(-1), reset_at_resolved: h(80) },
    }),
    now: NOW,
  });
  assert.equal(staleObs.lanes.find((l) => l.id === "muse-1").eligible, false);
  assert.equal(staleObs.lanes.find((l) => l.id === "muse-1").reason, "observation_older_than_6h");
  assert.equal(staleObs.recommendation.lane, "chatgpt-pro-b");

  // Missing or malformed producer timestamps fail closed.
  const missingEval = buildFleetReadiness({ paceStatus: { subscriptions: pace().subscriptions }, now: NOW });
  assert.equal(missingEval.ok, false);
  assert.equal(missingEval.lanes.find((l) => l.id === "muse-1").reason, "no_pace_evaluated_at");

  const badEval = buildFleetReadiness({ paceStatus: { evaluated_at: "not-a-timestamp", subscriptions: pace().subscriptions }, now: NOW });
  assert.equal(badEval.ok, false);
  assert.equal(badEval.lanes.find((l) => l.id === "muse-1").reason, "invalid_pace_evaluated_at");

  const badObsAndReset = buildFleetReadiness({
    paceStatus: pace({
      "muse-1": { est_remaining_pct: 90, observed_at: "bogus", reset_at_resolved: h(40) },
      "codex-2": { est_remaining_pct: 50, reset_at_resolved: "not-a-date" },
      "codex-1": { est_remaining_pct: 50, reset_at_resolved: null, reset_at: h(-0.5) },
      "cursor-1": null,
      "grok-1": null,
    }),
    now: NOW,
  });
  assert.equal(badObsAndReset.ok, false);
  assert.equal(badObsAndReset.lanes.find((l) => l.id === "muse-1").reason, "invalid_observed_at");
  assert.equal(badObsAndReset.lanes.find((l) => l.id === "chatgpt-pro-b").reason, "invalid_reset_at");
  assert.equal(badObsAndReset.lanes.find((l) => l.id === "chatgpt-pro-a").reason, "reset_elapsed_reobserve");
});

test("no inputs -> no recommendation; bounds on policy knobs fail closed", () => {
  const r = buildFleetReadiness({ now: NOW });
  assert.equal(r.ok, false);
  assert.equal(r.recommendation, null);
  assert.ok(r.lanes.every((l) => !l.eligible));
  assert.throws(() => buildFleetReadiness({ now: NOW, maxAgeHours: 0 }), /max-age-hours/);
  assert.throws(() => buildFleetReadiness({ now: NOW, minRemainingPct: 101 }), /min-remaining-pct/);
});

test("oracle view attaches OpenAI grant tranches to the ChatGPT $500 lanes from the local ledger only", () => {
  const cfg = loadConfig();
  const oracle = oracleFleetView({ cfg, entries: [], closures: {}, now: NOW, providerOpen, grantRemaining, grantExpiry });
  assert.deepEqual(Object.keys(oracle.providers), ["openai", "anthropic", "gemini"]);
  assert.equal(oracle.providers.openai.keySlots, 2);
  const r = buildFleetReadiness({ agyQuota: agy(), paceStatus: pace(), oracle, now: NOW });
  assert.equal(r.lanes.find((l) => l.id === "chatgpt-pro-a").apiGrant.id, "openai-a");
  assert.equal(r.lanes.find((l) => l.id === "chatgpt-pro-b").apiGrant.id, "openai-b");
  assert.deepEqual(r.apiGrants.map((g) => g.id), ["openai-a", "openai-b"]);
  assert.equal(r.apiGrants[0].expires, "2026-12-29");
});

test("shipped CLI reads files/stdin, emits one JSON recommendation, and creates no state", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oracle-fleet-")));
  try {
    const state = join(root, "state"), runs = join(root, "runs");
    mkdirSync(state); mkdirSync(runs);
    writeFileSync(join(root, "agy.json"), JSON.stringify(agy()));
    const env = { HOME: root, PATH: process.env.PATH, ORACLE_STATE_DIR: state, ORACLE_RUNS_DIR: runs, ORACLE_NO_PROMPT: "1" };
    const run = (args, input) => spawnSync(process.execPath, [join(ROOT, "bin/oracle"), "fleet", "readiness", ...args], { encoding: "utf8", env, input });
    const out = run(["--agy-quota-json", join(root, "agy.json"), "--pace-status-json", "-", "--now", NOW.toISOString(), "--json"], JSON.stringify(pace()));
    assert.equal(out.status, 0, out.stderr);
    const j = JSON.parse(out.stdout);
    assert.equal(j.recommendation.lane, "muse-1");
    assert.equal(j.inputs.paceStatus.source, "stdin");
    assert.match(j.inputs.agyQuota.sha256, /^[0-9a-f]{64}$/);
    const text = run(["--agy-quota-json", join(root, "agy.json"), "--now", NOW.toISOString()]);
    assert.match(text.stdout, /next: agy-worker-1:3p/);
    assert.notEqual(run(["--agy-quota-json", "-", "--pace-status-json", "-"]).status, 0);
    assert.match(run(["--agy-quota-json", join(root, "missing.json")]).stderr, /ENOENT|no such file/);
    writeFileSync(join(root, "bad.json"), "{nope");
    assert.match(run(["--agy-quota-json", join(root, "bad.json")]).stderr, /not valid JSON/);
    assert.deepEqual(readdirSync(state), []);
    assert.deepEqual(readdirSync(runs), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
