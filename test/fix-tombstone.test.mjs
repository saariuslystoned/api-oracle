// Tombstone of `oracle fix` (owner decision 2026-12-17, decisions/2026-10-29-
// spend-lanes-lock.md "Amendment 2026-12-17"): every former entry point
// refuses before state, network, `gh` or provider I/O; historical fix ledger
// rows, `state/fix/` files and `fixRuns` approval history stay readable; and
// the guard-ledger and lock primitives the retired lane used to host keep
// working from their new homes. Offline: the shipped CLI runs against
// isolated temp roots with a recording `gh` stub on PATH.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, loadConfig } from "../src/config.mjs";
import { drain, ticketFrom } from "../src/cli.mjs";
import { FIX_RETIRED_MESSAGE, fixRefusal } from "../src/fix-tombstone.mjs";
import { RETIRED_LANES, monthlyReport } from "../src/report.mjs";
import { costFromIterations } from "../src/ledger.mjs";
import { acquireLock, acquireReclaimGuard, lockHeld, readLock, withApprovalsLock } from "../src/locks.mjs";
import * as shim from "../src/fix/auto.mjs";
import { applyRevocations, approvalState, approveGuard, autoRepoFor, findGuard, guardId, guardsFromLedger, listGuards, parseGuardsMarkdown, readApprovals, revokeGuard, withGuardIds } from "../src/guards/approvals.mjs";
import { mainCheckoutFor } from "../src/roundtable/core.mjs";

const RETIRED = /oracle fix is retired \(tombstoned 2026-12-17/;
const ORACLE = join(ROOT, "bin", "oracle");

function tmp(prefix = "oracle-fix-tombstone-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  return { dir, rm: () => rmSync(dir, { recursive: true, force: true }) };
}

// Every file under `dir` with its bytes, so "untouched" means byte-identical.
function snapshot(dir) {
  const out = {};
  if (!existsSync(dir)) return out;
  const walk = (d, rel = "") => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else out[r] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

function cliHarness(root) {
  const fakeBin = join(root, "bin");
  const ghLog = join(root, "gh-calls.log");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, "gh"), `#!/usr/bin/env sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(ghLog)}\nexit 1\n`);
  chmodSync(join(fakeBin, "gh"), 0o755);
  const env = (state, runs, home) => ({ PATH: `${fakeBin}:${process.env.PATH}`, HOME: home, ORACLE_NO_PROMPT: "1", ORACLE_STATE_DIR: state, ORACLE_RUNS_DIR: runs });
  const run = (args, e) => spawnSync(process.execPath, [ORACLE, ...args], { env: e, encoding: "utf8", timeout: 20_000 });
  const ghCalls = () => (existsSync(ghLog) ? readFileSync(ghLog, "utf8").trim().split("\n").filter(Boolean) : []);
  return { env, run, ghCalls };
}

function assertRetired(r, label) {
  assert.equal(r.status, 2, `${label}: exit 2 (got ${r.status}; stderr ${r.stderr})`);
  assert.equal(r.stdout, "", `${label}: nothing on stdout`);
  assert.match(r.stderr, RETIRED, `${label}: tombstone message`);
  assert.match(r.stderr, /decisions\/2026-10-29-spend-lanes-lock\.md \(Amendment 2026-12-17\)/, `${label}: points at the decision`);
}

test("fresh install: every oracle fix form exits 2 with the tombstone and creates no state, runs or gh traffic", () => {
  const t = tmp();
  try {
    const h = cliHarness(t.dir);
    const state = join(t.dir, "state"), runs = join(t.dir, "runs"), home = join(t.dir, "home");
    // config.mjs requires explicit data roots to exist; they start empty.
    for (const d of [state, runs, home]) mkdirSync(d);
    const env = h.env(state, runs, home);
    for (const args of [["fix", "--auto"], ["fix", "--auto", "--dry-run"], ["fix", "some-guard"], ["fix", "some-guard", "--repo", "example-org/api-oracle", "--approve", "--draft"], ["fix", "--guard-json", "x.json"], ["fix"], ["fix", "--help"]]) {
      assertRetired(h.run(args, env), `oracle ${args.join(" ")}`);
    }
    assert.deepEqual(readdirSync(state), [], "state/ stays empty (no queue/, fix/ or any file)");
    assert.deepEqual(readdirSync(runs), [], "runs/ stays empty");
    assert.deepEqual(snapshot(home), {}, "HOME untouched");
    assert.deepEqual(h.ghCalls(), [], "zero gh calls");
    // Help still advertises the tombstone and no longer offers the repair loop.
    const help = h.run(["--help"], env);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /oracle fix \.\.\. +RETIRED 2026-12-17/);
    assert.doesNotMatch(help.stdout, /Repair loop|oracle fix --auto/);
  } finally { t.rm(); }
});

