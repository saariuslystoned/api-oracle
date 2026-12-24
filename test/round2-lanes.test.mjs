// Round 2 GrillTrack invariants, offline: OpenAI 6.1 model + intra-provider
// fallback, bounded research-brief lane + search-only fee counting, ux-explore
// relative screenshot resolution, canonical ghRepo brief matching + onTurnEnd
// exactWorktree isolation + unread hygiene, and month-end burn-useful
// admission, serialized lock reclamation, and dispatch-time revalidation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT, loadConfig } from "../src/config.mjs";
import { ticketFrom, runDaemonCycle } from "../src/cli.mjs";
import { onTurnEnd } from "../src/hooks.mjs";
import { diffHash, writeDiffTokens } from "../src/diff-audit/dedupe.mjs";
import { build } from "../src/lanes/index.mjs";
import { call as openaiCall } from "../src/providers/openai.mjs";
import { call as anthropicCall } from "../src/providers/anthropic.mjs";
import { call as geminiCall } from "../src/providers/gemini.mjs";
import { costFromIterations, priceUsd, pricesFor } from "../src/ledger.mjs";
import { runTicket } from "../src/run.mjs";
import { status, formatStatus } from "../src/report.mjs";
import { canonicalGhRepo, listBriefs, markStaleBriefsRead, parseGhRepoFromRemoteUrl, updateMeta, writeBrief } from "../src/brief.mjs";
import { acquireBurnLock, eligiblePacedProviders, formatBurnUseful, laneUsefulEligible, planBurnUseful, runBurnUseful, spawnBurnUsefulPass } from "../src/burn-useful.mjs";
import { synthesizeGuards } from "../src/guards/index.mjs";

const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

function initRepoWithOrigin(dir, remoteUrl) {
  execFileSync("git", ["init", "-q"], { cwd: dir, env: GIT_ENV });
  if (remoteUrl) execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir, env: GIT_ENV });
}

test("runTicket falls back from gpt-6.2-sol (ultrafast) to gpt-6.1-sol (standard) on non-quota errors and preserves prior spend", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-r2-fallback-"));
  try {
    const cfg = loadConfig();
    const ledger = [];
    const calls = [];
    const closures = [];
    const ticket = { id: "t-fallback-1", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q" };
    writeFileSync(join(tmp, "a.txt"), "hello\n");

    const res = await runTicket(ticket, {
      deps: {
        cfg,
        now: new Date("2026-11-10T12:00:00Z"),
        readLedger: () => [],
        readClosures: () => ({}),
        resolveKey: () => ({ value: "k", source: "test" }),
        appendLedger: (e) => ledger.push(e),
        closeProvider: (p, r) => closures.push({ p, r }),
        writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
        updateMeta: (id, patch) => updateMeta(id, patch, { runsDir: join(tmp, "runs") }),
        callFn: async (provider, _field, _val, payload) => {
          calls.push({ provider, model: payload.model, serviceTier: payload.serviceTier ?? null, reasoning: payload.reasoning ?? null });
          if (payload.model === "gpt-6.2-sol") {
            return { ok: false, status: 429, error: "rate limit exceeded", usage: { input: 100_000, cachedInput: 0, output: 0 } };
          }
          return {
            ok: true,
            text: "ok",
            json: { verdict: "clean", findings: [], skipped: "nothing" },
            usage: { input: 200_000, cachedInput: 0, output: 10_000 },
            meta: { stopReason: "completed", searches: 0 },
          };
        },
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.model, "gpt-6.1-sol");
    assert.deepEqual(calls, [
      { provider: "openai", model: "gpt-6.2-sol", serviceTier: "ultrafast", reasoning: "high" },
      { provider: "openai", model: "gpt-6.1-sol", serviceTier: null, reasoning: "high" },
    ]);
    assert.equal(closures.length, 0, "transient model failure must not close provider");
    assert.equal(ledger.length, 1, "one run writes one ledger line");
    assert.equal(ledger[0].model, "gpt-6.1-sol");
    assert.equal(ledger[0].fallbackFromModel, "gpt-6.2-sol");
    const expectedCost =
      costFromIterations(cfg.providers.openai, "gpt-6.2-sol", { input: 100_000, output: 0 }, [], { serviceTier: "ultrafast" }) +
      costFromIterations(cfg.providers.openai, "gpt-6.1-sol", { input: 200_000, output: 10_000 }, [], { serviceTier: null });
    assert.equal(ledger[0].costUsd, expectedCost);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runTicket retains known primary spend exactly once when fallback usage is unknown", async (t) => {
  for (const failure of ["throw", "reject", "throw-quota-text", "reject-quota-text", "response"]) await t.test(failure, async () => {
    const cfg = loadConfig();
    const ledger = [];
    const briefs = [];
    const calls = [];
    const usage = { input: 100_000, output: 0 };
    const res = await runTicket({ id: `t-fallback-${failure}`, lane: "synthesis", provider: "openai" }, {
      deps: {
        cfg,
        now: new Date("2026-11-10T12:00:00Z"),
        readLedger: () => [],
        readClosures: () => ({}),
        resolveKey: () => ({ value: "synthetic", source: "test" }),
        build: () => ({ system: "fixture", user: "fixture" }),
        appendLedger: (entry) => ledger.push(entry),
        writeBrief: (brief) => { briefs.push(brief); return { dir: "unused" }; },
        closeProvider: () => assert.fail("non-quota failures must not close a provider"),
        callFn: (provider, _field, _key, payload) => {
          calls.push({ provider, model: payload.model, serviceTier: payload.serviceTier ?? null });
          if (calls.length === 1) return { ok: false, status: 503, error: "retryable primary failure", usage };
          const message = `fallback transport failed${failure.includes("quota-text") ? ": insufficient_quota" : ""}`;
          if (failure.startsWith("throw")) throw new Error(message);
          if (failure.startsWith("reject")) return Promise.reject(new Error(message));
          return { ok: false, status: 503, error: "fallback transport failed", usage: null };
        },
      },
    });
    const knownSubtotal = costFromIterations(cfg.providers.openai, "gpt-6.2-sol", usage, [], { serviceTier: "ultrafast" });
    assert.ok(knownSubtotal > 0);
    assert.equal(res.ok, false, "failed fallback must not become a successful run");
    assert.deepEqual(calls, [
      { provider: "openai", model: "gpt-6.2-sol", serviceTier: "ultrafast" },
      { provider: "openai", model: "gpt-6.1-sol", serviceTier: null },
    ]);
    assert.equal(ledger.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0), knownSubtotal, "known spend cannot disappear or be counted twice");
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].usage, null, "unknown fallback usage must not be inferred from the primary");
    if (failure !== "response") {
      assert.equal(ledger[0].failed, true, "transport exceptions retain the original failed ledger classification");
      assert.match(ledger[0].reason, /^run failed before completion:/);
      assert.equal(ledger[0].refused, undefined, "quota-looking transport text is not a provider quota response");
    }
    assert.equal(briefs.length, 1);
    assert.equal(briefs[0].costUsd, knownSubtotal);
    assert.equal(briefs[0].extra.primaryModelFailure.costUsd, knownSubtotal);
    assert.match(briefs[0].error, /fallback transport failed/);
  });
});

