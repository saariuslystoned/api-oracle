// Strict probes: `oracle ask … --provider p --strict` never leaves its named
// provider, so bin/verify-oracle live cannot pass through a fallback
// (ClawSweeper P2 on #6). Normal routing keeps its fallback. Key resolution
// is injected: no keychain, no 1Password, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { loadConfig } from "../src/config.mjs";
import { providerOpen } from "../src/router.mjs";
import { call as geminiCall } from "../src/providers/gemini.mjs";
import { routeWithKey, refusalIsTerminal, runTicket } from "../src/run.mjs";

const cfg = loadConfig();
const ticket = { lane: "verify-loop", provider: "anthropic" };
// Resolves a key only for the named providers; the rest look like a missing cache entry.
const only = (...available) => (_cfg, provider) => {
  if (available.includes(provider)) return { value: "test-key", source: "test" };
  throw new Error(`key for ${provider} is not in the local cache and prompting is disabled; run: oracle keys sync ${provider}`);
};
const reasons = (r) => r.decision.reasons.join("; ");

test("--provider without --strict keeps the existing fallback when the forced key is unavailable", () => {
  const r = routeWithKey(cfg, ticket, [], {}, { forceProvider: "anthropic", resolve: only("openai", "gemini") });
  assert.equal(r.decision.provider, "openai");
  assert.equal(r.key.value, "test-key");
  assert.match(reasons(r), /anthropic key unavailable/);
});

test("a strict probe never leaves its provider: the run is skipped, not rerouted", () => {
  const r = routeWithKey(cfg, ticket, [], {}, { forceProvider: "anthropic", strict: true, resolve: only("openai", "gemini") });
  assert.equal(r.decision.provider, null);
  assert.equal(r.key, null);
  assert.match(reasons(r), /anthropic key unavailable/);
  assert.match(reasons(r), /strict probe of anthropic: no fallback/);
});

test("a strict probe with its key present runs on exactly that provider", () => {
  for (const provider of ["anthropic", "openai"]) {
    const r = routeWithKey(cfg, { ...ticket, provider }, [], {}, { forceProvider: provider, strict: true, resolve: only("anthropic", "openai", "gemini") });
    assert.equal(r.decision.provider, provider);
    assert.match(reasons(r), /forced by --provider/);
  }
});

test("strict or not, a provider the lane does not list is refused before any key is read", () => {
  let reads = 0;
  const counting = (c, p) => { reads += 1; return only("gemini")(c, p); };
  assert.throws(() => routeWithKey(cfg, ticket, [], {}, { forceProvider: "gemini", strict: true, resolve: counting }), /does not list provider gemini/);
  assert.throws(() => routeWithKey(cfg, ticket, [], {}, { forceProvider: "gemini", resolve: counting }), /does not list provider gemini/);
  assert.equal(reads, 0);
});

test("a strict probe whose provider is closed is skipped with the closure as the reason", () => {
  // `until: null` is "closed until reopened", so this never expires with the calendar.
  const closures = { anthropic: { reason: "quota refusal (402)", until: null } };
  const r = routeWithKey(cfg, ticket, [], closures, { forceProvider: "anthropic", strict: true, resolve: only("anthropic", "openai") });
  assert.equal(r.decision.provider, null);
  assert.match(reasons(r), /anthropic closed: quota refusal/);
});

test("a strict probe is skipped if routing ever hands back another provider, whatever the router does with a forced one", () => {
  const routeFn = (lane) => ({ lane, provider: "openai", primary: "anthropic", reasons: ["pretend fallback"], urgent: null });
  const r = routeWithKey(cfg, ticket, [], {}, { forceProvider: "anthropic", strict: true, resolve: only("anthropic", "openai"), routeFn });
  assert.equal(r.decision.provider, null);
  assert.equal(r.key, null);
  assert.match(reasons(r), /strict probe of anthropic: routing chose openai/);
  // The same router answer without --strict is taken as it is.
  assert.equal(routeWithKey(cfg, ticket, [], {}, { forceProvider: "anthropic", resolve: only("anthropic", "openai"), routeFn }).decision.provider, "openai");
});

test("a credit refusal reroutes once for a normal run and is terminal at once for a strict probe", () => {
  assert.equal(refusalIsTerminal({ attempt: 0, ticket: {} }), false);
  assert.equal(refusalIsTerminal({ attempt: 1, ticket: {} }), true);
  assert.equal(refusalIsTerminal({ attempt: 0, ticket: { strict: true } }), true);
});

test("strict is only reachable with --provider: the CLI refuses it alone", async () => {
  const { main } = await import("../src/cli.mjs");
  await assert.rejects(main(["ask", "verify-loop", "--file", "config/grants.json", "--q", "x", "--strict"]), /--strict needs --provider/);
});

