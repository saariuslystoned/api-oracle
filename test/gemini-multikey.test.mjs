import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.mjs";
import { providerKeyFields, resolveKey, selectorFor } from "../src/keys.mjs";
import { creditAccounts } from "../src/credits.mjs";
import { grantExpiry, grantRemaining, providerOpen, rankKeySlots, remainingByGrant } from "../src/router.mjs";
import { GEMINI_RESEARCH_LIFECYCLE_OPS, geminiOp, keySlotsForProvider, openaiOp, routeWithKey, runTicket } from "../src/run.mjs";
import { advanceOnDemandJobsLocked } from "../src/night-research/ondemand.mjs";
import { nightResearchSettings } from "../src/night-research/engine.mjs";
import { writeBrief } from "../src/brief.mjs";
import { runRoundtable } from "../src/roundtable/run.mjs";
import { runDistill } from "../src/distill/run.mjs";

const SLOTS = ["GEMINI_API_KEY", "GEMINI_API_KEY_B", "GEMINI_API_KEY_C"];
const EXPIRING_FIRST_SLOTS = ["GEMINI_API_KEY_B", "GEMINI_API_KEY_C", "GEMINI_API_KEY"];
const VALUE = { GEMINI_API_KEY: "gem-a-secret", GEMINI_API_KEY_B: "gem-b-secret", GEMINI_API_KEY_C: "gem-c-secret" };
// Real Gemini API credit/quota exhaustion text (RESOURCE_EXHAUSTED); a bare
// per-minute rate limit does not match isQuotaRefusal and never rotates.
const QUOTA = { ok: false, status: 429, error: "RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.", usage: { input: 50, cachedInput: 0, output: 5 } };
const geminiKey = (_c, _p, opts) => {
  const field = opts?.field ?? "GEMINI_API_KEY";
  if (!VALUE[field]) throw new Error(`unknown ${field}`);
  return { value: VALUE[field], source: "test", field };
};

test("gemini lists [GEMINI_API_KEY, _B, _C] in config while live slot order prioritizes expiring [_B, _C] ahead of primary", () => {
  const cfg = loadConfig();
  assert.equal(cfg.providers.gemini.keyField, "GEMINI_API_KEY");
  assert.deepEqual(cfg.providers.gemini.backupKeyFields, ["GEMINI_API_KEY_B", "GEMINI_API_KEY_C"]);
  assert.deepEqual(providerKeyFields(cfg, "gemini"), SLOTS);
  assert.deepEqual(keySlotsForProvider(cfg, "gemini", { now: new Date("2026-12-16T12:00:00Z") }), EXPIRING_FIRST_SLOTS);
  assert.equal(selectorFor(cfg, "GEMINI_API_KEY_B"), "op://Example Ops/api-oracle/GEMINI_API_KEY_B");
  assert.equal(selectorFor(cfg, "GEMINI_API_KEY_C"), "op://Example Ops/api-oracle/GEMINI_API_KEY_C");
  // Other providers without slot-differentiating grant metadata preserve config order.
  assert.deepEqual(providerKeyFields(cfg, "openai"), ["OPENAI_API_KEY", "OPENAI_API_KEY_B"]);
  assert.deepEqual(keySlotsForProvider(cfg, "openai", { now: new Date("2026-12-16T12:00:00Z") }), ["OPENAI_API_KEY", "OPENAI_API_KEY_B"]);
  assert.deepEqual(providerKeyFields(cfg, "anthropic"), ["ANTHROPIC_API_KEY"]);
  assert.deepEqual(keySlotsForProvider(cfg, "anthropic", { now: new Date("2026-12-16T12:00:00Z") }), ["ANTHROPIC_API_KEY"]);
});

test("grants: 3x $100/mo Ultra (stacking) + 2x $300 Free Trial expiring 2099-03-15 = $900, one google-dev pool, each tied to a key slot", () => {
  const cfg = loadConfig();
  const gem = cfg.grants.filter((g) => g.provider === "gemini");
  assert.deepEqual(gem.map((g) => g.id), ["gemini-ultra", "gemini-ultra-b", "gemini-ultra-c", "gemini-trial-b", "gemini-trial-c"]);
  const ultra = gem.filter((g) => g.id.startsWith("gemini-ultra"));
  const trial = gem.filter((g) => g.id.startsWith("gemini-trial"));
  assert.ok(ultra.every((g) => g.amountUsd === 100 && g.stacks === true && g.renewDay === 1 && g.expires === null));
  assert.ok(trial.every((g) => g.amountUsd === 300 && g.stacks === false && g.renewDay === null && g.expires === "2099-03-15"));
  assert.equal(gem.reduce((a, g) => a + g.amountUsd, 0), 900);
  assert.deepEqual(gem.map((g) => g.keyField), ["GEMINI_API_KEY", "GEMINI_API_KEY_B", "GEMINI_API_KEY_C", "GEMINI_API_KEY_B", "GEMINI_API_KEY_C"]);
  assert.ok(gem.every((g) => SLOTS.includes(g.keyField)));
  const pool = creditAccounts(cfg).find((a) => a.id === "google-dev");
  assert.deepEqual(pool.grantIds, gem.map((g) => g.id));
  const now = new Date("2026-12-14T05:00:00Z");
  for (const g of trial) {
    assert.equal(grantExpiry(g, now), "2099-03-15");
    assert.equal(grantRemaining(g, [], now, cfg.grants), 300);
  }
});

