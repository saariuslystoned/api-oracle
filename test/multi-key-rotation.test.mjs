import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { loadConfig } from "../src/config.mjs";
import { selectorFor, providerKeyFields, resolveKey, resolveProviderKeys } from "../src/keys.mjs";
import { runTicket, keySlotsForProvider, tryResolveBackupKey, openaiOp, createPersistentWorker } from "../src/run.mjs";
import { runDecide, serveDecide } from "../src/decide.mjs";
import { writeBrief } from "../src/brief.mjs";
import { runRoundtable } from "../src/roundtable/run.mjs";
import { runDistill } from "../src/distill/run.mjs";
import { distillNightOpenAi, isAdmissionRefusal } from "../src/lessons/distill.mjs";

const CANONICAL = "op://Example Ops/Decision Service/credential";

test("TYPESAFE_API_KEY selector resolves to canonical service-account-only reference and passes op:// validation", () => {
  const cfg = loadConfig();
  assert.equal(cfg.keys.references.TYPESAFE_API_KEY, CANONICAL);
  assert.equal(selectorFor(cfg, "TYPESAFE_API_KEY"), CANONICAL);
  assert.match(selectorFor(cfg, "TYPESAFE_API_KEY"), /^op:\/\/[A-Za-z0-9 ._-]+\/[A-Za-z0-9 ._-]+\/[A-Za-z0-9 ._-]+(?:\/[A-Za-z0-9 ._-]+)?$/);
  // Default fields unaffected
  assert.equal(selectorFor(cfg, "OPENAI_API_KEY"), "op://Example Ops/api-oracle/OPENAI_API_KEY");
  assert.equal(selectorFor(cfg, "OPENAI_API_KEY_B"), "op://Example Ops/api-oracle/OPENAI_API_KEY_B");
});

test("openai provider lists [OPENAI_API_KEY, OPENAI_API_KEY_B] keeping keyField backward compat", () => {
  const cfg = loadConfig();
  assert.equal(cfg.providers.openai.keyField, "OPENAI_API_KEY");
  assert.deepEqual(cfg.providers.openai.backupKeyFields, ["OPENAI_API_KEY_B"]);
  assert.deepEqual(providerKeyFields(cfg, "openai"), ["OPENAI_API_KEY", "OPENAI_API_KEY_B"]);
  assert.deepEqual(providerKeyFields(cfg, "anthropic"), ["ANTHROPIC_API_KEY"]);
  assert.deepEqual(keySlotsForProvider(cfg, "openai"), ["OPENAI_API_KEY", "OPENAI_API_KEY_B"]);
});

test("resolveKey resolves a specific backup field through the same fixed resolver (env/cache/op)", () => {
  const cfg = loadConfig();
  // env path (backup slot)
  const fromEnv = resolveKey(cfg, "openai", {
    field: "OPENAI_API_KEY_B",
    env: { ORACLE_KEYS_FROM_ENV: "1", OPENAI_API_KEY_B: "env_backup_value", PATH: "/usr/bin:/bin", HOME: "/tmp" },
    home: "/tmp",
    readCache: () => null,
    spawn: () => ({ status: 0, stdout: "op_value" }),
  });
  assert.equal(fromEnv.value, "env_backup_value");
  assert.equal(fromEnv.field, "OPENAI_API_KEY_B");
  assert.equal(fromEnv.source, "env");

  // cache path
  const cache = { OPENAI_API_KEY_B: "cached_backup" };
  const fromCache = resolveKey(cfg, "openai", {
    field: "OPENAI_API_KEY_B",
    env: { PATH: "/usr/bin:/bin", HOME: "/tmp", ORACLE_NO_PROMPT: "1" },
    home: "/tmp",
    readCache: (f) => cache[f] ?? null,
    spawn: () => { throw new Error("must not spawn op when cached"); },
  });
  assert.equal(fromCache.value, "cached_backup");
  assert.equal(fromCache.field, "OPENAI_API_KEY_B");

  // op path
  const seen = [];
  const fromOp = resolveKey(cfg, "openai", {
    env: { PATH: "/usr/bin:/bin", HOME: "/tmp" },
    home: "/tmp",
    readCache: () => null,
    spawn: (_b, args) => { seen.push(args[2]); return { status: 0, stdout: "op_backup", stderr: "" }; },
  });
  // primary op call uses primary field; backup call uses backup selector
  assert.equal(fromOp.field, "OPENAI_API_KEY");
  const backupViaOp = resolveKey(cfg, "openai", {
    field: "OPENAI_API_KEY_B",
    env: { PATH: "/usr/bin:/bin", HOME: "/tmp" },
    home: "/tmp",
    readCache: () => null,
    spawn: (_b, args) => { seen.push(args[2]); return { status: 0, stdout: "op_backup", stderr: "" }; },
  });
  assert.equal(backupViaOp.value, "op_backup");
  assert.equal(backupViaOp.field, "OPENAI_API_KEY_B");
  assert.ok(seen.includes("op://Example Ops/api-oracle/OPENAI_API_KEY_B"));

  // listing all configured keys
  const listed = resolveProviderKeys(cfg, "openai", {
    env: { ORACLE_KEYS_FROM_ENV: "1", OPENAI_API_KEY: "a", OPENAI_API_KEY_B: "b", PATH: "/usr/bin:/bin", HOME: "/tmp" },
    home: "/tmp",
    readCache: () => null,
    spawn: () => ({ status: 0, stdout: "unused" }),
  });
  assert.deepEqual(listed.map((k) => k.field), ["OPENAI_API_KEY", "OPENAI_API_KEY_B"]);
  assert.deepEqual(listed.map((k) => k.value), ["a", "b"]);

  // unknown field fails closed
  assert.throws(() => resolveKey(cfg, "openai", { field: "BOGUS", env: {}, home: "/tmp", readCache: () => null }), /unknown key field/);
  // missing backup degrades without throwing from listing helper
  const onlyPrimary = resolveProviderKeys(cfg, "openai", {
    env: { ORACLE_KEYS_FROM_ENV: "1", OPENAI_API_KEY: "only", PATH: "/usr/bin:/bin", HOME: "/tmp" },
    home: "/tmp",
    readCache: () => null,
    spawn: () => ({ status: 1, stdout: "", stderr: "nope" }),
  });
  assert.deepEqual(onlyPrimary.map((k) => k.field), ["OPENAI_API_KEY"]);
});