test("pre-upgrade state: fix refuses without touching legacy state/fix/, while status, report, guards and run read history cleanly", () => {
  const t = tmp();
  try {
    const h = cliHarness(t.dir);
    const state = join(t.dir, "state"), runs = join(t.dir, "runs"), home = join(t.dir, "home");
    for (const d of [join(state, "fix"), join(state, "guards"), join(state, "queue"), runs, home]) mkdirSync(d, { recursive: true });
    const at = new Date().toISOString();
    const month = at.slice(0, 7);
    const legacyFix = {
      "auto.lock": JSON.stringify({ pid: 999999, token: "dead", at: "2026-11-30T00:00:00Z" }) + "\n",
      "auto-passes.jsonl": JSON.stringify({ at: "2026-11-30T00:00:00Z", enabled: false, ran: [] }) + "\n",
      "auto.log": "fix auto pass 2026-11-30T00:00:00Z (dry run)\n",
      "pr-seen.json": JSON.stringify({ "example-org/api-oracle#77": { outcome: "closed-no-revoke" } }) + "\n",
    };
    for (const [f, c] of Object.entries(legacyFix)) writeFileSync(join(state, "fix", f), c);
    writeFileSync(join(state, "ledger.jsonl"), [
      JSON.stringify({ at, id: "legacy-fix-1", lane: "fix", guardId: "existing-ci-guard", provider: "anthropic", model: "claude-opus-5-5", costUsd: 3.1, prUrl: "https://github.com/example-org/api-oracle/pull/77" }),
      JSON.stringify({ at, id: "pr-audit-1", lane: "pr-audit", provider: "openai", costUsd: 0.42 }),
    ].join("\n") + "\n");
    const guard = { id: "existing-ci-guard", category: "existing-ci-guard", priority: "P1", recurrence: 3, repos: ["example-org/api-oracle"], layer: "2-ci", guard_type: "test", guard: "keep check green", where: "test/config.test.mjs" };
    writeFileSync(join(state, "guards", "ledger.json"), JSON.stringify({ briefId: "b1", guards: [guard] }, null, 2) + "\n");
    writeFileSync(join(state, "guards", "approvals.json"), JSON.stringify({ [guard.id]: { approvedAt: "2026-11-29T08:00:00Z", by: "maintainer", fixRuns: [{ runId: "r-legacy", at: "2026-11-30T12:00:00Z", ok: true, auto: true, costUsd: 3.1, prUrl: "https://github.com/example-org/api-oracle/pull/77", prDraft: true }] } }, null, 2) + "\n");
    const env = h.env(state, runs, home);
    const before = snapshot(state);

    assertRetired(h.run(["fix", "--auto"], env), "oracle fix --auto");
    assertRetired(h.run(["fix", "some-guard"], env), "oracle fix some-guard");
    assertRetired(h.run(["fix", guard.id, "--approve"], env), "oracle fix <approved guard>");
    assert.deepEqual(snapshot(state), before, "every pre-upgrade state file stays byte-identical, legacy state/fix/ included");
    assert.deepEqual(h.ghCalls(), [], "zero gh calls from oracle fix");

    const status = h.run(["status", "--json"], env);
    assert.equal(status.status, 0, status.stderr);
    const s = JSON.parse(status.stdout);
    assert.equal(s.lanes.fix, undefined, "no live route for the retired lane");
    if (new Date().toISOString().slice(0, 7) === month) assert.ok(s.providers.anthropic.monthSpendUsd >= 3.1, "historical fix spend still counts toward provider spend");
    assert.equal(h.run(["status"], env).status, 0);

    const report = h.run(["report", month], env);
    assert.equal(report.status, 0, report.stderr);
    const rep = JSON.parse(report.stdout);
    assert.deepEqual({ runs: rep.lanes.fix.runs, costUsd: rep.lanes.fix.costUsd, retired: rep.lanes.fix.retired }, { runs: 1, costUsd: 3.1, retired: true });
    assert.equal(rep.byProvider.anthropic, 3.1);

    const list = h.run(["guards", "list"], env);
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /^A existing-ci-guard/m);
    assert.match(list.stdout, /historical fixes: https:\/\/github\.com\/example-org\/api-oracle\/pull\/77/);
    const one = h.run(["guards", "status", guard.id], env);
    assert.equal(one.status, 0, one.stderr);
    assert.match(one.stdout, /state: approved 2026-11-29T08:00:00Z/);
    assert.match(one.stdout, /run r-legacy .* \(historical fix lane\)/);
    assertRetired(h.run(["guards", "watch"], env), "oracle guards watch");
    assertRetired(h.run(["guards", "list", "--prs"], env), "oracle guards list --prs");
    assert.deepEqual(h.ghCalls(), [], "guards list/status/watch made zero gh calls");

    // `oracle ask fix` stays refused, and a fix ticket a pre-tombstone checkout
    // left in the queue is drained as a refusal, never run.
    const ask = h.run(["ask", "fix", "--q", "x"], env);
    assert.equal(ask.status, 1);
    assert.match(ask.stderr, RETIRED);
    assert.deepEqual(readdirSync(join(state, "queue")).filter((f) => f.endsWith(".json")), [], "ask fix enqueued nothing");
    writeFileSync(join(state, "queue", "20261130-120000-fx01.json"), JSON.stringify({ id: "20261130-120000-fx01", lane: "fix", guardId: guard.id }) + "\n");
    const drained = h.run(["run"], env);
    assert.equal(drained.status, 0, drained.stderr);
    assert.match(drained.stdout, /✗ fix 20261130-120000-fx01 oracle fix is retired/);
    assert.equal(existsSync(join(state, "queue", "done", "20261130-120000-fx01.json")), true);

    for (const [f, c] of Object.entries(legacyFix)) assert.equal(readFileSync(join(state, "fix", f), "utf8"), c, `state/fix/${f} untouched`);
    assert.equal(readFileSync(join(state, "guards", "approvals.json"), "utf8"), before["guards/approvals.json"], "approvals untouched");
    assert.deepEqual(h.ghCalls(), [], "zero gh calls overall");
  } finally { t.rm(); }
});