test("account-level quota refusal skips fallbackModel and reroutes across providers; explicit --model skips fallbackModel", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-r2-quota-"));
  try {
    const cfg = loadConfig();
    writeFileSync(join(tmp, "a.txt"), "hello\n");
    const calls = [];
    const closed = {};
    const ledger = [];
    const res = await runTicket(
      { id: "t-quota-1", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q" },
      {
        deps: {
          cfg,
          now: new Date("2026-11-10T12:00:00Z"),
          readLedger: () => [],
          readClosures: () => closed,
          resolveKey: (_c, _p, opts) => {
            if (opts?.field === "OPENAI_API_KEY_B") throw new Error("backup unconfigured");
            return { value: "k", source: "test" };
          },
          appendLedger: (e) => ledger.push(e),
          closeProvider: (p, reason, until) => { closed[p] = { reason, until }; },
          writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
          callFn: async (provider, _field, _val, payload) => {
            calls.push({ provider, model: payload.model });
            if (provider === "openai") return { ok: false, status: 429, error: '{"error":{"type":"insufficient_quota"}}' };
            return { ok: true, text: "ok", json: { verdict: "rerouted", findings: [], skipped: "nothing" }, usage: { input: 1000, output: 100 }, meta: {} };
          },
        },
      },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(calls, [
      { provider: "openai", model: "gpt-6.2-sol" },
      { provider: "anthropic", model: "claude-opus-5-5" },
    ]);

    // Explicit --model must not fall back to gpt-6.1-sol.
    const pinnedCalls = [];
    const pinned = await runTicket(
      { id: "t-pinned-1", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q", model: "gpt-6-luna" },
      {
        deps: {
          cfg,
          now: new Date("2026-11-10T12:00:00Z"),
          readLedger: () => [],
          readClosures: () => ({}),
          resolveKey: () => ({ value: "k", source: "test" }),
          appendLedger: () => {},
          writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
          callFn: async (provider, _f, _v, payload) => {
            pinnedCalls.push({ provider, model: payload.model });
            return { ok: false, status: 503, error: "overloaded" };
          },
        },
      },
    );
    assert.equal(pinned.ok, false);
    assert.deepEqual(pinnedCalls, [{ provider: "openai", model: "gpt-6-luna" }]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("research-brief and ux-explore ticketFrom preserve relative paths, bound web_search, and bill only search actions", async () => {
  const cfg = loadConfig();
  assert.throws(() => ticketFrom("research-brief", {}), /--q required/);
  assert.throws(() => ticketFrom("review-to-guard", {}), /cannot be invoked via oracle ask/);
  const globalTicket = ticketFrom("research-brief", { q: ["Latest WebAuthn passkeyPRF support"] });
  assert.equal(globalTicket.repo, null);
  assert.equal(globalTicket.question, "Latest WebAuthn passkeyPRF support");

  // ux-explore resolves relative --shot paths against cwd before clearing repo to null.
  const uxTicket = ticketFrom("ux-explore", { url: ["https://preview.example"], shot: ["shots/home.png"] });
  assert.equal(uxTicket.repo, null);
  assert.deepEqual(uxTicket.screenshots, [resolve(process.cwd(), "shots/home.png")]);

  // Non-loopback apiBaseUrl overrides are rejected before touching network.
  await assert.rejects(openaiCall({ model: "gpt-6.1-sol", system: "s", user: "u", apiKey: "k", apiBaseUrl: "https://evil.example" }), /disallowed OpenAI apiBaseUrl/);
  await assert.rejects(anthropicCall({ model: "claude-sonnet-5-5", system: "s", user: "u", apiKey: "k", apiBaseUrl: "https://evil.example" }), /disallowed Anthropic apiBaseUrl/);

  const req = build("research-brief", globalTicket, cfg.policy);
  assert.equal(req.grounded, true);
  assert.equal(req.maxSearches, 5);
  assert.equal(req.maxTokens, 16_000);

  const originalFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    bodies.push({ url, body });
    if (String(url).includes("openai.com")) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          status: "completed",
          output: [
            { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "webauthn prf" } },
            { type: "web_search_call", id: "ws_2", status: "completed", action: { type: "open_page", url: "https://w3c.github.io/webauthn/" } },
            { type: "web_search_call", id: "ws_3", status: "completed", action: { type: "find_in_page", pattern: "prf" } },
            { type: "web_search_call", id: "ws_legacy", status: "completed" },
            { type: "message", content: [{ type: "output_text", text: "VERDICT: Supported in Chromium\n\nFINDINGS:\n- [low] https://w3c.github.io/webauthn/ — Spec details.\n\nSKIPPED: nothing" }] },
          ],
          usage: { input_tokens: 10_000, output_tokens: 1_000 },
        }),
      };
    }
    return {
      ok: true,
      text: async () => JSON.stringify({
        stop_reason: "end_turn",
        content: [
          { type: "server_tool_use", name: "web_search" },
          { type: "text", text: "VERDICT: Supported\n\nFINDINGS:\n- none\n\nSKIPPED: nothing" },
        ],
        usage: { input_tokens: 5_000, output_tokens: 500 },
      }),
    };
  };
  try {
    const oa = await openaiCall({ ...req, model: "gpt-6.1-sol", apiKey: "k" });
    assert.equal(oa.ok, true);
    assert.deepEqual(bodies[0].body.tools, [{ type: "web_search" }]);
    assert.equal(bodies[0].body.max_tool_calls, 5);
    assert.equal(bodies[0].body.max_output_tokens, 16_000);
    // Only action.type === "search" (ws_1) and action-less legacy (ws_legacy) count; open_page and find_in_page are ignored!
    assert.equal(oa.meta.searches, 2);
    assert.equal(oa.usage.searches, 2);
    const oaCost = priceUsd(pricesFor(cfg.providers.openai, "gpt-6.1-sol"), oa.usage);
    const tokenOnly = priceUsd(pricesFor(cfg.providers.openai, "gpt-6.1-sol"), { input: 10_000, output: 1_000 });
    assert.equal(+(oaCost - tokenOnly).toFixed(4), 0.02);

    const an = await anthropicCall({ ...req, model: "claude-sonnet-5-5", apiKey: "k" });
    assert.equal(an.ok, true);
    assert.deepEqual(bodies[1].body.tools, [{ type: "web_search_20260209", name: "web_search", max_uses: 5, allowed_callers: ["direct"] }]);
    assert.equal(bodies[1].body.max_tokens, 16_000);
    assert.equal(an.usage.searches, 1);
    const anCost = costFromIterations(cfg.providers.anthropic, "claude-sonnet-5-5", an.usage, an.meta.iterations);
    const anTokenOnly = priceUsd(pricesFor(cfg.providers.anthropic, "claude-sonnet-5-5"), { input: 5_000, output: 500 });
    assert.equal(+(anCost - anTokenOnly).toFixed(4), 0.01);

    // Anthropic pause_turn continuations preserve turn-scoped direct search tools + container + assistant continuation while enforcing cumulative max_tokens.
    const contBodies = [];
    let contStep = 0;
    globalThis.fetch = async (_url, options) => {
      contBodies.push(JSON.parse(options.body));
      contStep += 1;
      if (contStep === 1) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            stop_reason: "pause_turn",
            container: { id: "cntr_1" },
            content: [{ type: "server_tool_use", name: "web_search" }],
            usage: { input_tokens: 4_000, output_tokens: 6_000, server_tool_use: { web_search_requests: 3 } },
          }),
        };
      }
      if (contStep === 2) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            stop_reason: "pause_turn",
            container: { id: "cntr_1" },
            content: [{ type: "server_tool_use", name: "web_search" }],
            usage: { input_tokens: 5_000, output_tokens: 4_000, server_tool_use: { web_search_requests: 2 } },
          }),
        };
      }
      return {
        ok: true,
        text: async () => JSON.stringify({
          stop_reason: "end_turn",
          content: [{ type: "text", text: "VERDICT: Bounded\n\nFINDINGS:\n- none\n\nSKIPPED: nothing" }],
          usage: { input_tokens: 6_000, output_tokens: 1_000 },
        }),
      };
    };
    const contRes = await anthropicCall({ ...req, model: "claude-sonnet-5-5", apiKey: "k" });
    assert.equal(contRes.ok, true);
    assert.equal(contBodies.length, 3);
    assert.deepEqual(contBodies.map((b) => b.max_tokens), [16_000, 10_000, 6_000]);
    for (const b of contBodies) {
      assert.deepEqual(b.tools, [{ type: "web_search_20260209", name: "web_search", max_uses: 5, allowed_callers: ["direct"] }]);
    }
    assert.deepEqual(contBodies.map((b) => b.container ?? null), [null, "cntr_1", "cntr_1"]);
    assert.deepEqual(contBodies.map((b) => b.messages.at(-1).role), ["user", "assistant", "assistant"]);
    assert.equal(contRes.usage.searches, 5);
    assert.equal(contRes.usage.output, 11_000);

    // Exhausted cumulative output budget on pause_turn stops before issuing a zero/negative max_tokens continuation.
    let exhaustedCalls = 0;
    globalThis.fetch = async () => {
      exhaustedCalls += 1;
      return {
        ok: true,
        text: async () => JSON.stringify({
          stop_reason: "pause_turn",
          content: [{ type: "server_tool_use", name: "web_search" }],
          usage: { input_tokens: 2_000, output_tokens: 16_000, server_tool_use: { web_search_requests: 1 } },
        }),
      };
    };
    const exhaustedOut = await anthropicCall({ ...req, model: "claude-sonnet-5-5", apiKey: "k" });
    assert.equal(exhaustedOut.ok, false);
    assert.equal(exhaustedCalls, 1);
    assert.match(exhaustedOut.error, /cumulative output budget \(16000 tokens\) exhausted/);
    assert.equal(exhaustedOut.usage.output, 16_000);

    // OpenAI grounded: prefers tool_usage.web_search.num_requests (including 0 discounted searches) and drops pre-search preamble.
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify({
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: "Let me search official specs first." }] },
          { type: "web_search_call", id: "ws_disc_1", status: "completed", action: { type: "search", query: "q1" } },
          { type: "web_search_call", id: "ws_disc_2", status: "completed", action: { type: "search", query: "q2" } },
          { type: "reasoning", summary: [] },
          { type: "message", content: [{ type: "output_text", text: "VERDICT: Discounted search\n\nFINDINGS:\n- none\n\nSKIPPED: nothing" }] },
        ],
        usage: { input_tokens: 4_000, output_tokens: 400 },
        tool_usage: { web_search: { num_requests: 0 } },
      }),
    });
    const oaDiscounted = await openaiCall({ ...req, model: "gpt-6.1-sol", apiKey: "k" });
    assert.equal(oaDiscounted.ok, true);
    assert.equal(oaDiscounted.meta.searches, 0);
    assert.equal(oaDiscounted.usage.searches, undefined);
    assert.match(oaDiscounted.text, /^VERDICT: Discounted search/);

    // OpenAI grounded: rejects status: "incomplete" (e.g. max_output_tokens) and missing post-search answer while preserving usage + billable searches.
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [
          { type: "message", content: [{ type: "output_text", text: "Searching..." }] },
          { type: "web_search_call", id: "ws_inc", status: "completed", action: { type: "search", query: "q" } },
        ],
        usage: { input_tokens: 5_000, output_tokens: 16_000 },
        tool_usage: { web_search: { num_requests: 1 } },
      }),
    });
    const oaIncomplete = await openaiCall({ ...req, model: "gpt-6.1-sol", apiKey: "k" });
    assert.equal(oaIncomplete.ok, false);
    assert.match(oaIncomplete.error, /incomplete.*max_output_tokens/);
    assert.equal(oaIncomplete.usage.output, 16_000);
    assert.equal(oaIncomplete.usage.searches, 1);

    globalThis.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify({
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: "Preamble before search only" }] },
          { type: "web_search_call", id: "ws_only", status: "completed", action: { type: "search", query: "q" } },
        ],
        usage: { input_tokens: 2_000, output_tokens: 200 },
        tool_usage: { web_search: { num_requests: 1 } },
      }),
    });
    const oaMissingFinal = await openaiCall({ ...req, model: "gpt-6.1-sol", apiKey: "k" });
    assert.equal(oaMissingFinal.ok, false);
    assert.match(oaMissingFinal.error, /missing final answer/);
    assert.equal(oaMissingFinal.usage.searches, 1);

    // Anthropic grounded: joins citation-split post-search text blocks without mid-line newlines, drops pre-search narration, and rejects max_tokens truncation.
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify({
        stop_reason: "end_turn",
        content: [
          { type: "text", text: "I will search W3C." },
          { type: "server_tool_use", name: "web_search" },
          { type: "web_search_tool_result", content: [] },
          { type: "text", text: "VERDICT: Extension is " },
          { type: "text", text: "prf\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", citations: [] },
        ],
        usage: { input_tokens: 3_000, output_tokens: 300, server_tool_use: { web_search_requests: 1 } },
      }),
    });
    const anCited = await anthropicCall({ ...req, model: "claude-sonnet-5-5", apiKey: "k" });
    assert.equal(anCited.ok, true);
    assert.equal(anCited.text, "VERDICT: Extension is prf\n\nFINDINGS:\n- none\n\nSKIPPED: nothing");

    globalThis.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify({
        stop_reason: "max_tokens",
        content: [
          { type: "server_tool_use", name: "web_search" },
          { type: "text", text: "VERDICT: Truncated mid-" },
        ],
        usage: { input_tokens: 3_000, output_tokens: 16_000, server_tool_use: { web_search_requests: 1 } },
      }),
    });
    const anTrunc = await anthropicCall({ ...req, model: "claude-sonnet-5-5", apiKey: "k" });
    assert.equal(anTrunc.ok, false);
    assert.match(anTrunc.error, /stop_reason max_tokens/);
    assert.equal(anTrunc.usage.output, 16_000);
    assert.equal(anTrunc.usage.searches, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("canonical ghRepo brief routing bridges deleted worktrees and runs/global while onTurnEnd keeps exactWorktree dedupe", async () => {
  assert.equal(parseGhRepoFromRemoteUrl("git@github.com:example-org/api-oracle.git"), "example-org/api-oracle");
  assert.equal(parseGhRepoFromRemoteUrl("https://github.com/example-org/commerce"), "example-org/commerce");
  assert.equal(parseGhRepoFromRemoteUrl("ssh://git@github.com/example-org/workspace.git/"), "example-org/workspace");

  const tmp = mkdtempSync(join(tmpdir(), "oracle-r2-briefs-"));
  try {
    const runsDir = join(tmp, "runs");
    const mainCheckout = join(tmp, "main-api-oracle");
    const tempWorktree = join(tmp, "wt-api-oracle");
    const siblingClone = join(tmp, "sibling-clone");
    const unlinkedLocal = join(tmp, "local-no-origin");
    for (const d of [mainCheckout, tempWorktree, siblingClone, unlinkedLocal]) mkdirSync(d, { recursive: true });
    initRepoWithOrigin(mainCheckout, "git@github.com:example-org/api-oracle.git");
    initRepoWithOrigin(tempWorktree, "https://github.com/example-org/api-oracle.git");
    initRepoWithOrigin(siblingClone, "https://github.com/example-org/api-oracle.git");
    initRepoWithOrigin(unlinkedLocal, null);

    assert.equal(canonicalGhRepo(mainCheckout), "example-org/api-oracle");
    assert.equal(canonicalGhRepo(unlinkedLocal), null);

    // 1. Brief from a temporary worktree survives worktree removal AND does NOT suppress siblingClone's onTurnEnd!
    const sharedDiffText = Array.from({ length: 50 }, (_, i) => `+line ${i}`).join("\n");
    const sharedDiff = { text: sharedDiffText, lines: 50 };
    const sharedSig = diffHash(sharedDiff, "main");
    const wtBrief = writeBrief({
      ticket: { id: "b-wt-1", lane: "diff-audit", repo: tempWorktree, branch: "feat/shared", base: "main" },
      decision: { provider: "openai", reasons: [] },
      model: "gpt-6.1-sol",
      usage: { input: 100, output: 50 },
      costUsd: 0.001,
      text: "VERDICT: found 1\n\nFINDINGS:\n- [medium] src/a.mjs:1 — edge case\n\nSKIPPED: nothing",
      extra: { diffBranch: "feat/shared", diffBase: "main", diffHash: sharedSig },
      runsDir,
    });
    writeDiffTokens(wtBrief.dir, Array.from({ length: 50 }, (_, i) => `tok-${i}`));

    // Sibling clone on the same origin + branch + identical diff still enqueues its own diff-audit on turn end!
    const hookEnqueued = [];
    const turnRes = onTurnEnd({
      cwd: siblingClone,
      source: "claude-stop",
      deps: {
        gitTop: () => siblingClone,
        branch: () => "feat/shared",
        currentDiff: () => sharedDiff,
        markers: () => ({}),
        writeMarkers: () => {},
        listBriefs: (opts) => listBriefs({ ...opts, runsDir }),
        pending: () => [],
        enqueue: (t) => { const q = { id: "q-sibling-1", createdAt: "2026-11-06T12:00:00Z", ...t }; hookEnqueued.push(q); return q; },
      },
    });
    assert.equal(turnRes.enqueued, true, `expected sibling clone turn-end to enqueue, got: ${turnRes.why}`);
    assert.equal(hookEnqueued.length, 1);

    // Same worktree (tempWorktree) with unchanged diffHash IS deduplicated by onTurnEnd.
    const sameWtTurn = onTurnEnd({
      cwd: tempWorktree,
      source: "claude-stop",
      deps: {
        gitTop: () => tempWorktree,
        branch: () => "feat/shared",
        currentDiff: () => sharedDiff,
        markers: () => ({}),
        writeMarkers: () => {},
        listBriefs: (opts) => listBriefs({ ...opts, runsDir }),
        pending: () => [],
        enqueue: () => { throw new Error("must not enqueue duplicate in same worktree"); },
      },
    });
    assert.equal(sameWtTurn.enqueued, false);
    assert.match(sameWtTurn.why, /unchanged since diff-audit b-wt-1/);

    rmSync(tempWorktree, { recursive: true, force: true });

    // 2. Global PR brief for example-org/api-oracle vs example-org/commerce.
    writeBrief({
      ticket: { id: "b-pr-oracle", lane: "pr-audit", repo: null, ghRepo: "example-org/api-oracle", pr: 35, headSha: "abc123" },
      decision: { provider: "openai", reasons: [] },
      model: "gpt-6.1-sol",
      usage: { input: 100, output: 50 },
      costUsd: 0.001,
      text: "VERDICT: pr ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing",
      runsDir,
    });
    writeBrief({
      ticket: { id: "b-pr-commerce", lane: "pr-audit", repo: null, ghRepo: "example-org/commerce", pr: 12 },
      decision: { provider: "openai", reasons: [] },
      model: "gpt-6.1-sol",
      usage: { input: 100, output: 50 },
      costUsd: 0.001,
      text: "VERDICT: commerce ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing",
      runsDir,
    });

    // 3. Error brief auto-marks read: true, announced: true.
    writeBrief({
      ticket: { id: "b-err-1", lane: "diff-audit", repo: mainCheckout },
      decision: { provider: "openai", reasons: [] },
      error: "worker exited 1",
      runsDir,
    });

    const unreadMain = listBriefs({ repo: mainCheckout, unreadOnly: true, runsDir });
    assert.deepEqual(unreadMain.map((b) => b.id).sort(), ["b-pr-oracle", "b-wt-1"]);

    // exactWorktree does NOT mix worktrees or runs/global.
    const exactMain = listBriefs({ repo: mainCheckout, exactWorktree: true, runsDir });
    assert.deepEqual(exactMain.map((b) => b.id), ["b-err-1"]);

    // Repo without origin remote never pulls runs/global briefs.
    assert.deepEqual(listBriefs({ repo: unlinkedLocal, unreadOnly: true, runsDir }), []);

    // Posting a PR comment marks the brief read automatically.
    const cfg = loadConfig();
    await runTicket(
      { id: "b-pr-posted", lane: "pr-audit", repo: null, ghRepo: "example-org/api-oracle", pr: 36 },
      {
        deps: {
          cfg,
          readLedger: () => [],
          readClosures: () => ({}),
          resolveKey: () => ({ value: "k", source: "test" }),
          appendLedger: () => {},
          writeBrief: (b) => writeBrief({ ...b, runsDir }),
          updateMeta: (id, patch) => updateMeta(id, patch, { runsDir }),
          build: () => ({ system: "s", user: "u" }),
          callFn: async () => ({ ok: true, text: "VERDICT: posted\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: { input: 10, output: 10 }, meta: {} }),
          postComment: async () => ({ pr: 36, url: "https://github.com/example-org/api-oracle/pull/36#issuecomment-1" }),
        },
      },
    );
    assert.equal(listBriefs({ runsDir }).find((b) => b.id === "b-pr-posted").read, true);

    // markStaleBriefsRead marks missing_worktree (b-wt-1) while keeping fresh b-pr-oracle unread.
    const dry = markStaleBriefsRead({ maxAgeDays: 7, repo: mainCheckout, runsDir, dryRun: true });
    assert.equal(dry.count, 1);
    assert.equal(dry.marked[0].id, "b-wt-1");
    assert.equal(dry.marked[0].reason, "missing_worktree");
    assert.equal(listBriefs({ repo: mainCheckout, unreadOnly: true, runsDir }).length, 2, "dry-run mutates nothing");

    const live = markStaleBriefsRead({ maxAgeDays: 7, repo: mainCheckout, runsDir, dryRun: false });
    assert.equal(live.count, 1);
    assert.deepEqual(listBriefs({ repo: mainCheckout, unreadOnly: true, runsDir }).map((b) => b.id), ["b-pr-oracle"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("burn-useful enforces urgentWindowDays + >$50 sum, usefulness floor, pr-audit pruning, serialized lock reclamation, and dispatch revalidation", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-r2-burn-"));
  try {
    const cfg = loadConfig();
    const reposRoot = join(tmp, "repos");
    for (const r of ["example-org/commerce", "example-org/ship"]) {
      const dir = join(reposRoot, r);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "FEATURE_MAP.md"), "# map\n");
    }

    // 1. Outside urgentWindowDays (2026-11-06 -> 2026-11-29 is 23 days away): not admitted.
    const early = planBurnUseful({
      cfg,
      entries: [],
      closures: {},
      briefs: [],
      queued: [],
      now: new Date("2026-11-06T12:00:00Z"),
      reposRoot,
    });
    assert.equal(early.admitted, false);
    assert.equal(early.planned.length, 0);

    // 2. Inside urgentWindowDays (2026-11-24 -> OpenAI renewDay 29 is 5 days away; Anthropic renewDay 3 is 9 days away),
    // summing openai-a ($10) + openai-b ($500) = $510 > $50 and pinning all planned work to openai,
    // without auto-queuing pr-audit (pruned 2026-12-01b: ClawSweeper + OpenClaw own PR review)!
    const now = new Date("2026-11-24T12:00:00Z");
    const entries = [{ at: "2026-11-10T00:00:00Z", provider: "openai", costUsd: 490 }];
    const plan = planBurnUseful({
      cfg: { ...cfg, watch: { ...cfg.watch, prRepos: ["example-org/api-oracle"] } },
      entries,
      closures: {},
      briefs: [],
      queued: [],
      now,
      reposRoot,
      findingsCount: 15,
      synthesizedFindingsCount: 10,
    });
    assert.equal(plan.admitted, true);
    assert.equal(plan.eligibleProviders[0].provider, "openai");
    assert.equal(plan.eligibleProviders[0].remainingUsd, 510);
    assert.equal(plan.planned.some((p) => p.lane === "pr-audit"), false, "burn-useful must never auto-queue pr-audit");
    assert.deepEqual(plan.planned.map((p) => p.lane), ["contract-verify", "review-to-guard"]);
    for (const item of plan.planned.filter((p) => p.ticket)) {
      assert.equal(item.ticket.burnUseful, true);
      assert.equal(item.ticket.burnProvider, "openai");
      assert.equal(item.ticket.provider, "openai");
    }

    // 3. Usefulness floor (< 0.4 over last 10 rated briefs) demotes contract-verify.
    const noisyBriefs = Array.from({ length: 10 }, (_, i) => ({
      id: `n-${i}`,
      lane: "contract-verify",
      rating: i < 2 ? "useful" : "noise",
    }));
    assert.equal(laneUsefulEligible("contract-verify", noisyBriefs, cfg.policy).eligible, false);
    const demotedPlan = planBurnUseful({
      cfg: { ...cfg, watch: { ...cfg.watch, prRepos: ["example-org/api-oracle"] } },
      entries,
      closures: {},
      briefs: noisyBriefs,
      queued: [],
      now,
      reposRoot,
      findingsCount: 15,
      synthesizedFindingsCount: 10,
    });
    assert.deepEqual(demotedPlan.planned.map((p) => p.lane), ["review-to-guard"]);
    assert.match(demotedPlan.skipped.find((s) => s.lane === "contract-verify").reason, /usefulRate 0.20 < 0.4/);

    // 4. Even if comments.enabled is true in a test fixture and no local repos exist, pr-audit is never queued.
    const noPrAuditPlan = planBurnUseful({
      cfg: { ...cfg, comments: { ...cfg.comments, enabled: true, lanes: ["pr-audit"] }, watch: { ...cfg.watch, prRepos: ["example-org/api-oracle"] } },
      entries,
      closures: {},
      briefs: [],
      queued: [],
      now,
      reposRoot: join(tmp, "empty-repos"),
      findingsCount: 0,
      synthesizedFindingsCount: 0,
    });
    assert.equal(noPrAuditPlan.planned.some((p) => p.lane === "pr-audit"), false);
    assert.equal(noPrAuditPlan.planned.length, 0);

    // 5. Serialized stale burn-lock reclamation: competing reclaimers cannot both win or unlink the winner's lock.
    const lockFile = join(tmp, "burn-race.lock");
    writeFileSync(lockFile, JSON.stringify({ pid: 999_999, token: "dead-tok", at: "2026-11-26T10:00:00Z" }) + "\n");
    const aliveSet = new Set([101, 202]);
    const isAlive = (pid) => aliveSet.has(pid);
    let winnerB = null;
    const loserA = acquireBurnLock(lockFile, {
      pid: 101,
      isAlive,
      now: now.getTime(),
      onStaleObserved: () => {
        if (!winnerB) winnerB = acquireBurnLock(lockFile, { pid: 202, isAlive, now: now.getTime() });
      },
    });
    assert.equal(winnerB.acquired, true);
    assert.equal(loserA.acquired, false);
    assert.equal(loserA.holderPid, 202);
    loserA.release();
    assert.equal(existsSync(lockFile), true, "losing reclaimer release() must not unlink winner's lock");
    assert.equal(JSON.parse(readFileSync(lockFile, "utf8")).pid, 202);
    winnerB.release();
    assert.equal(existsSync(lockFile), false);

    // 6. Dispatch-time revalidation in runTicket and synthesizeGuards.
    // The $45 per-day cap inside the urgent window is the legacy rule
    // (urgentWindowUncapped false); test/urgent-uncapped.test.mjs covers the
    // standing no-cap rule. These cases keep the legacy cap path honest.
    const legacyCapCfg = { ...cfg, policy: { ...cfg.policy, urgentWindowUncapped: false } };
    // (a) After daily spend reaches $45 (or window expires), a queued burn-useful ticket skips at $0 BEFORE key resolution, build, or provider I/O.
    const runsDir = join(tmp, "runs");
    const dispatchLedger = [
      ...entries,
      { at: "2026-11-24T11:00:00Z", provider: "openai", costUsd: 45 },
    ];
    let keyReads = 0;
    let providerCalls = 0;
    const cappedDispatch = await runTicket(
      { id: "burn-capped-1", lane: "pr-audit", repo: null, ghRepo: "example-org/api-oracle", pr: 40, provider: "openai", burnUseful: true, burnProvider: "openai", source: "burn-useful" },
      {
        deps: {
          cfg: legacyCapCfg,
          now,
          readLedger: () => dispatchLedger,
          readClosures: () => ({}),
          resolveKey: () => { keyReads += 1; return { value: "k", source: "test" }; },
          build: () => { throw new Error("must not build inputs when burn-useful is ineligible"); },
          appendLedger: (e) => dispatchLedger.push(e),
          writeBrief: (b) => writeBrief({ ...b, runsDir }),
          callFn: async () => { providerCalls += 1; return { ok: true, text: "unexpected" }; },
        },
      },
    );
    assert.equal(cappedDispatch.ok, false);
    assert.equal(keyReads, 0);
    assert.equal(providerCalls, 0);
    assert.equal(dispatchLedger.at(-1).skipped, true);
    assert.match(dispatchLedger.at(-1).reasons.join("; "), /urgentDailyCapUsd \$45 reached/);

    // (b) When OpenAI is burn-eligible ($44.90 spent today) and Anthropic is NOT burn-eligible:
    //     - OpenAI quota refusal (429 insufficient_quota) terminates WITHOUT falling back to Anthropic.
    //     - Intra-provider fallbackModel (gpt-6.1-terra) is skipped if primary attempt spend ($0.15) crosses $45.
    const nearCapEntries = [
      ...entries,
      { at: "2026-11-24T11:00:00Z", provider: "openai", costUsd: 44.90 },
    ];
    const burnClosed = {};
    const quotaBurnCalls = [];
    const quotaBurnRes = await runTicket(
      { id: "burn-quota-1", lane: "pr-audit", repo: null, ghRepo: "example-org/api-oracle", pr: 40, provider: "openai", burnUseful: true, burnProvider: "openai", source: "burn-useful" },
      {
        deps: {
          cfg,
          now,
          readLedger: () => nearCapEntries,
          readClosures: () => burnClosed,
          resolveKey: (_c, _p, opts) => {
            if (opts?.field === "OPENAI_API_KEY_B") throw new Error("backup unconfigured");
            return { value: "k", source: "test" };
          },
          build: () => ({ system: "s", user: "u" }),
          closeProvider: (p, reason, until) => { burnClosed[p] = { reason, until }; },
          appendLedger: () => {},
          writeBrief: (b) => writeBrief({ ...b, runsDir }),
          callFn: async (prov, _f, _v, payload) => {
            quotaBurnCalls.push(`${prov}:${payload.model}`);
            return { ok: false, status: 429, error: "insufficient_quota" };
          },
        },
      },
    );
    assert.equal(quotaBurnRes.ok, false);
    assert.deepEqual(quotaBurnCalls, ["openai:gpt-6.2-astra"], "must not reroute burn-useful ticket to ineligible anthropic");

    const terraCapCalls = [];
    const terraCapRes = await runTicket(
      { id: "burn-terra-cap-1", lane: "pr-audit", repo: null, ghRepo: "example-org/api-oracle", pr: 40, provider: "openai", burnUseful: true, burnProvider: "openai", source: "burn-useful" },
      {
        deps: {
          cfg: legacyCapCfg,
          now,
          readLedger: () => nearCapEntries,
          readClosures: () => ({}),
          resolveKey: () => ({ value: "k", source: "test" }),
          build: () => ({ system: "s", user: "u" }),
          appendLedger: () => {},
          writeBrief: (b) => writeBrief({ ...b, runsDir }),
          callFn: async (prov, _f, _v, payload) => {
            terraCapCalls.push(`${prov}:${payload.model}`);
            // 60,000 input tokens on gpt-6.2-astra fast @ $16/1M = $0.96 -> $44.90 + $0.96 = $45.86 >= $45 cap!
            return { ok: false, status: 503, error: "overloaded", usage: { input: 60_000, cachedInput: 0, output: 0 } };
          },
        },
      },
    );
    assert.equal(terraCapRes.ok, false);
    assert.deepEqual(terraCapCalls, ["openai:gpt-6.2-astra"], "must skip gpt-6.1-sol fallback when primary spend crosses $45 cap");

    // (b2) Concurrent ledger spend or provider closure written WHILE primary gpt-6.2-astra awaits a usage-free 503 prevents gpt-6.1-sol retry!
    const concurrentLedger = [
      ...entries,
      { at: "2026-11-24T11:00:00Z", provider: "openai", costUsd: 44.90 },
    ];
    const concurrentCapCalls = [];
    const concurrentCapRes = await runTicket(
      { id: "burn-terra-concurrent-cap-1", lane: "pr-audit", repo: null, ghRepo: "example-org/api-oracle", pr: 40, provider: "openai", burnUseful: true, burnProvider: "openai", source: "burn-useful" },
      {
        deps: {
          cfg: legacyCapCfg,
          now,
          readLedger: () => [...concurrentLedger],
          readClosures: () => ({}),
          resolveKey: () => ({ value: "k", source: "test" }),
          build: () => ({ system: "s", user: "u" }),
          appendLedger: (e) => concurrentLedger.push(e),
          writeBrief: (b) => writeBrief({ ...b, runsDir }),
          callFn: async (prov, _f, _v, payload) => {
            concurrentCapCalls.push(`${prov}:${payload.model}`);
            // Another CLI/daemon run appends $0.15 while primary awaits, taking today's spend to $45.05, then primary returns usage-free 503:
            concurrentLedger.push({ at: "2026-11-24T11:30:00Z", provider: "openai", costUsd: 0.15 });
            return { ok: false, status: 503, error: "overloaded" };
          },
        },
      },
    );
    assert.equal(concurrentCapRes.ok, false);
    assert.deepEqual(concurrentCapCalls, ["openai:gpt-6.2-astra"], "must refresh ledger before retrying gpt-6.1-sol after usage-free 503");
    assert.match(concurrentCapRes.decision.reasons.join("; "), /skipped gpt-6\.1-sol after eligibility\/closure refresh/);

    const concurrentClosures = {};
    const concurrentClosureCalls = [];
    const concurrentClosureRes = await runTicket(
      { id: "burn-terra-concurrent-closure-1", lane: "pr-audit", repo: null, ghRepo: "example-org/api-oracle", pr: 40, provider: "openai", burnUseful: true, burnProvider: "openai", source: "burn-useful" },
      {
        deps: {
          cfg,
          now,
          readLedger: () => nearCapEntries,
          readClosures: () => ({ ...concurrentClosures }),
          resolveKey: () => ({ value: "k", source: "test" }),
          build: () => ({ system: "s", user: "u" }),
          appendLedger: () => {},
          writeBrief: (b) => writeBrief({ ...b, runsDir }),
          callFn: async (prov, _f, _v, payload) => {
            concurrentClosureCalls.push(`${prov}:${payload.model}`);
            // Another worker closes openai while primary awaits a usage-free 503:
            concurrentClosures.openai = { reason: "quota refusal (429)", until: "2026-11-29T00:00:00Z" };
            return { ok: false, status: 503, error: "overloaded" };
          },
        },
      },
    );
    assert.equal(concurrentClosureRes.ok, false);
    assert.deepEqual(concurrentClosureCalls, ["openai:gpt-6.2-astra"], "must refresh closures before retrying gpt-6.1-sol after usage-free 503");

    // (c) synthesizeGuards from burn-useful stamps burnUseful + burnProvider and refuses fallback to ineligible anthropic when openai key is unavailable.
    const synthLedger = [];
    const synthRes = await synthesizeGuards({
      provider: "openai",
      burnUseful: true,
      burnProvider: "openai",
      findings: [{ repo: "example-org/api-oracle", source: "brief:1", priority: "P2", class: "logic", summary: "x", rootCause: "y", files: ["src/a.mjs"], testSignal: "z", recurrenceHint: "h" }],
      ledgerFile: join(tmp, "guards-ledger.json"),
      enqueueFn: (t) => ({ id: "rtg-burn-1", ...t }),
      claimFn: () => {},
      finishFn: () => {},
      runDeps: {
        cfg,
        now,
        readLedger: () => nearCapEntries,
        readClosures: () => ({}),
        resolveKey: (_c, prov) => {
          if (prov === "openai") throw new Error("openai key missing");
          return { value: "anth-key", source: "test" };
        },
        appendLedger: (e) => synthLedger.push(e),
        writeBrief: (b) => writeBrief({ ...b, runsDir }),
        callFn: async (prov) => { throw new Error(`unexpected call to ${prov}`); },
      },
    });
    assert.equal(synthRes.ok, false);
    assert.equal(synthLedger.at(-1).skipped, true);
    assert.match(synthLedger.at(-1).reasons.join("; "), /anthropic burn-useful ineligible/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("worker models operation forwards loopback apiBaseUrl override for openai and anthropic", async () => {
  const seen = [];
  const srv = createServer((req, res) => {
    seen.push({ url: req.url, anthropicKey: Boolean(req.headers["x-api-key"]), bearer: Boolean(req.headers.authorization) });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: req.headers["x-api-key"]
        ? [{ id: "claude-sonnet-5-5" }]
        : [{ id: "gpt-6.1-sol" }, { id: "gpt-6.1-terra" }],
    }));
  });
  await new Promise((res) => srv.listen(0, "127.0.0.1", res));
  const apiBaseUrl = `http://127.0.0.1:${srv.address().port}`;
  const runWorkerModels = (provider, envField) => new Promise((res, rej) => {
    const child = spawn(process.execPath, [join(ROOT, "src", "worker.mjs"), provider], {
      env: { PATH: process.env.PATH, [envField]: "fixture-key" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", rej);
    child.on("close", (code) => {
      if (code !== 0) return rej(new Error(`worker exited ${code}`));
      res(JSON.parse(out));
    });
    child.stdin.end(JSON.stringify({ op: "models", apiBaseUrl }));
  });
  try {
    const oa = await runWorkerModels("openai", "OPENAI_API_KEY");
    assert.equal(oa.ok, true);
    assert.deepEqual(oa.models, ["gpt-6.1-sol", "gpt-6.1-terra"]);
    const an = await runWorkerModels("anthropic", "ANTHROPIC_API_KEY");
    assert.equal(an.ok, true);
    assert.deepEqual(an.models, ["claude-sonnet-5-5"]);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].url, "/v1/models");
    assert.equal(seen[0].bearer, true);
    assert.equal(seen[1].url, "/v1/models?limit=100");
    assert.equal(seen[1].anthropicKey, true);
  } finally {
    await new Promise((res) => srv.close(res));
  }
});

test("pace-aware burn-useful admits behind-pace accounts, revalidates in runTicket, and schedules safely in daemon", async () => {
  const baseCfg = loadConfig();
  const now = new Date("2026-11-15T12:00:00Z");
  const cfg = {
    ...baseCfg,
    grants: [
      { id: "openai-steady", provider: "openai", amountUsd: 300, renewDay: null, expires: "2026-12-20", stacks: false },
    ],
    watch: { ...baseCfg.watch, prRepos: ["example-org/api-oracle"], trustedAuthors: ["maintainer"] },
    comments: { enabled: true, dailyCap: 3 },
  };
  const behindCredits = {
    accounts: [
      { provider: "openai", blockers: [], targetUsdPerDay: 20, eligibleRemainingUsd: 200, tranches: [{ expiresAt: "2026-12-20T00:00:00Z" }] },
    ],
  };
  const blockedCredits = {
    accounts: [
      { provider: "openai", blockers: ["missing_snapshot"], targetUsdPerDay: 20, eligibleRemainingUsd: 200, tranches: [{ expiresAt: "2026-12-20T00:00:00Z" }] },
    ],
  };

  const tmp = mkdtempSync(join(tmpdir(), "oracle-pace-burn-"));
  try {
    const paceReposRoot = join(tmp, "repos");
    for (const r of ["example-org/commerce", "example-org/ship"]) {
      const dir = join(paceReposRoot, r);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "FEATURE_MAP.md"), "# map\n");
    }

    const blockedPlan = planBurnUseful({
      cfg,
      entries: [],
      closures: {},
      briefs: [],
      queued: [],
      credits: blockedCredits,
      now,
      reposRoot: paceReposRoot,
    });
    assert.equal(blockedPlan.admitted, false);

    const behindPlan = planBurnUseful({
      cfg,
      entries: [],
      closures: {},
      briefs: [],
      queued: [],
      credits: behindCredits,
      now,
      findingsCount: 0,
      synthesizedFindingsCount: 0,
      reposRoot: paceReposRoot,
    });
    assert.equal(behindPlan.admitted, true);
    assert.equal(behindPlan.eligibleProviders[0].reason, "behind-pace");
    assert.match(formatBurnUseful({ ...behindPlan, dryRun: true }), /pace openai: .*target \$20\.00\/day/);
    assert.equal(behindPlan.planned.some((p) => p.lane === "pr-audit"), false, "pr-audit is never planned by burn-useful");
    assert.equal(behindPlan.planned.some((p) => p.lane === "contract-verify" && p.ticket?.contractGroup === "core"), true);

    const runsDir = join(tmp, "runs");
    const burnTicket = { id: "pace-1", lane: "pr-audit", repo: null, ghRepo: "example-org/api-oracle", pr: 55, provider: "openai", burnUseful: true, burnProvider: "openai", source: "burn-useful" };
    let dispatched = 0;
    const okRes = await runTicket(burnTicket, {
      deps: {
        cfg,
        now,
        credits: behindCredits,
        readLedger: () => [],
        readClosures: () => ({}),
        resolveKey: () => ({ value: "k", source: "test" }),
        build: () => ({ system: "s", user: "u" }),
        appendLedger: () => {},
        writeBrief: (b) => writeBrief({ ...b, runsDir }),
        callFn: async () => {
          dispatched += 1;
          return { ok: true, text: "VERDICT: clean\n\nFINDINGS:\n- none\n", usage: { input: 100, cachedInput: 0, output: 20 } };
        },
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(dispatched, 1);

    const blockedRes = await runTicket({ ...burnTicket, id: "pace-blocked" }, {
      deps: {
        cfg,
        now,
        credits: blockedCredits,
        readLedger: () => [],
        readClosures: () => ({}),
        resolveKey: () => { throw new Error("must not resolve key when blocked"); },
        build: () => ({ system: "s", user: "u" }),
        appendLedger: () => {},
        writeBrief: (b) => writeBrief({ ...b, runsDir }),
        callFn: async () => { throw new Error("must not call provider when blocked"); },
      },
    });
    assert.equal(blockedRes.ok, false);

    // spawnBurnUsefulPass respects active lock and closes fd even on failure
    const lockFile = join(tmp, "burn.lock");
    const logFile = join(tmp, "burn.log");
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + "\n");
    const lockedSpawn = spawnBurnUsefulPass({ lockFile, logFile, spawnFn: () => { throw new Error("must not spawn when locked"); } });
    assert.equal(lockedSpawn.spawned, false);

    rmSync(lockFile);
    let unrefCalled = false;
    const spawned = spawnBurnUsefulPass({
      lockFile,
      logFile,
      spawnFn: () => ({ pid: 99123, unref: () => { unrefCalled = true; } }),
    });
    assert.equal(spawned.spawned, true);
    assert.equal(spawned.pid, 99123);
    assert.equal(unrefCalled, true);

    // runDaemonCycle triggers spawnBurnUsefulPass once per interval when eligible and obeys env guards
    let burnSpawns = 0;
    const daemonState = { cfg, lastWatch: 1_000_000_000_000, lastBurnUseful: 0 };
    const commonDaemonDeps = {
      nowMs: () => 1_000_000_000_000,
      nowIso: () => "2026-11-15T12:00:00Z",
      loadConfig: () => cfg,
      watchOnce: () => [],
      drain: async () => [],
      lessonsTick: async () => ({ did: false }),
      spawnScheduledNightResearchPass: () => ({ spawned: false }),
      recalculateCredits: () => behindCredits,
      readLedger: () => [],
      readClosures: () => ({}),
      eligiblePacedProviders: ({ credits }) => (credits === behindCredits ? { eligible: [{ provider: "openai" }] } : { eligible: [] }),
      spawnBurnUsefulPass: () => { burnSpawns += 1; return { spawned: true, pid: 4444, logFile }; },
      log: () => {},
      errLog: (m) => { throw new Error(`unexpected daemon error: ${m}`); },
    };
    await runDaemonCycle(daemonState, { ...commonDaemonDeps, env: {} });
    assert.equal(burnSpawns, 1);
    await runDaemonCycle(daemonState, { ...commonDaemonDeps, env: {} });
    assert.equal(burnSpawns, 1, "does not re-spawn within burnUsefulIntervalMinutes");

    await runDaemonCycle({ ...daemonState, lastBurnUseful: 0 }, { ...commonDaemonDeps, env: { ORACLE_NO_BURN_USEFUL: "1" } });
    await runDaemonCycle({ ...daemonState, lastBurnUseful: 0 }, { ...commonDaemonDeps, env: { ORACLE_NO_WATCH: "1" } });
    await runDaemonCycle({ ...daemonState, lastBurnUseful: 0 }, { ...commonDaemonDeps, env: {}, recalculateCredits: () => blockedCredits });
    assert.equal(burnSpawns, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("model burn profiles switch early-month Opus/Sol-ultrafast to urgent Astra-fast/Fable-fast and Gemini neon-high->hydrogen", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-burn-profiles-"));
  try {
    const cfg = loadConfig();
    writeFileSync(join(tmp, "a.txt"), "hello\n");
    const ledger = [];

    // 1. Late-month OpenAI urgent burn (Nov 25 -> openai-a expires Nov 29) -> gpt-6.2-astra + high + fast (2x cost)
    const urgentOpenAiCalls = [];
    const oaiUrgent = await runTicket(
      { id: "t-burn-oai", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q" },
      {
        deps: {
          cfg,
          now: new Date("2026-11-25T12:00:00Z"),
          readLedger: () => [],
          readClosures: () => ({}),
          resolveKey: () => ({ value: "k", source: "test" }),
          appendLedger: (e) => ledger.push(e),
          writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
          callFn: async (provider, _f, _v, payload) => {
            urgentOpenAiCalls.push({ provider, model: payload.model, reasoning: payload.reasoning, serviceTier: payload.serviceTier });
            return {
              ok: true,
              text: "ok",
              json: { verdict: "clean", findings: [], skipped: "nothing" },
              usage: { input: 100_000, cachedInput: 0, output: 10_000 },
              meta: {},
            };
          },
        },
      },
    );
    assert.equal(oaiUrgent.ok, true);
    assert.deepEqual(urgentOpenAiCalls, [{ provider: "openai", model: "gpt-6.2-astra", reasoning: "high", serviceTier: "fast" }]);
    assert.equal(ledger.at(-1).urgentBurnProfile, true);
    assert.equal(ledger.at(-1).serviceTier, "fast");
    // gpt-6.2-astra: (0.1M * $8 + 0.01M * $40) * 2 (fast) = $2.40
    assert.equal(ledger.at(-1).costUsd, 2.4);

    // 2. Late-month Anthropic urgent burn (Dec 1 -> anthropic-monthly expires Dec 3) -> claude-fable-5-2 + high + fast (2x cost)
    const urgentAnthropicCalls = [];
    const antUrgent = await runTicket(
      { id: "t-burn-ant", lane: "arch-checkpoint", repo: tmp, files: ["a.txt"], question: "q" },
      {
        deps: {
          cfg,
          now: new Date("2026-12-01T12:00:00Z"),
          readLedger: () => [],
          readClosures: () => ({}),
          resolveKey: () => ({ value: "k", source: "test" }),
          appendLedger: (e) => ledger.push(e),
          writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
          callFn: async (provider, _f, _v, payload) => {
            urgentAnthropicCalls.push({ provider, model: payload.model, effort: payload.effort, speed: payload.speed });
            return {
              ok: true,
              text: "ok",
              json: { verdict: "clean", findings: [], skipped: "nothing" },
              usage: { input: 100_000, cachedInput: 0, cacheWrite: 0, output: 10_000 },
              meta: { iterations: [{ model: payload.model, kind: "message", input: 100_000, cachedInput: 0, cacheWrite: 0, output: 10_000 }] },
            };
          },
        },
      },
    );
    assert.equal(antUrgent.ok, true);
    assert.deepEqual(urgentAnthropicCalls, [{ provider: "anthropic", model: "claude-fable-5-2", effort: "high", speed: "fast" }]);
    assert.equal(ledger.at(-1).urgentBurnProfile, true);
    assert.equal(ledger.at(-1).speed, "fast");
    assert.equal(ledger.at(-1).costUsd, 2.4);

    // 3. Gemini defaults to gemini-4-neon (thinkingLevel: high) and falls back to gemini-4-hydrogen on non-quota error
    const geminiCalls = [];
    const gemRes = await runTicket(
      { id: "t-gem-1", lane: "vendor-doc-check", claim: "claim", vendor: "v" },
      {
        deps: {
          cfg,
          now: new Date("2026-11-10T12:00:00Z"),
          readLedger: () => [],
          readClosures: () => ({}),
          resolveKey: () => ({ value: "k", source: "test" }),
          appendLedger: (e) => ledger.push(e),
          writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
          callFn: async (provider, _f, _v, payload) => {
            geminiCalls.push({ provider, model: payload.model, thinkingLevel: payload.thinkingLevel });
            if (payload.model === "gemini-4-neon") {
              return { ok: false, status: 503, error: "temporarily unavailable", usage: { input: 10_000, output: 0 } };
            }
            return {
              ok: true,
              text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing",
              usage: { input: 10_000, cachedInput: 0, output: 1_000 },
              meta: {},
            };
          },
        },
      },
    );
    assert.equal(gemRes.ok, true);
    assert.deepEqual(geminiCalls, [
      { provider: "gemini", model: "gemini-4-neon", thinkingLevel: "high" },
      { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "high" },
    ]);

    // 4. Provider wire formats: openaiCall sets service_tier, anthropicCall sets speed, geminiCall sets thinkingConfig
    const origFetch = globalThis.fetch;
    const wireBodies = [];
    globalThis.fetch = async (url, init) => {
      wireBodies.push({ url: String(url), body: JSON.parse(init.body) });
      if (String(url).includes("openai.com")) {
        return { ok: true, text: async () => JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1 } }) };
      }
      if (String(url).includes("anthropic.com")) {
        return { ok: true, text: async () => JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }) };
      }
      return { ok: true, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }) };
    };
    try {
      await openaiCall({ model: "gpt-6.2-astra", system: "s", user: "u", apiKey: "k", reasoning: "high", serviceTier: "fast" });
      await anthropicCall({ model: "claude-fable-5-2", system: "s", user: "u", apiKey: "k", effort: "high", speed: "fast" });
      await geminiCall({ model: "gemini-4-neon", system: "s", user: "u", apiKey: "k", thinkingLevel: "high" });
      assert.equal(wireBodies[0].body.service_tier, "fast");
      assert.deepEqual(wireBodies[0].body.reasoning, { effort: "high" });
      assert.equal(wireBodies[1].body.speed, "fast");
      assert.deepEqual(wireBodies[1].body.output_config, { effort: "high" });
      assert.deepEqual(wireBodies[2].body.generationConfig.thinkingConfig, { thinkingLevel: "high" });
    } finally {
      globalThis.fetch = origFetch;
    }

    // 5. status() shows activeModel + urgent escalation profile cleanly
    const st = status({ cfg, entries: [], closures: {}, now: new Date("2026-11-25T12:00:00Z") });
    assert.equal(st.providers.openai.activeModel, "gpt-6.2-astra");
    assert.equal(st.providers.openai.activeTier, "fast");
    assert.equal(st.providers.gemini.activeModel, "gemini-4-neon");
    assert.match(formatStatus(st), /gpt-6\.2-sol → urgent gpt-6\.2-astra \(high\/fast\)/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
