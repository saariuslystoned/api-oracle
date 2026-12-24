// Ledger invariants: every billed request reaches the ledger with a cost,
// advisor usage is priced at the advisor's rate, prices hold the ratios the
// decision record fixes, and the Gemini cap reserves a worst-case call.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, loadConfig } from "../src/config.mjs";
import { costFromIterations, priceUsd, pricesFor, processStart, speedMultiplierFor, withLedgerWriter } from "../src/ledger.mjs";
import { providerOpen, GEMINI_CALL_RESERVE_USD } from "../src/router.mjs";
import { call as anthropicCall } from "../src/providers/anthropic.mjs";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

// Replays one canned HTTP response per request, in order.
function replay(responses) {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    const r = responses[sent.length - 1];
    if (!r) throw new Error(`unexpected request #${sent.length}`);
    return { ok: r.status === 200, status: r.status, text: async () => (typeof r.body === "string" ? r.body : JSON.stringify(r.body)) };
  };
  return sent;
}

const turn = (stop_reason, input, output, extra = {}) => ({ status: 200, body: { stop_reason, content: [{ type: "text", text: `t-${input}` }], usage: { input_tokens: input, output_tokens: output, ...extra } } });

const ANTHROPIC = loadConfig().providers.anthropic;

test("every request of a pause_turn loop is billed into usage and iterations", async () => {
  const sent = replay([turn("pause_turn", 1000, 100), turn("pause_turn", 2000, 200), turn("end_turn", 3000, 300)]);
  const r = await anthropicCall({ model: "claude-sonnet-5-5", system: "s", user: "u", apiKey: "k" });
  assert.equal(sent.length, 3);
  assert.equal(r.ok, true);
  assert.deepEqual([r.usage.input, r.usage.output], [6000, 600]);
  assert.equal(r.meta.iterations.length, 3);
  const perRequest = [[1000, 100], [2000, 200], [3000, 300]].reduce((a, [i, o]) => a + priceUsd(pricesFor(ANTHROPIC, "claude-sonnet-5-5"), { input: i, output: o }), 0);
  assert.equal(costFromIterations(ANTHROPIC, "claude-sonnet-5-5", r.usage, r.meta.iterations), perRequest);
});

test("an error after a billed pause_turn request still carries that request's usage", async () => {
  replay([turn("pause_turn", 5000, 500), { status: 500, body: "overloaded" }]);
  const r = await anthropicCall({ model: "claude-sonnet-5-5", system: "s", user: "u", apiKey: "k" });
  assert.equal(r.ok, false);
  assert.deepEqual([r.usage.input, r.usage.output], [5000, 500]);
  assert.ok(costFromIterations(ANTHROPIC, "claude-sonnet-5-5", r.usage, r.meta.iterations) > 0);
});

test("an exhausted pause_turn loop is an error that carries every request's usage", async () => {
  replay([1, 2, 3, 4].map((n) => turn("pause_turn", n * 1000, n * 10)));
  const r = await anthropicCall({ model: "claude-sonnet-5-5", system: "s", user: "u", apiKey: "k" });
  assert.equal(r.ok, false);
  assert.match(r.error, /pause_turn/);
  assert.equal(r.usage.input, 10_000);
  assert.equal(r.meta.iterations.length, 4);
});

test("advisor iterations are priced at the advisor model, never the executor or default", async () => {
  // The advisor's tokens are not in the top-level totals; only the iterations carry them.
  const usage = { input_tokens: 1_000_000, output_tokens: 0, iterations: [
    { type: "message", input_tokens: 1_000_000, output_tokens: 0 },
    { type: "advisor_message", input_tokens: 1_000_000, output_tokens: 100_000 },
  ] };
  replay([{ status: 200, body: { stop_reason: "end_turn", content: [{ type: "advisor_tool_result" }, { type: "text", text: "ok" }], usage } }]);
  const r = await anthropicCall({ model: "claude-sonnet-5-5", advisor: "claude-opus-5-5", system: "s", user: "u", apiKey: "k" });
  assert.equal(r.meta.advisorCalls, 1);
  const adv = r.meta.iterations.find((it) => it.kind === "advisor_message");
  assert.equal(adv.model, "claude-opus-5-5");
  const opus = pricesFor(ANTHROPIC, "claude-opus-5-5");
  const sonnet = pricesFor(ANTHROPIC, "claude-sonnet-5-5");
  const expected = priceUsd(sonnet, { input: 1_000_000 }) + priceUsd(opus, { input: 1_000_000, output: 100_000 });
  assert.equal(costFromIterations(ANTHROPIC, "claude-sonnet-5-5", r.usage, r.meta.iterations), expected);
  assert.ok(expected > priceUsd(sonnet, r.usage), "advisor spend must not vanish into the executor's totals");
});