test("in-process refusals: fixRefusal, ticketFrom and drain refuse the fix lane before any run", async () => {
  assert.equal(fixRefusal({ lane: "fix" }), FIX_RETIRED_MESSAGE);
  assert.equal(fixRefusal({ lane: "diff-audit" }), null);
  assert.equal(fixRefusal(null), null);
  assert.throws(() => ticketFrom("fix", { _: [] }), RETIRED);
  const finished = [];
  const r = await drain(undefined, { pending: () => [{ id: "legacy", lane: "fix" }], claim: () => {}, finish: (id) => finished.push(id) });
  assert.deepEqual(r, [{ id: "legacy", lane: "fix", ok: false, error: FIX_RETIRED_MESSAGE }]);
  assert.deepEqual(finished, ["legacy"]);
  const cfg = loadConfig();
  assert.equal(cfg.lanes.fix, undefined);
  assert.equal(cfg.providers.fix, undefined);
  assert.equal("fix" in cfg, false);
});

test("monthly report keeps a retired lane only for months with its history", () => {
  assert.ok(RETIRED_LANES.includes("fix"));
  const entries = [
    { at: "2026-11-30T12:00:00Z", lane: "fix", provider: "anthropic", costUsd: 3.1 },
    { at: "2026-11-30T12:00:00Z", lane: "fix", provider: "anthropic", costUsd: 0.5, refusal: true },
    { at: "2026-12-02T12:00:00Z", lane: "pr-audit", provider: "openai", costUsd: 0.2 },
  ];
  const nov = monthlyReport("2026-11", { entries, briefs: [] });
  assert.equal(nov.lanes.fix.retired, true);
  assert.equal(nov.lanes.fix.runs, 2);
  assert.equal(nov.lanes.fix.costUsd, 3.6);
  assert.equal(nov.lanes.fix.refusals, 1);
  assert.equal(nov.byProvider.anthropic, 3.6);
  assert.equal(nov.lanes["pr-audit"].retired, undefined);
  const dec = monthlyReport("2026-12", { entries, briefs: [] });
  assert.equal(dec.lanes.fix, undefined, "no empty row for a month without fix history");
  // Historical Agent SDK fix rows keep their pricing (5-minute cache writes).
  const pcfg = loadConfig().providers.anthropic;
  assert.equal(costFromIterations(pcfg, "claude-fable-5-2", { cacheWrite5m: 1_000_000 }, [], {}), 10);
});

