import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, loadConfig } from "../src/config.mjs";
import {
  GRANT_PILOT_HARD_CAP_USD, buildGrantPilotPlan, liveRefusal, parsePilotOptions, runGrantPilot,
} from "../src/grant-pilot.mjs";
import { callWorkerChild } from "../src/roundtable/core.mjs";
import { tryResolveBackupKey } from "../src/run.mjs";
import { providerOpen } from "../src/router.mjs";

const DEC14 = new Date("2026-12-14T15:00:00Z");
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "oracle-pilot-")));

function fakeDeps({ respond = () => ({ ok: true, usage: { input: 300, cachedInput: 0, output: 4000 }, json: { ok: "pilot", sequence: "1 2 3" } }), open = () => ({ open: true }), keys = { OPENAI_API_KEY: "kA", OPENAI_API_KEY_B: "kB" } } = {}) {
  const calls = [], ledger = [], resolved = [], closed = [];
  return {
    calls, ledger, resolved, closed,
    deps: {
      resolveKey: (field) => {
        resolved.push(field);
        const val = typeof keys === "function" ? keys(field, resolved.length) : keys[field];
        return val ? { value: val, source: "test" } : null;
      },
      providerOpen: () => (closed.length ? { open: false, reason: `closed: ${closed.at(-1).reason}` } : open()),
      call: async (field, value, payload) => { calls.push({ field, value, payload }); return respond(calls.length, field); },
      appendLedger: (e) => ledger.push(e),
      closeProvider: (provider, reason, until) => closed.push({ provider, reason, until }),
      nextRenewal: () => "2027-01-01T00:00:00.000Z",
    },
  };
}

test("pilot options enforce the $5..$25 hard cap, bounded calls and known tranches", () => {
  assert.deepEqual(parsePilotOptions({}), { maxUsd: 5, callsPerSlot: 3, grants: ["openai-a", "openai-b"] });
  assert.equal(GRANT_PILOT_HARD_CAP_USD, 25);
  for (const maxUsd of [4.99, 25.01, 100, "abc", 0, -1]) assert.throws(() => parsePilotOptions({ maxUsd }), /between 5 and 25/);
  for (const callsPerSlot of [0, 11, 1.5, "x"]) assert.throws(() => parsePilotOptions({ callsPerSlot }), /calls-per-slot/);
  for (const grants of ["openai-c", "openai-a,openai-a", ""]) assert.throws(() => parsePilotOptions({ grants }), /--grants/);
  assert.deepEqual(parsePilotOptions({ grants: "openai-b" }).grants, ["openai-b"]);
});

test("plan is pure and bounded: standard tier, worst case under cap, stable planHash bound to every spend field", () => {
  const cfg = loadConfig();
  const plan = buildGrantPilotPlan(cfg);
  assert.equal(plan.model, "gpt-6.3-astra");
  assert.equal(plan.serviceTier, "standard");
  assert.deepEqual(plan.slots.map((s) => [s.grantId, s.keySlot, s.statedBalanceUsd, s.calls]), [
    ["openai-a", "OPENAI_API_KEY", 300, 3], ["openai-b", "OPENAI_API_KEY_B", 500, 3],
  ]);
  assert.ok(plan.worstCaseUsd > 0 && plan.worstCaseUsd <= plan.maxUsd);
  assert.equal(plan.worstCaseUsd, +(plan.perCallWorstUsd * 6).toFixed(6));
  assert.match(plan.planHash, /^[0-9a-f]{16}$/);
  assert.equal(buildGrantPilotPlan(cfg).planHash, plan.planHash, "deterministic");
  assert.notEqual(buildGrantPilotPlan(cfg, { maxUsd: 10 }).planHash, plan.planHash);
  assert.notEqual(buildGrantPilotPlan(cfg, { callsPerSlot: 2 }).planHash, plan.planHash);
  assert.match(plan.commands.live, new RegExp(`--live --approve ${plan.planHash}`));
  assert.match(plan.gate, /WAITING_FOR_HUMAN/);
  assert.match(plan.slots[1].balanceBasis, /synthetic example/);
  assert.match(plan.slots[0].balanceBasis, /synthetic example/);
  assert.equal(+plan.slots.reduce((a, x) => a + x.statedBalanceUsd, 0).toFixed(2), 800);
  assert.match(plan.accounts, /separate/);
  assert.ok(plan.checklist.length >= 6);
  assert.throws(() => buildGrantPilotPlan(cfg, { callsPerSlot: 10 }), /exceeds cap \$5/);
  assert.ok(buildGrantPilotPlan(cfg, { callsPerSlot: 10, maxUsd: 25 }).worstCaseUsd <= 25);
});

