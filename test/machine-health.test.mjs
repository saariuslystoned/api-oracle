import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { collectMac, parseProcesses, MAX_PROCESSES } from "../src/machine-health/collect.mjs";
import { detect, chainDepths, safePacket, LIMITS } from "../src/machine-health/detect.mjs";
import { activeCheckoutPaths } from "../src/night-research/collect.mjs";
import { sampleHealth, machineHealthMain, hasPendingMachineHealth, POLICY } from "../src/machine-health/index.mjs";
import { build } from "../src/lanes/index.mjs";
import { ticketFrom } from "../src/cli.mjs";
import { call as openaiCall } from "../src/providers/openai.mjs";

const time = Date.parse("2026-11-01T12:00:00.000Z");
const identity = (s) => createHash("sha256").update(s).digest("hex");
const proc = (pid, ppid = 0, changes = {}) => ({ pid, ppid, cpu: 0, rssMiB: 1, ageSeconds: 1, class: "computer-use", identity: identity("helper"), ...changes });
const snapshot = (processes = [proc(1)], changes = {}) => ({ observedAt: new Date(time).toISOString(), platform: "darwin", processes,
  logicalCpus: 18, totalMiB: 131072, freeMiB: 50000, pressure: "normal", swapMiB: 0, durationMs: 20, ...changes });
const chain = (n) => Array.from({ length: n }, (_, i) => proc(i + 1, i));
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "oracle-machine-health-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("native collection requests only fixed metadata fields and strips executable paths immediately", () => {
  const calls = [];
  const run = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    if (cmd === "/bin/ps") return " 3 2 45.1 1024 22-01:02:03 /private/project/SkyComputerUseClient\n 4 1 0 2048 02:10 /private/project/node\n";
    return args.at(-1) === "vm.swapusage" ? "total = 1024.00M  used = 12.50M free = 1011.50M" : "2\n";
  };
  const s = collectMac({ platform: "darwin", run, clock: () => time, system: { cpus: () => [1, 2], freemem: () => 100 * 1048576, totalmem: () => 1000 * 1048576 } });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].args, ["-axww", "-o", "pid=,ppid=,pcpu=,rss=,etime=,comm="]);
  for (const c of calls) {
    assert.equal(c.options.timeout, 3000);
    assert.equal(c.options.killSignal, "SIGKILL");
    assert.deepEqual(Object.keys(c.options.env).sort(), ["LC_ALL", "PATH"]);
    assert.equal(c.options.shell, undefined);
  }
  assert.equal(s.processes[0].ageSeconds, 22 * 86400 + 3723);
  assert.equal(s.processes[1].class, "javascript-runtime");
  assert.equal(s.pressure, "warning");
  assert.equal(s.swapMiB, 12.5);
  assert.ok(!JSON.stringify(s).includes("/private"));
});

test("collection fails closed without leaking child stderr and marks unavailable pressure unknown", () => {
  assert.throws(() => collectMac({ platform: "darwin", run: () => { throw new Error("secret child stderr"); } }), (e) => /bounded/.test(e.message) && !e.message.includes("secret"));
  const s = collectMac({ platform: "darwin", run: (cmd) => { if (cmd === "/bin/ps") return "1 0 0 1 00:01 /bin/app"; throw new Error("unavailable"); } });
  assert.equal(s.pressure, "unknown");
  assert.equal(s.swapMiB, null);
  assert.throws(() => collectMac({ platform: "linux" }), /macOS only/);
});

test("parser rejects empty, oversized, malformed and duplicate observations", () => {
  assert.throws(() => parseProcesses(""), /missing/);
  assert.throws(() => parseProcesses("x".repeat(8 * 1024 * 1024 + 1)), /too large/);
  assert.throws(() => parseProcesses("1 0 0 1 broken /bin/app"), /elapsed/);
  assert.throws(() => parseProcesses("1 0 0 1 00:01 app\n1 0 0 1 00:01 app"), /duplicate/);
  assert.throws(() => detect(snapshot(chain(MAX_PROCESSES + 1))), /bounds/);
});

