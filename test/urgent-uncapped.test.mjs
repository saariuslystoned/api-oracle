// Standing rule (2026-11-26 amendment): a provider inside its urgent burn
// window has no urgent daily cap; the cap returns when the window ends or the
// grant runs out. Gemini and behind-pace pools keep their caps. Also covers
// burn-useful's expiry-pressure provider choice and contract-verify groups.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { eligiblePacedProviders, eligibleUrgentProviders, route, urgentProviders, urgentWindowUncapped } from "../src/router.mjs";
import { CONTRACT_GROUPS, burnPressureUsdPerDay, formatBurnUseful, planBurnUseful } from "../src/burn-useful.mjs";
import { runTicket } from "../src/run.mjs";
import { writeBrief } from "../src/brief.mjs";

const cfg = loadConfig();
const legacy = { ...cfg, policy: { ...cfg.policy, urgentWindowUncapped: false } };
// 2026-11-26 22:00Z: openai-a/b expire 11-29 (~2.1d), anthropic 12-03 (~6.1d), gemini stacks.
const NOW = new Date("2026-11-26T22:00:00Z");
const heavyDay = [
  { at: "2026-11-26T01:00:00Z", provider: "openai", costUsd: 120 },
  { at: "2026-11-26T01:00:00Z", provider: "anthropic", costUsd: 60 },
  { at: "2026-11-26T01:00:00Z", provider: "gemini", costUsd: 2 },
];

test("config turns the standing no-cap rule on and keeps the $45 number for paced pools", () => {
  assert.equal(cfg.policy.urgentWindowUncapped, true);
  assert.equal(urgentWindowUncapped(cfg.policy), true);
  assert.equal(urgentWindowUncapped({}), false, "a missing key restores the cap (safe direction)");
  assert.equal(cfg.policy.urgentDailyCapUsd, 45);
  assert.equal(cfg.providers.gemini.monthlyCapUsd, 500, "Gemini keeps its monthly cap");
});

test("inside the urgent window openai and anthropic have no daily cap; gemini never enters the window", () => {
  const urgent = urgentProviders(cfg.grants, heavyDay, cfg.policy, NOW);
  assert.deepEqual([...urgent.keys()].sort(), ["anthropic", "openai"]);
  for (const p of ["openai", "anthropic"]) {
    assert.equal(urgent.get(p).capped, false, `${p} not capped after a heavy day`);
    assert.equal(urgent.get(p).dailyCapUsd, null);
  }
  assert.equal(urgent.has("gemini"), false);

  const elig = eligibleUrgentProviders({ cfg, entries: heavyDay, closures: {}, now: NOW });
  const byP = Object.fromEntries(elig.eligible.map((p) => [p.provider, p]));
  assert.equal(byP.openai.uncapped, true);
  assert.equal(byP.anthropic.uncapped, true);
  assert.equal(byP.openai.dailyCapUsd, null);
  // Headroom is the grant above the $50 floor: $1000 - $120 = $880 left, $830 above floor.
  assert.equal(byP.openai.remainingUsd, 880);
  assert.equal(byP.openai.dailyHeadroomUsd, 830);
  assert.equal(elig.skippedProviders.length, 0);
  assert.match(formatBurnUseful({ ...elig, now: NOW.toISOString(), dryRun: true, planned: [], skipped: [], stopped: "x", eligibleProviders: elig.eligible }), /urgent openai: .*no daily cap in urgent window; \$830\.00 above floor/);

  // Routing still prefers the urgent provider and keeps the urgent burn profile.
  const r = route("vendor-doc-check", { lanes: cfg.lanes, grants: cfg.grants, entries: heavyDay, closures: {}, providers: cfg.providers, policy: cfg.policy, now: NOW });
  assert.equal(r.provider, "anthropic");
  assert.equal(r.urgent.capped, false);
});

