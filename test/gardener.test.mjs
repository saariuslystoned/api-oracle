// Exercise the shipped entry point with no real home, state or GitHub access.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, loadConfig } from "../src/config.mjs";
import { drain, runDaemonCycle, ticketFrom } from "../src/cli.mjs";
import { GARDENER_RETIRED_MESSAGE } from "../src/gardener/index.mjs";

// Include names, directory creation and raw bytes, not just parsed JSON.
function digest(dir) {
  const hash = createHash("sha256");
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    hash.update(entry.name + "\0");
    hash.update(entry.isDirectory() ? `dir:${digest(path)}` : readFileSync(path));
  }
  return hash.digest("hex");
}

for (const legacy of [false, true]) {
  test(`${legacy ? "pre-upgrade" : "fresh"}: Gardener refuses before I/O; reports and manual DeepSec remain available`, (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "oracle-gardener-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const state = join(root, "state"), runs = join(root, "runs"), home = join(root, "home");
    const gardener = join(state, "gardener");
    const ghLog = join(root, "gh.log");
    for (const dir of [state, runs, home]) mkdirSync(dir);
    writeFileSync(join(root, "gh"), '#!/bin/sh\necho called >> "$GH_CALL_LOG"\nexit 99\n', { mode: 0o755 });
    const env = { PATH: `${root}:${process.env.PATH}`, GH_CALL_LOG: ghLog, HOME: home, ORACLE_STATE_DIR: state, ORACLE_RUNS_DIR: runs, ORACLE_NO_PROMPT: "1" };
    const run = (args, code = 0) => {
      const r = spawnSync(join(ROOT, "bin/oracle"), args, { env, encoding: "utf8", timeout: 20000 });
      assert.equal(r.status, code, `${args.join(" ")}: ${r.error ?? r.stderr}`);
      assert.equal(existsSync(ghLog), false, `${args.join(" ")}: unexpected gh call`);
      if (code === 0) assert.equal(r.stderr, "");
      else assert.equal(r.stdout, "");
      return (code === 0 ? r.stdout : r.stderr).trim();
    };
    const at = new Date().toISOString(), month = at.slice(0, 7);
    const spend = legacy ? 1.25 : 0;
    if (legacy) {
      mkdirSync(gardener);
      const fixtures = {
        "contracts-last": { at, sweptCount: 10, failedCount: 9 },
        "okf-last": { at, lintErrorsCount: 2 },
        "known-kinds": { example: { count: 1 } },
        "rail-health-days": { "2026-12-16": { status: "completed", modelCalled: true } },
        ticks: { "2026-12-16": { status: "completed" } },
      };
      for (const [name, data] of Object.entries(fixtures)) writeFileSync(join(gardener, `${name}.json`), JSON.stringify(data) + "\n");
      writeFileSync(join(state, "ledger.jsonl"), JSON.stringify({ at, id: "old-rail", lane: "rail-health", provider: "openai", costUsd: spend }) + "\n");
    }
    const before = digest(root);
    const history = legacy ? digest(gardener) : null;
    for (const args of [["rail-health"], ["contracts"], ["okf"], ["run"], ["run", "--scheduled", "--force"], ["status"], []]) {
      const message = run(["gardener", ...args], 2);
      assert.equal(message, GARDENER_RETIRED_MESSAGE);
      assert.match(message, /retired.*2026-12-17b/);
      assert.equal(digest(root), before);
      t.diagnostic(`bin/oracle gardener ${args.join(" ")} → exit=2 retired stdout=empty gh=0`);
    }
    assert.match(run(["ask", "rail-health", "--now"], 1), /gardener is retired/);
    assert.equal(digest(root), before);
    t.diagnostic("bin/oracle ask rail-health --now → exit=1 retired; all roots unchanged");

    const status = run(["status"]);
    assert.match(status, /api-oracle status/);
    assert.doesNotMatch(status, /rail-health/);
    const openai = status.split("\n").find((line) => line.trimStart().startsWith("openai "));
    if (new Date().toISOString().slice(0, 7) === month) assert.ok(openai.includes(`month $${spend.toFixed(2)}`));
    t.diagnostic(`bin/oracle status → exit=0 ${openai.trim()}`);
    const report = JSON.parse(run(["report", month]));
    const row = report.lanes["rail-health"];
    if (legacy) {
      assert.equal(row.retired, true);
      assert.equal(row.runs, 1);
      assert.equal(row.costUsd, spend);
      assert.equal(report.byProvider.openai, spend);
    } else assert.equal(row, undefined);
    t.diagnostic(`bin/oracle report ${month} → exit=0 rail-health=${JSON.stringify(row) ?? "absent"}`);
    const check = run(["deepsec", "check"]);
    assert.match(check, /^deepsec=clean/);
    assert.equal(run(["gardener", "deepsec", "check"]), check);
    const info = run(["deepsec", "status"]).split("\n")[0];
    assert.match(info, /deepsec status · on-demand only/);
    t.diagnostic(`bin/oracle deepsec check (+ alias) → exit=0 ${check}`);
    t.diagnostic(`bin/oracle deepsec status → exit=0 ${info}`);
    assert.equal(existsSync(gardener) ? digest(gardener) : null, history);
    assert.deepEqual(readdirSync(runs), []);
    t.diagnostic(`state/gardener before=${history ?? "absent"} after=${legacy ? digest(gardener) : "absent"} gh_calls_total=0`);
  });
}

test("old rail tickets finish as refusals before dispatch", async () => {
  assert.throws(() => ticketFrom("rail-health", { _: [] }), /gardener is retired/);
  const finished = [];
  const ticket = { id: "legacy", lane: "rail-health" };
  const results = await drain(undefined, {
    pending: () => [ticket], claim: () => {}, finish: (id) => finished.push(id),
  });
  assert.deepEqual(results, [{ ...ticket, ok: false, error: GARDENER_RETIRED_MESSAGE }]);
  assert.deepEqual(finished, [ticket.id]);
});

test("runDaemonCycle never starts Gardener or DeepSec, even with legacy opt-ins", async (t) => {
  const cfg = { ...loadConfig(), gardener: { enabled: true, hour: 0, okf: true }, deepsec: { enabled: true } };
  let passes = 0, drains = 0;
  const recordPass = () => { passes++; return { spawned: false }; };
  await runDaemonCycle({ cfg, lastWatch: 0 }, {
    env: { ORACLE_NO_NIGHT_RESEARCH: "1", ORACLE_NO_BURN_USEFUL: "1", ORACLE_NO_LESSONS: "1" },
    loadConfig: () => cfg, recalculateCredits: () => null,
    drain: async () => { drains++; return []; },
    spawnScheduledGardenerPass: recordPass, gardenerTick: recordPass, runDeepsecSweep: recordPass,
    errLog: (m) => assert.fail(m),
  });
  assert.equal(drains, 1);
  assert.equal(passes, 0);
  t.diagnostic(`runDaemonCycle (legacy enabled) → drains=${drains} Gardener/DeepSec passes=${passes}`);
});