test("every model a lane can run, advisors included, has its own price row", () => {
  const cfg = loadConfig();
  const used = new Set([cfg.providers.anthropic.model, cfg.providers.anthropic.cacheModel]);
  for (const def of Object.values(cfg.lanes)) {
    if (def.anthropic?.model) used.add(def.anthropic.model);
    if (def.anthropic?.advisor) used.add(def.anthropic.advisor);
  }
  for (const m of used) assert.ok(cfg.providers.anthropic.prices[m], `${m} would be priced at the default row`);
  for (const p of ["openai", "anthropic", "gemini"]) {
    const pr = pricesFor(cfg.providers[p], cfg.providers[p].model);
    assert.ok(pr.input > 0 && pr.output > 0, `${p} ${cfg.providers[p].model} unpriced`);
  }
});

// Opus/Sonnet: decision amendment 2026-10-30. Fable: vendor CLI 2.1.322
// packaged catalog, proof/2026-11-29-fable-fix-cost/evidence.json (not model
// listing or an assumed cache/input ratio). All three cache reads cost $0.20/M;
// 1h cache writes cost 2x input.
const PRICE_FIXTURE = {
  "claude-fable-5-2": { input: 8, output: 40, cachedInput: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cachedInput: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cachedInput: 0.2 },
};
const CACHE_WRITE_TO_INPUT = 2;

test("anthropic prices match the sourced fixture and cache-write ratios", () => {
  const prices = ANTHROPIC.prices;
  for (const [m, want] of Object.entries(PRICE_FIXTURE)) {
    for (const [k, v] of Object.entries(want)) assert.equal(prices[m][k], v, `${m}.${k}`);
  }
  for (const [m, row] of Object.entries(prices)) {
    assert.equal(row.cacheWrite, row.input * CACHE_WRITE_TO_INPUT, `${m}: 1h cache write must be 2x input`);
    assert.ok(row.cachedInput < row.input, `${m}: cache read must be cheaper than input`);
    assert.ok(row.output > row.input, `${m}: output must cost more than input`);
  }
  assert.deepEqual(prices.default, prices["claude-fable-5-2"], "the default row prices unknown models at the most expensive rate");

  const cfg = loadConfig();
  assert.equal(speedMultiplierFor(cfg.providers.openai, { serviceTier: "fast" }), 2);
  assert.equal(speedMultiplierFor(cfg.providers.openai, { serviceTier: "ultrafast" }), 3);
  assert.equal(speedMultiplierFor(cfg.providers.anthropic, { speed: "fast" }), 2);
  assert.equal(speedMultiplierFor(cfg.providers.anthropic, {}), 1);
  const baseCost = costFromIterations(cfg.providers.openai, "gpt-6.2-sol", { input: 1_000_000, output: 0 }, []);
  assert.equal(baseCost, 2);
  assert.equal(costFromIterations(cfg.providers.openai, "gpt-6.2-sol", { input: 1_000_000, output: 0 }, [], { serviceTier: "ultrafast" }), 6);
  assert.equal(costFromIterations(cfg.providers.anthropic, "claude-fable-5-2", { input: 1_000_000, output: 0 }, [], { speed: "fast" }), 16);
});

// Gemini 3.1 Pro model limits. Gemini sets no maxOutputTokens, so one call can
// use both in full; the reserve must cover that at the configured price.
const GEMINI_WORST_CALL = { input: 1_048_576, output: 65_536 };

