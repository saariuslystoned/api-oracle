// Locked rules 1-3 from decisions/2026-10-29-spend-lanes-lock.md, pinned here
// independent of config: a config edit that drifts from the decision record
// fails this file until the record changes with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.mjs";
import { route, urgentProviders, GEMINI_ONLY, laneProviders } from "../src/router.mjs";
import { isQuotaRefusal } from "../src/ledger.mjs";

// Routing table as locked, with the 2026-10-30 amendments (vendor-doc-check
// fallback, review-to-guard lane) and 2026-12-01 amendment (Gemini final
// fallback on synthesis, deep-reasoning, and research-brief).
const LOCKED_LANES = {
  "machine-health": { primary: "openai", fallback: "anthropic" },
  "diff-audit": { primary: "openai", fallback: "anthropic" },
  "pr-audit": { primary: "openai", fallback: "anthropic" },
  "ci-triage": { primary: "openai", fallback: "anthropic" },
  "synthesis": { primary: "openai", fallback: "anthropic", fallbacks: ["gemini"] },
  "deep-reasoning": { primary: "openai", fallback: "anthropic", fallbacks: ["gemini"] },
  "arch-checkpoint": { primary: "anthropic", fallback: "openai" },
  "contract-verify": { primary: "anthropic", fallback: "openai" },
  "verify-loop": { primary: "anthropic", fallback: "openai" },
  "ux-explore": { primary: "gemini", fallback: null },
  "vendor-doc-check": { primary: "gemini", fallback: "anthropic" },
  "research-brief": { primary: "openai", fallback: "anthropic", fallbacks: ["gemini"] },
  "review-to-guard": { primary: "anthropic", fallback: "openai" },
  // Nightly lessons batch (amendment 2026-10-30, updated 2026-11-24): Anthropic
  // primary at the batch rate, OpenAI fallback, never from the queue.
  "lessons": { primary: "anthropic", fallback: "openai" },
  // Flint completed-thread decision tagging (amendment 2026-11-07, example-org/api-oracle#38):
  // OpenAI /v1/decisions (gpt-6-luna) primary; hosted Jev (jev-1.13.0) fallback inside src/threads/tag.mjs.
  "thread-tag": { primary: "openai", fallback: null },
  // Nightly daily-synthesis deep research (amendment 2026-11-22): Gemini-only
  // Interactions API Deep Research, scheduled-only, never from the queue.
  "night-research": { primary: "gemini", fallback: null },
  // On-demand Gemini Deep Research (amendment 2026-11-24, superseding PR #26):
  // Gemini-only Interactions API Deep Research, on-demand via `oracle ask deep-research`.
  "deep-research": { primary: "gemini", fallback: null },
  // 3-provider state-machine & invariant roundtable (amendment 2026-11-25):
  // On-demand via `oracle roundtable`; queries OpenAI, Anthropic, and Gemini in parallel.
  "roundtable": { primary: "openai", fallback: "anthropic" },
  // On-demand structured decision broker (amendment 2026-11-27, example-org/api-oracle#71):
  // OpenAI /v1/decisions (gpt-6-luna) primary; hosted Jev (jev-1.13.0) fallback inside src/decide.mjs.
  "decide": { primary: "openai", fallback: null },
  // Private-Factory-Only 3-frontier distillation (amendment 2026-11-28):
  // On-demand via `oracle distill`; queries OpenAI, Anthropic, and Gemini with pluggable verifier.
  "distill": { primary: "openai", fallback: "anthropic" },
};
const URGENT_WINDOW_DAYS = 7;
// Amended 2026-12-15: raised from $100 to $500 until 2099-03-15 (3x Ultra + 2x $300 trial),
// then drops back to $300 for 3x Ultra.
const GEMINI_MONTHLY_CAP_USD = 500;

const now = new Date("2026-10-15T12:00:00Z");
const providers = { openai: {}, anthropic: {}, gemini: { monthlyCapUsd: GEMINI_MONTHLY_CAP_USD } };
const policy = { urgentWindowDays: URGENT_WINDOW_DAYS, urgentDailyCapUsd: 45 };
const base = { lanes: LOCKED_LANES, grants: [], providers, policy, now, closures: {}, entries: [] };

test("config routing table and locked values match the decision record", () => {
  const cfg = loadConfig();
  const actual = Object.fromEntries(
    Object.entries(cfg.lanes).map(([l, d]) => [
      l,
      { primary: d.primary, fallback: d.fallback ?? null, ...(d.fallbacks ? { fallbacks: d.fallbacks } : {}) },
    ]),
  );
  assert.deepEqual(actual, LOCKED_LANES);
  assert.throws(() => route("rail-health", { ...base, lanes: cfg.lanes }), /unknown lane: rail-health/);
  assert.equal(cfg.policy.urgentWindowDays, URGENT_WINDOW_DAYS);
  assert.equal(cfg.providers.gemini.monthlyCapUsd, GEMINI_MONTHLY_CAP_USD);
  assert.ok(Number.isFinite(cfg.policy.urgentDailyCapUsd) && cfg.policy.urgentDailyCapUsd > 0, "rule 2 needs a per-day cap");
});