test("src/fix/auto.mjs is only a lock re-export for src/gardener/* until those imports move", () => {
  assert.deepEqual(Object.keys(shim).sort(), ["acquireLock", "lockHeld", "readLock"]);
  assert.equal(shim.acquireLock, acquireLock);
  assert.equal(shim.lockHeld, lockHeld);
  assert.equal(shim.readLock, readLock);
});

// ---- shared primitives moved out of the retired lane ----

test("guard ids are stable slugs of the finding class; duplicates get a suffix", () => {
  assert.equal(guardId("api-oracle-spend-accounting (inconsistent-usage-accounting, missing-spend-on-error)"), "api-oracle-spend-accounting");
  assert.equal(guardId("rail: owner/maintainer decisions and gated PRs"), "rail-owner-maintainer-decisions-and-gated-prs");
  const ids = withGuardIds([{ category: "x y" }, { category: "X-Y" }, { category: "z", id: "keep-me" }]).map((g) => g.id);
  assert.deepEqual(ids, ["x-y", "x-y-2", "keep-me"]);
});

test("a markdown-only ledger parses back into guards; a structured ledger wins", () => {
  const md = `VERDICT: v\n\n| Priority | Finding class | Recurrence | Repos | Layer | Guard | Where |\n|---|---|---|---|---|---|---|\n| P3 | api-oracle-spend-accounting (a, b) | ×14 | example-org/api-oracle | 2-ci | Add ledger invariant tests | example-org/api-oracle: test/ledger.test.mjs |\n| P1 | rail: proof and confidence | ×60 | example-org/workspace, example-org/* | 4-process | Lint packets | review rail |\n`;
  const gs = parseGuardsMarkdown(md);
  assert.equal(gs.length, 2);
  assert.deepEqual(gs[0], { priority: "P3", category: "api-oracle-spend-accounting (a, b)", recurrence: 14, repos: ["example-org/api-oracle"], layer: "2-ci", guard_type: "ci-invariant", guard: "Add ledger invariant tests", where: "example-org/api-oracle: test/ledger.test.mjs", rationale: null });
  assert.deepEqual(gs[1].repos, ["example-org/workspace", "example-org/*"]);
  assert.equal(gs[1].guard_type, "process");
  assert.equal(guardsFromLedger({ markdown: md })[1].id, "rail-proof-and-confidence");
  const structured = guardsFromLedger({ markdown: md, guards: [{ category: "only-one", guard: "g", where: "w" }] });
  assert.equal(structured.length, 1);
  assert.equal(structured[0].id, "only-one");
  assert.deepEqual(guardsFromLedger(null), []);
});

test("autoRepoFor names one concrete repo or a reason; mainCheckoutFor maps owner/name to the operator checkout", () => {
  assert.deepEqual(autoRepoFor({ id: "g", repos: ["example-org/api-oracle"] }), { repo: "example-org/api-oracle" });
  assert.match(autoRepoFor({ id: "g", repos: ["a/b", "c/d"] }).reason, /names 2 repos/);
  assert.doesNotMatch(autoRepoFor({ id: "g", repos: [] }).reason, /oracle fix/);
  assert.match(autoRepoFor({ id: "g", repos: ["example-org/archived-repo"] }).reason, /archived and excluded/);
  assert.equal(mainCheckoutFor("example-org/commerce", "/home/alice"), "/home/alice/Developer/repos/example-org/commerce");
  assert.throws(() => mainCheckoutFor("not-a-repo"), /owner\/name/);
  assert.throws(() => mainCheckoutFor("a/b/c"), /owner\/name/);
});