test("legacy policy (urgentWindowUncapped false) still caps at $45 inside the window", () => {
  const urgent = urgentProviders(legacy.grants, heavyDay, legacy.policy, NOW);
  assert.equal(urgent.get("openai").capped, true);
  const elig = eligibleUrgentProviders({ cfg: legacy, entries: heavyDay, closures: {}, now: NOW });
  assert.equal(elig.eligible.length, 0);
  assert.match(elig.skippedProviders.map((s) => s.reason).join("; "), /urgentDailyCapUsd \$45 reached/);
});

test("the cap returns on its own when the window ends or the grant runs out", () => {
  // Window ends: 2026-11-30, openai's next renewal is 12-29 (outside 7d); anthropic still urgent until 12-03.
  const after = new Date("2026-11-30T12:00:00Z");
  const day = [
    { at: "2026-11-30T01:00:00Z", provider: "openai", costUsd: 50 },
    { at: "2026-11-30T01:00:00Z", provider: "anthropic", costUsd: 50 },
  ];
  const urgent = urgentProviders(cfg.grants, day, cfg.policy, after);
  assert.equal(urgent.has("openai"), false, "openai left the window");
  assert.equal(urgent.get("anthropic").capped, false, "anthropic still inside its window");
  // A behind-pace openai pool is back under the $45 cap.
  const credits = { accounts: [{ provider: "openai", blockers: [], targetUsdPerDay: 200, eligibleRemainingUsd: 900, tranches: [] }] };
  const paced = eligiblePacedProviders({ cfg, entries: day, closures: {}, credits, now: after });
  assert.equal(paced.eligible.some((p) => p.provider === "openai"), false, "openai at $50 today is over the $45 paced cap");
  const pacedLight = eligiblePacedProviders({ cfg, entries: [{ at: "2026-11-30T01:00:00Z", provider: "openai", costUsd: 5 }], closures: {}, credits, now: after });
  const o = pacedLight.eligible.find((p) => p.provider === "openai");
  assert.equal(o.reason, "behind-pace");
  assert.equal(o.dailyHeadroomUsd, 40, "min($45 cap, $200 target) - $5");

  // Grant runs out: openai spent down to $40 left (below the $50 floor) -> not burn-eligible.
  const spent = [{ at: "2026-11-10T00:00:00Z", provider: "openai", costUsd: 960 }];
  const low = eligibleUrgentProviders({ cfg, entries: spent, closures: {}, now: NOW });
  assert.equal(low.eligible.some((p) => p.provider === "openai"), false);
  assert.match(low.skippedProviders.find((s) => s.provider === "openai").reason, /<= \$50 floor/);
  // Fully exhausted: openai drops out of the urgent set entirely.
  const gone = urgentProviders(cfg.grants, [{ at: "2026-11-10T00:00:00Z", provider: "openai", costUsd: 1000 }], cfg.policy, NOW);
  assert.equal(gone.has("openai"), false);

  // Quota closures stay a hard stop.
  const closed = eligibleUrgentProviders({ cfg, entries: [], closures: { openai: { reason: "quota refusal (429)", until: "2026-11-29T00:00:00Z" } }, now: NOW });
  assert.equal(closed.eligible.some((p) => p.provider === "openai"), false);
});