test("rule 1: a credit refusal closes the provider; lanes fall back; none means skip", () => {
  assert.ok(isQuotaRefusal(402, ""));
  assert.ok(isQuotaRefusal(429, '{"error":{"type":"insufficient_quota"}}'));
  assert.ok(isQuotaRefusal(400, "Your credit balance is too low to access the API"));
  assert.ok(isQuotaRefusal(400, '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC."}}'));
  assert.ok(!isQuotaRefusal(400, '{"type":"error","error":{"type":"invalid_request_error","message":"messages: text content blocks must be non-empty"}}'));
  assert.ok(!isQuotaRefusal(429, "rate limit exceeded"));
  assert.ok(!isQuotaRefusal(500, "overloaded"));
  const closed = (p, until) => ({ [p]: { reason: "quota", until } });
  for (const [lane, def] of Object.entries(LOCKED_LANES)) {
    const d = route(lane, { ...base, closures: closed(def.primary, "2026-11-01T00:00:00Z") });
    assert.equal(d.provider, def.fallback, `${lane} with ${def.primary} closed`);
  }
  // When both OpenAI and Anthropic are closed, only synthesis, deep-reasoning, and research-brief fall back to Gemini.
  const bothClosed = { openai: { reason: "quota", until: null }, anthropic: { reason: "quota", until: null } };
  for (const lane of ["synthesis", "deep-reasoning", "research-brief"]) {
    assert.equal(route(lane, { ...base, closures: bothClosed }).provider, "gemini", `${lane} with openai+anthropic closed`);
  }
  for (const lane of ["diff-audit", "pr-audit", "arch-checkpoint", "verify-loop"]) {
    assert.equal(route(lane, { ...base, closures: bothClosed }).provider, null, `${lane} must not fall back to gemini`);
  }
  // Closed until the next renewal, then open again; no date means closed.
  assert.equal(route("arch-checkpoint", { ...base, closures: closed("anthropic", "2026-10-01T00:00:00Z") }).provider, "anthropic");
  assert.equal(route("arch-checkpoint", { ...base, closures: closed("anthropic", null) }).provider, "openai");
});

test("rule 2: a grant expiring within seven days with credit left is urgent under a daily cap", () => {
  const grant = (days) => ({ id: "g", provider: "anthropic", amountUsd: 100, renewDay: null, expires: new Date(now.getTime() + days * 86_400_000).toISOString(), stacks: false });
  assert.ok(urgentProviders([grant(URGENT_WINDOW_DAYS)], [], policy, now).has("anthropic"));
  assert.ok(!urgentProviders([grant(URGENT_WINDOW_DAYS + 0.5)], [], policy, now).has("anthropic"));
  const spentOut = [{ at: "2026-10-01T00:00:00Z", provider: "anthropic", costUsd: 100 }];
  assert.ok(!urgentProviders([grant(3)], spentOut, policy, now).has("anthropic"), "no credit left, no urgency");
  const g = grant(3);
  for (const [lane, def] of Object.entries(LOCKED_LANES)) {
    const listed = laneProviders(def).includes("anthropic");
    const d = route(lane, { ...base, grants: [g] });
    assert.equal(d.provider, listed && !GEMINI_ONLY.has(lane) ? "anthropic" : def.primary, lane);
  }
  const today = [{ at: "2026-10-15T01:00:00Z", provider: "anthropic", costUsd: policy.urgentDailyCapUsd }];
  assert.equal(route("diff-audit", { ...base, grants: [g], entries: today }).provider, "openai", "daily cap stops urgent burn");
});

test("rule 3: multimodal and Gemini Deep Research never leave Gemini, whatever config says", () => {
  assert.deepEqual([...GEMINI_ONLY], ["ux-explore", "night-research", "deep-research"]);
  for (const lane of ["ux-explore", "night-research", "deep-research"]) {
    const bad = { ...LOCKED_LANES, [lane]: { primary: "gemini", fallback: "anthropic" } };
    assert.throws(() => route(lane, { ...base, lanes: bad }), /Gemini-only/);
    const badExtra = { ...LOCKED_LANES, [lane]: { primary: "gemini", fallback: null, fallbacks: ["openai"] } };
    assert.throws(() => route(lane, { ...base, lanes: badExtra }), /Gemini-only/);
    const moved = { ...LOCKED_LANES, [lane]: { primary: "openai", fallback: null } };
    assert.throws(() => route(lane, { ...base, lanes: moved }), /Gemini-only/);
    const g = { id: "a", provider: "anthropic", amountUsd: 100, renewDay: null, expires: "2026-10-17", stacks: false };
    assert.equal(route(lane, { ...base, grants: [g] }).provider, "gemini");
    assert.equal(route(lane, { ...base, closures: { gemini: { reason: "quota", until: null } } }).provider, null);
  }
});
