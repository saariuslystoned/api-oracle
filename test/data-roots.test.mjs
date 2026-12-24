import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync, copyFileSync, existsSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { spawnSync, execFileSync } from "node:child_process";
import { ROOT, dataRoots } from "../src/config.mjs";

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oracle-roots-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = join(dir, "source-a");
  mkdirSync(join(old, "src"), { recursive: true });
  // A second real module root: defaults emulate a legacy source checkout.
  for (const name of ["config", "queue", "ledger", "brief"]) copyFileSync(join(ROOT, "src", `${name}.mjs`), join(old, "src", `${name}.mjs`));
  const state = join(old, "state"), runs = join(old, "runs");
  mkdirSync(state); mkdirSync(runs);
  return { dir, old, state, runs, env: { ORACLE_STATE_DIR: state, ORACLE_RUNS_DIR: runs } };
}
function mod(root, name) { return JSON.stringify(pathToFileURL(join(root, "src", `${name}.mjs`)).href); }
function child(code, env = {}, { input } = {}) {
  // Never inherit provider credentials, production roots or Node loader hooks.
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: "utf8", timeout: 15000, input,
  });
}
function ok(code, env) {
  const r = child(code, env);
  assert.equal(r.status, 0, r.stderr || r.error?.message);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}

test("data roots preserve defaults, require a complete existing absolute pair and reject unsafe paths without writes", (t) => {
  const f = fixture(t);
  assert.deepEqual(dataRoots({}, f.old), { stateDir: f.state, runsDir: f.runs, external: false });
  assert.deepEqual(dataRoots(f.env, ROOT), { stateDir: f.state, runsDir: f.runs, external: true });
  const link = join(f.dir, "link"); symlinkSync(f.old, link, "dir");
  const dangling = join(f.dir, "dangling"); symlinkSync(join(f.dir, "absent"), dangling, "dir");
  const file = join(f.dir, "file"); writeFileSync(file, "fixture");
  for (const bad of [undefined, "", " ", "relative", "~/state", "/", join(f.dir, "missing"), file, link, join(link, "state"), dangling, `${f.state}\n`]) {
    const env = { ...f.env, ORACLE_STATE_DIR: bad };
    assert.throws(() => dataRoots(env), /ORACLE_STATE_DIR/);
    const r = child(`import ${mod(ROOT, "config")};`, env);
    assert.notEqual(r.status, 0, `must fail at startup: ${String(bad)}`);
  }
  assert.throws(() => dataRoots({ ORACLE_STATE_DIR: f.state }), /ORACLE_RUNS_DIR/);
  assert.throws(() => dataRoots({ ORACLE_RUNS_DIR: f.runs }), /ORACLE_STATE_DIR/);
  for (const runs of [f.state, f.old]) assert.throws(() => dataRoots({ ...f.env, ORACLE_RUNS_DIR: runs }), /overlap/);
  assert.equal(existsSync(join(f.dir, "missing")), false);
});

test("two source roots and fresh restart/rollback processes share queue, ledger, closures and briefs without format migration", (t) => {
  const f = fixture(t);
  ok(`
    import { enqueue } from ${mod(f.old, "queue")};
    import { appendLedger, closeProvider } from ${mod(f.old, "ledger")};
    import { writeBrief } from ${mod(f.old, "brief")};
    const ticket = enqueue({ id: "continuity", lane: "verify-loop", ghRepo: "example-org/api-oracle" });
    appendLedger({ id: ticket.id, provider: "gemini", costUsd: 99.5 });
    closeProvider("gemini", "fixture quota", "2099-01-01");
    writeBrief({ ticket, decision: { provider: null, reasons: [] }, text: "VERDICT: offline fixture", costUsd: 0 });
  `);
  const ledgerBefore = readFileSync(join(f.state, "ledger.jsonl"), "utf8");
  const read = (root) => `
    import { pending } from ${mod(root, "queue")};
    import { readLedger, readClosures } from ${mod(root, "ledger")};
    import { listBriefs } from ${mod(root, "brief")};
    console.log(JSON.stringify({ pending: pending().map(t => t.id), ledger: readLedger(), closures: readClosures(), briefs: listBriefs().map(b => b.id) }));
  `;
  const legacy = ok(read(f.old));
  assert.deepEqual(ok(read(ROOT), f.env), legacy);
  assert.deepEqual(ok(read(ROOT), f.env), legacy); // new process restart
  ok(`import { claim, finish } from ${mod(ROOT, "queue")}; claim("continuity"); finish("continuity");`, f.env);
  const rollback = ok(read(f.old)); // default paths after reverting source routing
  assert.deepEqual(rollback.pending, []);
  assert.deepEqual(rollback.ledger, legacy.ledger);
  assert.deepEqual(rollback.briefs, ["continuity"]);
  assert.deepEqual(rollback.closures, legacy.closures);
  assert.equal(readFileSync(join(f.state, "ledger.jsonl"), "utf8"), ledgerBefore);
  assert.equal(existsSync(join(f.state, "queue/done/continuity.json")), true);
});