const g = (id, extra = {}) => ({ id, category: `${id} (a, b)`, priority: "P2", recurrence: 5, repos: ["example-org/workspace"], layer: "2-ci", guard_type: "test", guard: `guard ${id}`, where: `example-org/workspace: tests/${id}.py`, fixRuns: [], ...extra });

test("revoke with note: withdraws approval, snapshots proposal, keeps historical fixRuns, survives synthesize -> re-approve", () => {
  const t = tmp("oracle-approvals-");
  const file = join(t.dir, "approvals.json");
  try {
    const guard = g("secret-redaction-and-leak");
    writeFileSync(file, JSON.stringify({ [guard.id]: { approvedAt: "2026-10-30T10:00:00Z", by: "maintainer", briefId: "b0", category: guard.category, fixRuns: [{ runId: "r0", at: "2026-10-30T11:00:00Z", ok: true }] } }, null, 2));
    assert.equal(approvalState(readApprovals(file)[guard.id]), "approved");
    const r = revokeGuard(guard.id, { note: "x-api already has the redactor; the lint is noise", by: "maintainer", at: "2026-10-30T18:30:00Z", ledger: { guards: [guard], briefId: "b1" } }, file);
    assert.equal(r.approvedAt, undefined);
    assert.equal(r.revokedAt, "2026-10-30T18:30:00Z");
    assert.equal(r.revokedApproval, "2026-10-30T10:00:00Z", "the withdrawn approval is kept as history");
    assert.equal(r.proposal.guard, guard.guard, "proposal snapshotted on revoke");
    assert.equal(r.fixRuns.length, 1, "historical fixRuns preserved");
    const stored = readApprovals(file);
    assert.equal(approvalState(stored[guard.id]), "revoked");

    const synth = applyRevocations({ guards: [guard, g("other")], unguarded: [] }, stored);
    const postSynthLedger = { briefId: "b2", guards: synth.guards, unguarded: synth.unguarded, revokedGuards: synth.revokedGuards };
    const setAsideRow = listGuards({ ledger: postSynthLedger, approvals: stored }).find((x) => x.id === guard.id);
    assert.equal(setAsideRow.setAside, true);
    assert.equal(setAsideRow.fixRuns.length, 1);

    const restored = approveGuard(guard.id, { by: "maintainer", ledger: postSynthLedger }, file);
    assert.equal(approvalState(restored), "approved");
    assert.equal(restored.revokedAt, "2026-10-30T18:30:00Z", "revocation history kept");
    assert.equal(findGuard(guard.id, { ledger: postSynthLedger, approvalsFile: file })?.guard, guard.guard);

    revokeGuard(guard.id, { note: "second pause", by: "maintainer", at: "2026-10-30T19:00:00Z" }, file);
    const droppedLedger = { guards: [g("other")] };
    const snapRow = listGuards({ ledger: droppedLedger, approvals: readApprovals(file) }).find((x) => x.id === guard.id);
    assert.equal(snapRow.fromSnapshot, true);
    assert.equal(approvalState(approveGuard(guard.id, { by: "maintainer", ledger: droppedLedger }, file)), "approved");

    const never = revokeGuard("never-approved", { note: "judgement call", category: "never-approved (x)" }, file);
    assert.equal(approvalState(never), "revoked");
    assert.throws(() => approveGuard("never-approved", { ledger: droppedLedger }, file), /proposal text is not on record/);
  } finally { t.rm(); }
});

test("the next synthesis does not re-propose a revoked guard: it moves to unguarded with the reason and keeps revokedGuards for recovery", () => {
  const a = { "too-broad": { revokedAt: "2026-10-30T18:30:00Z", revokeNote: "covered by the verifier" }, "kept": { approvedAt: "2026-10-30T12:00:00Z" }, "re-approved": { approvedAt: "2026-10-30T19:00:00Z", revokedAt: "2026-10-30T18:00:00Z", revokeNote: "old" } };
  const out = applyRevocations({ guards: [g("too-broad"), g("kept"), g("re-approved"), g("new")], unguarded: [{ category: "taste", reason: "judgement" }] }, a);
  assert.deepEqual(out.guards.map((x) => x.id), ["kept", "re-approved", "new"]);
  assert.deepEqual(out.revoked, ["too-broad"]);
  assert.deepEqual(out.revokedGuards.map((x) => x.id), ["too-broad"]);
  assert.deepEqual(out.unguarded, [{ category: "taste", reason: "judgement" }, { category: "too-broad (a, b)", reason: "revoked 2026-10-30: covered by the verifier" }]);
  assert.deepEqual(applyRevocations(undefined, {}), { guards: [], unguarded: [], revoked: [], revokedGuards: [] });
});