test("Anthropic HTTP 400 API usage limit closes Anthropic on attempt #1 and fails over cleanly to OpenAI without calling fallbackModel", async () => {
  const closures = {};
  const closedCalls = [];
  const ledger = [];
  const calls = [];
  const briefs = [];
  const res = await runTicket(
    { id: "t-anth-limit-1", lane: "arch-checkpoint", repo: "/tmp/demo", files: ["a.mjs"], question: "check" },
    {
      deps: {
        cfg,
        now: new Date("2026-11-10T12:00:00Z"),
        readLedger: () => ledger,
        readClosures: () => closures,
        appendLedger: (e) => ledger.push(e),
        closeProvider: (p, reason, until) => {
          closedCalls.push({ p, reason, until });
          closures[p] = { reason, until };
        },
        resolveKey: (_c, p) => ({ value: `key-${p}`, source: "test" }),
        build: () => ({ system: "sys", user: "usr" }),
        writeBrief: (b) => { briefs.push(b); return { dir: "/tmp/unused" }; },
        callFn: async (provider, _field, _val, payload) => {
          calls.push({ provider, model: payload.model });
          if (provider === "anthropic") {
            return {
              ok: false,
              status: 400,
              error: '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC."}}',
              usage: { input: 0, cachedInput: 0, cacheWrite: 0, output: 0 },
            };
          }
          return {
            ok: true,
            text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing",
            usage: { input: 1000, cachedInput: 0, output: 100 },
            meta: {},
          };
        },
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.decision.provider, "openai");
  assert.deepEqual(calls, [
    { provider: "anthropic", model: "claude-opus-5-5" },
    { provider: "openai", model: "gpt-6.2-sol" },
  ], "must not retry claude-sonnet-5-5 or hammer anthropic after HTTP 400 usage limit");
  assert.equal(closedCalls.length, 1);
  assert.equal(closedCalls[0].p, "anthropic");
  assert.match(closedCalls[0].reason, /quota refusal \(400\)/);
  assert.equal(ledger.filter((e) => e.provider === "anthropic" && e.refusal).length, 1);
  assert.equal(ledger.filter((e) => e.provider === "openai" && !e.refusal).length, 1);
});

test("ordinary HTTP 400 validation error does not close Anthropic or reroute on quota", async () => {
  const closedCalls = [];
  const ledger = [];
  const calls = [];
  const briefs = [];
  const res = await runTicket(
    { id: "t-anth-400-valid", lane: "arch-checkpoint", repo: "/tmp/demo", files: ["a.mjs"], question: "check", model: "claude-opus-5-5" },
    {
      deps: {
        cfg,
        now: new Date("2026-11-10T12:00:00Z"),
        readLedger: () => ledger,
        readClosures: () => ({}),
        appendLedger: (e) => ledger.push(e),
        closeProvider: (p, reason) => closedCalls.push({ p, reason }),
        resolveKey: (_c, p) => ({ value: `key-${p}`, source: "test" }),
        build: () => ({ system: "sys", user: "usr" }),
        writeBrief: (b) => { briefs.push(b); return { dir: "/tmp/unused" }; },
        callFn: async (provider, _field, _val, payload) => {
          calls.push({ provider, model: payload.model });
          return {
            ok: false,
            status: 400,
            error: '{"type":"error","error":{"type":"invalid_request_error","message":"messages: text content blocks must be non-empty"}}',
            usage: { input: 0, cachedInput: 0, cacheWrite: 0, output: 0 },
          };
        },
      },
    },
  );
  assert.equal(res.ok, false);
  assert.deepEqual(calls, [{ provider: "anthropic", model: "claude-opus-5-5" }]);
  assert.equal(closedCalls.length, 0, "ordinary 400 must never close Anthropic");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].error, 400);
  assert.equal(ledger[0].refusal, undefined);
  assert.match(briefs[0].error, /anthropic 400:/);
});

