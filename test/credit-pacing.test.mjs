import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.mjs";
import { status, formatStatus } from "../src/report.mjs";
import { mkdtempSync, realpathSync, readFileSync, statSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { calculateCredits, normalizeSnapshot, importCreditSnapshot, recalculateCredits, readCreditState } from "../src/credits.mjs";
import { runDaemonCycle } from "../src/cli.mjs";

const clock = new Date("2026-11-11T12:00:00Z");
const config = () => {
  const cfg = structuredClone(loadConfig());
  cfg.creditAccounts.forEach(a => { a.reserveUsd = 0; }); // fixture only, NOT an owner decision
  return cfg;
};
function tranche(id = "cycle-a", grantId = "openai-a", remainingUsd = 100, expiresAt = "2026-11-21T12:00:00Z") {
  return { id, grantId, issuedAt: "2026-10-29T12:00:00Z", expiresAt, remainingUsd, funding: "subscription", eligibility: "verified" };
}
function snapshot(accountId = "openai-dev", tranches = [tranche()]) {
  return { schema: "oracle.credit-snapshot.v1", accountId, asOf: clock.toISOString(), source: "manual-sanitized", scope: "account", balanceKind: "actual",
    remainingUsd: tranches.reduce((n, t) => n + t.remainingUsd, 0), coverage: { accountWide: true, commitmentsComplete: true, missingMachines: [] },
    tranches, reservations: [], usage: null };
}
const calc = (s, { cfg = config(), now = clock, entries = [] } = {}) => calculateCredits({ cfg, snapshots: { [s.accountId]: s }, entries, now }).accounts.find(a => a.accountId === s.accountId);
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "oracle-credit-test-")));

test("current status never presents nominal grants as verified balances or renewed funds", () => {
  const s = status({ cfg: loadConfig(), entries: [], closures: {}, creditSnapshots: {}, now: new Date("2026-11-11T12:00:00Z") });
  assert.equal(s.credits.mode, "advisory-only");
  assert.equal(s.credits.accounts.length, 3);
  assert.equal(s.credits.accounts.filter(a => a.provider === "openai").length, 1);
  for (const a of s.credits.accounts) {
    assert.equal(a.remainingUsd, null);
    assert.equal(a.targetUsdPerDay, null);
    assert.ok(a.blockers.includes("missing_snapshot"));
  }
  assert.match(formatStatus(s), /ADVISORY/);
});

test("one shared OpenAI account, two real tranches, no doubled shared balance/spend", () => {
  const s = snapshot("openai-dev", [tranche(), tranche("cycle-b", "openai-b", 100)]);
  const out = calc(s);
  assert.equal(out.remainingUsd, 200);
  assert.equal(out.targetUsdPerDay, 20);
  const entries = [{ id: "run-a", at: "2026-11-11T13:00:00Z", provider: "openai", costUsd: 40 }];
  const after = calc(s, { now: new Date("2026-11-11T14:00:00Z"), entries });
  assert.equal(after.eligibleRemainingUsd, 160);
  assert.equal(after.postSnapshotEstimateUsd, 40);
  const duplicate = structuredClone(s);
  duplicate.tranches[1] = { ...duplicate.tranches[0], id: "alias" };
  assert.throws(() => normalizeSnapshot(duplicate, config(), clock));
  const duplicatedBalance = structuredClone(s);
  duplicatedBalance.remainingUsd = 100;
  assert.equal(calc(duplicatedBalance).targetUsdPerDay, null);
  assert.ok(calc(duplicatedBalance).blockers.includes("tranche_balance_mismatch"));
});