test("pass locks: a live lock is held, a dead or stale one is taken over, release clears only its own token; store locks serialize writers; a lock path is required", () => {
  const t = tmp("oracle-locks-");
  try {
    const file = join(t.dir, "pass.lock");
    const first = acquireLock({ file, pid: 1001, isAlive: () => true });
    assert.ok(first.release);
    const second = acquireLock({ file, pid: 1002, isAlive: () => true });
    assert.equal(second.release, undefined);
    assert.equal(second.held.pid, 1001);
    first.release();
    assert.equal(existsSync(file), false);
    const dead = acquireLock({ file, pid: 1003, isAlive: (pid) => pid !== 1003 });
    assert.ok(dead.release, "a lock whose process is gone is taken over");
    const taken = acquireLock({ file, pid: 1004, isAlive: (pid) => pid !== 1003 });
    assert.ok(taken.release, "pid 1003's lock was stale");
    dead.release();
    assert.equal(existsSync(file), true, "stale holder's release() cannot unlink the new holder's lock");
    taken.release();
    assert.equal(existsSync(file), false);
    assert.equal(lockHeld({ pid: 7, at: "2026-10-30T00:00:00Z" }, { isAlive: () => true, now: Date.parse("2026-10-30T07:00:00Z") }), false, "older than the longest run is stale");
    assert.equal(lockHeld({ pid: 7, at: "2026-10-30T06:00:00Z" }, { isAlive: () => true, now: Date.parse("2026-10-30T07:00:00Z") }), true);
    assert.equal(lockHeld(null), false);

    writeFileSync(file, JSON.stringify({ pid: 999999, token: "dead-auto", at: "2026-10-30T00:00:00Z" }) + "\n");
    let winner = null;
    const loser = acquireLock({
      file, pid: 2002, isAlive: (p) => p === 1001 || p === 2002,
      onStaleObserved: () => { if (!winner) winner = acquireLock({ file, pid: 1001, isAlive: (p) => p === 1001 || p === 2002 }); },
    });
    assert.ok(winner?.release, "Runner A won stale-lock reclamation");
    assert.equal(loser.release, undefined, "Runner B must not displace Runner A's newly installed lock");
    assert.equal(loser.held?.pid, 1001);
    winner.release();

    const directDir = join(t.dir, "direct.reclaim.d");
    mkdirSync(directDir, { recursive: true });
    writeFileSync(join(directDir, "lock-001793401190000-00007777-dead.json"), JSON.stringify({ pid: 7777, token: "001793401190000-00007777-dead", at: 1 }) + "\n");
    let guardA = null;
    const guardB = acquireReclaimGuard(directDir, {
      pid: 2002, isAlive: (p) => p === 1001 || p === 2002, waitMs: 25,
      onDeadGuardObserved: () => { if (!guardA) guardA = acquireReclaimGuard(directDir, { pid: 1001, isAlive: (p) => p === 1001 || p === 2002, waitMs: 100 }); },
    });
    assert.ok(guardA && guardA.ownsGuard(), "B's dead-guard cleanup did not remove A's live replacement guard");
    assert.equal(guardB, null);
    guardA.releaseGuard();

    const store = join(t.dir, "store.json");
    writeFileSync(`${store}.lock`, JSON.stringify({ pid: 999999, token: "dead", at: 1 }) + "\n");
    assert.equal(withApprovalsLock(store, () => 42, { isAlive: () => false }), 42);
    assert.equal(existsSync(`${store}.lock`), false);

    assert.throws(() => acquireLock({}), /lock file path is required/);
    assert.throws(() => readLock(), /lock file path is required/);
    assert.throws(() => withApprovalsLock(undefined, () => 1), /lock file path is required/);
  } finally { t.rm(); }
});