test("deep-reasoning, research-brief, and synthesis cascade openai -> anthropic -> gemini, allow --provider gemini, and respect Gemini cap", async () => {
  for (const lane of ["deep-reasoning", "research-brief", "synthesis"]) {
    // 1. Explicit --provider gemini succeeds under cap.
    const forcedCalls = [];
    const forcedRes = await runTicket(
      { id: `t-${lane}-gem`, lane, provider: "gemini", repo: "/tmp/demo", files: ["a.mjs"], question: "q" },
      {
        deps: {
          cfg,
          now: new Date("2026-11-10T12:00:00Z"),
          readLedger: () => [],
          readClosures: () => ({}),
          appendLedger: () => {},
          resolveKey: (_c, p) => ({ value: `key-${p}`, source: "test" }),
          build: () => ({ system: "sys", user: "usr", ...(lane === "research-brief" ? { grounded: true } : {}) }),
          writeBrief: () => ({ dir: "/tmp/unused" }),
          callFn: async (provider, _f, _v, payload) => {
            forcedCalls.push({ provider, model: payload.model });
            return { ok: true, text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: { input: 500, cachedInput: 0, output: 100 }, meta: {} };
          },
        },
      },
    );
    assert.equal(forcedRes.ok, true, `${lane} forced gemini`);
    assert.deepEqual(forcedCalls, [{ provider: "gemini", model: "gemini-4-neon" }]);

    // 2. Live 3-provider quota cascade: OpenAI 429 -> Anthropic 400 usage limit -> Gemini ok.
    const closures = {};
    const cascadeCalls = [];
    const cascadeRes = await runTicket(
      { id: `t-${lane}-cascade`, lane, repo: "/tmp/demo", files: ["a.mjs"], question: "q" },
      {
        deps: {
          cfg,
          now: new Date("2026-11-10T12:00:00Z"),
          readLedger: () => [],
          readClosures: () => closures,
          appendLedger: () => {},
          closeProvider: (p, reason, until) => { closures[p] = { reason, until }; },
          resolveKey: (_c, p, opts) => {
            if (opts?.field === "OPENAI_API_KEY_B") throw new Error("backup unconfigured");
            return { value: `key-${p}`, source: "test" };
          },
          build: () => ({ system: "sys", user: "usr", ...(lane === "research-brief" ? { grounded: true } : {}) }),
          writeBrief: () => ({ dir: "/tmp/unused" }),
          callFn: async (provider, _f, _v, payload) => {
            cascadeCalls.push({ provider, model: payload.model });
            if (provider === "openai") return { ok: false, status: 429, error: '{"error":{"type":"insufficient_quota"}}' };
            if (provider === "anthropic") return { ok: false, status: 400, error: "You have reached your specified API usage limits" };
            return { ok: true, text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: { input: 500, cachedInput: 0, output: 100 }, meta: {} };
          },
        },
      },
    );
    assert.equal(cascadeRes.ok, true, `${lane} 3-provider cascade`);
    assert.deepEqual(cascadeCalls.map((c) => c.provider), ["openai", "anthropic", "gemini"]);
    assert.ok(closures.openai && closures.anthropic);

    // 3. When Gemini is at its $500/mo cap ($496 + $5 reserve >= $500), fallback skips without calling Gemini.
    let calledWhileCapped = 0;
    const cappedRes = await runTicket(
      { id: `t-${lane}-cap`, lane, repo: "/tmp/demo", files: ["a.mjs"], question: "q" },
      {
        deps: {
          cfg,
          now: new Date("2026-11-10T12:00:00Z"),
          readLedger: () => [{ at: "2026-11-02T00:00:00Z", provider: "gemini", costUsd: 496 }],
          readClosures: () => ({ openai: { reason: "quota", until: null }, anthropic: { reason: "quota", until: null } }),
          appendLedger: () => {},
          resolveKey: (_c, p) => ({ value: `key-${p}`, source: "test" }),
          build: () => ({ system: "sys", user: "usr" }),
          writeBrief: () => ({ dir: "/tmp/unused" }),
          callFn: async () => { calledWhileCapped += 1; return { ok: true, text: "unexpected" }; },
        },
      },
    );
    assert.equal(cappedRes.ok, false, `${lane} capped gemini skips`);
    assert.equal(calledWhileCapped, 0);
    assert.ok(cappedRes.decision.reasons.some((r) => /monthly cap/.test(r)));
  }

  // refusalIsTerminal supports explicit maxReroutes=2 for 3-provider lanes while keeping default=1.
  assert.equal(refusalIsTerminal({ attempt: 1, ticket: {}, maxReroutes: 2 }), false);
  assert.equal(refusalIsTerminal({ attempt: 2, ticket: {}, maxReroutes: 2 }), true);
  assert.equal(refusalIsTerminal({ attempt: 0, ticket: { strict: true }, maxReroutes: 2 }), true);
});