test("the gemini cap reserves a worst-case call before it is made", () => {
  const cfg = loadConfig();
  const g = cfg.providers.gemini;
  const worst = priceUsd(pricesFor(g, g.model), GEMINI_WORST_CALL);
  assert.ok(GEMINI_CALL_RESERVE_USD >= worst, `reserve $${GEMINI_CALL_RESERVE_USD} < worst-case call $${worst.toFixed(2)}`);
  const now = new Date("2026-10-15T00:00:00Z");
  const at = (costUsd) => [{ at: "2026-10-02T00:00:00Z", provider: "gemini", costUsd }];
  const open = (spent) => providerOpen("gemini", { closures: {}, entries: at(spent), providers: cfg.providers, now }).open;
  assert.equal(open(g.monthlyCapUsd - GEMINI_CALL_RESERVE_USD - 0.01), true);
  assert.equal(open(g.monthlyCapUsd - GEMINI_CALL_RESERVE_USD), false);
  // A call admitted at the last open moment cannot cross the cap.
  assert.ok(g.monthlyCapUsd - GEMINI_CALL_RESERVE_USD - 0.01 + worst < g.monthlyCapUsd);
});

test("every ledger line run.mjs writes after a provider call records its cost", () => {
  // Source invariant: a billed result (ok, error, refusal, bad JSON) never
  // reaches the ledger without costUsd, or its spend leaves the caps.
  const src = readFileSync(join(ROOT, "src", "run.mjs"), "utf8");
  const body = src.slice(src.indexOf("await callInChild(provider"), src.indexOf("} catch (e) {", src.indexOf("export async function runTicket")));
  const calls = body.match(/(?:appendLedger|settleLedger)\(\{[^\n]*\}\);/g) ?? [];
  assert.ok(calls.length >= 3, "expected the ok, error, and refusal ledger lines");
  for (const c of calls) assert.match(c, /costUsd/, `ledger line without cost: ${c}`);
});

import { refusalLedgerEntry } from "../src/run.mjs";

test("a terminal quota refusal is one ledger record, with the error status, never a second cost-bearing line", () => {
  const ticket = { id: "t1", lane: "diff-audit", repo: "/r" };
  const first = refusalLedgerEntry({ ticket, provider: "anthropic", model: "m", status: 402, terminal: false, usage: { input: 5, output: 0 }, costUsd: 0.001 });
  const last = refusalLedgerEntry({ ticket, provider: "openai", model: "m2", status: 429, terminal: true, usage: { input: 10, output: 0 }, costUsd: 0.002 });
  assert.equal(first.refusal, true);
  assert.ok(!first.terminal && !("error" in first));
  assert.equal(last.terminal, true);
  assert.equal(last.error, 429);
  // Two attempts → two records → two counted runs, and no extra error record follows a terminal refusal.
  assert.equal([first, last].filter((e) => typeof e.costUsd === "number").length, 2);
  assert.equal(+(first.costUsd + last.costUsd).toFixed(3), 0.003);
});

test("withLedgerWriter reclaims a stale claim naming a live reused PID while preserving live-writer exclusion", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oracle-ledger-guard-")));
  try {
    const file = join(dir, "ledger.jsonl");
    const guardDir = `${file}.guard`;
    mkdirSync(guardDir, { recursive: true, mode: 0o700 });
    const liveStart = processStart(process.pid);
    assert.ok(liveStart, "current process must have a verifiable start identity");

    // Stale claim whose PID is now reused by a live process with a different start time.
    const reusedClaim = join(guardDir, `${process.pid}-reused-stale`);
    writeFileSync(reusedClaim, JSON.stringify({ pid: process.pid, startedAt: "Thu Jan 01 00:00:00 1970" }), { mode: 0o600 });
    const result = withLedgerWriter(file, () => "entered", { timeoutMs: 250 });
    assert.equal(result, "entered");
    assert.equal(existsSync(reusedClaim), false, "stale claim for reused live PID must be reclaimed");

    // Active claim with matching live PID + start time must remain excluded.
    const liveClaim = join(guardDir, `${process.pid}-live-owner`);
    writeFileSync(liveClaim, JSON.stringify({ pid: process.pid, startedAt: liveStart }), { mode: 0o600 });
    assert.throws(
      () => withLedgerWriter(file, () => "should-not-enter", { timeoutMs: 60 }),
      /ledger writer busy/,
    );
    assert.equal(existsSync(liveClaim), true, "live writer claim must never be removed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