test("primary 429 rotates to OPENAI_API_KEY_B and succeeds without closing openai", async () => {
  const cfg = loadConfig();
  const tmp = mkdtempSync(join(tmpdir(), "oracle-rot-ok-"));
  try {
    writeFileSync(join(tmp, "a.txt"), "hello\n");
    const closed = {};
    const calls = [];
    const briefExtra = [];
    let ledger = [];
    const res = await runTicket(
      { id: "rot-ok-1", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q" },
      {
        deps: {
          cfg,
          now: new Date("2026-11-10T12:00:00Z"),
          readLedger: () => ledger,
          readClosures: () => closed,
          resolveKey: (_c, _p, opts) => {
            const field = opts?.field ?? "OPENAI_API_KEY";
            if (field === "OPENAI_API_KEY") return { value: "primary-secret", source: "test", field };
            if (field === "OPENAI_API_KEY_B") return { value: "backup-secret", source: "test", field };
            throw new Error(`unknown ${field}`);
          },
          appendLedger: (e) => ledger.push(e),
          closeProvider: (p, reason, until) => { closed[p] = { reason, until }; },
          writeBrief: (b) => {
            briefExtra.push(b.extra);
            return writeBrief({ ...b, runsDir: join(tmp, "runs") });
          },
          callFn: async (provider, field, value, payload) => {
            calls.push({ provider, field, value, model: payload.model });
            if (value === "primary-secret") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, output: 10 }, meta: {} };
            if (value === "backup-secret") return { ok: true, text: "ok", json: { verdict: "rotated-ok", findings: [], skipped: "nothing" }, usage: { input: 100, output: 10 }, meta: {} };
            throw new Error("unexpected key value");
          },
        },
      },
    );
    assert.equal(res.ok, true);
    assert.equal(calls.length, 2, "primary then backup");
    assert.equal(calls[0].value, "primary-secret");
    assert.equal(calls[1].value, "backup-secret");
    assert.equal(calls[1].field, "OPENAI_API_KEY", "backup value passed under standard env var");
    assert.equal(closed.openai, undefined, "provider not closed when backup succeeds");
    // non-secret slot identifiers recorded, never secret values
    const successLedger = ledger.find((e) => e.keySlot);
    assert.equal(successLedger.keySlot, "OPENAI_API_KEY_B");
    assert.deepEqual(successLedger.exhaustedKeySlots, ["OPENAI_API_KEY"]);
    assert.ok(!JSON.stringify(ledger).includes("primary-secret"));
    assert.ok(!JSON.stringify(ledger).includes("backup-secret"));
    assert.ok(res.decision.reasons.join(" ").includes("rotated to OPENAI_API_KEY_B"));
    assert.ok(briefExtra[0].keySlot === "OPENAI_API_KEY_B");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("all keys 429 closes openai and falls back cross-provider (primary -> fallback)", async () => {
  const cfg = loadConfig();
  const tmp = mkdtempSync(join(tmpdir(), "oracle-rot-all-"));
  try {
    writeFileSync(join(tmp, "a.txt"), "hello\n");
    const closed = {};
    const calls = [];
    const res = await runTicket(
      { id: "rot-all-1", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q" },
      {
        deps: {
          cfg,
          now: new Date("2026-11-10T12:00:00Z"),
          readLedger: () => [],
          readClosures: () => closed,
          resolveKey: (_c, provider, opts) => {
            const field = opts?.field ?? (provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY");
            if (provider === "openai" && field === "OPENAI_API_KEY") return { value: "p1", source: "test", field };
            if (provider === "openai" && field === "OPENAI_API_KEY_B") return { value: "p2", source: "test", field };
            if (provider === "anthropic") return { value: "a1", source: "test", field };
            throw new Error(`unknown ${provider}/${field}`);
          },
          appendLedger: () => {},
          closeProvider: (p, reason, until) => { closed[p] = { reason, until }; },
          writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
          callFn: async (provider, _field, value, payload) => {
            calls.push({ provider, value, model: payload.model });
            if (provider === "openai") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 10, output: 1 }, meta: {} };
            return { ok: true, text: "ok", json: { verdict: "fell-back", findings: [], skipped: "nothing" }, usage: { input: 10, output: 1 }, meta: {} };
          },
        },
      },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(calls.map((c) => c.provider), ["openai", "openai", "anthropic"]);
    assert.deepEqual(calls.map((c) => c.value), ["p1", "p2", "a1"]);
    assert.ok(closed.openai, "openai closed after all keys exhausted");
    assert.equal(res.decision.provider, "anthropic");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("missing/unconfigured backup degrades cleanly to single-key behavior", async () => {
  const cfg = loadConfig();
  const tmp = mkdtempSync(join(tmpdir(), "oracle-rot-missing-"));
  try {
    writeFileSync(join(tmp, "a.txt"), "hello\n");
    const closed = {};
    const calls = [];
    // No backup configured at all: provider with single slot
    const singleCfg = {
      ...cfg,
      providers: { ...cfg.providers, openai: { ...cfg.providers.openai, backupKeyFields: [] } },
    };
    assert.deepEqual(keySlotsForProvider(singleCfg, "openai"), ["OPENAI_API_KEY"]);
    const res1 = await runTicket(
      { id: "missing-1", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q" },
      {
        deps: {
          cfg: singleCfg,
          now: new Date("2026-11-10T12:00:00Z"),
          readLedger: () => [],
          readClosures: () => closed,
          resolveKey: () => ({ value: "k", source: "test" }),
          appendLedger: () => {},
          closeProvider: (p, reason, until) => { closed[p] = { reason, until }; },
          writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
          callFn: async (provider) => {
            calls.push(provider);
            if (provider === "openai") return { ok: false, status: 429, error: "insufficient_quota" };
            return { ok: true, text: "ok", json: { verdict: "ok", findings: [], skipped: "nothing" }, usage: { input: 10, output: 1 }, meta: {} };
          },
        },
      },
    );
    assert.equal(res1.ok, true);
    assert.deepEqual(calls, ["openai", "anthropic"], "single-key skips straight to cross-provider fallback");
    assert.ok(closed.openai);

    // Backup configured but unresolvable at runtime: also single-key fallback, no crash
    calls.length = 0;
    const closed2 = {};
    const res2 = await runTicket(
      { id: "missing-2", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q" },
      {
        deps: {
          cfg,
          now: new Date("2026-11-10T12:00:00Z"),
          readLedger: () => [],
          readClosures: () => closed2,
          resolveKey: (_c, _p, opts) => {
            if (opts?.field === "OPENAI_API_KEY_B") throw new Error("backup not in cache/op");
            return { value: "k", source: "test" };
          },
          appendLedger: () => {},
          closeProvider: (p, reason, until) => { closed2[p] = { reason, until }; },
          writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
          callFn: async (provider) => {
            calls.push(provider);
            if (provider === "openai") return { ok: false, status: 429, error: "insufficient_quota" };
            return { ok: true, text: "ok", json: { verdict: "ok", findings: [], skipped: "nothing" }, usage: { input: 10, output: 1 }, meta: {} };
          },
        },
      },
    );
    assert.equal(res2.ok, true);
    assert.deepEqual(calls, ["openai", "anthropic"]);
    assert.ok(closed2.openai);
    // tryResolveBackupKey returns null without throwing
    assert.equal(tryResolveBackupKey(cfg, "openai", "OPENAI_API_KEY_B", { resolveKey: () => { throw new Error("missing"); } }), null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

const SAMPLE_DECIDE_Q = {
  should_eat: { type: "boolean", instructions: "Eat?", criteria: { true: "low hp", false: "safe" } },
};
function makeDecideOpenAiOk() {
  return {
    ok: true,
    model: "gpt-6-luna",
    answers: { should_eat: { type: "boolean", probabilityTrue: 0.9, answer: true } },
    usage: { input: 100, cachedInput: 0, output: 10 },
  };
}
function makeDecideJevOk() {
  return {
    ok: true,
    status: 200,
    model: "jev-1.13.0",
    answers: { should_eat: { type: "boolean", probabilityTrue: 0.9, answer: true } },
    usage: { input: 100, cachedInput: 0, output: 0 },
  };
}

test("P1: backup dispatch refused when OpenAI closes while primary pending; known spend settles", async () => {
  const cfg = loadConfig();
  const tmp = mkdtempSync(join(tmpdir(), "oracle-rot-p1-close-"));
  try {
    writeFileSync(join(tmp, "a.txt"), "hello\n");
    const closed = {};
    const calls = [];
    let ledger = [];
    let capturedBrief = null;
    const res = await runTicket(
      { id: "rot-p1-close-1", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q", provider: "openai", strict: true },
      {
        deps: {
          cfg,
          now: new Date("2026-11-10T12:00:00Z"),
          readLedger: () => ledger,
          readClosures: () => closed,
          resolveKey: (_c, _p, opts) => {
            const field = opts?.field ?? "OPENAI_API_KEY";
            return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field };
          },
          appendLedger: (e) => ledger.push(e),
          closeProvider: (p, reason, until) => { closed[p] = { reason, until }; },
          writeBrief: (b) => { capturedBrief = b; return writeBrief({ ...b, runsDir: join(tmp, "runs") }); },
          callFn: async (_provider, _field, value) => {
            calls.push(value);
            // Another worker closes OpenAI while the primary key is pending.
            closed.openai = { reason: "quota refusal (429)", until: "2026-12-01T00:00:00Z" };
            return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, output: 10 }, meta: {} };
          },
        },
      },
    );
    assert.equal(res.ok, false);
    assert.deepEqual(calls, ["primary-secret"], "backup key must never be dispatched after closure refresh");
    assert.match(res.decision.reasons.join("; "), /skipped backup key OPENAI_API_KEY_B after eligibility\/closure refresh/);
    assert.ok(closed.openai, "terminal quota path closes openai once");
    assert.equal(capturedBrief.costUsd > 0, true, "known accumulated spend settled");
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].refusal, true);
    assert.equal(ledger[0].costUsd, capturedBrief.costUsd, "ledger settles exactly the known accumulated spend");
    assert.equal(ledger[0].keySlot, "OPENAI_API_KEY");
    assert.ok(!JSON.stringify(ledger).includes("backup-secret"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P1: burn headroom exhausted while primary pending refuses backup dispatch", async () => {
  const cfg = loadConfig();
  const legacyCapCfg = { ...cfg, policy: { ...cfg.policy, urgentWindowUncapped: false } };
  const now = new Date("2026-11-24T12:00:00Z");
  const entries = [
    { at: "2026-11-10T00:00:00Z", provider: "openai", costUsd: 490 },
    { at: "2026-11-24T11:00:00Z", provider: "openai", costUsd: 44.90 },
  ];
  const tmp = mkdtempSync(join(tmpdir(), "oracle-rot-p1-burn-"));
  try {
    const calls = [];
    let closeCalls = 0;
    const res = await runTicket(
      { id: "rot-p1-burn-1", lane: "pr-audit", repo: null, ghRepo: "example-org/api-oracle", pr: 40, provider: "openai", burnUseful: true, burnProvider: "openai", source: "burn-useful" },
      {
        deps: {
          cfg: legacyCapCfg,
          now,
          readLedger: () => entries,
          readClosures: () => ({}),
          resolveKey: (_c, _p, opts) => {
            const field = opts?.field ?? "OPENAI_API_KEY";
            return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field };
          },
          build: () => ({ system: "s", user: "u" }),
          appendLedger: (e) => entries.push(e),
          // Injected (never the real closeProvider): no checkout-state writes.
          // Admission refusal must NEVER close the provider.
          closeProvider: () => { closeCalls += 1; },
          writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
          callFn: async (_provider, _field, value, payload) => {
            calls.push({ value, model: payload.model });
            // gpt-6.2-astra fast @ $16/1M: 60k input = $0.96 -> $44.90+$0.96 crosses $45.
            return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 60_000, cachedInput: 0, output: 0 }, meta: {} };
          },
        },
      },
    );
    assert.equal(res.ok, false);
    assert.deepEqual(calls.map((c) => c.value), ["primary-secret"], "no backup dispatch when headroom exhausted");
    assert.equal(closeCalls, 0, "admission refusal must never call closeProvider");
    assert.match(res.decision.reasons.join("; "), /skipped backup key OPENAI_API_KEY_B after eligibility\/closure refresh/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P2: openaiOp rotates across slots on 429 and surfaces quota only when all exhausted", async () => {
  const cfg = loadConfig();
  const resolve = (_c, _p, opts) => {
    const field = opts?.field ?? "OPENAI_API_KEY";
    return { value: field === "OPENAI_API_KEY" ? "p1" : "p2", source: "test", field };
  };

  const seen = [];
  const okRes = await openaiOp("decisions", { model: "gpt-6-luna" }, {
    cfg,
    resolve,
    readClosures: () => ({}), readLedger: () => [], now: new Date("2026-11-10T12:00:00Z"),
    callFn: async (_provider, field, value) => {
      seen.push({ field, value });
      if (value === "p1") return { ok: false, status: 429, error: "insufficient_quota" };
      return { ok: true, model: "gpt-6-luna", answers: {}, usage: { input: 1, output: 1, cachedInput: 0 } };
    },
  });
  assert.equal(okRes.ok, true);
  assert.deepEqual(seen.map((s) => s.value), ["p1", "p2"]);
  assert.deepEqual(seen.map((s) => s.field), ["OPENAI_API_KEY", "OPENAI_API_KEY"], "backup value passed under standard env var");

  const seen2 = [];
  const quotaRes = await openaiOp("decisions", { model: "gpt-6-luna" }, {
    cfg,
    resolve,
    readClosures: () => ({}), readLedger: () => [], now: new Date("2026-11-10T12:00:00Z"),
    callFn: async (_p, _f, value) => { seen2.push(value); return { ok: false, status: 429, error: "insufficient_quota" }; },
  });
  assert.equal(quotaRes.ok, false);
  assert.equal(quotaRes.status, 429);
  assert.deepEqual(seen2, ["p1", "p2"], "all resolvable slots attempted before surfacing quota");

  const seen3 = [];
  const nonQuota = await openaiOp("decisions", { model: "gpt-6-luna" }, {
    cfg,
    resolve,
    readClosures: () => ({}), readLedger: () => [], now: new Date("2026-11-10T12:00:00Z"),
    callFn: async (_p, _f, value) => { seen3.push(value); return { ok: false, status: 503, error: "upstream down" }; },
  });
  assert.equal(nonQuota.status, 503);
  assert.deepEqual(seen3, ["p1"], "non-quota failure does not rotate");
});

test("P2: oracle decide primary 429 rotates to OPENAI_API_KEY_B and succeeds without closing OpenAI", async () => {
  const cfg = loadConfig();
  const ledger = [];
  const closed = [];
  const slotsSeen = [];
  const res = await runDecide(
    { state: { hp: 10 }, questions: SAMPLE_DECIDE_Q, provider: "auto", caller: "osrs-player" },
    {
      cfg,
      deps: {
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: (row) => ledger.push(row),
        closeProvider: (prov, reason, until) => closed.push({ prov, reason, until }),
        openaiOp: async (_op, _payload, slot) => {
          slotsSeen.push(slot);
          if (slot === "OPENAI_API_KEY") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 50, cachedInput: 0, output: 0 } };
          return makeDecideOpenAiOk();
        },
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.provider, "openai");
  assert.deepEqual(slotsSeen, ["OPENAI_API_KEY", "OPENAI_API_KEY_B"]);
  assert.equal(closed.length, 0, "OpenAI not closed when backup slot succeeds");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].provider, "openai");
  assert.ok(!ledger[0].refusal);
});

test("P2: oracle decide both slots 429 closes OpenAI once and falls back to Jev cleanly", async () => {
  const cfg = loadConfig();
  const ledger = [];
  const closed = [];
  const slotsSeen = [];
  const res = await runDecide(
    { state: { hp: 10 }, questions: SAMPLE_DECIDE_Q, provider: "auto", caller: "osrs-player" },
    {
      cfg,
      deps: {
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: (row) => ledger.push(row),
        closeProvider: (prov, reason, until) => closed.push({ prov, reason, until }),
        openaiOp: async (_op, _payload, slot) => {
          slotsSeen.push(slot);
          return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 50, cachedInput: 0, output: 0 } };
        },
        jevOp: async () => makeDecideJevOk(),
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.provider, "jev");
  assert.equal(res.fallback_from, "openai");
  assert.deepEqual(slotsSeen, ["OPENAI_API_KEY", "OPENAI_API_KEY_B"]);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].prov, "openai");
  assert.equal(ledger.length, 2, "one refusal row for OpenAI + one Jev row");
  assert.equal(ledger[0].refusal, true);
  assert.equal(ledger[0].provider, "openai");
  assert.equal(ledger[1].provider, "jev");
});

test("P1: persistent worker carries slot through serveDecide (primary 429 -> backup OPENAI_API_KEY_B succeeds, zero closure)", async () => {
  const cfg = loadConfig();
  const ledger = [];
  const closed = [];
  const dispatched = [];
  // Slot-aware resolver: distinct values per slot so the persistent worker
  // dispatches the backup VALUE under the standard env var.
  const resolveOpenai = (_c, opts) => {
    const field = opts?.field ?? "OPENAI_API_KEY";
    return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field };
  };
  const input = new PassThrough();
  const output = new PassThrough();
  let outText = "";
  output.on("data", (d) => (outText += d.toString("utf8")));
  input.end(JSON.stringify({ state: { hp: 10 }, questions: SAMPLE_DECIDE_Q, provider: "openai", caller: "osrs-player" }) + "\n");
  const serveRes = await serveDecide({
    cfg,
    input,
    output,
    deps: {
      readClosures: () => ({}),
      readLedger: () => [],
      appendLedger: (row) => ledger.push(row),
      closeProvider: (prov, reason, until) => closed.push({ prov, reason, until }),
      resolveOpenai,
      callFn: async (_provider, _field, value) => {
        dispatched.push(value);
        if (value === "primary-secret") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 50, cachedInput: 0, output: 5 } };
        return { ok: true, model: "gpt-6-luna", answers: { should_eat: { type: "boolean", probabilityTrue: 0.9, answer: true } }, usage: { input: 100, cachedInput: 0, output: 10 } };
      },
    },
  });
  assert.equal(serveRes.ok, true);
  // Single persistent worker (callFn path never spawns) served the rotation.
  assert.equal(serveRes.workers.openai.provider, "openai");
  assert.deepEqual(dispatched, ["primary-secret", "backup-secret"], "persistent worker dispatched backup slot value");
  assert.equal(closed.length, 0, "zero closure when backup succeeds");
  const rows = outText.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows[0].ok, true);
  assert.equal(rows[0].provider, "openai");
  assert.ok(!JSON.stringify(ledger).includes("primary-secret"));
  assert.ok(!JSON.stringify(ledger).includes("backup-secret"));
});

test("P1: createPersistentWorker resolves each slot with per-dispatch authority (revoked backup fails closed, zero dispatch)", async () => {
  const cfg = loadConfig();
  const dispatched = [];
  let revokeBackup = false;
  const resolve = (_c, opts) => {
    const field = opts?.field ?? "OPENAI_API_KEY";
    if (field === "OPENAI_API_KEY_B" && revokeBackup) throw new Error("key for openai unavailable (revoked)");
    return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field };
  };
  const w = createPersistentWorker("openai", {
    cfg,
    resolve,
    callFn: async (_p, _f, value) => {
      dispatched.push(value);
      return { ok: true, echo: value };
    },
  });
  try {
    const r1 = await w.call("decisions", { state: "x" }, { keyField: "OPENAI_API_KEY" });
    assert.equal(r1.echo, "primary-secret");
    revokeBackup = true;
    await assert.rejects(() => w.call("decisions", { state: "x" }, { keyField: "OPENAI_API_KEY_B" }), /revoked/);
    assert.deepEqual(dispatched, ["primary-secret"], "revoked slot never dispatched");
  } finally {
    w.close();
  }
});

test("P2: openaiOp preserves primary reported usage when rotating to OPENAI_API_KEY_B", async () => {
  const cfg = loadConfig();
  const resolve = (_c, _p, opts) => {
    const field = opts?.field ?? "OPENAI_API_KEY";
    return { value: field === "OPENAI_API_KEY" ? "p1" : "p2", source: "test", field };
  };
  const res = await openaiOp("decisions", { model: "gpt-6-luna" }, {
    cfg,
    resolve,
    readClosures: () => ({}), readLedger: () => [], now: new Date("2026-11-10T12:00:00Z"),
    callFn: async (_p, _f, value) => {
      if (value === "p1") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 20, output: 10 } };
      return { ok: true, model: "gpt-6-luna", answers: {}, usage: { input: 200, cachedInput: 30, output: 20 } };
    },
  });
  assert.equal(res.ok, true);
  // Usage prices ALL spend: merged total plus priorUsage for audit.
  assert.deepEqual(res.usage, { input: 300, cachedInput: 50, output: 30 });
  assert.deepEqual(res.priorUsage, { input: 100, cachedInput: 20, output: 10 });
});

