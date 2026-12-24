import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateReceipt, validateMaintenance, mergeReceipt, readMetadata, readMaintenance, importReceipt, renderMaintenance, maintenanceNeedsPublish, MAINTENANCE_REPORT } from "../src/lessons/maintenance.mjs";
import { ensureWorktree, gitRunner, gitEnv, branchPlan, prepareBranch } from "../src/lessons/land.mjs";
import { githubClient, prFacts } from "../src/lessons/github.mjs";
import { lessonsTick } from "../src/lessons/run.mjs";
import { lessonsMain } from "../src/lessons/index.mjs";
import { loadConfig } from "../src/config.mjs";

const NOW = new Date("2026-11-01T23:05:00.000Z");
const EMPTY = { version: 1, checks: [] };
const receipt = (status = "failed", observedAt = "2026-11-01T20:00:00.000Z", validUntil = "2026-11-02T20:00:00.000Z", check = "capture") => ({ version: 1, observedAt, validUntil, checks: [{ check, status }] });
const failed = () => mergeReceipt(EMPTY, receipt(), NOW);
const dir = () => mkdtempSync(join(tmpdir(), "oracle-maintenance-"));
const fixture = () => { const root = dir(); return { root, state: join(root, "maintenance.json"), input: join(root, "receipt.json"), cleanup: () => rmSync(root, { recursive: true, force: true }) }; };

for (const [name, change] of [
  ["extra prose", r => ({ ...r, note: "SECRET raw text" })],
  ["hostname", r => ({ ...r, hostname: "SECRET" })],
  ["path", r => ({ ...r, path: "/SECRET/archive.sqlite" })],
  ["check prose", r => ({ ...r, checks: [{ check: "capture", status: "failed", detail: "SECRET" }] })],
  ["unknown enum", r => ({ ...r, checks: [{ check: "SECRET", status: "failed" }] })],
  ["invalid status", r => ({ ...r, checks: [{ check: "capture", status: "SECRET" }] })],
  ["duplicate", r => ({ ...r, checks: [...r.checks, ...r.checks] })],
  ["future", r => ({ ...r, observedAt: "2026-11-02T00:00:00.000Z" })],
  ["invalid calendar", r => ({ ...r, observedAt: "2026-02-30T00:00:00.000Z" })],
  ["excess lifetime", r => ({ ...r, validUntil: "2026-12-02T20:00:00.000Z" })],
  ["empty", r => ({ ...r, checks: [] })],
]) test(`receipt rejects ${name} without echoing input`, () => {
  assert.throws(() => validateReceipt(change(receipt()), NOW), e => /invalid maintenance metadata/.test(e.message) && !e.message.includes("SECRET"));
});