test("live refusals: missing/mismatched approval, before window, after window — all before any key or call", async () => {
  const cfg = loadConfig();
  const plan = buildGrantPilotPlan(cfg);
  assert.match(liveRefusal(plan, { now: DEC14 }), /requires --approve/);
  assert.match(liveRefusal(plan, { approve: "deadbeefdeadbeef", now: DEC14 }), /does not match planHash/);
  assert.match(liveRefusal(plan, { approve: plan.planHash, now: new Date("2025-12-31T23:59:00Z") }), /not before/);
  assert.match(liveRefusal(plan, { approve: plan.planHash, now: new Date("2099-02-01T00:00:00Z") }), /window closed/);
  assert.equal(liveRefusal(plan, { approve: plan.planHash, now: DEC14 }), null);
  const f = fakeDeps();
  const r = await runGrantPilot(plan, { cfg, approve: "wrong", now: () => DEC14, deps: f.deps });
  assert.equal(r.ok, false);
  assert.equal(r.spentUsd, 0);
  assert.deepEqual([f.resolved, f.calls, f.ledger], [[], [], []]);
});

test("approved live run probes each key slot, ledgers every call, and writes result.json", async () => {
  const cfg = loadConfig();
  const plan = buildGrantPilotPlan(cfg);
  const runsDir = temp();
  try {
    const f = fakeDeps();
    const r = await runGrantPilot(plan, { cfg, approve: plan.planHash, now: () => DEC14, deps: f.deps, runsDir, runId: "pilot-test" });
    assert.equal(r.ok, true);
    assert.equal(f.resolved.length, 6, "resolves the active key freshly before every paid request");
    assert.deepEqual(f.calls.map((c) => [c.field, c.value]), [
      ["OPENAI_API_KEY", "kA"], ["OPENAI_API_KEY", "kA"], ["OPENAI_API_KEY", "kA"],
      ["OPENAI_API_KEY_B", "kB"], ["OPENAI_API_KEY_B", "kB"], ["OPENAI_API_KEY_B", "kB"],
    ]);
    assert.ok(f.calls.every((c) => c.payload.model === "gpt-6.3-astra" && c.payload.maxTokens === plan.maxTokens && !c.payload.serviceTier));
    assert.equal(f.ledger.length, 6);
    assert.ok(f.ledger.every((e) => e.lane === "grant-pilot" && e.provider === "openai" && e.planHash === plan.planHash));
    // 300 in * $8/M + 4000 out * $40/M = $0.1624 per call
    assert.equal(f.ledger[0].costUsd, 0.1624);
    assert.equal(r.spentUsd, +(0.1624 * 6).toFixed(6));
    assert.ok(r.spentUsd <= plan.maxUsd);
    const saved = JSON.parse(readFileSync(join(runsDir, "grant-pilot", "pilot-test", "result.json"), "utf8"));
    assert.equal(saved.plan.planHash, plan.planHash);
    assert.equal(saved.result.spentUsd, r.spentUsd);
  } finally { rmSync(runsDir, { recursive: true, force: true }); }
});