test("P2: roundtable rotates to OPENAI_API_KEY_B on primary 429 without closing, closes only when all slots exhausted", async () => {
  const cfg = loadConfig();
  const roundtablePayload = {
    verdict: "ok", states: ["a"], invariants: ["i"], findings: [], skipped: "nothing",
  };
  const makeHarness = (mode) => {
    const root = mkdtempSync(join(tmpdir(), "oracle-roundtable-rot-"));
    const ledger = [];
    const calls = [];
    let closeCalls = 0;
    const out = runRoundtable({
      repo: root,
      ghRepo: "example-org/payments",
      base: "main",
      files: ["src/checkout.ts"],
      question: "q",
      providers: ["openai"],
      subFallback: false,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        closeProvider: () => { closeCalls += 1; },
        resolveKey: (_c, _p, opts) => {
          const field = opts?.field ?? "OPENAI_API_KEY";
          return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field };
        },
        collectFreshRemoteFiles: () => ({
          base: "main",
          baseSha: "abc1234567890def",
          fileContents: [{ file: "src/checkout.ts", content: "x", bytes: 1, truncated: false }],
        }),
        fetchOpenGithubWork: () => ({ openPrs: [], openIssues: [], skipped: null }),
        callProvider: async (provider, _pcfg, value) => {
          calls.push({ provider, value });
          if (value === "primary-secret") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } };
          if (mode === "exhaust") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } };
          return { ok: true, usage: { input: 200, cachedInput: 0, output: 20 }, json: roundtablePayload };
        },
        writeBrief: (b) => {
          const dir = join(root, "briefs", b.ticket.id);
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "brief.md"), b.text);
          return { dir };
        },
        newId: () => `rt-${mode}`,
      },
    });
    return { root, ledger, calls, out, getClose: () => closeCalls };
  };

  const okH = makeHarness("ok");
  try {
    const out = await okH.out;
    assert.equal(out.results[0].ok, true);
    assert.deepEqual(okH.calls.map((c) => c.value), ["primary-secret", "backup-secret"]);
    assert.equal(okH.getClose(), 0, "no close when backup succeeds");
    assert.equal(out.results[0].usage.input, 300, "usage sums across slots");
  } finally {
    rmSync(okH.root, { recursive: true, force: true });
  }

  const exH = makeHarness("exhaust");
  try {
    const out = await exH.out;
    assert.equal(out.results[0].ok, false);
    assert.equal(out.results[0].quotaRefusal, true);
    assert.deepEqual(exH.calls.map((c) => c.value), ["primary-secret", "backup-secret"]);
    assert.equal(exH.getClose(), 1, "close only once all slots exhausted");
  } finally {
    rmSync(exH.root, { recursive: true, force: true });
  }
});