test("idempotence, stable keys, no mutation and missing checks preserve active findings", () => {
  const s = failed(), before = JSON.stringify(s);
  assert.deepEqual(mergeReceipt(s, receipt(), NOW), s);
  const other = mergeReceipt(s, receipt("ok", undefined, undefined, "integrity"), NOW);
  assert.equal(other.checks.find(x => x.check === "capture").active, true);
  assert.equal(JSON.stringify(s), before);
  assert.equal(other.checks.length, 2);
});
test("unknown and stale ok do not recover; fresh newer ok does; recurrence reopens", () => {
  let s = failed();
  s = mergeReceipt(s, receipt("unknown", "2026-11-01T20:30:00.000Z"), NOW);
  assert.equal(s.checks[0].active, true);
  s = mergeReceipt(s, receipt("ok", "2026-11-01T21:00:00.000Z", "2026-11-01T22:00:00.000Z"), NOW);
  assert.equal(s.checks[0].active, true);
  assert.match(renderMaintenance(s, { now: NOW }), /OPEN \| stale/);
  s = mergeReceipt(s, receipt("ok", "2026-11-01T22:30:00.000Z"), NOW);
  assert.equal(s.checks[0].active, false);
  assert.equal(s.checks[0].recoveredAt, "2026-11-01T22:30:00.000Z");
  s = mergeReceipt(s, receipt("failed", "2026-11-01T23:00:00.000Z"), NOW);
  assert.equal(s.checks[0].active, true);
  assert.equal(s.checks[0].firstFailure, "2026-11-01T23:00:00.000Z");
  assert.equal(s.checks[0].recoveredAt, null);
});
test("older and contradictory equal-time receipts cannot overwrite state", () => {
  assert.throws(() => mergeReceipt(failed(), receipt("ok"), NOW));
  assert.throws(() => mergeReceipt(failed(), receipt("ok", "2026-11-01T19:00:00.000Z"), NOW));
});
test("state is revalidated before rendering; no arbitrary saved strings", () => {
  assert.throws(() => renderMaintenance({ ...failed(), note: "SECRET" }));
  const s = failed(); s.checks[0].firstFailure = "SECRET";
  assert.throws(() => renderMaintenance(s));
  assert.throws(() => validateMaintenance({ version: 1, checks: [{ ...failed().checks[0], active: false }] }));
});
test("clock skew and stale healthy evidence render unknown, not healthy", () => {
  const s = mergeReceipt(EMPTY, receipt("ok"), NOW);
  assert.match(renderMaintenance(s, { now: new Date("2026-11-01T19:00:00.000Z") }), /unknown \| unknown \(clock skew\)/);
  assert.match(renderMaintenance(s, { now: new Date("2026-11-03T00:00:00.000Z") }), /unknown \| stale/);
  assert.match(renderMaintenance(s, { now: NOW }), /backup \| unknown \| not supplied/);
});
test("bounded reader rejects large/nonregular/symlink/malformed inputs without excerpts", () => {
  const f = fixture(); try {
    writeFileSync(f.input, "SECRET".repeat(2000)); assert.throws(() => readMetadata(f.input), /invalid maintenance metadata/);
    writeFileSync(f.input, "SECRET broken JSON"); assert.throws(() => readMetadata(f.input), e => !e.message.includes("SECRET"));
    assert.throws(() => readMetadata(f.root));
    const link = join(f.root, "link.json"); symlinkSync(f.input, link); assert.throws(() => readMetadata(link));
  } finally { f.cleanup(); }
});
test("explicit import is atomic private state, dry-run writes nothing; corrupt state fails closed", () => {
  const f = fixture(); try {
    writeFileSync(f.input, JSON.stringify(receipt()));
    const preview = importReceipt(f.input, { stateFile: f.state, now: NOW, dryRun: true });
    assert.equal(existsSync(f.state), false);
    assert.deepEqual(importReceipt(f.input, { stateFile: f.state, now: NOW }), preview);
    assert.equal(statSync(f.state).mode & 0o777, 0o600);
    const bytes = readFileSync(f.state, "utf8");
    writeFileSync(f.input, JSON.stringify({ ...receipt(), extra: "SECRET" }));
    assert.throws(() => importReceipt(f.input, { stateFile: f.state, now: NOW }));
    assert.equal(readFileSync(f.state, "utf8"), bytes);
    writeFileSync(f.state, "SECRET"); assert.throws(() => readMaintenance(f.state));
  } finally { f.cleanup(); }
});
test("CLI shares lessons lock and dry-run does not acquire it", async () => {
  const f = fixture(); const output = []; let acquired = 0, released = 0;
  const lockFn = () => ({ acquire: () => { acquired++; return { ok: true }; }, release: () => released++ });
  try {
    writeFileSync(f.input, JSON.stringify(receipt()));
    const deps = { maintenanceFile: f.state, now: NOW, lockFn, out: s => output.push(s) };
    await lessonsMain("maintenance-import", { file: f.input, "dry-run": true }, (o,k) => o[k], deps);
    assert.equal(acquired, 0); assert.equal(existsSync(f.state), false);
    await lessonsMain("maintenance-import", { file: f.input }, (o,k) => o[k], deps);
    assert.equal(acquired, 1); assert.equal(released, 1);
    const prior = readFileSync(f.state, "utf8");
    const code = await lessonsMain("maintenance-import", { file: f.input }, (o,k) => o[k], { ...deps, lockFn: () => ({ acquire: () => ({ ok: false }), release: () => assert.fail("not owner") }) });
    assert.equal(code, 1); assert.equal(readFileSync(f.state, "utf8"), prior);
    assert.ok(!output.join(" ").includes(f.input));
  } finally { f.cleanup(); }
});