test("canonical roots retain approvals, nightly batch history, live locks and daily reservations across process/source restarts", (t) => {
  const f = fixture(t);
  for (const sub of ["guards", "lessons", "fix", "threads"]) mkdirSync(join(f.state, sub));
  const approval = { fixture: { approved: true, note: "owner fixture" } };
  const nights = { "2026-11-07": { status: "failed", failedBatchId: "fixture-paid-batch" } };
  writeFileSync(join(f.state, "guards/approvals.json"), JSON.stringify(approval));
  writeFileSync(join(f.state, "lessons/nights.json"), JSON.stringify(nights));
  writeFileSync(join(f.state, "fix/auto.lock"), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  const before = readFileSync(join(f.state, "lessons/nights.json"), "utf8");
  const check = `
    import assert from "node:assert/strict";
    import { readApprovals, APPROVALS_FILE } from ${mod(ROOT, "guards/approvals")};
    import { readNights, dueTonight, NIGHTS_FILE, LOCK_FILE } from ${mod(ROOT, "lessons/run")};
    import { readLock, lockHeld } from ${mod(ROOT, "locks")};
    import { STATE_DIR } from ${mod(ROOT, "config")};
    import { join } from "node:path";
    // The retired fix lane's legacy lock stays on disk untouched and readable.
    const AUTO_LOCK = join(STATE_DIR, "fix", "auto.lock");
    import { QUOTAS_FILE, reserveDailyQuota } from ${mod(ROOT, "quota")};
    import { THREADS_DIR } from ${mod(ROOT, "threads/collect")};
    assert.deepEqual(readApprovals(), ${JSON.stringify(approval)});
    assert.deepEqual(readNights(), ${JSON.stringify(nights)});
    assert.equal(dueTonight({ cfg: { lessons: { hour: 0 } }, nights: readNights(), date: "2026-11-07" }).due, false);
    assert.equal(lockHeld(readLock(AUTO_LOCK)), true);
    assert.equal(reserveDailyQuota({ kind: "fixPrs", cap: 5, countCompleted: () => 5 }).ok, false);
    assert.equal(reserveDailyQuota({ kind: "lessonFixPrs", cap: 3, countCompleted: () => 3 }).ok, false);
    assert.equal(reserveDailyQuota({ kind: "comments", cap: 1, id: "fixture", pid: ${process.pid} }).ok, true);
    console.log(JSON.stringify([APPROVALS_FILE, NIGHTS_FILE, LOCK_FILE, AUTO_LOCK, QUOTAS_FILE, THREADS_DIR]));
  `;
  const paths = ok(check, f.env);
  assert.ok(paths.every(p => p.startsWith(`${f.state}/`)));
  assert.deepEqual(ok(check, f.env), paths); // reservation reused, not reset
  assert.equal(readFileSync(join(f.state, "lessons/nights.json"), "utf8"), before);
  const refused = ok(`
    import { reserveDailyQuota } from ${mod(ROOT, "quota")};
    console.log(JSON.stringify(reserveDailyQuota({ kind: "comments", cap: 1, id: "other" }).ok));
  `, f.env);
  assert.equal(refused, false);
});

test("real hook handler writes to the canonical root and generated hook/launchd/systemd routing persists the pair", (t) => {
  const f = fixture(t);
  // Path quoting must survive a shell and service encoding without expansion.
  const state = join(f.dir, "state space 'quote % $literal &"); mkdirSync(state);
  const env = { ...f.env, ORACLE_STATE_DIR: state };
  const generated = ok(`
    import { codexStopCommand, setup, buildLaunchAgentPlist, buildSystemdUnit } from ${mod(ROOT, "setup")};
    import { mkdirSync, readFileSync } from "node:fs";
    import { join } from "node:path";
    const home = ${JSON.stringify(join(f.dir, "home"))};
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    setup({ home, osPlatform: "darwin", daemon: false, hooks: true, antigravity: true, codex: false, exec: () => {} });
    console.log(JSON.stringify({ command: codexStopCommand(),
      claude: JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")),
      plist: buildLaunchAgentPlist({ logOut: "fixture.log" }), unit: buildSystemdUnit({}) }));
  `, { ...env, HOME: join(f.dir, "home") });
  assert.match(generated.command, /ORACLE_STATE_DIR=/);
  assert.match(generated.plist, /<key>ORACLE_STATE_DIR<\/key>/);
  assert.ok(generated.plist.includes("&amp;"));
  assert.ok(generated.unit.includes("%%"));
  assert.ok(generated.claude.hooks.Stop[0].hooks[0].command.includes("ORACLE_RUNS_DIR="));
  // Real changed Git fixture: the hook must enqueue where the daemon reads.
  const repo = join(f.dir, "target"); mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: repo, stdio: "pipe" });
  git("init", "-b", "main");
  writeFileSync(join(repo, "fixture.txt"), "baseline\n");
  git("add", "fixture.txt"); git("commit", "-m", "baseline"); git("switch", "-c", "feature");
  writeFileSync(join(repo, "fixture.txt"), Array.from({ length: 50 }, (_, i) => `changed ${i}`).join("\n"));
  // No ambient path variables: generated command itself must carry them.
  const hook = spawnSync("/bin/sh", ["-c", generated.command], {
    env: { PATH: process.env.PATH, HOME: join(f.dir, "home") }, encoding: "utf8", timeout: 15000,
    input: JSON.stringify({ hook_event_name: "Stop", cwd: repo, session_id: "fixture-session", stop_hook_active: false }),
  });
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(hook.stdout.trim(), '{"continue":true}');
  assert.ok(readFileSync(join(state, "threads/stops.jsonl"), "utf8").includes("fixture-session"));
  const queued = ok(`import { pending } from ${mod(ROOT, "queue")}; console.log(JSON.stringify(pending()));`, env);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].lane, "diff-audit");
  assert.equal(queued[0].repo, repo);
  assert.equal(existsSync(join(f.dir, "state")), false);
});