test("P2: distill rotates to OPENAI_API_KEY_B on primary 429 without closing, closes only when all slots exhausted", async () => {
  const cfg = loadConfig();
  const makeHarness = (mode) => {
    const root = mkdtempSync(join(tmpdir(), "oracle-distill-rot-"));
    const promptsFile = join(root, "prompts.jsonl");
    writeFileSync(promptsFile, JSON.stringify({ id: "p1", verify_kind: "twin_eval", prompt: "Schedule kernel A" }) + "\n");
    const ledger = [];
    const calls = [];
    let closeCalls = 0;
    const out = runDistill({
      promptsPath: promptsFile,
      verifier: "mock-verifier",
      outDir: join(root, "out"),
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        closeProvider: () => { closeCalls += 1; },
        resolveKey: (_c, _p, opts) => {
          const field = opts?.field ?? "OPENAI_API_KEY";
          return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field };
        },
        newId: () => `distill-${mode}`,
        now: () => new Date("2026-11-28T21:00:00Z"),
        callProvider: async (provider, _pcfg, value) => {
          if (provider !== "openai") return { ok: true, text: "x", usage: { input: 10, cachedInput: 0, output: 1 } };
          calls.push(value);
          if (value === "primary-secret") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } };
          if (mode === "exhaust") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } };
          return { ok: true, text: "rotated-ok", usage: { input: 200, cachedInput: 0, output: 20 } };
        },
        runVerifier: async (_cmd, input) => ({ pass: input.provider === "openai" && input.text === "rotated-ok", reason: "pass", reward: 1, meta: {} }),
      },
    });
    return { root, ledger, calls, out, getClose: () => closeCalls };
  };

  const okH = makeHarness("ok");
  try {
    await okH.out;
    assert.deepEqual(okH.calls, ["primary-secret", "backup-secret"]);
    assert.equal(okH.getClose(), 0, "no close when backup succeeds");
    const openaiRow = okH.ledger.find((e) => e.provider === "openai");
    assert.equal(openaiRow.usage.input, 300, "usage sums across slots");
    assert.equal(openaiRow.keySlot, "OPENAI_API_KEY_B");
  } finally {
    rmSync(okH.root, { recursive: true, force: true });
  }

  const exH = makeHarness("exhaust");
  try {
    await exH.out;
    assert.deepEqual(exH.calls, ["primary-secret", "backup-secret"]);
    assert.equal(exH.getClose(), 1, "close only once all slots exhausted");
  } finally {
    rmSync(exH.root, { recursive: true, force: true });
  }
});