function harness(f, initialPr = null) {
  const calls = []; let pr = initialPr; const nights = {};
  const cfg = { ...loadConfig(), lessons: { ...loadConfig().lessons, hour: 0 } };
  const git = args => {
    calls.push(["git", ...args]);
    if (args[0] === "status") return "M lessons/MAINTENANCE.md";
    if (args[0] === "rev-parse" && args.includes("--verify") && !pr) throw new Error("no remote branch");
    if (args[0] === "rev-parse") return "a".repeat(40);
    return "";
  };
  const client = {
    as: "api-oracle[bot]",
    findPr: async () => pr,
    createDraftPr: async args => { calls.push(["create", args]); pr = { number: 7, state: "open", draft: true, createdAt: NOW.toISOString(), url: "https://example.invalid/7" }; return pr; },
    updatePrBody: async (n,body) => { calls.push(["update", n, body]); return pr; },
  };
  const deps = { cfg, maintenanceFile: f.state, worktree: f.root, candidatesDir: join(f.root, "candidates"), nights,
    lock: { acquire: () => ({ ok: true }), release() {} }, saveNights() {}, saveCursor() {}, git, client,
    collect: { briefs: [], ledger: [], seen: {}, previouslySeen: [], verdicts: [] }, op: () => assert.fail("no provider calls") };
  return { calls, deps, nights, setPr: p => { pr = p; } };
}

test("maintenance-only nights land no-spend commits in the same PR; missing archive inputs stay empty", async () => {
  const f = fixture(); try {
    const h = harness(f);
    assert.equal((await lessonsTick({ now: NOW, deps: h.deps })).status, "empty");
    assert.equal(h.calls.length, 0);
    writeFileSync(f.input, JSON.stringify(receipt())); importReceipt(f.input, { stateFile: f.state, now: NOW });
    const first = await lessonsTick({ now: NOW, force: true, deps: h.deps });
    assert.equal(first.status, "landed"); assert.equal(first.fresh, true);
    assert.equal(h.calls.filter(c => c[0] === "create").length, 1);
    assert.match(readFileSync(join(f.root, MAINTENANCE_REPORT), "utf8"), /capture \| OPEN/);
    const next = await lessonsTick({ now: new Date("2026-11-02T23:05:00.000Z"), deps: h.deps });
    assert.equal(next.status, "landed"); assert.equal(next.fresh, false);
    assert.equal(h.calls.filter(c => c[0] === "create").length, 1);
    assert.equal(h.calls.filter(c => c[0] === "git" && c[1] === "commit").length, 2);
    assert.match(h.calls.filter(c => c[0] === "update").at(-1)[2], /capture \| OPEN \| stale/);
    assert.equal(readMaintenance(f.state).checks[0].active, true);
  } finally { f.cleanup(); }
});
for (const priorState of ["merged", "closed"]) test(`fresh PR after ${priorState} retains unresolved state`, async () => {
  const f = fixture(); try {
    writeFileSync(f.input, JSON.stringify(receipt())); importReceipt(f.input, { stateFile: f.state, now: NOW });
    const h = harness(f, { number: 1, state: priorState });
    assert.equal((await lessonsTick({ now: NOW, deps: h.deps })).fresh, true);
    assert.match(h.calls.find(c => c[0] === "create")[1].body, /capture \| OPEN/);
    assert.equal(readMaintenance(f.state).checks[0].active, true);
  } finally { f.cleanup(); }
});
test("age hold keeps current receipt evidence in body but creates no commit/PR/spend", async () => {
  const f = fixture(); try {
    writeFileSync(f.input, JSON.stringify(receipt())); importReceipt(f.input, { stateFile: f.state, now: NOW });
    const h = harness(f, { number: 1, state: "open", createdAt: "2026-10-18T00:00:00.000Z" });
    const r = await lessonsTick({ now: NOW, deps: h.deps });
    assert.equal(r.status, "held");
    const body = h.calls.find(c => c[0] === "update")[2];
    assert.match(body, /Publishing held/); assert.match(body, /2026-11-01T20:00:00.000Z/);
    assert.equal(h.calls.some(c => c[0] === "create" || (c[0] === "git" && ["commit", "push"].includes(c[1]))), false);
    assert.equal(existsSync(join(f.root, MAINTENANCE_REPORT)), false);
    assert.equal(readMaintenance(f.state).checks[0].active, true);
  } finally { f.cleanup(); }
});
test("pending distilled night uses current receipts; provider output cannot clear maintenance", async () => {
  const f = fixture(); try {
    writeFileSync(f.input, JSON.stringify(receipt())); importReceipt(f.input, { stateFile: f.state, now: NOW });
    const h = harness(f);
    h.nights["2026-10-31"] = { status: "distilled", items: [], summary: "Everything healthy", counts: {}, costUsd: 1 };
    const r = await lessonsTick({ now: NOW, scheduled: true, deps: h.deps });
    assert.equal(r.date, "2026-10-31"); assert.equal(r.status, "landed");
    assert.match(h.calls.find(c => c[0] === "create")[1].body, /capture \| OPEN/);
    assert.equal(readMaintenance(f.state).checks[0].active, true);
  } finally { f.cleanup(); }
});
test("dry-run shows maintenance but performs no lock, git, provider or state writes", async () => {
  const f = fixture(); try {
    writeFileSync(f.input, JSON.stringify(receipt())); importReceipt(f.input, { stateFile: f.state, now: NOW });
    const h = harness(f); h.deps.lock = { acquire: () => assert.fail("dry lock") };
    const before = readFileSync(f.state, "utf8");
    const r = await lessonsTick({ now: NOW, dryRun: true, deps: h.deps });
    assert.equal(r.status, "dry"); assert.match(r.maintenance, /capture \| OPEN/);
    assert.equal(h.calls.length, 0); assert.equal(readFileSync(f.state, "utf8"), before);
    assert.ok(!JSON.stringify(r.request).includes("Maintenance — archive"));
  } finally { f.cleanup(); }
});

