import { test } from "node:test";
import assert from "node:assert/strict";
import { route, urgentProviders, eligiblePacedProviders } from "../src/router.mjs";
import { priceUsd, isQuotaRefusal } from "../src/ledger.mjs";

const lanes = {
  "diff-audit": { primary: "openai", fallback: "anthropic" },
  "arch-checkpoint": { primary: "anthropic", fallback: "openai" },
  "ux-explore": { primary: "gemini", fallback: null },
};
const providers = { openai: {}, anthropic: {}, gemini: { monthlyCapUsd: 100 } };
const policy = { urgentWindowDays: 7, urgentDailyCapUsd: 45 };
const now = new Date("2026-10-29T12:00:00Z");
const grants = [
  { id: "openai-a", provider: "openai", amountUsd: 500, renewDay: 29, expires: "2026-11-29", stacks: false },
  { id: "anthropic-expiring", provider: "anthropic", amountUsd: 199.8, renewDay: null, expires: "2026-11-03", stacks: false },
  { id: "gemini", provider: "gemini", amountUsd: 100, renewDay: 1, expires: null, stacks: true },
];
const base = { lanes, grants, providers, policy, now, closures: {}, entries: [] };

test("expiring Claude grant is urgent and takes over OpenAI lanes", () => {
  const u = urgentProviders(grants, [], policy, now);
  assert.equal(u.get("anthropic").grant, "anthropic-expiring");
  const d = route("diff-audit", base);
  assert.equal(d.provider, "anthropic");
  assert.match(d.reasons[0], /urgent burn/);
});

test("urgent burn respects the daily cap", () => {
  const entries = [{ at: "2026-10-29T08:00:00Z", provider: "anthropic", costUsd: 46 }];
  const d = route("diff-audit", { ...base, entries });
  assert.equal(d.provider, "openai");
});

test("quota closure falls to fallback; none means skip", () => {
  const closures = { anthropic: { reason: "quota", until: "2026-11-30T00:00:00Z" }, gemini: { reason: "quota", until: null } };
  assert.equal(route("arch-checkpoint", { ...base, closures }).provider, "openai");
  assert.equal(route("ux-explore", { ...base, closures }).provider, null);
});

test("gemini monthly cap closes the lane", () => {
  const entries = [{ at: "2026-10-02T00:00:00Z", provider: "gemini", costUsd: 100.01 }];
  const d = route("ux-explore", { ...base, entries });
  assert.equal(d.provider, null);
  assert.match(d.reasons[0], /monthly cap/);
});

test("multimodal never reroutes off gemini even under urgent burn", () => {
  assert.equal(route("ux-explore", base).provider, "gemini");
});

test("pricing and refusal detection", () => {
  assert.equal(priceUsd({ input: 1, output: 10 }, { input: 1_000_000, output: 100_000 }), 2);
  assert.ok(isQuotaRefusal(429, '{"error":{"type":"insufficient_quota"}}'));
  assert.ok(isQuotaRefusal(400, "Your credit balance is too low"));
  assert.ok(isQuotaRefusal(400, '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC."}}'));
  assert.ok(isQuotaRefusal(429, "You have reached your specified API usage limit"));
  assert.ok(isQuotaRefusal(400, "You have reached your monthly usage limit"));
  assert.ok(isQuotaRefusal(429, "You have reached your usage limits"));
  assert.ok(!isQuotaRefusal(400, '{"type":"error","error":{"type":"invalid_request_error","message":"messages: text content blocks must be non-empty"}}'));
  assert.ok(!isQuotaRefusal(400, "max_tokens: 99999 > 64000, which is the maximum allowed"));
  assert.ok(!isQuotaRefusal(400, "prompt is too long: 250000 tokens > 200000 maximum"));
  assert.ok(!isQuotaRefusal(429, "rate limit exceeded, retry"));
  assert.ok(!isQuotaRefusal(429, "You have reached your rate limit"));
  assert.ok(!isQuotaRefusal(500, "You have reached your specified API usage limits"));
});

import { grantExpiry, remainingByGrant } from "../src/router.mjs";

test("renewing grants expire at next renewal, not a stale expires field", () => {
  const g = { id: "o", provider: "openai", amountUsd: 500, renewDay: 29, expires: "2026-01-01", stacks: false };
  assert.equal(grantExpiry(g, new Date("2026-10-29T12:00:00Z")).slice(0, 10), "2026-11-29");
  assert.equal(grantExpiry(g, new Date("2026-11-25T12:00:00Z")).slice(0, 10), "2026-11-29");
  const u = urgentProviders([g], [], policy, new Date("2026-11-25T12:00:00Z"));
  assert.equal(u.get("openai").grant, "o");
});