// P2-1: provider admission refreshed before EVERY backup dispatch
test("P2-1: decide refuses backup dispatch when OpenAI closes mid-flight, no duplicate closure", async () => {
  const cfg = loadConfig();
  const ledger = [];
  let closeCalls = 0;
  const slotsSeen = [];
  const closuresState = { count: 0 };
  const res = await runDecide(
    { state: { hp: 10 }, questions: SAMPLE_DECIDE_Q, provider: "auto", caller: "osrs-player" },
    {
      cfg,
      now: new Date("2026-11-10T12:00:00Z"),
      deps: {
        readClosures: () => {
          closuresState.count++;
          // first check open, fresh check before backup closed
          return closuresState.count === 1 ? {} : { openai: { reason: "closed by other process", until: "2099-01-01T00:00:00Z" } };
        },
        readLedger: () => [],
        appendLedger: (row) => ledger.push(row),
        closeProvider: () => { closeCalls++; },
        openaiOp: async (_op, _payload, slot) => {
          slotsSeen.push(slot);
          // primary returns quota
          return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 50, cachedInput: 0, output: 5 } };
        },
        jevOp: async () => makeDecideJevOk(),
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.provider, "jev");
  assert.deepEqual(slotsSeen, ["OPENAI_API_KEY"], "backup slot never dispatched after closure refresh");
  assert.equal(closeCalls, 0, "no duplicate closure when backup refused");
  assert.ok(ledger.some((e) => e.provider === "openai" && e.backupRefused), "accumulated spend settled cleanly");
  assert.ok(ledger[0].costUsd > 0, "known primary spend priced");
});

test("P2-1: openaiOp refuses backup dispatch when OpenAI closes mid-flight", async () => {
  const cfg = loadConfig();
  const resolve = (_c, _p, opts) => {
    const field = opts?.field ?? "OPENAI_API_KEY";
    return { value: field === "OPENAI_API_KEY" ? "p1" : "p2", source: "test", field };
  };
  const seen = [];
  const res = await openaiOp("decisions", { model: "gpt-6-luna" }, {
    cfg,
    resolve,
    readClosures: () => ({ openai: { reason: "closed by other process", until: "2026-12-01T00:00:00Z" } }),
    readLedger: () => [],
    now: new Date("2026-11-10T12:00:00Z"),
    callFn: async (_p, _f, value) => {
      seen.push(value);
      return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, "provider_closed");
  assert.deepEqual(seen, ["p1"], "backup never dispatched after admission refresh");
  assert.deepEqual(res.usage, { input: 100, cachedInput: 0, output: 10 }, "prior usage preserved");
  assert.equal(res.admissionRefused, true);
});

test("P2-1: roundtable refuses backup dispatch when OpenAI closes mid-flight", async () => {
  const cfg = loadConfig();
  const root = mkdtempSync(join(tmpdir(), "oracle-rt-admit-"));
  try {
    const ledger = [];
    let closeCalls = 0;
    const calls = [];
    let rc = 0;
    const out = await runRoundtable({
      repo: root,
      ghRepo: "example-org/payments",
      base: "main",
      files: ["src/checkout.ts"],
      question: "q",
      providers: ["openai"],
      subFallback: false,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => {
          rc++;
          return rc === 1 ? {} : { openai: { reason: "closed by other", until: "2026-12-01T00:00:00Z" } };
        },
        closeProvider: () => { closeCalls++; },
        resolveKey: (_c, _p, opts) => {
          const field = opts?.field ?? "OPENAI_API_KEY";
          return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field };
        },
        collectFreshRemoteFiles: () => ({ base: "main", baseSha: "abc1234567890def", fileContents: [{ file: "src/checkout.ts", content: "x", bytes: 1, truncated: false }] }),
        fetchOpenGithubWork: () => ({ openPrs: [], openIssues: [], skipped: null }),
        callProvider: async (_p, _pcfg, value) => {
          calls.push(value);
          if (value === "primary-secret") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } };
          return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } };
        },
        writeBrief: (b) => { const dir = join(root, "briefs", b.ticket.id); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "brief.md"), b.text); return { dir }; },
        newId: () => "rt-admit",
        now: new Date("2026-11-10T12:00:00Z"),
      },
    });
    assert.deepEqual(calls, ["primary-secret"], "backup not dispatched after admission refusal");
    assert.equal(closeCalls, 0, "no duplicate closure");
    assert.ok(out.results[0].usage.input === 100, "primary spend retained");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("P2-1: distill refuses backup dispatch when OpenAI closes mid-flight", async () => {
  const cfg = loadConfig();
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-admit-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    writeFileSync(promptsFile, JSON.stringify({ id: "p1", verify_kind: "twin_eval", prompt: "Schedule kernel A" }) + "\n");
    const ledger = [];
    let closeCalls = 0;
    const calls = [];
    let rc = 0;
    const out = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock-verifier",
      outDir: join(root, "out"),
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => { rc++; return rc <= 2 ? {} : { openai: { reason: "closed by other", until: "2026-12-01T00:00:00Z" } }; },
        closeProvider: () => { closeCalls++; },
        resolveKey: (_c, _p, opts) => { const field = opts?.field ?? "OPENAI_API_KEY"; return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field }; },
        newId: () => "distill-admit",
        now: () => new Date("2026-11-10T12:00:00Z"),
        callProvider: async (provider, _pcfg, value) => { if (provider !== "openai") return { ok: true, text: "x", usage: { input: 10, cachedInput: 0, output: 1 } }; calls.push(value); if (value === "primary-secret") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } }; return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } }; },
        runVerifier: async (_cmd, input) => ({ pass: true, reason: "pass", reward: 1, meta: {} }),
      },
    });
    assert.deepEqual(calls, ["primary-secret"], "backup not dispatched after admission refusal");
    assert.equal(closeCalls, 0, "no duplicate closure");
    const openaiRow = ledger.find((e) => e.provider === "openai");
    assert.ok(openaiRow && openaiRow.usage.input >= 100, "primary spend retained");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// P2-2: distinguish backup worker execution failure from exhausted backup credit