test("known prior report plus lost state produces explicit unknown rather than silently disappearing", async () => {
  const f = fixture(); try {
    const h = harness(f);
    writeFileSync(f.input, JSON.stringify(receipt())); importReceipt(f.input, { stateFile: f.state, now: NOW });
    await lessonsTick({ now: NOW, deps: h.deps });
    rmSync(f.state);
    const next = await lessonsTick({ now: new Date("2026-11-02T23:05:00.000Z"), deps: h.deps });
    assert.equal(next.status, "landed");
    assert.match(h.calls.filter(c => c[0] === "update").at(-1)[2], /prior maintenance report exists but local receipt state is unavailable/);
    assert.match(readFileSync(join(f.root, MAINTENANCE_REPORT), "utf8"), /Prior findings are not resolved/);
    assert.equal(existsSync(f.state), false, "historical markdown is never adopted as source state");
  } finally { f.cleanup(); }
});


test("healthy fresh receipts keep quiet nights empty; recovery publishes once then stays quiet without wall-clock churn", async () => {
  const f = fixture(); try {
    const h = harness(f);
    writeFileSync(f.input, JSON.stringify(receipt("ok", "2026-11-01T20:00:00.000Z", "2026-11-06T20:00:00.000Z")));
    importReceipt(f.input, { stateFile: f.state, now: NOW });
    assert.equal(maintenanceNeedsPublish({ stateFile: f.state, worktree: f.root, now: NOW }), false);
    const quiet = await lessonsTick({ now: NOW, deps: h.deps });
    assert.equal(quiet.status, "empty");
    assert.equal(h.calls.length, 0);

    // Trigger an active failure on day 2, recover on day 3, and confirm day 4 stays quiet.
    writeFileSync(f.input, JSON.stringify(receipt("failed", "2026-11-02T20:00:00.000Z", "2026-11-06T20:00:00.000Z")));
    importReceipt(f.input, { stateFile: f.state, now: new Date("2026-11-02T23:05:00.000Z") });
    const opened = await lessonsTick({ now: new Date("2026-11-02T23:05:00.000Z"), deps: h.deps });
    assert.equal(opened.status, "landed");
    const committedOpen = readFileSync(join(f.root, MAINTENANCE_REPORT), "utf8");
    assert.doesNotMatch(committedOpen, /Report evaluated at:/);
    assert.match(h.calls.find(c => c[0] === "create")[1].body, /Report evaluated at:/);

    writeFileSync(f.input, JSON.stringify(receipt("ok", "2026-11-03T20:00:00.000Z", "2026-11-06T20:00:00.000Z")));
    importReceipt(f.input, { stateFile: f.state, now: new Date("2026-11-03T23:05:00.000Z") });
    const recovered = await lessonsTick({ now: new Date("2026-11-03T23:05:00.000Z"), deps: h.deps });
    assert.equal(recovered.status, "landed");
    const committedRecovered = readFileSync(join(f.root, MAINTENANCE_REPORT), "utf8");
    assert.match(committedRecovered, /capture \| recovered \| ok/);
    assert.doesNotMatch(committedRecovered, /Report evaluated at:/);

    const callsAfterRecovery = h.calls.length;
    const afterRecoveryQuiet = await lessonsTick({ now: new Date("2026-11-04T23:05:00.000Z"), deps: h.deps });
    assert.equal(afterRecoveryQuiet.status, "empty");
    assert.equal(h.calls.length, callsAfterRecovery);
  } finally { f.cleanup(); }
});