test("detects a chain at eight before replaying 9000 nodes without recursive stack growth", () => {
  assert.equal(detect(snapshot(chain(7))).issues.length, 0);
  assert.equal(detect(snapshot(chain(8))).issues[0].depth, 8);
  const p = detect(snapshot(chain(9000).reverse()));
  assert.equal(p.issues.find((i) => i.kind === "same-executable-chain").depth, 9000);
  assert.equal(p.issues.find((i) => i.kind === "high-process-count").count, 9000);
  assert.ok(p.history.groups.length <= 64);
  assert.ok(JSON.stringify(safePacket(p)).length < 4096);
  assert.throws(() => chainDepths([proc(1, 2), proc(2, 1)]), /cyclic/);
});

test("large fleets, separate executables and deep unrelated ancestry are not claimed as one recursive chain", () => {
  const fleet = Array.from({ length: 2100 }, (_, i) => proc(i + 1, 0));
  assert.deepEqual(detect(snapshot(fleet)).issues.map((i) => i.kind), ["high-process-count"]);
  const distinct = chain(100).map((p, i) => ({ ...p, identity: identity(String(i)) }));
  assert.equal(detect(snapshot(distinct)).issues.length, 0);
  assert.equal(detect(snapshot(distinct)).history.groups.length, 64);
});

test("growth requires comparable recent history; a flat or stale sample is quiet", () => {
  const before = detect(snapshot([proc(1)])).history;
  const current = snapshot(Array.from({ length: 40 }, (_, i) => proc(i + 1)), { observedAt: new Date(time + 60000).toISOString() });
  assert.equal(detect(current, before).issues[0].kind, "rapid-process-growth");
  assert.equal(detect({ ...current, observedAt: new Date(time + 3600000).toISOString() }, before).issues.length, 0);
  assert.equal(detect(current, detect(current).history).issues.length, 0);
});

test("aged JavaScript runtimes are candidates only; low free RAM alone is quiet; pressure and swap growth are evidence", () => {
  const old = proc(1, 0, { class: "javascript-runtime", ageSeconds: 22 * 86400, rssMiB: 30000 });
  const r = detect(snapshot([old]));
  assert.equal(r.issues[0].kind, "aged-runtime-candidates");
  assert.equal(r.issues[0].rssMiB, 30000);
  const differentVersions = [1, 2, 3, 4].map((pid) => proc(pid, 0, { class: "javascript-runtime", ageSeconds: 8 * 86400, identity: identity(String(pid)) }));
  assert.equal(detect(snapshot(differentVersions)).issues[0].count, 4);
  assert.equal(detect(snapshot([proc(1)], { freeMiB: 1 })).issues.length, 0);
  assert.equal(detect(snapshot([proc(1)], { pressure: "critical" })).issues[0].kind, "memory-pressure");
  const previous = detect(snapshot()).history;
  const pressure = detect(snapshot([proc(1)], { swapMiB: 800, observedAt: new Date(time + 60000).toISOString() }), previous);
  assert.equal(pressure.issues[0].kind, "swap-growth");
});

test("provider boundary allowlists every value and ignores arbitrary nested text, paths and identity", () => {
  const report = detect(snapshot(chain(8)));
  report.secret = "DO_NOT_SEND";
  report.summary.command = "DO_NOT_SEND";
  report.issues[0].executable = "DO_NOT_SEND";
  const result = build("machine-health", { repo: "/private/DO_NOT_SEND", machineHealth: report }, { maxFindings: 8 });
  assert.ok(!JSON.stringify(result).includes("DO_NOT_SEND"));
  assert.ok(!result.user.includes("history"));
  assert.ok(!result.user.includes(identity("helper")));
  assert.equal(result.maxTokens, 2000);
  assert.match(result.system, /no live process identity/);
  assert.throws(() => safePacket({ ...report, observedAt: "DO_NOT_SEND" }), /identity/);
  assert.throws(() => safePacket({ ...report, issues: [{ kind: "DO_NOT_SEND", class: "other", severity: "high" }] }), /classification/);
  assert.throws(() => safePacket({ ...report, summary: { ...report.summary, processCount: "DO_NOT_SEND" } }), /number/);
  assert.throws(() => ticketFrom("machine-health", { _: [], file: ["/private/file"] }), /sanitized intake/);
});