test("provider spend burns the earliest-expiring grant first", () => {
  const entries = [{ at: "2026-10-29T08:00:00Z", provider: "anthropic", costUsd: 150 }];
  const gs = [
    { id: "monthly", provider: "anthropic", amountUsd: 200, renewDay: 15, expires: null, stacks: false },
    { id: "expiring", provider: "anthropic", amountUsd: 199.8, renewDay: null, expires: "2026-11-03", stacks: false },
  ];
  const r = remainingByGrant(gs, entries, now);
  assert.equal(+r.get("expiring").toFixed(2), 49.8);
  assert.equal(r.get("monthly"), 200);
});

test("gemini cap keeps a reserve so one call cannot cross it", () => {
  const entries = [{ at: "2026-10-02T00:00:00Z", provider: "gemini", costUsd: 98.5 }];
  assert.equal(route("ux-explore", { ...base, entries }).provider, null);
});

test("gemini-only lanes refuse a config that adds a fallback", () => {
  const bad = { ...lanes, "ux-explore": { primary: "gemini", fallback: "openai" } };
  assert.throws(() => route("ux-explore", { ...base, lanes: bad }), /Gemini-only/);
});

test("a provider whose key is unavailable is closed for the run and the lane falls back", () => {
  const d = route("diff-audit", { ...base, unavailable: new Set(["anthropic"]) });
  assert.equal(d.provider, "openai");
  assert.ok(d.reasons.some((r) => /anthropic key unavailable/.test(r)));
  const none = route("ux-explore", { ...base, unavailable: new Set(["gemini"]) });
  assert.equal(none.provider, null);
});

test("a forced provider with no key does not short-circuit routing", () => {
  assert.throws(() => route("ux-explore", { ...base, forceProvider: "openai" }), /does not list/);
  const d = route("arch-checkpoint", { ...base, forceProvider: "anthropic", unavailable: new Set(["anthropic"]) });
  assert.equal(d.provider, null);
});

import { pricesFor } from "../src/ledger.mjs";
import { renderBrief } from "../src/brief.mjs";

test("per-model price table resolves by model with a default", () => {
  const pcfg = { prices: { "claude-sonnet-5-5": { input: 2 }, default: { input: 4 } } };
  assert.equal(pricesFor(pcfg, "claude-sonnet-5-5").input, 2);
  assert.equal(pricesFor(pcfg, "claude-opus-5-5").input, 4);
  assert.equal(pricesFor({ prices: { input: 1.25 } }, "gpt-5.5").input, 1.25);
});

test("structured brief renders to the markdown shape", () => {
  const md = renderBrief({ verdict: "ok", findings: [{ severity: "high", location: "a.js:3", text: "boom" }], skipped: "nothing" });
  assert.match(md, /^VERDICT: ok/);
  assert.match(md, /- \[high\] a\.js:3 — boom/);
  assert.match(md, /SKIPPED: nothing/);
  assert.match(renderBrief({ verdict: "v", findings: [], skipped: "" }), /- none/);
});

test("vendor-doc-check now falls back to anthropic; ux-explore still gemini-only", () => {
  const lanes2 = { ...lanes, "vendor-doc-check": { primary: "gemini", fallback: "anthropic" } };
  const closures = { gemini: { reason: "quota", until: null } };
  assert.equal(route("vendor-doc-check", { ...base, lanes: lanes2, closures }).provider, "anthropic");
  assert.equal(route("ux-explore", { ...base, closures }).provider, null);
});

import { costFromIterations } from "../src/ledger.mjs";

test("advisor iterations are priced at the advisor model's rate", () => {
  const pcfg = { prices: { "claude-sonnet-5-5": { input: 2, output: 10 }, "claude-opus-5-5": { input: 4, output: 20 }, default: { input: 4, output: 20 } } };
  const its = [
    { model: "claude-sonnet-5-5", kind: "message", input: 1_000_000, output: 0 },
    { model: "claude-opus-5-5", kind: "advisor_message", input: 1_000_000, output: 100_000 },
  ];
  assert.equal(+costFromIterations(pcfg, "claude-sonnet-5-5", { input: 1_000_000, output: 0 }, its).toFixed(2), 2 + 4 + 2);
  assert.equal(costFromIterations(pcfg, "claude-sonnet-5-5", { input: 1_000_000, output: 0 }, []), 2);
});