test("real local Git stacks two nights on one branch and keeps state after closed-PR rollover", async () => {
  const f = fixture(); try {
    const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }).trim();
    const remote = join(f.root, "remote.git"), seed = join(f.root, "seed"), worktree = join(f.root, "publisher");
    mkdirSync(seed);
    git(f.root, ["init", "--bare", remote]); git(seed, ["init", "-b", "main"]);
    git(seed, ["config", "user.name", "Offline test"]); git(seed, ["config", "user.email", "test@local.invalid"]);
    writeFileSync(join(seed, "README.md"), "Offline synthetic fixture\n");
    git(seed, ["add", "."]); git(seed, ["commit", "-m", "seed"]);
    git(seed, ["remote", "add", "origin", remote]); git(seed, ["push", "origin", "main"]);
    ensureWorktree({ root: seed, path: worktree, git: (args,cwd) => git(cwd,args) });
    writeFileSync(f.input, JSON.stringify(receipt())); importReceipt(f.input, { stateFile: f.state, now: NOW });
    const h = harness(f); h.deps.worktree = worktree;
    h.deps.git = gitRunner(worktree, gitEnv({ gitIdentity: { name: "Offline test", email: "test@local.invalid" } }));
    assert.equal((await lessonsTick({ now: NOW, deps: h.deps })).status, "landed");
    assert.equal((await lessonsTick({ now: new Date("2026-11-02T23:05:00.000Z"), deps: h.deps })).status, "landed");
    assert.equal(h.calls.filter(c => c[0] === "create").length, 1);
    assert.equal(git(remote, ["rev-list", "--count", "main..oracle/lessons"]), "2");
    assert.deepEqual(git(remote, ["for-each-ref", "--format=%(refname)", "refs/heads"]).split("\n"), ["refs/heads/main", "refs/heads/oracle/lessons"]);
    assert.match(git(remote, ["show", "oracle/lessons:lessons/MAINTENANCE.md"]), /capture \| OPEN \| stale/);
    h.setPr({ number: 7, state: "closed" });
    assert.equal((await lessonsTick({ now: new Date("2026-11-03T23:05:00.000Z"), deps: h.deps })).status, "landed");
    assert.equal(h.calls.filter(c => c[0] === "create").length, 2, "new PR only after owner closed the old one");
    assert.equal(git(remote, ["rev-list", "--count", "main..oracle/lessons"]), "1");
    assert.match(git(remote, ["show", "oracle/lessons:lessons/MAINTENANCE.md"]), /capture \| OPEN \| stale/);
    assert.equal(readMaintenance(f.state).checks[0].active, true);

    // Closed unmerged PR + fresh healthy recovery before next run: must still
    // publish the recovered report on the fresh rolling PR, then stay quiet.
    h.setPr({ number: 7, state: "closed" });
    writeFileSync(f.input, JSON.stringify(receipt("ok", "2026-11-04T20:00:00.000Z", "2026-11-08T20:00:00.000Z")));
    importReceipt(f.input, { stateFile: f.state, now: new Date("2026-11-04T23:05:00.000Z") });
    const recoveredRollover = await lessonsTick({ now: new Date("2026-11-04T23:05:00.000Z"), deps: h.deps });
    assert.equal(recoveredRollover.status, "landed");
    assert.equal(recoveredRollover.fresh, true);
    assert.match(git(remote, ["show", "oracle/lessons:lessons/MAINTENANCE.md"]), /capture \| recovered \| ok/);
    assert.equal((await lessonsTick({ now: new Date("2026-11-05T23:05:00.000Z"), deps: h.deps })).status, "empty");

    // Combined state loss + closed unmerged PR rollover: origin/main has no
    // lessons/MAINTENANCE.md, yet the UNKNOWN notice must still survive branch reset.
    rmSync(f.state);
    h.setPr({ number: 7, state: "closed" });
    const lostRollover = await lessonsTick({ now: new Date("2026-11-06T23:05:00.000Z"), deps: h.deps });
    assert.equal(lostRollover.status, "landed");
    assert.equal(lostRollover.fresh, true);
    assert.equal(h.calls.filter(c => c[0] === "create").length, 4);
    assert.match(git(remote, ["show", "oracle/lessons:lessons/MAINTENANCE.md"]), /prior maintenance report exists but local receipt state is unavailable/);
    assert.match(h.calls.filter(c => c[0] === "create").at(-1)[1].body, /Prior findings are not resolved/);
  } finally { f.cleanup(); }
});