test("the actual OpenAI adapter forwards an explicit output cap and leaves uncapped callers unchanged", async (t) => {
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    return { ok: true, text: async () => JSON.stringify({ output: [], usage: {} }) };
  });
  const payload = build("machine-health", { machineHealth: detect(snapshot(chain(8))) }, { maxFindings: 8 });
  await openaiCall({ ...payload, model: "test", apiKey: "synthetic" });
  assert.equal(bodies[0].max_output_tokens, 2000);
  await openaiCall({ model: "test", system: "test", user: "test", apiKey: "synthetic" });
  assert.equal("max_output_tokens" in bodies[1], false);
  await assert.rejects(openaiCall({ maxTokens: NaN }), /positive integer/);
  assert.equal(bodies.length, 2);
});

test("healthy samples are silent, spend nothing and throttle repeat sampling", (t) => {
  const stateDir = sandbox(t);
  const output = [];
  let calls = 0;
  const deps = { stateDir, now: () => time, collect: () => { calls++; return snapshot(); }, print: (m) => output.push(m), enqueue: () => assert.fail("unexpected queue"), pending: () => false };
  assert.equal(machineHealthMain(["sample"], { _: [], enqueue: true }, deps), 0);
  assert.deepEqual(output, []);
  assert.equal(sampleHealth({}, deps).status, "throttled");
  assert.equal(calls, 1);
  assert.throws(() => machineHealthMain(["sample"], { _: [], enqueue: ["yes"] }, deps), /usage/);
});

test("one incident queues a sanitized snapshot, unchanged local alert is quiet, and outstanding work blocks another", (t) => {
  const stateDir = sandbox(t);
  const queued = [];
  let now = time;
  const deps = { stateDir, now: () => now, collect: () => snapshot(chain(8), { observedAt: new Date(now).toISOString() }), enqueue: (q) => queued.push(q), pending: () => queued.length > 0 };
  const first = sampleHealth({ enqueue: true }, deps);
  assert.equal(first.notify, true);
  assert.equal(first.queueStatus, "queued");
  assert.equal(queued[0].lane, "machine-health");
  assert.ok(!JSON.stringify(queued[0].machineHealth).includes("identity"));
  now += 60000;
  const next = sampleHealth({ enqueue: true }, deps);
  assert.equal(next.notify, false);
  assert.equal(next.queueStatus, "cooldown");
  now += 3600000;
  assert.equal(sampleHealth({ enqueue: true }, deps).queueStatus, "pending-or-queue-limit");
  assert.equal(queued.length, 1);
  assert.ok(readFileSync(join(stateDir, "latest.json")).length < POLICY.maxStateBytes);
});

test("daily cap and crash reservation bound paid work independently of local alerts", (t) => {
  const stateDir = sandbox(t);
  let now = time;
  let calls = 0;
  const deps = { stateDir, now: () => now, collect: () => snapshot(chain(8), { observedAt: new Date(now).toISOString() }), enqueue: () => { calls++; }, pending: () => false };
  for (let i = 0; i < 4; i++) { assert.equal(sampleHealth({ enqueue: true }, deps).queueStatus, "queued"); now += 3600000; }
  assert.equal(sampleHealth({ enqueue: true }, deps).queueStatus, "daily-limit");
  assert.equal(calls, 4);
  now += 86400000;
  assert.throws(() => sampleHealth({ enqueue: true }, { ...deps, enqueue: () => { throw new Error("fake queue failure"); } }), /fake queue failure/);
  now += 60000;
  assert.equal(sampleHealth({ enqueue: true }, deps).queueStatus, "cooldown");
});