test("scheduled Oracle children inherit canonical paths while provider/SDK access boundaries stay unchanged", (t) => {
  const f = fixture(t);
  const result = ok(`
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { spawnScheduledNightResearchPass } from ${mod(ROOT, "night-research/run")};
    import { childEnv } from ${mod(ROOT, "keys")};
    const found = [];
    function spawnFn(exe, args, options) {
      assert.equal(args[0], ${JSON.stringify(join(ROOT, "bin/oracle"))});
      const code = 'import { STATE_DIR, RUNS_DIR } from ' + ${JSON.stringify(mod(ROOT, "config"))} + '; console.log(JSON.stringify([STATE_DIR,RUNS_DIR]));';
      found.push(JSON.parse(execFileSync(exe, ["--input-type=module", "-e", code], { env: options.env, encoding: "utf8" })));
      return { pid: 12345, unref() {} };
    }
    const r = spawnScheduledNightResearchPass({ spawnFn, now: new Date("2026-11-08T12:00:00"), cfg: { nightResearch: { enabled: true, hour: 6 } } });
    assert.equal(r.spawned, true);
    assert.equal(childEnv("OPENAI_API_KEY", "synthetic").ORACLE_STATE_DIR, undefined);
    console.log(JSON.stringify(found));
  `, f.env);
  assert.deepEqual(result, [[f.state, f.runs]]);
});