test("a burn ticket dispatches on the urgent profile after $120 spent today", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-uncapped-"));
  try {
    const calls = [];
    const res = await runTicket(
      { id: "uncapped-1", lane: "pr-audit", repo: null, ghRepo: "example-org/api-oracle", pr: 70, provider: "openai", burnUseful: true, burnProvider: "openai", source: "burn-useful" },
      {
        deps: {
          cfg,
          now: NOW,
          credits: null,
          readLedger: () => heavyDay,
          readClosures: () => ({}),
          resolveKey: () => ({ value: "k", source: "test" }),
          build: () => ({ system: "s", user: "u" }),
          appendLedger: () => {},
          writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
          callFn: async (prov, _f, _v, payload) => {
            calls.push(`${prov}:${payload.model}`);
            return { ok: true, text: "VERDICT: clean\n\nFINDINGS:\n- none\n", usage: { input: 100, cachedInput: 0, output: 20 } };
          },
        },
      },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(calls, ["openai:gpt-6.2-astra"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("burn-useful sends work to the provider whose credit expires fastest and plans every contract group once a day", () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-cv-groups-"));
  try {
    const reposRoot = join(tmp, "repos");
    for (const r of ["example-org/commerce", "example-org/payments", "example-org/courier", "example-org/inventory", "example-org/coupons"]) {
      mkdirSync(join(reposRoot, r), { recursive: true });
      writeFileSync(join(reposRoot, r, "FEATURE_MAP.md"), "# map\n");
    }
    assert.deepEqual(CONTRACT_GROUPS.map((g) => g.id), ["core", "customer", "catalog"]);
    assert.ok(!CONTRACT_GROUPS.some((g) => g.repos.includes("example-org/archived-repo")), "archived blocks stays out");
    const base = { cfg, entries: heavyDay, closures: {}, queued: [], now: NOW, reposRoot, findingsCount: 0, synthesizedFindingsCount: 0, limit: 10 };

    const plan = planBurnUseful({ ...base, briefs: [] });
    assert.equal(plan.admitted, true);
    const cv = plan.planned.filter((p) => p.lane === "contract-verify");
    assert.deepEqual(cv.map((p) => p.ticket.contractGroup), ["core", "customer", "catalog"]);
    // openai: $880 / ~2.08d ≈ $423/day beats anthropic $140 / ~6.08d ≈ $23/day,
    // so contract-verify (primary anthropic) is forced onto openai.
    assert.ok(burnPressureUsdPerDay(plan.eligibleProviders.find((p) => p.provider === "openai"), NOW) > burnPressureUsdPerDay(plan.eligibleProviders.find((p) => p.provider === "anthropic"), NOW));
    for (const p of cv) {
      assert.equal(p.provider, "openai");
      assert.equal(p.ticket.burnProvider, "openai");
    }
    assert.match(cv[1].target, /^customer: example-org\/commerce, example-org\/courier$/);

    // Today's briefs dedupe per group; a legacy brief with no group counts as core.
    const briefs = [
      { lane: "contract-verify", provider: "openai", createdAt: "2026-11-26T10:00:00Z" },
      { lane: "contract-verify", contractGroup: "catalog", provider: "openai", createdAt: "2026-11-26T11:00:00Z" },
    ];
    const deduped = planBurnUseful({ ...base, briefs });
    assert.deepEqual(deduped.planned.filter((p) => p.lane === "contract-verify").map((p) => p.ticket.contractGroup), ["customer"]);
    assert.deepEqual(deduped.skipped.filter((s) => s.lane === "contract-verify").map((s) => s.target), ["core", "catalog"]);

    // When anthropic is the only eligible provider the lane stays on its natural route.
    const openaiClosed = planBurnUseful({ ...base, briefs: [], closures: { openai: { reason: "quota refusal (429)", until: "2026-11-29T00:00:00Z" } } });
    assert.ok(openaiClosed.planned.filter((p) => p.lane === "contract-verify").every((p) => p.provider === "anthropic"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("both providers urgent: routing puts the higher expiry pressure first, so an Anthropic-primary lane goes to OpenAI until 11-29", () => {
  const state = { lanes: cfg.lanes, grants: cfg.grants, entries: [], closures: {}, providers: cfg.providers, policy: cfg.policy, now: NOW };
  // review-to-guard has the retired fix lane's shape: Anthropic primary, OpenAI fallback.
  const r2g = route("review-to-guard", state);
  assert.equal(r2g.provider, "openai");
  assert.match(r2g.reasons.join("; "), /urgent burn: openai grant openai-a expires 2026-11-29/);
  // Lanes with OpenAI primary are unchanged.
  assert.equal(route("pr-audit", state).provider, "openai");
  // After OpenAI leaves its window (11-30), anthropic (12-03) leads again.
  assert.equal(route("review-to-guard", { ...state, now: new Date("2026-11-30T12:00:00Z") }).provider, "anthropic");
  // Legacy cap path: a capped urgent provider still drops behind.
  const capped = route("review-to-guard", { ...state, policy: legacy.policy, entries: [{ at: "2026-11-26T01:00:00Z", provider: "openai", costUsd: 50 }] });
  assert.equal(capped.provider, "anthropic");
});