test("exclusive lock blocks nested collectors, failed collection releases own lock, corrupted state fails closed", (t) => {
  const stateDir = sandbox(t);
  const deps = { stateDir, now: () => time, collect: () => {
    assert.equal(sampleHealth({}, { stateDir, collect: () => assert.fail("recursive collect") }).status, "busy");
    throw new Error("fake collection failure");
  } };
  assert.throws(() => sampleHealth({}, deps), /fake collection failure/);
  assert.equal(sampleHealth({}, { ...deps, collect: () => snapshot() }).status, "healthy");
  writeFileSync(join(stateDir, "latest.json"), "broken");
  assert.throws(() => sampleHealth({}, { ...deps, now: () => time + 60000 }), /state unreadable/);
});

test("pending scan is bounded and checks running tickets without reading other ticket content", (t) => {
  const dir = sandbox(t);
  writeFileSync(join(dir, "ordinary.json"), "not JSON and must not be read");
  assert.equal(hasPendingMachineHealth(dir), false);
  mkdirSync(join(dir, "running"));
  writeFileSync(join(dir, "running", "machine-health-1.json"), "not read");
  assert.equal(hasPendingMachineHealth(dir), true);
  const another = sandbox(t);
  for (let i = 0; i < 514; i++) writeFileSync(join(another, `${i}.json`), "");
  assert.equal(hasPendingMachineHealth(another), true);
});

test("state reads reject symlinks and oversized data", (t) => {
  const dir = sandbox(t);
  const target = join(dir, "target");
  writeFileSync(target, "not read");
  symlinkSync(target, join(dir, "latest.json"));
  assert.throws(() => sampleHealth({}, { stateDir: dir, now: () => time, collect: () => assert.fail("no sample") }), /state unreadable/);
  rmSync(join(dir, "latest.json"));
  writeFileSync(join(dir, "latest.json"), "x".repeat(POLICY.maxStateBytes + 1));
  assert.throws(() => sampleHealth({}, { stateDir: dir, now: () => time, collect: () => assert.fail("no sample") }), /state unreadable/);
});

test("rapid growth hidden by truncated history is still detected", () => {
  const filler = Array.from({ length: LIMITS.maxGroups }, (_, i) => proc(i + 1, 0, { identity: identity(`busy-${i}`), rssMiB: 10 }));
  const sleeper = identity("sleeper");
  const before = detect(snapshot([...filler, proc(LIMITS.maxGroups + 1, 0, { identity: sleeper, rssMiB: 0.1 })])).history;
  assert.equal(before.groups.length, LIMITS.maxGroups);
  assert.equal(before.groups.some((g) => g.identity === sleeper), false);
  const burst = Array.from({ length: LIMITS.rapidGrowth + 8 }, (_, i) => proc(10_000 + i, 0, { identity: sleeper }));
  const grown = detect(snapshot([...filler, ...burst], { observedAt: new Date(time + 60_000).toISOString() }), before);
  const hit = grown.issues.find((i) => i.kind === "rapid-process-growth");
  assert.ok(hit, "a group dropped by the history cap must still count as growth");
  assert.ok(hit.growth >= LIMITS.rapidGrowth);
  const saturated = {
    observedAt: new Date(time).toISOString(),
    processCount: LIMITS.maxGroups,
    summedRssMiB: 1,
    swapMiB: 0,
    groups: Array.from({ length: LIMITS.maxGroups }, (_, i) => ({ identity: identity(`heavy-${i}`), count: 50 })),
  };
  const modest = snapshot(Array.from({ length: 40 }, (_, i) => proc(i + 1, 0, { identity: identity("newcomer") })), { observedAt: new Date(time + 60_000).toISOString() });
  assert.equal(detect(modest, saturated).issues.some((i) => i.kind === "rapid-process-growth"), false);
});

test("active checkout paths stay inside reposRoot", (t) => {
  const parent = sandbox(t);
  const root = join(parent, "repos");
  const outside = join(parent, "outside");
  mkdirSync(join(root, "acme", "widget"), { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, join(root, "acme", "escaped"));
  const found = activeCheckoutPaths({
    cfg: { watch: { prRepos: ["acme/widget", "../outside", "acme/escaped"] } },
    reposRoot: root,
  });
  assert.deepEqual(found, [join(root, "acme", "widget")]);
});