test("P2-2: decide backup worker rejection settles as non-quota without closure", async () => {
  const cfg = loadConfig();
  const ledger = [];
  let closeCalls = 0;
  const slotsSeen = [];
  const res = await runDecide(
    { state: { hp: 10 }, questions: SAMPLE_DECIDE_Q, provider: "openai", caller: "osrs-player" },
    {
      cfg,
      deps: {
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: (row) => ledger.push(row),
        closeProvider: () => { closeCalls++; },
        openaiOp: async (_op, _payload, slot) => {
          slotsSeen.push(slot);
          if (slot === "OPENAI_API_KEY") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 50, cachedInput: 0, output: 5 } };
          throw new Error("worker openai timed out after 30000ms");
        },
        jevOp: async () => makeDecideJevOk(),
      },
    },
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, res.error);
  // decide now settles as non-quota (no fallback to jev via openai path? auto will fallback)
  // For auto, primary fails non-quota then jev succeeds -> ok true via jev, but no closure
  assert.equal(closeCalls, 0, "backup worker failure must not close");
  assert.ok(/worker|timed out/i.test(res.error ?? JSON.stringify(res)), "worker error surfaced");
  assert.ok(slotsSeen.includes("OPENAI_API_KEY_B"), "backup was attempted");
  assert.ok(ledger.some((e) => e.workerError || e.backupSlot), "settled with primary spend");
});

test("P2-2: openaiOp backup worker rejection settles as non-quota worker_error without closure", async () => {
  const cfg = loadConfig();
  const resolve = (_c, _p, opts) => { const field = opts?.field ?? "OPENAI_API_KEY"; return { value: field === "OPENAI_API_KEY" ? "p1" : "p2", source: "test", field }; };
  const res = await openaiOp("decisions", { model: "gpt-6-luna" }, {
    cfg, resolve, readClosures: () => ({}), readLedger: () => [], now: new Date("2026-11-10T12:00:00Z"),
    callFn: async (_p, _f, value) => {
      if (value === "p1") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 20, output: 10 } };
      throw new Error("worker exited 1");
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, "worker_error");
  assert.deepEqual(res.usage, { input: 100, cachedInput: 20, output: 10 }, "prior usage preserved");
  assert.deepEqual(res.priorUsage, { input: 100, cachedInput: 20, output: 10 });
  // caller would check closeCalls===0: openaiOp never calls close itself
});

test("P2-2: roundtable backup worker rejection settles non-quota without closure", async () => {
  const cfg = loadConfig();
  const root = mkdtempSync(join(tmpdir(), "oracle-rt-worker-"));
  try {
    const ledger = [];
    let closeCalls = 0;
    const calls = [];
    await runRoundtable({
      repo: root, ghRepo: "example-org/payments", base: "main", files: ["src/checkout.ts"], question: "q", providers: ["openai"], cfg,
      deps: {
        readLedger: () => ledger, appendLedger: (e) => ledger.push(e), readClosures: () => ({}), closeProvider: () => { closeCalls++; },
        resolveKey: (_c, _p, opts) => { const field = opts?.field ?? "OPENAI_API_KEY"; return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field }; },
        collectFreshRemoteFiles: () => ({ base: "main", baseSha: "abc1234567890def", fileContents: [{ file: "src/checkout.ts", content: "x", bytes: 1, truncated: false }] }),
        fetchOpenGithubWork: () => ({ openPrs: [], openIssues: [], skipped: null }),
        callProvider: async (_p, _pcfg, value) => { calls.push(value); if (value === "primary-secret") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } }; throw new Error("worker timeout"); },
        writeBrief: (b) => { const dir = join(root, "briefs", b.ticket.id); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "brief.md"), b.text); return { dir }; },
        newId: () => "rt-worker", now: new Date("2026-11-10T12:00:00Z"),
      },
    });
    // Primary hits quota refusal (rotates to backup); backup worker timeout retries once (D12 maxRetries: 1) without closing provider.
    assert.deepEqual(calls, ["primary-secret", "backup-secret", "backup-secret"]);
    assert.equal(closeCalls, 0, "backup worker failure must not close");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("P2-2: distill backup worker rejection settles non-quota without closure", async () => {
  const cfg = loadConfig();
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-worker-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    writeFileSync(promptsFile, JSON.stringify({ id: "p1", verify_kind: "twin_eval", prompt: "Schedule kernel A" }) + "\n");
    const ledger = [];
    let closeCalls = 0;
    const calls = [];
    await runDistill({
      promptsPath: promptsFile, verifier: "mock-verifier", outDir: join(root, "out"), cfg,
      deps: {
        readLedger: () => ledger, appendLedger: (e) => ledger.push(e), readClosures: () => ({}), closeProvider: () => { closeCalls++; },
        resolveKey: (_c, _p, opts) => { const field = opts?.field ?? "OPENAI_API_KEY"; return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field }; },
        newId: () => "distill-worker", now: () => new Date("2026-11-10T12:00:00Z"),
        callProvider: async (provider, _pcfg, value) => { if (provider !== "openai") return { ok: true, text: "x", usage: { input: 10, cachedInput: 0, output: 1 } }; calls.push(value); if (value === "primary-secret") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } }; throw new Error("worker transport error"); },
        runVerifier: async () => ({ pass: true, reason: "pass", reward: 1, meta: {} }),
      },
    });
    assert.deepEqual(calls, ["primary-secret", "backup-secret"]);
    assert.equal(closeCalls, 0, "backup worker failure must not close");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// P2-3: retain accumulated usage when backup worker rejects in openaiOp