test("expiry uses actual timezone instant, no phantom renewal; stacked Google oldest first", () => {
  const s = snapshot("google-dev", [tranche("older", "gemini-ultra", 20, "2026-11-12T07:00:00-05:00"), tranche("newer", "gemini-ultra", 100, "2026-11-21T12:00:00Z")]);
  s.tranches[0].issuedAt = "2025-11-12T12:00:00Z";
  const cfg = config(); cfg.creditAccounts.find(a => a.id === "google-dev").reserveUsd = 10;
  const a = calc(s, { cfg });
  assert.equal(a.targetUsdPerDay, 20); // (20 - 10)/1 + 100/10
  assert.equal(a.tranches[0].id, "older");
  assert.equal(a.tranches[0].expiresAt, "2026-11-12T12:00:00.000Z");
  const after = calc(s, { cfg, now: new Date("2026-11-12T12:00:00Z") });
  assert.equal(after.tranches.length, 1);
  assert.equal(after.tranches[0].availableUsd, 90);
  const renewedClock = new Date("2026-12-29T12:00:00Z");
  const expired = snapshot(); expired.asOf = renewedClock.toISOString();
  const none = calc(expired, { now: renewedClock });
  assert.equal(none.eligibleRemainingUsd, 0);
  assert.equal(none.targetUsdPerDay, 0, "renewDay does not mint new issued funds");
  assert.equal(none.tranches.length, 0);
});

test("completed spending consumes credits still alive at completion before expiry pruning", () => {
  const s = snapshot("openai-dev", [tranche("older", "openai-a", 20, "2026-11-11T12:00:00Z"), tranche("newer", "openai-b", 100)]);
  s.asOf = "2026-11-11T08:00:00Z";
  const entries = [{ id: "before-expiry", provider: "openai", costUsd: 20, at: "2026-11-11T11:00:00Z" }];
  const out = calc(s, { entries, now: new Date("2026-11-11T13:00:00Z") });
  assert.equal(out.tranches.length, 1);
  assert.equal(out.tranches[0].id, "newer");
  assert.equal(out.tranches[0].availableUsd, 100, "spend already burned the now-expired older grant");
  entries.push({ id: "after-expiry", provider: "openai", costUsd: 10, at: "2026-11-11T12:00:00Z" });
  assert.equal(calc(s, { entries, now: new Date("2026-11-11T13:00:00Z") }).eligibleRemainingUsd, 90, "exact-expiry spending consumes surviving credit, not expired credit");
});

test("stale, unknown, estimated, partial, unset reserve and eligibility never yield a target", () => {
  const s = snapshot();
  for (const mutate of [
    x => { x.balanceKind = "unknown"; x.remainingUsd = null; },
    x => { x.balanceKind = "estimate"; },
    x => { x.coverage.accountWide = false; },
    x => { x.coverage.missingMachines = ["laptop"]; },
    x => { x.coverage.commitmentsComplete = false; },
    x => { x.tranches[0].eligibility = "unknown"; },
  ]) {
    const x = structuredClone(s); mutate(x);
    const out = calc(x);
    assert.equal(out.targetUsdPerDay, null);
    assert.ok(out.blockers.length);
    assert.ok(out.tranches.every(t => t.targetUsdPerDay === null));
  }
  assert.equal(calc(s, { cfg: loadConfig() }).targetUsdPerDay, null, "no invented reserve approval");
  assert.equal(calc(s, { now: new Date(+clock + 24 * 3600_000 + 1) }).targetUsdPerDay, null);
  const future = structuredClone(s); future.asOf = "2026-11-12T12:00:00Z";
  assert.throws(() => normalizeSnapshot(future, config(), clock));
  const purchased = structuredClone(s); purchased.tranches[0].funding = "purchased";
  assert.equal(calc(purchased).targetUsdPerDay, 0, "no purchased credit fallback");
  const unknownExpiry = structuredClone(s); unknownExpiry.tranches[0].expiresAt = null;
  assert.throws(() => normalizeSnapshot(unknownExpiry, config(), clock));
});