test("cap reserve, closed provider, missing key and uncertain failures stop or skip safely", async () => {
  const cfg = loadConfig();
  const plan = buildGrantPilotPlan(cfg, { callsPerSlot: 10, maxUsd: 25 });
  // Uncertain transport failures book worst case and stop the slot.
  const timeout = fakeDeps({ respond: () => ({ ok: false, status: 0, error: "timed out" }) });
  const t = await runGrantPilot(plan, { cfg, approve: plan.planHash, now: () => DEC14, deps: timeout.deps });
  assert.equal(t.ok, false);
  assert.equal(timeout.calls.length, 2, "one failed call per slot, then the slot stops");
  assert.ok(timeout.ledger.every((e) => e.costBasis === "worst-case-uncertain" && e.costUsd === plan.perCallWorstUsd));
  // Definite 401 is not billed.
  const auth = fakeDeps({ respond: () => ({ ok: false, status: 401, error: "bad key" }) });
  await runGrantPilot(plan, { cfg, approve: plan.planHash, now: () => DEC14, deps: auth.deps });
  assert.ok(auth.ledger.every((e) => e.costUsd === 0 && !e.costBasis));
  // Missing backup key: slot skipped, never rotated onto the primary key.
  const missing = fakeDeps({ keys: { OPENAI_API_KEY: "kA" } });
  const m = await runGrantPilot(buildGrantPilotPlan(cfg), { cfg, approve: buildGrantPilotPlan(cfg).planHash, now: () => DEC14, deps: missing.deps });
  assert.equal(m.slots[1].skipped, "key_unavailable");
  assert.ok(missing.calls.every((c) => c.field === "OPENAI_API_KEY"));
  // Closed provider halts everything.
  const closed = fakeDeps({ open: () => ({ open: false, reason: "quota" }) });
  const c = await runGrantPilot(plan, { cfg, approve: plan.planHash, now: () => DEC14, deps: closed.deps });
  assert.equal(closed.calls.length, 0);
  assert.equal(c.stop, "provider_closed:quota");
  // Reported usage above the per-call worst case halts the whole pilot after one call.
  const pricey = fakeDeps({ respond: () => ({ ok: true, usage: { input: 0, cachedInput: 0, output: 200_000 } }) });
  const p = await runGrantPilot(plan, { cfg, approve: plan.planHash, now: () => DEC14, deps: pricey.deps });
  assert.equal(p.stop, "usage_exceeded_worst_case");
  assert.equal(pricey.calls.length, 1);
  assert.equal(p.slots[1].skipped, "usage_exceeded_worst_case");
  assert.ok(p.spentUsd <= plan.maxUsd);
});

