import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runInProcessGroup, runSyncInProcessGroup } from "../src/process-group.mjs";
import { tree } from "./fixtures/feature-map-tree.mjs";

const posix = { skip: process.platform === "win32" };
const limits = { timeoutMs: 300, killGraceMs: 150 };

async function assertGone(t, output, count) {
  const pids = output.trim().split(/\s+/).map(Number);
  assert.equal(new Set(pids).size, count);
  for (const pid of pids) {
    assert.ok(Number.isInteger(pid) && pid > 1, `invalid PID: ${output}`);
    // init may take a moment to reap a killed grandchild.
    await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }), { timeout: 3000 });
  }
}

for (const run of [runInProcessGroup, runSyncInProcessGroup]) {
  test(`${run.name}: preserves status, streams, cwd, env and spawn errors`, posix, async () => {
    const r = await run("sh", ["-c", 'printf "%s" "$MARK"; printf err >&2; test -f process-group.mjs'], {
      cwd: join(import.meta.dirname, "../src"), env: { MARK: "ok" }, timeoutMs: 3000,
    });
    const expected = { status: 0, signal: null, stdout: "ok", stderr: "err", error: undefined };
    if (run === runInProcessGroup) Object.assign(expected, { timedOut: false, killedGroup: false });
    assert.deepEqual(r, expected);
    const missing = await run("./no-such-process-group-executable", []);
    assert.equal(missing.error.code, "ENOENT");
    assert.equal(missing.status, null);
  });

  test(`${run.name}: bounds both streams without truncating the helper envelope`, posix, async () => {
    const r = await run("sh", ["-c", "printf 1234; printf 56789 >&2"], { maxBuffer: 4 });
    assert.equal(r.stdout, "1234");
    assert.equal(r.stderr, "5678");
    assert.equal(r.error.code, "ENOBUFS");
  });

  test(`${run.name}: timeout kills a background grandchild`, posix, async (t) => {
    const r = await run("sh", ["-c", "sleep 30 & echo $!; wait"], limits);
    assert.equal(r.error?.code, "ETIMEDOUT");
    assert.equal(r.signal, "SIGTERM");
    if (run === runInProcessGroup) {
      assert.equal(r.timedOut, true);
      assert.equal(r.killedGroup, true);
    }
    await assertGone(t, r.stdout, 1);
  });

  test(`${run.name}: TERM-resistant shell and sleep receive SIGKILL after grace`, posix, async (t) => {
    const start = performance.now();
    const r = await run("sh", ["-c", 'trap "" TERM; sleep 30 & echo $$ $!; wait'], limits);
    assert.ok(performance.now() - start >= limits.timeoutMs + limits.killGraceMs - 10);
    assert.equal(r.signal, "SIGKILL");
    assert.equal(r.error?.code, "ETIMEDOUT");
    await assertGone(t, r.stdout, 2);
  });

  test(`${run.name}: leader exit and closed pipes do not cancel escalation`, posix, async (t) => {
    const cmd = '(trap "" TERM; exec sleep 30) >/dev/null 2>&1 & echo $$ $!; wait';
    const r = await run("sh", ["-c", cmd], limits);
    assert.equal(r.signal, "SIGTERM");
    assert.equal(r.error?.code, "ETIMEDOUT");
    await assertGone(t, r.stdout, 2);
  });

  test(`${run.name}: terminating only the caller also reaps the group`, posix, async (t) => {
    const root = await tree();
    t.after(() => rm(root, { recursive: true, force: true }));
    const module = new URL("../src/process-group.mjs", import.meta.url);
    const parent = spawn(process.execPath, ["--input-type=module", "-e", `
      import { ${run.name} as run } from ${JSON.stringify(module.href)};
      await run("sh", ["-c", 'trap "" TERM; sleep 30 & echo $$ $! > ready; wait'],
        { timeoutMs: 10000, killGraceMs: 100 });
    `], { cwd: root });
    t.after(() => { if (parent.exitCode === null && !parent.signalCode) parent.kill(); });
    const exited = once(parent, "exit");
    let pids;
    await t.waitFor(async () => {
      pids = await readFile(join(root, "ready"), "utf8");
      assert.match(pids, /^\d+ \d+\n$/);
    }, { timeout: 5000 });
    parent.kill("SIGTERM");
    assert.equal((await exited)[1], "SIGTERM");
    await assertGone(t, pids, 2);
  });
}

test("check-subprocess-guards rejects timed raw calls only in the guarded sources", async (t) => {
  const root = await tree({
    "src/gardener/deeper/probe.mjs": 'const quote = /"/;\nspawnSync("sh", build(args), {\n timeout: 123 });',
    "src/distill/verifier.js": 'cp.spawnSync("sh", [], { timeout });',
    "src/billing-collector.mjs": 'spawnSync(bin, args, { "timeout": 42 });',
    "src/process-group.mjs": 'spawnSync(bin, args, { timeout: 123 });',
    "src/gardener/safe.mjs": `spawnSync(bin, ["--wait", timeout, "x"]); runSyncInProcessGroup(bin, [], { timeout: 1 });
      // spawnSync(bin, [], { timeout: 2 })`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = "scripts/check-subprocess-guards.mjs";
  await copyFile(new URL(`../${script}`, import.meta.url), join(root, script));
  const r = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /gardener\/deeper\/probe.mjs:2/);
  assert.match(r.stderr, /distill\/verifier.js:1/);
  assert.match(r.stderr, /billing-collector.mjs:1/);
  assert.equal(r.stderr.match(/raw spawnSync with timeout/g)?.length, 3);
});