test("settled spend is never subtracted twice; account reservations reconcile completed runs", () => {
  const s = snapshot();
  s.reservations = [{ id: "pending", amountUsd: 20, state: "inflight", includedInBalance: false }, { id: "old", amountUsd: 40, state: "settled", includedInBalance: true }];
  s.usage = { kind: "provider-reported", from: "2026-11-01T00:00:00Z", through: clock.toISOString(), costUsd: 40 };
  const entries = [{ id: "old", at: clock.toISOString(), provider: "openai", costUsd: 40 }];
  const pending = calc(s, { entries });
  assert.equal(pending.eligibleRemainingUsd, 80);
  assert.equal(pending.postSnapshotEstimateUsd, 0);
  assert.equal(pending.unaccountedCommitmentsUsd, 20);
  entries.push({ id: "pending", at: "2026-11-11T13:00:00Z", provider: "openai", costUsd: 15 });
  const done = calc(s, { entries, now: new Date("2026-11-11T14:00:00Z") });
  assert.equal(done.eligibleRemainingUsd, 80, "unfinished hold remainder retained conservatively");
  assert.equal(done.postSnapshotEstimateUsd, 15);
  assert.equal(done.unaccountedCommitmentsUsd, 5);
  const reconciled = structuredClone(s);
  reconciled.asOf = "2026-11-11T14:00:00Z";
  reconciled.remainingUsd = 85; reconciled.tranches[0].remainingUsd = 85;
  const retained = calc(reconciled, { entries, now: new Date(reconciled.asOf) });
  assert.equal(retained.eligibleRemainingUsd, 80, "new snapshot includes completed cost: retain only the unconsumed $5 hold");
  assert.equal(retained.postSnapshotEstimateUsd, 0);
  assert.equal(retained.unaccountedCommitmentsUsd, 5);
  reconciled.reservations[0].state = "settled";
  assert.equal(calc(reconciled, { entries, now: new Date(reconciled.asOf) }).eligibleRemainingUsd, 85);
  const included = snapshot(); included.reservations = [{ id: "held", amountUsd: 20, state: "inflight", includedInBalance: true }];
  assert.equal(calc(included, { now: new Date("2026-11-11T14:00:00Z"), entries: [{ id: "held", at: "2026-11-11T13:00:00Z", provider: "openai", costUsd: 25 }] }).eligibleRemainingUsd, 95);
  const partial = snapshot(); partial.remainingUsd = 80; partial.tranches[0].remainingUsd = 80;
  partial.asOf = "2026-11-11T14:00:00Z"; partial.reservations = included.reservations;
  const split = calc(partial, { now: new Date("2026-11-11T15:00:00Z"), entries: [
    { id: "held", at: "2026-11-11T13:00:00Z", provider: "openai", costUsd: 15 },
    { id: "held", at: "2026-11-11T14:30:00Z", provider: "openai", costUsd: 8 },
  ] });
  assert.equal(split.eligibleRemainingUsd, 77, "only the remaining $5 of the included hold offsets later cost");
  assert.equal(split.postSnapshotEstimateUsd, 3);
});