test("eligiblePacedProviders admits behind-pace non-Gemini providers without blockers while preserving urgent grant rules", () => {
  const steadyGrants = [
    { id: "openai-a", provider: "openai", amountUsd: 500, renewDay: null, expires: "2026-12-20", stacks: false },
    { id: "anthropic-a", provider: "anthropic", amountUsd: 200, renewDay: null, expires: "2026-12-20", stacks: false },
    { id: "gemini", provider: "gemini", amountUsd: 100, renewDay: 1, expires: null, stacks: true },
  ];
  const credits = {
    accounts: [
      {
        provider: "openai",
        blockers: [],
        targetUsdPerDay: 20,
        eligibleRemainingUsd: 200,
        tranches: [{ expiresAt: "2026-12-20T00:00:00Z" }],
      },
      {
        provider: "anthropic",
        blockers: ["missing_snapshot"],
        targetUsdPerDay: 20,
        eligibleRemainingUsd: 180,
        tranches: [{ expiresAt: "2026-12-20T00:00:00Z" }],
      },
      {
        provider: "gemini",
        blockers: [],
        targetUsdPerDay: 10,
        eligibleRemainingUsd: 90,
        tranches: [],
      },
    ],
  };
  const pacingPolicy = { urgentWindowDays: 7, urgentDailyCapUsd: 45, burnUsefulMinRemainingUsd: 50, pacingBehindRatio: 0.5 };
  const behind = eligiblePacedProviders({
    grants: steadyGrants,
    providers,
    policy: pacingPolicy,
    entries: [{ at: "2026-10-29T08:00:00Z", provider: "openai", costUsd: 4 }],
    closures: {},
    credits,
    now,
  });
  assert.deepEqual(behind.eligible.map((p) => p.provider), ["openai"]);
  assert.equal(behind.eligible[0].reason, "behind-pace");
  assert.equal(behind.eligible[0].targetUsdPerDay, 20);
  assert.equal(behind.eligible[0].dailyHeadroomUsd, 16);

  // Once today's spend reaches targetUsdPerDay * pacingBehindRatio ($10), behind-pace admission stops.
  const onPace = eligiblePacedProviders({
    grants: steadyGrants,
    providers,
    policy: pacingPolicy,
    entries: [{ at: "2026-10-29T08:00:00Z", provider: "openai", costUsd: 10 }],
    closures: {},
    credits,
    now,
  });
  assert.deepEqual(onPace.eligible, []);
});

test("3-provider lanes (deep-reasoning, research-brief, synthesis) fall back to gemini, allow --provider gemini, and enforce the Gemini monthly cap", () => {
  const threeLanes = {
    ...lanes,
    "deep-reasoning": { primary: "openai", fallback: "anthropic", fallbacks: ["gemini"] },
    "research-brief": { primary: "openai", fallback: "anthropic", fallbacks: ["gemini"] },
    "synthesis": { primary: "openai", fallback: "anthropic", fallbacks: ["gemini"] },
  };
  const quietGrants = [];
  const bothClosed = {
    openai: { reason: "quota", until: null },
    anthropic: { reason: "quota", until: null },
  };
  const geminiAtCap = [{ at: "2026-10-02T00:00:00Z", provider: "gemini", costUsd: 96 }]; // 96 + $5 reserve >= $100

  for (const lane of ["deep-reasoning", "research-brief", "synthesis"]) {
    // Primary stays openai when all are open; first fallback stays anthropic when openai is closed.
    assert.equal(route(lane, { ...base, lanes: threeLanes, grants: quietGrants }).provider, "openai", `${lane} primary`);
    assert.equal(route(lane, { ...base, lanes: threeLanes, grants: quietGrants, closures: { openai: { reason: "quota", until: null } } }).provider, "anthropic", `${lane} first fallback`);
    // Final fallback routes to gemini when both openai and anthropic are closed.
    assert.equal(route(lane, { ...base, lanes: threeLanes, grants: quietGrants, closures: bothClosed }).provider, "gemini", `${lane} third fallback`);
    // Explicit --provider gemini works when Gemini is under cap.
    const forced = route(lane, { ...base, lanes: threeLanes, grants: quietGrants, forceProvider: "gemini" });
    assert.equal(forced.provider, "gemini", `${lane} forced gemini`);
    assert.match(forced.reasons[0], /forced by --provider/);
    // Gemini $100/mo cap + $5 reserve blocks both fallback and explicit --provider gemini.
    const cappedFallback = route(lane, { ...base, lanes: threeLanes, grants: quietGrants, closures: bothClosed, entries: geminiAtCap });
    assert.equal(cappedFallback.provider, null, `${lane} fallback respects gemini cap`);
    assert.ok(cappedFallback.reasons.some((r) => /monthly cap/.test(r)));
    const cappedForced = route(lane, { ...base, lanes: threeLanes, grants: quietGrants, forceProvider: "gemini", entries: geminiAtCap });
    assert.equal(cappedForced.provider, null, `${lane} forced gemini respects cap`);
    assert.match(cappedForced.reasons[0], /monthly cap/);
  }
  // Lanes not listing gemini still reject --provider gemini and do not fall back to gemini.
  assert.throws(() => route("diff-audit", { ...base, lanes: threeLanes, forceProvider: "gemini" }), /does not list provider gemini/);
  assert.equal(route("diff-audit", { ...base, lanes: threeLanes, closures: bothClosed }).provider, null);
});