test("runTicket rotates gemini expiring-first _B -> _C -> GEMINI_API_KEY on quota refusal without closing gemini", async () => {
  const cfg = loadConfig();
  const tmp = mkdtempSync(join(tmpdir(), "oracle-gem-rot-"));
  try {
    writeFileSync(join(tmp, "a.txt"), "hello\n");
    const closed = {};
    const calls = [];
    const ledger = [];
    const res = await runTicket(
      { id: "gem-rot-1", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q", provider: "gemini", strict: true },
      {
        deps: {
          cfg,
          now: new Date("2026-12-14T12:00:00Z"),
          readLedger: () => ledger,
          readClosures: () => closed,
          resolveKey: geminiKey,
          appendLedger: (e) => ledger.push(e),
          closeProvider: (p, reason, until) => { closed[p] = { reason, until }; },
          writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
          callFn: async (provider, field, value, payload) => {
            calls.push({ provider, field, value, model: payload.model });
            if (value !== "gem-a-secret") return { ...QUOTA, meta: {} };
            return { ok: true, text: "ok", json: { verdict: "rotated-to-primary", findings: [], skipped: "nothing" }, usage: { input: 50, output: 5 }, meta: {} };
          },
        },
      },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(calls.map((c) => c.value), ["gem-b-secret", "gem-c-secret", "gem-a-secret"]);
    assert.ok(calls.every((c) => c.provider === "gemini" && c.field === "GEMINI_API_KEY"), "every slot passed under the standard env var");
    assert.equal(closed.gemini, undefined);
    const row = ledger.find((e) => e.keySlot);
    assert.equal(row.keySlot, "GEMINI_API_KEY");
    assert.deepEqual(row.exhaustedKeySlots, ["GEMINI_API_KEY_B", "GEMINI_API_KEY_C"]);
    assert.ok(!JSON.stringify(ledger).includes("secret"), "no key values in the ledger");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function roundtableHarness(mode) {
  const cfg = loadConfig();
  const root = mkdtempSync(join(tmpdir(), "oracle-gem-rt-"));
  const ledger = [];
  const calls = [];
  let closeCalls = 0;
  const out = runRoundtable({
    repo: root, ghRepo: "example-org/api-oracle", files: ["src/a.mjs"], providers: ["gemini"], subFallback: false, cfg,
    deps: {
      now: new Date("2026-12-14T12:00:00Z"),
      readLedger: () => ledger,
      appendLedger: (e) => ledger.push(e),
      readClosures: () => ({}),
      closeProvider: () => { closeCalls += 1; },
      resolveKey: geminiKey,
      collectFreshRemoteFiles: () => ({ base: "main", baseSha: "a".repeat(16), fileContents: [{ file: "src/a.mjs", content: "x", bytes: 1, truncated: false }] }),
      fetchOpenGithubWork: () => ({ openPrs: [], openIssues: [], skipped: null }),
      callProvider: async (_p, _pcfg, value) => {
        calls.push(value);
        if (mode === "exhaust" || value !== "gem-a-secret") return QUOTA;
        return { ok: true, usage: { input: 100, cachedInput: 0, output: 10 }, json: { verdict: "ok", states: [], invariants: [], findings: [], skipped: "" } };
      },
      writeBrief: (b) => {
        const dir = join(root, "briefs", b.ticket.id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "brief.md"), b.text);
        return { dir };
      },
      newId: () => `gem-rt-${mode}`,
    },
  });
  return { root, ledger, calls, out, closes: () => closeCalls };
}

test("roundtable rotates the gemini seat expiring-first (_B -> _C -> GEMINI_API_KEY) and closes only after all three are exhausted", async () => {
  const ok = roundtableHarness("ok");
  try {
    const out = await ok.out;
    assert.equal(out.results[0].ok, true);
    assert.deepEqual(ok.calls, ["gem-b-secret", "gem-c-secret", "gem-a-secret"]);
    assert.equal(ok.closes(), 0);
    assert.equal(out.results[0].usage.input, 200, "usage sums across all attempted slots");
    assert.equal(ok.ledger.find((e) => e.provider === "gemini").keySlot, "GEMINI_API_KEY");
  } finally { rmSync(ok.root, { recursive: true, force: true }); }
  const ex = roundtableHarness("exhaust");
  try {
    const out = await ex.out;
    assert.equal(out.results[0].quotaRefusal, true);
    assert.deepEqual(ex.calls, ["gem-b-secret", "gem-c-secret", "gem-a-secret"]);
    assert.equal(ex.closes(), 1, "one closure, only after every slot refused");
  } finally { rmSync(ex.root, { recursive: true, force: true }); }
});

test("distill rotates the gemini provider expiring-first (_B -> _C -> GEMINI_API_KEY)", async () => {
  const cfg = loadConfig();
  const root = mkdtempSync(join(tmpdir(), "oracle-gem-distill-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    writeFileSync(promptsFile, JSON.stringify({ id: "p1", verify_kind: "twin_eval", prompt: "Schedule kernel A" }) + "\n");
    const ledger = [];
    const calls = [];
    let closes = 0;
    await runDistill({
      promptsPath: promptsFile, verifier: "mock-verifier", outDir: join(root, "out"), cfg, providers: ["gemini"],
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        closeProvider: () => { closes += 1; },
        resolveKey: geminiKey,
        newId: () => "gem-distill",
        now: () => new Date("2026-12-14T12:00:00Z"),
        callProvider: async (provider, _pcfg, value) => {
          calls.push(value);
          if (value !== "gem-a-secret") return QUOTA;
          return { ok: true, text: "rotated-ok", usage: { input: 100, cachedInput: 0, output: 10 } };
        },
        runVerifier: async (_cmd, input) => ({ pass: input.text === "rotated-ok", reason: "pass", reward: 1, meta: {} }),
      },
    });
    assert.deepEqual(calls, ["gem-b-secret", "gem-c-secret", "gem-a-secret"]);
    assert.equal(closes, 0);
    assert.equal(ledger.find((e) => e.provider === "gemini").keySlot, "GEMINI_API_KEY");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a transient Gemini per-minute rate limit is not a quota refusal and does not rotate keys", async () => {
  const { isQuotaRefusal } = await import("../src/ledger.mjs");
  assert.equal(isQuotaRefusal(429, QUOTA.error), true);
  assert.equal(isQuotaRefusal(429, "RESOURCE_EXHAUSTED: Resource has been exhausted (e.g. check quota)."), false);
});

test("the locked Gemini $500 monthly cap (until 2099-03-15, then $300) applies to the provider as a whole across all three keys", () => {
  const cfg = loadConfig();
  assert.equal(cfg.providers.gemini.monthlyCapUsd, 500);
  const now = new Date("2026-12-15T12:00:00Z");
  const spend = (usd, keySlot) => ({ at: "2026-12-10T00:00:00Z", provider: "gemini", costUsd: usd, keySlot });
  const open = (entries) => providerOpen("gemini", { closures: {}, entries, providers: cfg.providers, now });
  assert.equal(open([spend(180, "GEMINI_API_KEY"), spend(180, "GEMINI_API_KEY_B")]).open, true);
  const closed = open([spend(200, "GEMINI_API_KEY"), spend(150, "GEMINI_API_KEY_B"), spend(146, "GEMINI_API_KEY_C")]);
  assert.equal(closed.open, false);
  assert.match(closed.reason, /monthly cap \$500/);
});

test("rankKeySlots: earlier expiry wins over later expiry across gemini, openai, and anthropic", () => {
  const now = new Date("2026-12-16T12:00:00Z");
  const geminiOrder = rankKeySlots("gemini", SLOTS, {
    now,
    grants: [
      { id: "g-a", provider: "gemini", keyField: "GEMINI_API_KEY", amountUsd: 100, expires: null, stacks: true },
      { id: "g-b", provider: "gemini", keyField: "GEMINI_API_KEY_B", amountUsd: 300, expires: "2099-03-15", stacks: false },
      { id: "g-c", provider: "gemini", keyField: "GEMINI_API_KEY_C", amountUsd: 300, expires: "2027-02-01", stacks: false },
    ],
  });
  assert.deepEqual(geminiOrder, ["GEMINI_API_KEY_C", "GEMINI_API_KEY_B", "GEMINI_API_KEY"]);

  const openaiOrder = rankKeySlots("openai", ["OPENAI_API_KEY", "OPENAI_API_KEY_B"], {
    now,
    grants: [
      { id: "o-a", provider: "openai", keyField: "OPENAI_API_KEY", amountUsd: 500, expires: "2027-01-29", stacks: false },
      { id: "o-b", provider: "openai", keyField: "OPENAI_API_KEY_B", amountUsd: 200, expires: "2027-01-05", stacks: false },
    ],
  });
  assert.deepEqual(openaiOrder, ["OPENAI_API_KEY_B", "OPENAI_API_KEY"]);

  const anthropicOrder = rankKeySlots("anthropic", ["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY_B"], {
    now,
    grants: [
      { id: "a-a", provider: "anthropic", keyField: "ANTHROPIC_API_KEY", amountUsd: 200, expires: null, stacks: true },
      { id: "a-b", provider: "anthropic", keyField: "ANTHROPIC_API_KEY_B", amountUsd: 100, expires: "2027-01-10", stacks: false },
    ],
  });
  assert.deepEqual(anthropicOrder, ["ANTHROPIC_API_KEY_B", "ANTHROPIC_API_KEY"]);
});

test("rankKeySlots: non-stacking (stacks === false) beats stacking (stacks === true) on equal expiry", () => {
  const now = new Date("2026-12-16T12:00:00Z");
  const order = rankKeySlots("gemini", SLOTS, {
    now,
    grants: [
      { id: "g-stack", provider: "gemini", keyField: "GEMINI_API_KEY", amountUsd: 100, expires: "2099-03-15", stacks: true },
      { id: "g-nonstack", provider: "gemini", keyField: "GEMINI_API_KEY_B", amountUsd: 100, expires: "2099-03-15", stacks: false },
      { id: "g-null", provider: "gemini", keyField: "GEMINI_API_KEY_C", amountUsd: 100, expires: null, stacks: true },
    ],
  });
  assert.deepEqual(order, ["GEMINI_API_KEY_B", "GEMINI_API_KEY", "GEMINI_API_KEY_C"]);
});

test("rankKeySlots: exhausted or already-expired grants stop prioritizing that slot and fall back cleanly", () => {
  const cfg = loadConfig();
  const now = new Date("2026-12-16T12:00:00Z");

  // 1. Key-slot-tagged spend exhausts _B's $300 trial -> _C moves ahead, _B falls back behind primary (config order on tie).
  const bExhausted = keySlotsForProvider(cfg, "gemini", {
    now,
    entries: [{ at: "2026-12-15T10:00:00Z", provider: "gemini", keySlot: "GEMINI_API_KEY_B", costUsd: 300 }],
  });
  assert.deepEqual(bExhausted, ["GEMINI_API_KEY_C", "GEMINI_API_KEY", "GEMINI_API_KEY_B"]);

  // 2. Key-slot-tagged spend on _C exhausts _C's $300 trial while _B stays active -> _B wins.
  const cExhausted = keySlotsForProvider(cfg, "gemini", {
    now,
    entries: [{ at: "2026-12-15T10:00:00Z", provider: "gemini", keySlot: "GEMINI_API_KEY_C", costUsd: 300 }],
  });
  assert.deepEqual(cExhausted, ["GEMINI_API_KEY_B", "GEMINI_API_KEY", "GEMINI_API_KEY_C"]);

  // 3. Spending $100 on primary GEMINI_API_KEY does not falsely exhaust _B or _C trial grants.
  const aSpent = keySlotsForProvider(cfg, "gemini", {
    now,
    entries: [{ at: "2026-12-15T10:00:00Z", provider: "gemini", keySlot: "GEMINI_API_KEY", costUsd: 100 }],
  });
  assert.deepEqual(aSpent, EXPIRING_FIRST_SLOTS);

  // 4. Both trials exhausted (tagged or untagged) -> falls back to configured [GEMINI_API_KEY, _B, _C].
  const bothExhaustedTagged = keySlotsForProvider(cfg, "gemini", {
    now,
    entries: [
      { at: "2026-12-15T10:00:00Z", provider: "gemini", keySlot: "GEMINI_API_KEY_B", costUsd: 300 },
      { at: "2026-12-15T11:00:00Z", provider: "gemini", keySlot: "GEMINI_API_KEY_C", costUsd: 300 },
    ],
  });
  assert.deepEqual(bothExhaustedTagged, SLOTS);

  const untaggedOne = keySlotsForProvider(cfg, "gemini", {
    now,
    entries: [{ at: "2026-12-15T10:00:00Z", provider: "gemini", costUsd: 300 }],
  });
  assert.deepEqual(untaggedOne, ["GEMINI_API_KEY_C", "GEMINI_API_KEY", "GEMINI_API_KEY_B"]);

  const untaggedBoth = keySlotsForProvider(cfg, "gemini", {
    now,
    entries: [{ at: "2026-12-15T10:00:00Z", provider: "gemini", costUsd: 600 }],
  });
  assert.deepEqual(untaggedBoth, SLOTS);

  // 5. Already-expired grants (past 2099-03-15) stop prioritizing _B and _C -> configured order restored.
  const afterTrialExpiry = keySlotsForProvider(cfg, "gemini", {
    now: new Date("2099-03-16T00:00:00Z"),
  });
  assert.deepEqual(afterTrialExpiry, SLOTS);

  // 6. Single expired grant on _B while _C still has an active future grant -> _C wins, _B falls behind primary.
  const partialExpiry = rankKeySlots("gemini", SLOTS, {
    now,
    grants: [
      { id: "g-a", provider: "gemini", keyField: "GEMINI_API_KEY", amountUsd: 100, expires: null, stacks: true },
      { id: "g-b", provider: "gemini", keyField: "GEMINI_API_KEY_B", amountUsd: 300, expires: "2026-12-01", stacks: false },
      { id: "g-c", provider: "gemini", keyField: "GEMINI_API_KEY_C", amountUsd: 300, expires: "2099-03-15", stacks: false },
    ],
  });
  assert.deepEqual(partialExpiry, ["GEMINI_API_KEY_C", "GEMINI_API_KEY", "GEMINI_API_KEY_B"]);

  // 7. Zero nominal balance stops prioritizing a slot even without ledger entries.
  const zeroBalance = rankKeySlots("gemini", SLOTS, {
    now,
    grants: [
      { id: "g-b", provider: "gemini", keyField: "GEMINI_API_KEY_B", amountUsd: 0, expires: "2027-01-01", stacks: false },
      { id: "g-c", provider: "gemini", keyField: "GEMINI_API_KEY_C", amountUsd: 100, expires: "2099-03-15", stacks: false },
    ],
  });
  assert.deepEqual(zeroBalance, ["GEMINI_API_KEY_C", "GEMINI_API_KEY", "GEMINI_API_KEY_B"]);
});

test("rankKeySlots preserves configured order when provider has no differentiating grant metadata", () => {
  const now = new Date("2026-12-16T12:00:00Z");
  assert.deepEqual(
    rankKeySlots("openai", ["OPENAI_API_KEY", "OPENAI_API_KEY_B"], {
      now,
      grants: [
        { id: "openai-a", provider: "openai", amountUsd: 500, renewDay: 29, expires: "2026-11-29", stacks: false },
        { id: "openai-b", provider: "openai", amountUsd: 500, renewDay: 29, expires: "2026-11-29", stacks: false },
      ],
    }),
    ["OPENAI_API_KEY", "OPENAI_API_KEY_B"],
  );
  assert.deepEqual(rankKeySlots("gemini", SLOTS, { now, grants: [] }), SLOTS);
});

test("routeWithKey, geminiOp, and openaiOp honor expiring-first slot order and preserve strict/env invariants", async () => {
  const cfg = loadConfig();
  const now = new Date("2026-12-16T12:00:00Z");

  // 1. routeWithKey picks GEMINI_API_KEY_B first on live config, and falls back to _C if _B is missing.
  const picked = routeWithKey(cfg, { lane: "ux-explore" }, [], {}, { now, resolve: geminiKey });
  assert.equal(picked.decision.provider, "gemini");
  assert.equal(picked.key.field, "GEMINI_API_KEY_B");
  assert.equal(picked.key.value, "gem-b-secret");

  const withoutB = routeWithKey(cfg, { lane: "ux-explore" }, [], {}, {
    now,
    resolve: (c, p, opts) => {
      if (opts?.field === "GEMINI_API_KEY_B") throw new Error("slot B missing");
      return geminiKey(c, p, opts);
    },
  });
  assert.equal(withoutB.key.field, "GEMINI_API_KEY_C");
  assert.equal(withoutB.key.value, "gem-c-secret");

  // 1b. --strict + ORACLE_NO_PROMPT=1 fails closed without prompting or falling back to another provider.
  const noPromptStrict = routeWithKey(cfg, { lane: "synthesis", provider: "gemini" }, [], {}, {
    forceProvider: "gemini",
    strict: true,
    now,
    resolve: (c, p, opts) => resolveKey(c, p, {
      ...opts,
      env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent-oracle-home", ORACLE_NO_PROMPT: "1" },
      home: "/nonexistent-oracle-home",
      readCache: () => null,
      spawn: () => { throw new Error("must not invoke op when ORACLE_NO_PROMPT=1"); },
    }),
  });
  assert.equal(noPromptStrict.decision.provider, null);
  assert.equal(noPromptStrict.key, null);
  assert.match(noPromptStrict.decision.reasons.join("; "), /strict probe of gemini: no fallback/);

  // 2. geminiOp uses expiring-first _B and injects it under standard GEMINI_API_KEY env var.
  const gemCalls = [];
  await geminiOp("generate", { prompt: "hi" }, {
    cfg,
    now,
    readLedger: () => [],
    resolve: geminiKey,
    callFn: async (provider, field, value) => {
      gemCalls.push({ provider, field, value });
      return { ok: true, text: "ok" };
    },
  });
  assert.deepEqual(gemCalls, [{ provider: "gemini", field: "GEMINI_API_KEY", value: "gem-b-secret" }]);

  // 3. openaiOp honors expiring-first slot order when OpenAI grants differentiate key slots, injecting under OPENAI_API_KEY.
  const expOpenAiCfg = {
    ...cfg,
    grants: [
      ...cfg.grants.filter((g) => g.provider !== "openai"),
      { id: "o-a", provider: "openai", keyField: "OPENAI_API_KEY", amountUsd: 500, expires: null, stacks: true },
      { id: "o-b", provider: "openai", keyField: "OPENAI_API_KEY_B", amountUsd: 200, expires: "2027-01-15", stacks: false },
    ],
  };
  const oaCalls = [];
  const oaRes = await openaiOp("decisions", { model: "gpt-6-luna" }, {
    cfg: expOpenAiCfg,
    now,
    readClosures: () => ({}),
    readLedger: () => [],
    resolve: (_c, _p, opts) => ({
      field: opts?.field ?? "OPENAI_API_KEY",
      value: opts?.field === "OPENAI_API_KEY_B" ? "oa-b-secret" : "oa-a-secret",
      source: "test",
    }),
    callFn: async (provider, field, value) => {
      oaCalls.push({ provider, field, value });
      if (value === "oa-b-secret") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 10, output: 1 } };
      return { ok: true, answers: {}, usage: { input: 10, output: 1 } };
    },
  });
  assert.equal(oaRes.ok, true);
  assert.deepEqual(oaCalls, [
    { provider: "openai", field: "OPENAI_API_KEY", value: "oa-b-secret" },
    { provider: "openai", field: "OPENAI_API_KEY", value: "oa-a-secret" },
  ]);
});

test("Gemini research lifecycle ops (dr_start/dr_status/dr_cancel) stay pinned to primary GEMINI_API_KEY for pre-upgrade and new interactions", async () => {
  const cfg = loadConfig();
  const now = new Date("2026-12-16T12:00:00Z");

  // Confirm expiring-first ranks _B ahead of primary for one-shot calls.
  assert.deepEqual(keySlotsForProvider(cfg, "gemini", { entries: [], now }), EXPIRING_FIRST_SLOTS);
  assert.deepEqual([...GEMINI_RESEARCH_LIFECYCLE_OPS].sort(), ["dr_cancel", "dr_start", "dr_status"]);

  const resolvedFields = [];
  const trackingResolve = (c, p, opts) => {
    const field = opts?.field ?? c.providers[p].keyField;
    resolvedFields.push(field);
    return geminiKey(c, p, { ...opts, field });
  };

  // 1. One-shot `generate` still uses expiring-first _B, while dr_start/dr_status/dr_cancel stay on primary GEMINI_API_KEY.
  const directCalls = [];
  for (const op of ["generate", "dr_start", "dr_status", "dr_cancel"]) {
    await geminiOp(op, { prompt: "p", id: "v1_test" }, {
      cfg,
      now,
      readLedger: () => [],
      resolve: trackingResolve,
      callFn: async (_provider, field, value, payload) => {
        directCalls.push({ op: payload.op, envField: field, value });
        return { ok: true, status: 200, id: "v1_test", state: "completed" };
      },
    });
  }
  assert.deepEqual(directCalls, [
    { op: "generate", envField: "GEMINI_API_KEY", value: "gem-b-secret" },
    { op: "dr_start", envField: "GEMINI_API_KEY", value: "gem-a-secret" },
    { op: "dr_status", envField: "GEMINI_API_KEY", value: "gem-a-secret" },
    { op: "dr_cancel", envField: "GEMINI_API_KEY", value: "gem-a-secret" },
  ]);
  assert.deepEqual(resolvedFields, ["GEMINI_API_KEY_B", "GEMINI_API_KEY", "GEMINI_API_KEY", "GEMINI_API_KEY"]);

  // 2. Explicit keyField override still takes precedence if a caller passes one.
  const explicitCalls = [];
  await geminiOp("dr_status", { id: "v1_explicit" }, {
    cfg,
    now,
    keyField: "GEMINI_API_KEY_B",
    readLedger: () => [],
    resolve: geminiKey,
    callFn: async (_provider, _field, value, payload) => {
      explicitCalls.push({ op: payload.op, value });
      return { ok: true, status: 200, id: "v1_explicit", state: "running" };
    },
  });
  assert.deepEqual(explicitCalls, [{ op: "dr_status", value: "gem-b-secret" }]);

  // 3. Real persisted pre-upgrade deep-research jobs (no keySlot field) poll and cancel on GEMINI_API_KEY
  // through advanceOnDemandJobsLocked -> real geminiOp, even while _B ranks first for one-shot calls.
  const dir = mkdtempSync(join(tmpdir(), "oracle-dr-affinity-"));
  const jobsDir = join(dir, "jobs");
  const runsDir = join(dir, "runs");
  mkdirSync(jobsDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  try {
    const ledger = [
      { at: "2026-12-16T11:50:00Z", id: "dr-legacy-poll", lane: "deep-research", provider: "gemini", reservation: true, reservationId: "res-legacy-poll", reservationMonth: "2026-12", costUsd: 5 },
      { at: "2026-12-16T10:30:00Z", id: "dr-legacy-cancel", lane: "deep-research", provider: "gemini", reservation: true, reservationId: "res-legacy-cancel", reservationMonth: "2026-12", costUsd: 5 },
    ];
    // Pre-upgrade schema: interactionId persisted on primary account, no keySlot property.
    const pollJob = {
      id: "dr-legacy-poll",
      createdAt: "2026-12-16T11:50:00Z",
      status: "running",
      title: "Pre-upgrade running interaction",
      slug: "pre-upgrade-poll",
      question: "How do distributed consensus leases behave across clock skew?",
      researchPrompt: "How do distributed consensus leases behave across clock skew?",
      agent: "deep-research-pro-preview-12-2025",
      interactionId: "v1_preupgrade_poll",
      startedAt: "2026-12-16T11:50:00Z",
      reservationId: "res-legacy-poll",
      reservationCostUsd: 5,
      reservationMonth: "2026-12",
      briefDir: null,
      error: null,
      remoteStatus: "running",
    };
    const cancelJob = {
      id: "dr-legacy-cancel",
      createdAt: "2026-12-16T10:30:00Z",
      status: "running",
      title: "Pre-upgrade timed-out interaction",
      slug: "pre-upgrade-cancel",
      question: "Compare deterministic lease recovery strategies for async jobs.",
      researchPrompt: "Compare deterministic lease recovery strategies for async jobs.",
      agent: "deep-research-pro-preview-12-2025",
      interactionId: "v1_preupgrade_cancel",
      startedAt: "2026-12-16T10:30:00Z",
      reservationId: "res-legacy-cancel",
      reservationCostUsd: 5,
      reservationMonth: "2026-12",
      briefDir: null,
      error: null,
      remoteStatus: "running",
    };
    writeFileSync(join(jobsDir, `${pollJob.id}.json`), JSON.stringify(pollJob, null, 2));
    writeFileSync(join(jobsDir, `${cancelJob.id}.json`), JSON.stringify(cancelJob, null, 2));

    const lifecycleCalls = [];
    const realGeminiCall = (op, payload) => geminiOp(op, payload, {
      cfg,
      now,
      readLedger: () => ledger,
      resolve: geminiKey,
      callFn: async (_provider, _envField, value, wire) => {
        lifecycleCalls.push({ op: wire.op, id: wire.id, value });
        if (value !== "gem-a-secret") {
          return { ok: false, status: 403, error: "interaction belongs to primary account" };
        }
        if (wire.op === "dr_status" && wire.id === "v1_preupgrade_poll") {
          return {
            ok: true,
            status: 200,
            id: wire.id,
            state: "completed",
            text: "Completed pre-upgrade research synthesis.",
            citations: [],
            hasUsage: true,
            usage: { input: 2000, cachedInput: 0, output: 400, searches: 1 },
          };
        }
        if (wire.op === "dr_cancel" && wire.id === "v1_preupgrade_cancel") {
          return {
            ok: true,
            status: 200,
            id: wire.id,
            state: "cancelled",
            hasUsage: true,
            usage: { input: 500, cachedInput: 0, output: 100 },
          };
        }
        throw new Error(`unexpected lifecycle call ${wire.op} ${wire.id}`);
      },
    });

    const res = await advanceOnDemandJobsLocked({
      cfg,
      settings: nightResearchSettings(cfg),
      jobsDir,
      nowFn: () => now,
      readLedgerFn: () => ledger,
      readClosuresFn: () => ({}),
      appendLedgerFn: (e) => ledger.push({ at: now.toISOString(), ...e }),
      closeProviderFn: () => { throw new Error("must not close gemini"); },
      writeBriefFn: (arg) => writeBrief({ ...arg, runsDir }),
      geminiFn: realGeminiCall,
    });

    assert.equal(res.ok, true);
    assert.equal(res.did, true);
    const byId = Object.fromEntries(res.jobs.map((j) => [j.id, j]));
    assert.equal(byId["dr-legacy-poll"].status, "completed");
    assert.equal(byId["dr-legacy-cancel"].status, "timed_out");
    assert.equal(lifecycleCalls.length, 2);
    assert.ok(lifecycleCalls.every((c) => c.value === "gem-a-secret"), `all lifecycle calls must stay on primary key: ${JSON.stringify(lifecycleCalls)}`);
    assert.deepEqual(
      lifecycleCalls.map((c) => `${c.op}:${c.id}`).sort(),
      ["dr_cancel:v1_preupgrade_cancel", "dr_status:v1_preupgrade_poll"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("historical pre-expiry spend stays attributed to expired trial without depleting Ultra while post-expiry spend and rankKeySlots skip expired trials", () => {
  const cfg = loadConfig();
  const preExpiryNow = new Date("2099-03-13T18:00:00Z");
  const exactExpiryNow = new Date("2099-03-15T00:00:00Z");
  const postExpiryNow = new Date("2099-03-16T12:00:00Z");

  const preExpiryEntry = {
    at: "2099-03-13T12:00:00Z",
    provider: "gemini",
    keySlot: "GEMINI_API_KEY_B",
    costUsd: 100,
  };

  // Before expiry (2027-03-13): $100 on _B burns gemini-trial-b ($300 -> $200), leaving gemini-ultra-b at $100.
  const before = remainingByGrant(cfg.grants, [preExpiryEntry], preExpiryNow);
  assert.equal(before.get("gemini-trial-b"), 200);
  assert.equal(before.get("gemini-ultra-b"), 100);
  assert.deepEqual(rankKeySlots("gemini", SLOTS, { grants: cfg.grants, entries: [preExpiryEntry], now: preExpiryNow }), EXPIRING_FIRST_SLOTS);

  // After expiry (2027-03-15): the historical 2027-03-13 charge MUST stay on gemini-trial-b ($200)
  // and MUST NOT move onto gemini-ultra-b ($100), while rankKeySlots skips the expired trials.
  const afterPreOnly = remainingByGrant(cfg.grants, [preExpiryEntry], postExpiryNow);
  assert.equal(afterPreOnly.get("gemini-trial-b"), 200);
  assert.equal(afterPreOnly.get("gemini-ultra-b"), 100);
  assert.equal(afterPreOnly.get("gemini-ultra"), 100);
  assert.equal(afterPreOnly.get("gemini-trial-c"), 300);
  assert.equal(afterPreOnly.get("gemini-ultra-c"), 100);
  assert.deepEqual(rankKeySlots("gemini", SLOTS, { grants: cfg.grants, entries: [preExpiryEntry], now: exactExpiryNow }), SLOTS);
  assert.deepEqual(rankKeySlots("gemini", SLOTS, { grants: cfg.grants, entries: [preExpiryEntry], now: postExpiryNow }), SLOTS);

  // Adding a post-expiry 2027-03-15 charge on _B stays OFF the expired trial ($200 unchanged)
  // and debits active gemini-ultra-b ($100 -> $60).
  const postExpiryEntry = {
    at: "2099-03-16T10:00:00Z",
    provider: "gemini",
    keySlot: "GEMINI_API_KEY_B",
    costUsd: 40,
  };
  const afterBoth = remainingByGrant(cfg.grants, [preExpiryEntry, postExpiryEntry], postExpiryNow);
  assert.equal(afterBoth.get("gemini-trial-b"), 200);
  assert.equal(afterBoth.get("gemini-ultra-b"), 60);
  assert.equal(afterBoth.get("gemini-ultra"), 100);
  assert.equal(afterBoth.get("gemini-trial-c"), 300);
  assert.equal(afterBoth.get("gemini-ultra-c"), 100);
  assert.deepEqual(rankKeySlots("gemini", SLOTS, { grants: cfg.grants, entries: [preExpiryEntry, postExpiryEntry], now: postExpiryNow }), SLOTS);
});

test("non-renewing trial windows remain stable across calendar months so exhausted slots stay deprioritized", () => {
  const cfg = loadConfig();
  const decCharge = {
    at: "2026-12-16T12:00:00Z",
    provider: "gemini",
    keySlot: "GEMINI_API_KEY_B",
    costUsd: 300,
  };
  const janNow = new Date("2027-01-15T12:00:00Z");

  // Across calendar-month rollover (Dec 2026 -> Jan 2027), the $300 Dec 16 charge
  // keeps gemini-trial-b at $0 remaining while renewing gemini-ultra-b stays at $100
  // and unused gemini-trial-c stays at $300.
  const janRemaining = remainingByGrant(cfg.grants, [decCharge], janNow);
  assert.equal(janRemaining.get("gemini-trial-b"), 0);
  assert.equal(janRemaining.get("gemini-ultra-b"), 100);
  assert.equal(janRemaining.get("gemini-trial-c"), 300);
  assert.equal(grantRemaining(cfg.grants.find((g) => g.id === "gemini-trial-b"), [decCharge], janNow, cfg.grants), 0);

  // rankKeySlots and keySlotsForProvider move on to GEMINI_API_KEY_C instead of
  // reprioritizing the exhausted GEMINI_API_KEY_B trial.
  assert.deepEqual(
    rankKeySlots("gemini", SLOTS, { grants: cfg.grants, entries: [decCharge], now: janNow }),
    ["GEMINI_API_KEY_C", "GEMINI_API_KEY", "GEMINI_API_KEY_B"],
  );
  assert.deepEqual(
    keySlotsForProvider(cfg, "gemini", { entries: [decCharge], now: janNow }),
    ["GEMINI_API_KEY_C", "GEMINI_API_KEY", "GEMINI_API_KEY_B"],
  );

  // Renewing monthly grants still reset across calendar months, while non-renewing
  // grants with explicit issuedAt keep their issuedAt start boundary.
  const decOverflow = { ...decCharge, costUsd: 340 };
  const afterOverflow = remainingByGrant(cfg.grants, [decOverflow], janNow);
  assert.equal(afterOverflow.get("gemini-trial-b"), 0);
  assert.equal(afterOverflow.get("gemini-ultra-b"), 100, "December overflow does not debit January's renewed Ultra period");

  const withIssuedAt = [
    { id: "trial-issued", provider: "gemini", keyField: "GEMINI_API_KEY_B", amountUsd: 300, renewDay: null, issuedAt: "2026-12-15T00:00:00Z", expires: "2099-03-15", stacks: false },
  ];
  const issuedRem = remainingByGrant(
    withIssuedAt,
    [
      { at: "2026-12-10T00:00:00Z", provider: "gemini", keySlot: "GEMINI_API_KEY_B", costUsd: 50 },
      { at: "2026-12-16T12:00:00Z", provider: "gemini", keySlot: "GEMINI_API_KEY_B", costUsd: 120 },
    ],
    janNow,
  );
  assert.equal(issuedRem.get("trial-issued"), 180);
});