test("import rejects secret/free-form fields, old/conflicting observations and duplicate commitments", () => {
  const file = join(temp(), "credits.json");
  const cfg = config(); const s = snapshot();
  for (const extra of [{ token: "DO-NOT-PERSIST" }, { notes: "unbounded prose" }]) {
    assert.throws(() => importCreditSnapshot({ ...s, ...extra }, { file, cfg, now: clock, entries: [] }));
    assert.equal(existsSync(file), false);
  }
  const dup = structuredClone(s); dup.reservations = [ { id: "dup", amountUsd: 1, state: "inflight", includedInBalance: false } ]; dup.reservations.push(dup.reservations[0]);
  assert.throws(() => normalizeSnapshot(dup, cfg, clock));
  importCreditSnapshot(s, { file, cfg, now: clock, entries: [] });
  const before = readFileSync(file, "utf8");
  importCreditSnapshot(s, { file, cfg, now: clock, entries: [] });
  assert.equal(readFileSync(file, "utf8"), before);
  assert.throws(() => importCreditSnapshot({ ...s, balanceKind: "estimate" }, { file, cfg, now: clock, entries: [] }), /conflicting/);
  assert.throws(() => importCreditSnapshot({ ...s, asOf: "2026-11-11T11:00:00Z" }, { file, cfg, now: clock, entries: [] }), /older/);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("daily and intra-day boundary/usage/snapshot changes recalculate idempotently", () => {
  const file = join(temp(), "credits.json"); const cfg = config();
  importCreditSnapshot(snapshot(), { file, cfg, now: clock, entries: [] });
  const first = recalculateCredits({ file, cfg, now: clock, entries: [] });
  const time = statSync(file).mtimeMs;
  assert.deepEqual(recalculateCredits({ file, cfg, now: new Date(+clock + 3600_000), entries: [] }), first);
  assert.equal(statSync(file).mtimeMs, time);
  const entries = [{ id: "batch", at: "2026-11-11T13:00:00Z", provider: "openai", costUsd: 30 }];
  const second = recalculateCredits({ file, cfg, entries, now: new Date(+clock + 2 * 3600_000) });
  assert.equal(second.accounts[0].eligibleRemainingUsd, 70);
  assert.notEqual(second.computedAt, first.computedAt);
  const nextDay = recalculateCredits({ file, cfg, entries, now: new Date("2026-11-12T00:00:00Z") });
  assert.equal(nextDay.computedAt, "2026-11-12T00:00:00.000Z");
  const stale = recalculateCredits({ file, cfg, entries, now: new Date("2026-11-12T12:00:00.001Z") });
  assert.equal(stale.accounts[0].targetUsdPerDay, null, "mid-day freshness expiry invalidates cache");
  assert.ok(stale.accounts[0].blockers.includes("stale_snapshot"));
});

test("concurrent imports retain separate accounts; concurrent recalculation writes one result", async () => {
  const dir = temp(); const file = join(dir, "credits.json"); const cfg = config();
  const module = new URL("../src/credits.mjs", import.meta.url).href;
  const child = code => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
    let err = ""; p.stderr.on("data", b => { err += b; }); p.on("error", reject); p.on("exit", n => n === 0 ? resolve() : reject(new Error(err)));
  });
  await Promise.all([snapshot(), snapshot("anthropic-dev", [tranche("anthropic-cycle", "anthropic-monthly")])].map(s => child(`import {importCreditSnapshot} from ${JSON.stringify(module)}; importCreditSnapshot(${JSON.stringify(s)}, {file:${JSON.stringify(file)},cfg:${JSON.stringify(cfg)},entries:[],now:new Date(${JSON.stringify(clock)})});`)));
  assert.equal(Object.keys(readCreditState(file).snapshots).length, 2);
  const code = `import {recalculateCredits} from ${JSON.stringify(module)}; recalculateCredits({file:${JSON.stringify(file)},cfg:${JSON.stringify(cfg)},entries:[],now:new Date(${JSON.stringify(clock)})});`;
  await Promise.all(Array.from({ length: 4 }, () => child(code)));
  const before = readFileSync(file, "utf8"); await child(code);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("real CLI dry import is read-only; status/recalculate are offline and never dispatch or change caps", () => {
  const dir = temp(); const home = join(dir, "home"); mkdirSync(home);
  const stateDir = join(dir, "state"); const runsDir = join(dir, "runs"); mkdirSync(stateDir); mkdirSync(runsDir);
  const f = join(dir, "snapshot.json");
  const current = snapshot(); current.asOf = new Date().toISOString();
  current.tranches[0].issuedAt = new Date(Date.now() - 86_400_000).toISOString();
  current.tranches[0].expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  writeFileSync(f, JSON.stringify(current));
  const env = { PATH: process.env.PATH, HOME: home, ORACLE_STATE_DIR: stateDir, ORACLE_RUNS_DIR: runsDir, ORACLE_NO_PROMPT: "1" };
  const cli = args => spawnSync(process.execPath, [resolve("bin/oracle"), ...args], { env, encoding: "utf8" });
  const preview = cli(["credits", "import", "--file", f, "--dry-run"]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(existsSync(join(stateDir, "credits.json")), false);
  const configBytes = readFileSync("config/providers.json", "utf8");
  for (const args of [["credits", "import", "--file", f], ["credits", "recalculate"], ["status", "--json"]]) {
    const r = cli(args); assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout); const credits = out.credits ?? out;
    assert.equal(credits.mode, "advisory-only"); assert.equal(credits.capsChanged, false);
    assert.equal(credits.accounts[0].targetUsdPerDay, null, "reserve remains unset in source");
  }
  assert.equal(existsSync(join(stateDir, "ledger.jsonl")), false);
  assert.equal(existsSync(join(stateDir, "keys")), false);
  assert.equal(readFileSync("config/providers.json", "utf8"), configBytes);
});

test("shipped CLI imports funded observations across expiry and snapshot/hold boundaries", () => {
  const now = Date.now(); const at = offset => new Date(now + offset * 3600_000).toISOString();
  const scenarios = [];
  const expiring = snapshot("openai-dev", [tranche("older", "openai-a", 20, at(-2)), tranche("newer", "openai-b", 80, at(240))]);
  expiring.asOf = at(-4); expiring.tranches.forEach(t => { t.issuedAt = at(-24); });
  scenarios.push({ s: expiring, entries: [{ id: "pre", provider: "openai", costUsd: 15, at: at(-3) }, { id: "post", provider: "openai", costUsd: 10, at: at(-1) }], expected: 70 });
  const retained = snapshot(); retained.asOf = at(-1); retained.tranches[0].issuedAt = at(-24); retained.tranches[0].expiresAt = at(240);
  retained.remainingUsd = 85; retained.tranches[0].remainingUsd = 85;
  retained.reservations = [{ id: "retained", amountUsd: 20, state: "inflight", includedInBalance: false }];
  scenarios.push({ s: retained, entries: [{ id: "retained", provider: "openai", costUsd: 15, at: at(-2) }], expected: 80 });
  for (const { s, entries, expected } of scenarios) {
    const dir = temp(); const stateDir = join(dir, "fixture-state"), runsDir = join(dir, "fixture-runs"); mkdirSync(stateDir); mkdirSync(runsDir);
    writeFileSync(join(stateDir, "ledger.jsonl"), entries.map(e => JSON.stringify(e)).join("\n") + "\n");
    const f = join(dir, "sanitized.json"); writeFileSync(f, JSON.stringify(s));
    const env = { PATH: process.env.PATH, HOME: dir, ORACLE_STATE_DIR: stateDir, ORACLE_RUNS_DIR: runsDir, ORACLE_NO_PROMPT: "1" };
    const invoke = args => {
      const r = spawnSync(process.execPath, [resolve("bin/oracle"), ...args], { env, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout);
    };
    const imported = invoke(["credits", "import", "--file", f]);
    assert.equal(imported.accounts[0].eligibleRemainingUsd, expected);
    const readout = invoke(["status", "--json"]).credits;
    assert.equal(readout.accounts[0].eligibleRemainingUsd, expected);
    assert.equal(readout.accounts[0].targetUsdPerDay, null, "source reserve deliberately remains unapproved");
    assert.equal(readout.mode, "advisory-only");
  }
});

test("invalid calendar/source/cost evidence fails closed; usage reports do not become balances", () => {
  const s = snapshot();
  const invalid = structuredClone(s); invalid.tranches[0].expiresAt = "2027-02-30T12:00:00Z";
  assert.throws(() => normalizeSnapshot(invalid, config(), clock));
  assert.throws(() => normalizeSnapshot({ ...s, source: "google-billing-ui" }, config(), clock));
  for (const costUsd of [-5, Infinity, NaN]) {
    assert.equal(calc(s, { entries: [{ provider: "openai", at: clock.toISOString(), costUsd }] }).targetUsdPerDay, null);
  }
  assert.equal(calc(s, { entries: [{ provider: "openai", at: "undated", costUsd: 5 }] }).targetUsdPerDay, null);
  s.usage = { kind: "provider-reported", from: "2026-11-01T00:00:00Z", through: clock.toISOString(), costUsd: 900 };
  assert.equal(calc(s).remainingUsd, 100, "usage isn't inverted into nominal balance");
  assert.equal(calc(s).eligibleRemainingUsd, 100, "reported spend already included in remaining");
});

test("existing daemon cycle refreshes advisory once per cycle, without dispatch authority or blocking drain on failure", async () => {
  const cfg = config(); const calls = []; const errors = [];
  const deps = {
    env: { ORACLE_NO_WATCH: "1", ORACLE_NO_LESSONS: "1" },
    nowMs: () => +clock, loadConfig: () => cfg,
    recalculateCredits: args => { calls.push(["refresh", args.now.toISOString()]); throw new Error("fixture invalid snapshot state"); },
    drain: async () => { calls.push(["drain"]); return []; },
    log: () => {}, errLog: m => errors.push(m),
  };
  await runDaemonCycle({ cfg, lastWatch: 0 }, deps);
  assert.deepEqual(calls, [["refresh", clock.toISOString()], ["drain"]]);
  assert.match(errors[0], /credit advisory error/);
});