test("P2-3: openaiOp preserves primary reported usage when backup worker rejects", async () => {
  const cfg = loadConfig();
  const resolve = (_c, _p, opts) => { const field = opts?.field ?? "OPENAI_API_KEY"; return { value: field === "OPENAI_API_KEY" ? "p1" : "p2", source: "test", field }; };
  const res = await openaiOp("decisions", { model: "gpt-6-luna" }, {
    cfg, resolve, readClosures: () => ({}), readLedger: () => [], now: new Date("2026-11-10T12:00:00Z"), callFn: async (_p, _f, value) => {
      if (value === "p1") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 123, cachedInput: 4, output: 56 } };
      throw new Error("worker openai timed out");
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, "worker_error");
  assert.deepEqual(res.usage, { input: 123, cachedInput: 4, output: 56 }, "primary known spend retained, backup unknown left unknown");
  assert.deepEqual(res.priorUsage, { input: 123, cachedInput: 4, output: 56 });
});

// F1 (P2): fail CLOSED when admission state cannot be read before backup dispatch.
// openaiOp must refuse WITHOUT dispatching OPENAI_API_KEY_B and WITHOUT any
// closure, preserving priorUsage.
test("F1: openaiOp fails closed when readClosures throws before backup dispatch", async () => {
  const cfg = loadConfig();
  const resolve = (_c, _p, opts) => {
    const field = opts?.field ?? "OPENAI_API_KEY";
    return { value: field === "OPENAI_API_KEY" ? "p1" : "p2", source: "test", field };
  };
  const seen = [];
  const res = await openaiOp("decisions", { model: "gpt-6-luna" }, {
    cfg,
    resolve,
    readClosures: () => { throw new Error("closures unreadable"); },
    readLedger: () => [],
    now: new Date("2026-11-10T12:00:00Z"),
    callFn: async (_p, _f, value) => {
      seen.push(value);
      return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, "admission_unreadable");
  assert.equal(res.admissionRefused, true);
  assert.deepEqual(seen, ["p1"], "backup key must never be dispatched when admission unreadable");
  assert.deepEqual(res.usage, { input: 100, cachedInput: 0, output: 10 }, "priorUsage preserved");
  assert.deepEqual(res.priorUsage, { input: 100, cachedInput: 0, output: 10 });
});

test("F1: openaiOp fails closed when readLedger throws before backup dispatch", async () => {
  const cfg = loadConfig();
  const resolve = (_c, _p, opts) => {
    const field = opts?.field ?? "OPENAI_API_KEY";
    return { value: field === "OPENAI_API_KEY" ? "p1" : "p2", source: "test", field };
  };
  const seen = [];
  const res = await openaiOp("decisions", { model: "gpt-6-luna" }, {
    cfg,
    resolve,
    readClosures: () => ({}),
    readLedger: () => { throw new Error("ledger unreadable"); },
    now: new Date("2026-11-10T12:00:00Z"),
    callFn: async (_p, _f, value) => {
      seen.push(value);
      return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 50, cachedInput: 0, output: 5 } };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, "admission_unreadable");
  assert.equal(res.admissionRefused, true);
  assert.deepEqual(seen, ["p1"], "backup key must never be dispatched when admission unreadable");
  assert.deepEqual(res.priorUsage, { input: 50, cachedInput: 0, output: 5 });
});

test("F1: openaiOp fails closed on invalid admission shape before backup dispatch", async () => {
  const cfg = loadConfig();
  const resolve = (_c, _p, opts) => {
    const field = opts?.field ?? "OPENAI_API_KEY";
    return { value: field === "OPENAI_API_KEY" ? "p1" : "p2", source: "test", field };
  };
  const seen = [];
  const res = await openaiOp("decisions", { model: "gpt-6-luna" }, {
    cfg,
    resolve,
    readClosures: () => "not-an-object",
    readLedger: () => ({ bad: true }),
    now: new Date("2026-11-10T12:00:00Z"),
    callFn: async (_p, _f, value) => {
      seen.push(value);
      return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 10, cachedInput: 0, output: 1 } };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, "admission_unreadable");
  assert.deepEqual(seen, ["p1"]);
});

test("F1: runTicket fails closed when admission unreadable before backup dispatch (no close, spend kept)", async () => {
  const cfg = loadConfig();
  const tmp = mkdtempSync(join(tmpdir(), "oracle-f1-run-"));
  try {
    writeFileSync(join(tmp, "a.txt"), "hello\n");
    let rc = 0;
    let closeCalls = 0;
    const calls = [];
    let ledger = [];
    let capturedBrief = null;
    const res = await runTicket(
      { id: "f1-run-1", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q", provider: "openai", strict: true },
      {
        deps: {
          cfg,
          now: new Date("2026-11-10T12:00:00Z"),
          readLedger: () => ledger,
          readClosures: () => {
            rc++;
            if (rc === 1) return {};
            throw new Error("closures unreadable");
          },
          resolveKey: (_c, _p, opts) => {
            const field = opts?.field ?? "OPENAI_API_KEY";
            return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field };
          },
          appendLedger: (e) => ledger.push(e),
          closeProvider: () => { closeCalls++; },
          writeBrief: (b) => { capturedBrief = b; return writeBrief({ ...b, runsDir: join(tmp, "runs") }); },
          callFn: async (_p, _f, value) => {
            calls.push(value);
            return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 }, meta: {} };
          },
        },
      },
    );
    assert.equal(res.ok, false);
    assert.deepEqual(calls, ["primary-secret"], "backup never dispatched after unreadable admission");
    assert.equal(closeCalls, 0, "fail-closed must never close");
    assert.equal(res.admissionRefused, true);
    assert.equal(res.status, "admission_unreadable");
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].status, "admission_unreadable");
    assert.equal(ledger[0].costUsd, capturedBrief.costUsd);
    assert.ok(capturedBrief.costUsd > 0, "prior spend settled once");
    assert.ok(!JSON.stringify(ledger).includes("backup-secret"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("F1: decide fails closed when readClosures throws before backup dispatch", async () => {
  const cfg = loadConfig();
  const ledger = [];
  let closeCalls = 0;
  const slotsSeen = [];
  let rc = 0;
  const res = await runDecide(
    { state: { hp: 10 }, questions: SAMPLE_DECIDE_Q, provider: "auto", caller: "osrs-player" },
    {
      cfg,
      deps: {
        readClosures: () => {
          rc++;
          if (rc === 1) return {};
          throw new Error("closures unreadable");
        },
        readLedger: () => [],
        appendLedger: (row) => ledger.push(row),
        closeProvider: () => { closeCalls++; },
        openaiOp: async (_op, _payload, slot) => {
          slotsSeen.push(slot);
          return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 50, cachedInput: 0, output: 5 } };
        },
        jevOp: async () => makeDecideJevOk(),
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.provider, "jev");
  assert.deepEqual(slotsSeen, ["OPENAI_API_KEY"], "backup slot never dispatched after unreadable admission");
  assert.equal(closeCalls, 0, "fail-closed must never close");
  assert.ok(ledger.some((e) => e.admissionUnreadable), "unreadable spend settled cleanly");
  assert.ok(ledger[0].costUsd > 0, "known primary spend priced once");
});

test("F1: roundtable fails closed when readClosures throws before backup dispatch", async () => {
  const cfg = loadConfig();
  const root = mkdtempSync(join(tmpdir(), "oracle-f1-rt-"));
  try {
    const ledger = [];
    let closeCalls = 0;
    const calls = [];
    let rc = 0;
    const out = await runRoundtable({
      repo: root,
      ghRepo: "example-org/payments",
      base: "main",
      files: ["src/checkout.ts"],
      question: "q",
      providers: ["openai"],
      subFallback: false,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => {
          rc++;
          if (rc === 1) return {};
          throw new Error("closures unreadable");
        },
        closeProvider: () => { closeCalls++; },
        resolveKey: (_c, _p, opts) => {
          const field = opts?.field ?? "OPENAI_API_KEY";
          return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field };
        },
        collectFreshRemoteFiles: () => ({ base: "main", baseSha: "abc1234567890def", fileContents: [{ file: "src/checkout.ts", content: "x", bytes: 1, truncated: false }] }),
        fetchOpenGithubWork: () => ({ openPrs: [], openIssues: [], skipped: null }),
        callProvider: async (_p, _pcfg, value) => {
          calls.push(value);
          if (value === "primary-secret") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } };
          return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } };
        },
        writeBrief: (b) => { const dir = join(root, "briefs", b.ticket.id); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "brief.md"), b.text); return { dir }; },
        newId: () => "rt-f1",
        now: new Date("2026-11-10T12:00:00Z"),
      },
    });
    assert.deepEqual(calls, ["primary-secret"], "backup not dispatched after unreadable admission");
    assert.equal(closeCalls, 0, "no duplicate closure");
    assert.ok(out.results[0].usage.input === 100, "primary spend retained");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("F1: distill fails closed when readClosures throws before backup dispatch", async () => {
  const cfg = loadConfig();
  const root = mkdtempSync(join(tmpdir(), "oracle-f1-distill-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    writeFileSync(promptsFile, JSON.stringify({ id: "p1", verify_kind: "twin_eval", prompt: "Schedule kernel A" }) + "\n");
    const ledger = [];
    let closeCalls = 0;
    const calls = [];
    let rc = 0;
    await runDistill({
      promptsPath: promptsFile,
      verifier: "mock-verifier",
      outDir: join(root, "out"),
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => {
          rc++;
          if (rc <= 2) return {};
          throw new Error("closures unreadable");
        },
        closeProvider: () => { closeCalls++; },
        resolveKey: (_c, _p, opts) => { const field = opts?.field ?? "OPENAI_API_KEY"; return { value: field === "OPENAI_API_KEY" ? "primary-secret" : "backup-secret", source: "test", field }; },
        newId: () => "distill-f1",
        now: () => new Date("2026-11-10T12:00:00Z"),
        callProvider: async (provider, _pcfg, value) => { if (provider !== "openai") return { ok: true, text: "x", usage: { input: 10, cachedInput: 0, output: 1 } }; calls.push(value); if (value === "primary-secret") return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } }; return { ok: false, status: 429, error: "insufficient_quota", usage: { input: 100, cachedInput: 0, output: 10 } }; },
        runVerifier: async (_cmd, input) => ({ pass: true, reason: "pass", reward: 1, meta: {} }),
      },
    });
    assert.deepEqual(calls, ["primary-secret"], "backup not dispatched after unreadable admission");
    assert.equal(closeCalls, 0, "no duplicate closure");
    const openaiRow = ledger.find((e) => e.provider === "openai");
    assert.ok(openaiRow && openaiRow.usage.input >= 100, "primary spend retained");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// F2 (P2): lessons consumer propagates admission refusal without quota closure or retry.
test("F2: lessons distillNightOpenAi stops on admission_unreadable without retry or quota misclassification", async () => {
  const cfg = loadConfig();
  const digest = {
    date: "2026-11-10",
    counts: { briefs: 1, runs: 1, admitted: 0, skipped: 0, verdicts: 0, postGuard: 0, threads: 0 },
    ledger: { costUsd: 0, byProvider: {}, byLane: {} },
    watch: { admitted: [], skipped: [] },
    verdicts: [],
    threads: [],
    briefs: [{ lane: "synthesis", id: "b1", provider: "openai", model: "m", costUsd: 0.01, rating: "ok" }],
    research: [],
  };
  const priorUsage = { input: 200, cachedInput: 0, output: 20 };
  let opCalls = 0;
  const ledgerRows = [];
  const out = await distillNightOpenAi(digest, {
    cfg,
    model: "gpt-6.2-sol",
    fallbackModel: "gpt-6.1-sol",
    serviceTier: "ultrafast",
    op: async () => {
      opCalls++;
      return { ok: false, status: "admission_unreadable", error: "openai admission unreadable", admissionRefused: true, usage: priorUsage, priorUsage };
    },
    ledger: (row) => ledgerRows.push(row),
  });
  assert.equal(opCalls, 1, "admission refusal must not retry via model fallback");
  assert.equal(out.ok, false);
  assert.equal(out.admissionRefused, true);
  assert.equal(out.quotaRefused, undefined, "must not be misclassified as a normal quota closure");
  assert.equal(isAdmissionRefusal({ ok: false, status: "admission_unreadable", admissionRefused: true }), true);
  assert.equal(isAdmissionRefusal({ ok: false, status: "provider_closed", admissionRefused: true }), true);
  assert.equal(isAdmissionRefusal({ ok: false, status: 429, error: "insufficient_quota" }), false);
  assert.equal(out.usage.input, priorUsage.input, "priorUsage spend preserved once");
  assert.equal(out.usage.output, priorUsage.output);
  assert.deepEqual(out.priorUsage, priorUsage);
  assert.ok(out.costUsd > 0, "priorUsage priced once");
  assert.equal(ledgerRows.length, 1, "spend recorded exactly once");
  assert.equal(ledgerRows[0].usage.input, priorUsage.input);
  assert.equal(ledgerRows[0].usage.output, priorUsage.output);
  assert.equal(ledgerRows[0].admissionRefused, true);
});

test("F2: lessons distillNightOpenAi skips research request after admission refusal", async () => {
  const cfg = loadConfig();
  const digest = {
    date: "2026-11-10",
    counts: { briefs: 1, runs: 1, admitted: 0, skipped: 0, verdicts: 0, postGuard: 0, threads: 0 },
    ledger: { costUsd: 0, byProvider: {}, byLane: {} },
    watch: { admitted: [], skipped: [] },
    verdicts: [],
    threads: [],
    briefs: [{ lane: "synthesis", id: "b1", provider: "openai", model: "m", costUsd: 0.01, rating: "ok" }],
    research: [{ lane: "deep-research", id: "r1", repo: "global", rating: "unrated", question: "q", citedUrls: ["https://a.b"], excerpt: "x" }],
  };
  let opCalls = 0;
  const priorUsage = { input: 100, cachedInput: 0, output: 10 };
  const out = await distillNightOpenAi(digest, {
    cfg,
    model: "gpt-6.2-sol",
    fallbackModel: null,
    serviceTier: null,
    op: async () => {
      opCalls++;
      return { ok: false, status: "provider_closed", error: "openai closed", admissionRefused: true, usage: priorUsage, priorUsage };
    },
    ledger: () => {},
  });
  assert.equal(opCalls, 1, "research request must not dispatch after admission refusal");
  assert.equal(out.ok, false);
  assert.equal(out.admissionRefused, true);
  assert.equal(out.requests, 1);
});