test("shipped CLI dry-run prints the approval card and never resolves keys or creates state", () => {
  const root = temp();
  try {
    const state = join(root, "state"), runs = join(root, "runs");
    mkdirSync(state); mkdirSync(runs);
    const env = { HOME: root, PATH: process.env.PATH, ORACLE_STATE_DIR: state, ORACLE_RUNS_DIR: runs, ORACLE_NO_PROMPT: "1" };
    const run = (...args) => spawnSync(process.execPath, [join(ROOT, "bin/oracle"), "grant", "pilot", ...args], { encoding: "utf8", env });
    const text = run();
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /WAITING_FOR_HUMAN/);
    assert.match(text.stdout, /approve with: bin\/oracle grant pilot --max-usd 5 --live --approve [0-9a-f]{16} --json/);
    const j = JSON.parse(run("--json").stdout);
    assert.equal(j.dryRun, true);
    assert.equal(j.hardCapUsd, 25);
    assert.notEqual(run("--max-usd", "26").status, 0);
    assert.deepEqual(readdirSync(state), []);
    assert.deepEqual(readdirSync(runs), []);
    assert.ok(!existsSync(join(root, ".config")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("per-call key re-resolution stops a slot immediately after local credential withdrawal", async () => {
  const cfg = loadConfig();
  const plan = buildGrantPilotPlan(cfg);
  let primaryAvailable = true;
  const f = fakeDeps({
    keys: (field) => {
      if (field === "OPENAI_API_KEY") return primaryAvailable ? "kA-fresh" : null;
      return "kB-fresh";
    },
    respond: (n, field) => {
      if (field === "OPENAI_API_KEY" && n === 1) primaryAvailable = false;
      return { ok: true, usage: { input: 300, cachedInput: 0, output: 4000 }, json: { ok: "pilot", sequence: "1 2 3" } };
    },
  });
  const r = await runGrantPilot(plan, { cfg, approve: plan.planHash, now: () => DEC14, deps: f.deps });
  assert.equal(r.ok, false);
  assert.equal(r.slots[0].calls.length, 1, "zero subsequent calls on withdrawn slot after call 1");
  assert.equal(r.slots[0].skipped, "key_unavailable");
  assert.equal(r.slots[0].ok, false);
  assert.equal(r.slots[1].calls.length, 3, "healthy slot still completes all 3 calls with fresh resolutions");
  assert.equal(r.slots[1].ok, true);
  assert.deepEqual(f.resolved, [
    "OPENAI_API_KEY", "OPENAI_API_KEY",
    "OPENAI_API_KEY_B", "OPENAI_API_KEY_B", "OPENAI_API_KEY_B",
  ]);
  assert.equal(f.closed.length, 0);
});

test("approved grant window is revalidated before every dispatch and stops remaining calls on expiry", async () => {
  const cfg = loadConfig();
  const plan = buildGrantPilotPlan(cfg);
  let currentNow = new Date("2099-01-31T23:59:57Z"); // 2s before 2099-01-31T23:59:59Z
  const f = fakeDeps({
    respond: () => {
      currentNow = new Date("2099-02-01T00:00:01Z"); // crossed expiry during call 1
      return { ok: true, usage: { input: 300, cachedInput: 0, output: 4000 }, json: { ok: "pilot", sequence: "1 2 3" } };
    },
  });
  const r = await runGrantPilot(plan, { cfg, approve: plan.planHash, now: () => currentNow, deps: f.deps });
  assert.equal(r.ok, false);
  assert.equal(r.stop, "grant_window_closed");
  assert.equal(f.calls.length, 1, "zero calls after grant window closes");
  assert.equal(f.resolved.length, 1, "zero key resolutions after grant window closes");
  assert.equal(r.slots[0].calls.length, 1);
  assert.equal(r.slots[0].skipped, "grant_window_closed");
  assert.equal(r.slots[0].ok, false);
  assert.equal(r.slots[1].calls.length, 0);
  assert.equal(r.slots[1].skipped, "grant_window_closed");

  // Even if key resolution itself crosses the expiry boundary, the worker is never dispatched.
  let resolveNow = new Date("2099-01-31T23:59:58Z");
  const f2 = fakeDeps({
    keys: (field) => {
      resolveNow = new Date("2099-02-01T00:00:00Z"); // crossed expiry during resolveKey
      return field === "OPENAI_API_KEY" ? "kA" : "kB";
    },
  });
  const r2 = await runGrantPilot(plan, { cfg, approve: plan.planHash, now: () => resolveNow, deps: f2.deps });
  assert.equal(r2.ok, false);
  assert.equal(r2.stop, "grant_window_closed");
  assert.equal(f2.calls.length, 0);
});

test("terminal quota refusals publish shared closure only once every resolvable configured slot is exhausted", async () => {
  const cfg = loadConfig();
  const fullPlan = buildGrantPilotPlan(cfg);

  // Both configured slots return HTTP 402 -> shared closure published.
  const both402 = fakeDeps({ respond: () => ({ ok: false, status: 402, error: "payment required" }) });
  const rBoth = await runGrantPilot(fullPlan, { cfg, approve: fullPlan.planHash, now: () => DEC14, deps: both402.deps });
  assert.equal(rBoth.ok, false);
  assert.equal(rBoth.providerClosed, true);
  assert.equal(rBoth.stop, "provider_closed:quota");
  assert.deepEqual(rBoth.quotaExhaustedSlots, ["OPENAI_API_KEY", "OPENAI_API_KEY_B"]);
  assert.equal(both402.closed.length, 1);
  assert.deepEqual(both402.closed[0], { provider: "openai", reason: "quota refusal (402)", until: "2027-01-01T00:00:00.000Z" });
  assert.ok(both402.ledger.every((e) => e.quotaRefusal === true && e.costUsd === 0));

  // Primary returns 429 insufficient_quota, backup slot is unavailable -> every resolvable slot exhausted -> closure published.
  const primaryQuotaBackupMissing = fakeDeps({
    keys: { OPENAI_API_KEY: "kA" },
    respond: () => ({ ok: false, status: 429, error: "insufficient_quota" }),
  });
  const rUnavail = await runGrantPilot(fullPlan, { cfg, approve: fullPlan.planHash, now: () => DEC14, deps: primaryQuotaBackupMissing.deps });
  assert.equal(rUnavail.providerClosed, true);
  assert.equal(primaryQuotaBackupMissing.closed.length, 1);
  assert.equal(primaryQuotaBackupMissing.closed[0].reason, "quota refusal (429)");

  // Primary returns HTTP 402, backup succeeds -> healthy backup exists -> NO closure.
  const backupHealthy = fakeDeps({
    respond: (_n, field) => (field === "OPENAI_API_KEY"
      ? { ok: false, status: 402, error: "payment required" }
      : { ok: true, usage: { input: 300, cachedInput: 0, output: 4000 }, json: { ok: "pilot", sequence: "1 2 3" } }),
  });
  const rHealthy = await runGrantPilot(fullPlan, { cfg, approve: fullPlan.planHash, now: () => DEC14, deps: backupHealthy.deps });
  assert.equal(rHealthy.providerClosed, undefined);
  assert.equal(backupHealthy.closed.length, 0);

  // Primary returns HTTP 402, backup returns non-quota 500 -> NO closure.
  const backup500 = fakeDeps({
    respond: (_n, field) => (field === "OPENAI_API_KEY"
      ? { ok: false, status: 402, error: "payment required" }
      : { ok: false, status: 500, error: "upstream error" }),
  });
  const r500 = await runGrantPilot(fullPlan, { cfg, approve: fullPlan.planHash, now: () => DEC14, deps: backup500.deps });
  assert.equal(r500.providerClosed, undefined);
  assert.equal(backup500.closed.length, 0);

  // Primary succeeds on call 1 then key withdrawn locally on call 2; backup returns 402 -> NO closure (primary was healthy).
  let primaryPresent = true;
  const withdrawnNotExhausted = fakeDeps({
    keys: (field) => (field === "OPENAI_API_KEY" ? (primaryPresent ? "kA" : null) : "kB"),
    respond: (_n, field) => {
      if (field === "OPENAI_API_KEY") {
        primaryPresent = false;
        return { ok: true, usage: { input: 300, cachedInput: 0, output: 4000 }, json: { ok: "pilot", sequence: "1 2 3" } };
      }
      return { ok: false, status: 402, error: "payment required" };
    },
  });
  const rWithdrawn = await runGrantPilot(fullPlan, { cfg, approve: fullPlan.planHash, now: () => DEC14, deps: withdrawnNotExhausted.deps });
  assert.equal(rWithdrawn.providerClosed, undefined);
  assert.equal(withdrawnNotExhausted.closed.length, 0);

  // Selected subset (--grants openai-a) returns 402 while OPENAI_API_KEY_B is configured -> MUST NOT close untried slot.
  const subsetPlan = buildGrantPilotPlan(cfg, { grants: "openai-a" });
  const subset402 = fakeDeps({ respond: () => ({ ok: false, status: 402, error: "payment required" }) });
  const rSubset = await runGrantPilot(subsetPlan, { cfg, approve: subsetPlan.planHash, now: () => DEC14, deps: subset402.deps });
  assert.equal(rSubset.providerClosed, undefined);
  assert.equal(subset402.closed.length, 0);

  // Single-slot config with no backup configured -> subset covers all configured slots -> closure published.
  const singleCfg = { ...cfg, providers: { ...cfg.providers, openai: { ...cfg.providers.openai, backupKeyFields: [] } } };
  const singlePlan = buildGrantPilotPlan(singleCfg, { grants: "openai-a" });
  const single402 = fakeDeps({ respond: () => ({ ok: false, status: 402, error: "payment required" }) });
  const rSingle = await runGrantPilot(singlePlan, { cfg: singleCfg, approve: singlePlan.planHash, now: () => DEC14, deps: single402.deps });
  assert.equal(rSingle.providerClosed, true);
  assert.equal(single402.closed.length, 1);
});

test("real authority-chain integration: real worker child + real resolver stop cleanly on credential withdrawal, expiry, and shared quota closure", async () => {
  const root = temp();
  const PRIMARY = "sk-FAKE-PILOT-PRIMARY-1111";
  const BACKUP = "sk-FAKE-PILOT-BACKUP-2222";
  let mode = "withdraw";
  const hits = [];
  let tokenFile = null;
  let currentNow = DEC14;

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const auth = req.headers.authorization ?? "";
      const slot = auth === `Bearer ${PRIMARY}` ? "primary" : auth === `Bearer ${BACKUP}` ? "backup" : "unknown";
      hits.push({ mode, path: req.url, slot });
      if (mode === "quota") {
        res.writeHead(402, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "payment required", type: "insufficient_quota" } }));
        return;
      }
      if (mode === "withdraw" && hits.filter((h) => h.mode === "withdraw").length === 1 && tokenFile && existsSync(tokenFile)) {
        unlinkSync(tokenFile);
      }
      if (mode === "expiry") {
        currentNow = new Date("2099-02-01T00:00:01Z");
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ ok: "pilot", sequence: "1 2 3" }) }] }],
        usage: { input_tokens: 300, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1200 },
      }));
    });
  });

  const savedPath = process.env.PATH;
  const savedToken = process.env.ORACLE_SERVICE_ACCOUNT_TOKEN_FILE;
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    const opLog = join(root, "op.log");
    writeFileSync(opLog, "");
    const opBin = join(binDir, "op");
    writeFileSync(opBin, `#!/bin/sh
printf '%s\\n' "$3" >> '${opLog}'
case "$3" in
  *OPENAI_API_KEY_B) printf '${BACKUP}' ;;
  *OPENAI_API_KEY) printf '${PRIMARY}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    chmodSync(opBin, 0o755);

    const tokenDir = join(root, ".config", "api-oracle");
    mkdirSync(tokenDir, { recursive: true });
    chmodSync(tokenDir, 0o700);
    tokenFile = join(tokenDir, "token");
    const restoreToken = () => {
      if (existsSync(tokenFile)) unlinkSync(tokenFile);
      writeFileSync(tokenFile, "opsvc-fake-pilot-token\n", { mode: 0o400 });
      chmodSync(tokenFile, 0o400);
    };

    const base = loadConfig();
    const cfg = {
      ...base,
      providers: { ...base.providers, openai: { ...base.providers.openai, apiBaseUrl: `http://127.0.0.1:${port}` } },
      keys: { ...base.keys, serviceAccountTokenFile: tokenFile },
    };
    const plan = buildGrantPilotPlan(cfg);
    const primaryField = cfg.providers.openai.keyField;
    process.env.PATH = `${binDir}:${savedPath ?? ""}`;
    delete process.env.ORACLE_SERVICE_ACCOUNT_TOKEN_FILE;

    const closures = {};
    const ledger = [];
    const realDeps = {
      resolveKey: (field) => tryResolveBackupKey(cfg, "openai", field),
      providerOpen: () => providerOpen("openai", { closures, entries: ledger, providers: cfg.providers, now: currentNow }),
      call: (_field, value, payload) => callWorkerChild("openai", primaryField, value, payload, { timeoutMs: 30_000 }),
      appendLedger: (entry) => ledger.push(entry),
      closeProvider: (provider, reason, until) => { closures[provider] = { reason, closedAt: currentNow.toISOString(), until }; },
    };

    // 1) Allowed real worker dispatch -> local service-account withdrawal -> zero subsequent dispatches.
    mode = "withdraw";
    currentNow = DEC14;
    restoreToken();
    const rWithdraw = await runGrantPilot(plan, { cfg, approve: plan.planHash, now: () => currentNow, deps: realDeps });
    assert.equal(rWithdraw.ok, false);
    assert.equal(rWithdraw.slots[0].calls.length, 1);
    assert.equal(rWithdraw.slots[0].calls[0].ok, true);
    assert.equal(rWithdraw.slots[0].calls[0].jsonOk, true);
    assert.equal(rWithdraw.slots[0].skipped, "key_unavailable");
    assert.equal(rWithdraw.slots[1].calls.length, 0);
    assert.equal(rWithdraw.slots[1].skipped, "key_unavailable");
    assert.equal(hits.filter((h) => h.mode === "withdraw").length, 1, "zero real worker dispatches after token withdrawal");

    // 2) Allowed real worker dispatch -> approved window closes -> zero subsequent dispatches.
    mode = "expiry";
    currentNow = new Date("2099-01-31T23:59:58Z");
    restoreToken();
    const rExpiry = await runGrantPilot(plan, { cfg, approve: plan.planHash, now: () => currentNow, deps: realDeps });
    assert.equal(rExpiry.ok, false);
    assert.equal(rExpiry.stop, "grant_window_closed");
    assert.equal(rExpiry.slots[0].calls.length, 1);
    assert.equal(rExpiry.slots[0].skipped, "grant_window_closed");
    assert.equal(rExpiry.slots[1].calls.length, 0);
    assert.equal(rExpiry.slots[1].skipped, "grant_window_closed");
    assert.equal(hits.filter((h) => h.mode === "expiry").length, 1, "zero real worker dispatches after grant window closes");

    // 3) Real worker HTTP 402 across both configured slots -> shared closure closes subsequent provider admission.
    mode = "quota";
    currentNow = DEC14;
    restoreToken();
    const rQuota = await runGrantPilot(plan, { cfg, approve: plan.planHash, now: () => currentNow, deps: realDeps });
    assert.equal(rQuota.ok, false);
    assert.equal(rQuota.providerClosed, true);
    assert.equal(rQuota.stop, "provider_closed:quota");
    assert.deepEqual(hits.filter((h) => h.mode === "quota").map((h) => h.slot), ["primary", "backup"]);
    assert.equal(closures.openai.reason, "quota refusal (402)");
    assert.equal(providerOpen("openai", { closures, entries: ledger, providers: cfg.providers, now: DEC14 }).open, false);
  } finally {
    process.env.PATH = savedPath;
    if (savedToken === undefined) delete process.env.ORACLE_SERVICE_ACCOUNT_TOKEN_FILE;
    else process.env.ORACLE_SERVICE_ACCOUNT_TOKEN_FILE = savedToken;
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