test("ensureWorktree refuses a symlink checkout", () => {
  const root = dir();
  try {
    const seed = join(root, "seed");
    const target = join(root, "other-repo");
    const link = join(root, "linked-worktree");
    const calls = [];
    mkdirSync(seed);
    mkdirSync(join(target, ".git"), { recursive: true });
    symlinkSync(target, link);
    assert.throws(() => ensureWorktree({ root: seed, path: link, git: (args) => { calls.push(args); return ""; } }), /symlink/);
    const real = join(root, "real-worktree");
    mkdirSync(real);
    symlinkSync(join(target, ".git"), join(real, ".git"));
    assert.throws(() => ensureWorktree({ root: seed, path: real, git: (args) => { calls.push(args); return ""; } }), /symlink/);
    assert.equal(calls.length, 0);
    const normal = join(root, "normal");
    mkdirSync(normal);
    writeFileSync(join(normal, ".git"), "gitdir: /nowhere\n");
    assert.equal(ensureWorktree({ root: seed, path: normal, git: () => { throw new Error("must not recreate"); } }).created, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("unknown lessons PR state does not rewrite the branch", async () => {
  const facts = prFacts({ number: 9 });
  assert.equal(facts.state, "unknown");
  const plan = branchPlan(facts);
  assert.equal(plan.fresh, false);
  assert.equal(plan.blocked, true);
  assert.equal(branchPlan({ number: 3, state: "closed" }).fresh, true);
  assert.equal(branchPlan({ number: 4, state: "merged" }).fresh, true);
  assert.equal(branchPlan({ number: 5, state: "open", createdAt: "t" }).fresh, false);
  const git = [];
  const scratch = dir();
  try {
    const prepared = await prepareBranch({
      cfg: { lessons: { branch: "oracle/lessons", baseBranch: "main" } },
      worktree: join(scratch, "unused"),
      git: (args) => { git.push(args); return ""; },
      client: { findPr: async () => facts },
    });
    assert.equal(prepared.conflict, plan.why);
    assert.deepEqual(git, []);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test("lessons GitHub reads refuse redirects and drop upstream bodies", async () => {
  let seen;
  const fetchImpl = async (_url, init) => {
    seen = init;
    return { ok: false, status: 502, headers: { get() { return null; } }, text: async () => "secret-upstream-body" };
  };
  const client = githubClient({ token: "tok", ghRepo: "example-org/api-oracle", fetchImpl });
  await assert.rejects(client.findPr("oracle/lessons"), (err) => {
    assert.equal(seen.redirect, "error");
    assert.ok(seen.signal);
    assert.doesNotMatch(String(err.message), /secret-upstream-body/);
    return true;
  });
});