test("grounded Gemini research-brief charges groundingMetadata searches through real worker/adapter -> ledger -> $500/mo cap", async () => {
  let server = null;
  const seenBodies = [];
  try {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        seenBodies.push(JSON.parse(raw));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: { parts: [{ text: "VERDICT: Grounded answer\n\nFINDINGS:\n- [low] https://example.com/docs — Verified.\n\nSKIPPED: nothing" }] },
              groundingMetadata: {
                webSearchQueries: ["webauthn prf chromium", "passkey prf spec", "webauthn level 3 prf"],
              },
            },
          ],
          // Input: 1500 prompt + 500 toolUsePrompt = 2000 @ $3/1M = $0.006; output: 200 + 200 = 400 @ $15/1M = $0.006 -> $0.012 tokens.
          // Searches: 3 * $0.014 = $0.042 -> total $0.054.
          usageMetadata: {
            promptTokenCount: 1500,
            toolUsePromptTokenCount: 500,
            cachedContentTokenCount: 0,
            candidatesTokenCount: 200,
            thoughtsTokenCount: 200,
          },
        }));
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;
    const testCfg = {
      ...cfg,
      providers: {
        ...cfg.providers,
        gemini: { ...cfg.providers.gemini, apiBaseUrl },
      },
    };
    const now = new Date("2026-11-10T12:00:00Z");
    // Prior spend $494.96: with $5 reserve, $494.96 + $5 = $499.96 < $500 (open).
    // Token cost alone ($0.012) would reach $494.972 (+ $5 = $499.972 < $500, still open!).
    // Including 3 searches ($0.042) reaches $495.014 (+ $5 = $500.014 >= $500, closes cap!).
    const ledger = [{ at: "2026-11-02T00:00:00Z", provider: "gemini", costUsd: 494.96 }];
    const briefs = [];

    assert.equal(providerOpen("gemini", { closures: {}, entries: ledger, providers: testCfg.providers, now }).open, true);

    const res = await runTicket(
      { id: "t-gem-search-cap", lane: "research-brief", provider: "gemini", question: "Does WebAuthn PRF work in Chromium?" },
      {
        deps: {
          cfg: testCfg,
          now,
          readLedger: () => ledger,
          readClosures: () => ({}),
          appendLedger: (e) => ledger.push({ at: now.toISOString(), ...e }),
          resolveKey: (_c, p) => ({ value: `key-${p}`, source: "test" }),
          writeBrief: (b) => { briefs.push(b); return { dir: "/tmp/unused" }; },
        },
      },
    );

    assert.equal(res.ok, true);
    assert.equal(seenBodies.length, 1);
    assert.deepEqual(seenBodies[0].tools, [{ google_search: {} }]);
    assert.equal(res.usage.input, 2000);
    assert.equal(res.usage.output, 400);
    assert.equal(res.usage.searches, 3);
    assert.equal(briefs[0].extra.searches, 3);

    const expectedTokenCost = (2000 / 1_000_000) * 3 + (400 / 1_000_000) * 15; // $0.012
    const expectedTotalCost = expectedTokenCost + 3 * 0.014; // $0.054
    assert.ok(Math.abs(res.costUsd - expectedTotalCost) < 1e-9, `expected $${expectedTotalCost}, got $${res.costUsd}`);
    const row = ledger.at(-1);
    assert.equal(row.provider, "gemini");
    assert.equal(row.usage.searches, 3);
    assert.ok(Math.abs(row.costUsd - expectedTotalCost) < 1e-9);

    // Search cost pushed rolling spend to $495.014 (+ $5 reserve >= $500 cap), closing Gemini.
    const after = providerOpen("gemini", { closures: {}, entries: ledger, providers: testCfg.providers, now });
    assert.equal(after.open, false);
    assert.match(after.reason, /monthly cap \$500 reached/);

    // Direct adapter edge cases: empty/missing grounding metadata, blank queries + multi-candidate, and groundingChunks fallback.
    const mkFetch = (payload) => async () => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) });
    const noSearch = await geminiCall({
      model: "gemini-4-neon",
      system: "s",
      user: "u",
      apiKey: "k",
      fetchImpl: mkFetch({ candidates: [{ content: { parts: [{ text: "ok" }] }, groundingMetadata: { webSearchQueries: [] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }),
    });
    assert.equal(noSearch.usage.searches, undefined);
    assert.equal(noSearch.meta.searches, 0);

    const multi = await geminiCall({
      model: "gemini-4-neon",
      system: "s",
      user: "u",
      apiKey: "k",
      grounded: true,
      fetchImpl: mkFetch({
        candidates: [
          { content: { parts: [{ text: "a" }] }, groundingMetadata: { webSearchQueries: ["q1", "  ", ""] } },
          { content: { parts: [{ text: "b" }] }, groundingMetadata: { webSearchQueries: ["q2"], imageSearchQueries: ["img1"] } },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      }),
    });
    assert.equal(multi.usage.searches, 3);
    assert.equal(multi.meta.searches, 3);

    const chunksOnly = await geminiCall({
      model: "gemini-4-neon",
      system: "s",
      user: "u",
      apiKey: "k",
      grounded: true,
      fetchImpl: mkFetch({
        candidates: [{ content: { parts: [{ text: "ok" }] }, groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.com" } }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      }),
    });
    assert.equal(chunksOnly.usage.searches, 1);
    assert.equal(chunksOnly.meta.searches, 1);
  } finally {
    server?.close();
  }
});
