// Synthetic Codex notify chains. Fixtures stop at PROCESS_CEILING so a
// forwarding regression cannot fork without bound. Payloads are discarded
// by the fakes and must not appear in records, wrapper text, or stdio.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  NOTIFY_CHAIN_MAX_DEPTH,
  inspectNotifyCommand,
  installCodexNotify,
  parseNotifyAssignment,
  renderCodexNotifyWrapper,
} from "../src/setup.mjs";

const PROCESS_CEILING = 8;
const TOKEN = "NOTIFY_PAYLOAD_TOKEN_7f3a";
const turnPayload = (type) => JSON.stringify({ type, token: TOKEN });

function nest(depth, leaf) {
  let argv = leaf;
  for (let i = 0; i < depth; i += 1) {
    argv = [`/tmp/wrap-${i}`, "--previous-notify", JSON.stringify(argv)];
  }
  return argv;
}

function writeFake(path, { name, record, count, bounceTarget = null }) {
  const source = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const ceiling = ${PROCESS_CEILING};
const countPath = ${JSON.stringify(count)};
const recordPath = ${JSON.stringify(record)};
const name = ${JSON.stringify(name)};
const bounceTarget = ${bounceTarget === null ? "null" : JSON.stringify(bounceTarget)};
let count = 0;
try { count = Number(readFileSync(countPath, "utf8")) || 0; } catch {}
count += 1;
writeFileSync(countPath, String(count));
if (count > ceiling) {
  appendFileSync(recordPath, "ceiling\\n");
  process.exit(0);
}
if (name === "hook") {
  try { readFileSync(0); } catch {}
}
appendFileSync(recordPath, name + "\\n");
if (count >= ceiling) process.exit(0);
const args = process.argv.slice(2);
if (bounceTarget) {
  const child = spawnSync(bounceTarget, args, { stdio: ["ignore", "inherit", "inherit"] });
  process.exit(child.status ?? 1);
}
let previous = null;
const forward = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--previous-notify" && i + 1 < args.length) {
    previous = JSON.parse(args[++i]);
    continue;
  }
  if (arg.startsWith("--previous-notify=")) {
    previous = JSON.parse(arg.slice("--previous-notify=".length));
    continue;
  }
  if (arg === "turn-ended") continue;
  forward.push(arg);
}
if (!Array.isArray(previous) || previous.length === 0) process.exit(0);
const child = spawnSync(previous[0], previous.slice(1).concat(forward), { stdio: ["ignore", "inherit", "inherit"] });
process.exit(child.status ?? 1);
`;
  writeFileSync(path, source, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "oracle-notify-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const stateDir = join(root, "state");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  const record = join(root, "record");
  const count = join(root, "count");
  writeFileSync(record, "");
  writeFileSync(count, "0");
  const wrapper = join(bin, "oracle-codex-notify");
  const paths = {
    root,
    bin,
    home,
    stateDir,
    record,
    count,
    config: join(home, ".codex", "config.toml"),
    wrapper,
    oracle: join(bin, "oracle"),
    legit: join(bin, "legit"),
    sky: join(bin, "SkyComputerUseClient"),
    env: {},
  };
  writeFake(paths.oracle, { name: "hook", record, count });
  writeFake(paths.legit, { name: "legit", record, count });
  writeFake(paths.sky, { name: "sky", record, count });
  return paths;
}

function reset(fx) {
  writeFileSync(fx.record, "");
  writeFileSync(fx.count, "0");
}

function recordOf(fx) {
  return readFileSync(fx.record, "utf8").split("\n").filter(Boolean);
}

function countOf(fx) {
  return Number(readFileSync(fx.count, "utf8"));
}

function deliver(argv, fx) {
  const result = spawnSync(argv[0], argv.slice(1), {
    encoding: "utf8",
    timeout: 10000,
    env: {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: fx.home,
      ...fx.env,
    },
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
  const combined = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  assert.equal(combined.includes(TOKEN), false, combined);
  return result;
}

function install(fx, extra = {}) {
  return installCodexNotify(fx.config, { wrapper: fx.wrapper, stateDir: fx.stateDir, ...extra });
}

function notifyLine(argv) {
  return `notify = ${JSON.stringify(argv)}`;
}

function backups(fx) {
  return readdirSync(join(fx.home, ".codex")).filter((name) => name.includes(".bak-oracle-"));
}

function assertClean(fx, extraPaths = []) {
  const blob = [
    readFileSync(fx.record, "utf8"),
    existsSync(fx.wrapper) ? readFileSync(fx.wrapper, "utf8") : "",
    existsSync(join(fx.stateDir, "codex-notify-forward.json")) ? readFileSync(join(fx.stateDir, "codex-notify-forward.json"), "utf8") : "",
    ...extraPaths.map((path) => readFileSync(path, "utf8")),
  ].join("\n");
  assert.equal(blob.includes(TOKEN), false);
  assert.equal(recordOf(fx).includes("ceiling"), false);
  assert.ok(countOf(fx) <= PROCESS_CEILING, `count ${countOf(fx)} exceeded ${PROCESS_CEILING}`);
}

test("chain inspection recognizes direct, nested, malformed, and deep self-reference", () => {
  const wrapper = "/tmp/oracle-codex-notify";
  assert.deepEqual(inspectNotifyCommand([wrapper], wrapper), { ok: true, self: true });
  assert.deepEqual(inspectNotifyCommand([`${wrapper}-helper`], wrapper), { ok: true, self: false });
  assert.deepEqual(inspectNotifyCommand([join("/tmp/bin/..", "oracle-codex-notify")], "/tmp/oracle-codex-notify"), { ok: true, self: true });
  const indirect = ["/tmp/SkyComputerUseClient", "turn-ended", "--previous-notify", JSON.stringify([wrapper])];
  assert.deepEqual(inspectNotifyCommand(indirect, wrapper), { ok: true, self: true });
  assert.equal(inspectNotifyCommand(nest(3, [wrapper]), wrapper).self, true);
  assert.equal(inspectNotifyCommand(nest(NOTIFY_CHAIN_MAX_DEPTH, [wrapper]), wrapper).self, true);
  assert.equal(inspectNotifyCommand(nest(NOTIFY_CHAIN_MAX_DEPTH, ["/tmp/legit"]), wrapper).ok, true);
  assert.deepEqual(inspectNotifyCommand(nest(NOTIFY_CHAIN_MAX_DEPTH + 1, ["/tmp/legit"]), wrapper), { ok: false, reason: "too-deep" });
  assert.deepEqual(inspectNotifyCommand(["/tmp/sky", "--previous-notify"], wrapper), { ok: false, reason: "malformed" });
  assert.deepEqual(inspectNotifyCommand(["/tmp/sky", "--previous-notify", "{"], wrapper), { ok: false, reason: "malformed" });
  assert.deepEqual(inspectNotifyCommand(["/tmp/sky", "--previous-notify", JSON.stringify({ not: "argv" })], wrapper), { ok: false, reason: "malformed" });
  assert.equal(inspectNotifyCommand(["/tmp/sky", `--previous-notify=${JSON.stringify([wrapper])}`], wrapper).self, true);
  assert.equal(inspectNotifyCommand(["/tmp/sky", "--previous-notify", JSON.stringify(wrapper)], wrapper).self, true);
  assert.equal(inspectNotifyCommand(["/tmp/sky", "--previous-notify", JSON.stringify("/tmp/legit")], wrapper).self, false);
  assert.deepEqual(parseNotifyAssignment("model = \"gpt\"\n"), { present: false });
  assert.equal(parseNotifyAssignment("notify = ['/tmp/legit']\n").ok, false);
  assert.equal(parseNotifyAssignment("notify = [1]\n").ok, false);
  assert.equal(parseNotifyAssignment(`notify = ${JSON.stringify(["/tmp/legit"])}\n`).ok, true);
});

test("the empty-forward wrapper template refuses re-entry", () => {
  const expected = renderCodexNotifyWrapper([]);
  assert.match(expected, /ORACLE_CODEX_NOTIFY_DEPTH/);
  assert.doesNotMatch(expected, /^exec /m);
  const templatePath = join(tmpdir(), `oracle-notify-template-${process.pid}.sh`);
  writeFileSync(templatePath, expected, { mode: 0o755 });
  const syntax = spawnSync("bash", ["-n", templatePath], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  rmSync(templatePath, { force: true });

  const quoted = renderCodexNotifyWrapper(["/tmp/a'b", "turn-ended"]);
  const quotedPath = join(tmpdir(), `oracle-notify-quote-${process.pid}.sh`);
  writeFileSync(quotedPath, quoted, { mode: 0o755 });
  try {
    const check = spawnSync("bash", ["-n", quotedPath], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
    assert.match(quoted, /a'\\''b/);
  } finally {
    rmSync(quotedPath, { force: true });
  }
});

test("fixture ceiling stops a self-calling notifier", () => {
  const fx = fixture();
  try {
    const looper = join(fx.bin, "looper");
    writeFake(looper, { name: "looper", record: fx.record, count: fx.count, bounceTarget: looper });
    deliver([looper, turnPayload("agent-turn-complete")], fx);
    assert.equal(countOf(fx), PROCESS_CEILING);
    assert.equal(recordOf(fx).length, PROCESS_CEILING);
    assert.deepEqual([...new Set(recordOf(fx))], ["looper"]);
    assertClean(fx);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("initial setup, outer wrap, repeated setup, and repeated delivery stay bounded", () => {
  const fx = fixture();
  try {
    writeFileSync(fx.config, `model = "gpt"\n${notifyLine([fx.legit])}\nsandbox = "read-only"\n`);
    const first = install(fx);
    assert.equal(first.changed, true);
    assert.deepEqual(first.forwards, [fx.legit]);
    const installed = readFileSync(fx.config, "utf8");
    assert.match(installed, /model = "gpt"/);
    assert.match(installed, /sandbox = "read-only"/);
    assert.match(installed, new RegExp(`notify = ${JSON.stringify([fx.wrapper]).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.equal(backups(fx).length, 1);
    const script = readFileSync(fx.wrapper, "utf8");
    assert.match(script, /ORACLE_CODEX_NOTIFY_DEPTH/);
    assert.match(script, new RegExp(fx.legit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(script.includes(fx.sky), false);
    assert.equal(script.includes(fx.wrapper), false);
    const syntax = spawnSync("bash", ["-n", fx.wrapper], { encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr);
    const directRepeat = install(fx);
    assert.equal(directRepeat.changed, false);
    assert.equal(directRepeat.why, "already installed");
    assert.deepEqual(directRepeat.forwards, [fx.legit]);
    assert.equal(backups(fx).length, 1);

    reset(fx);
    deliver([fx.wrapper, turnPayload("agent-turn-complete")], fx);
    assert.deepEqual(recordOf(fx), ["hook", "legit"]);
    assert.equal(countOf(fx), 2);

    reset(fx);
    deliver([fx.wrapper, turnPayload("other")], fx);
    assert.deepEqual(recordOf(fx), ["legit"]);

    const outer = [fx.sky, "turn-ended", "--previous-notify", JSON.stringify([fx.wrapper])];
    const wrapped = `model = "gpt"\n${notifyLine(outer)}\nsandbox = "read-only"\n`;
    writeFileSync(fx.config, wrapped);
    const forwardBefore = readFileSync(join(fx.stateDir, "codex-notify-forward.json"), "utf8");
    const wrapperBefore = readFileSync(fx.wrapper, "utf8");
    const again = install(fx);
    assert.equal(again.changed, false);
    assert.equal(again.why, "already installed");
    assert.deepEqual(again.forwards, [fx.legit]);
    assert.equal(readFileSync(fx.config, "utf8"), wrapped);
    assert.equal(readFileSync(fx.wrapper, "utf8"), wrapperBefore);
    assert.equal(readFileSync(join(fx.stateDir, "codex-notify-forward.json"), "utf8"), forwardBefore);
    assert.equal(backups(fx).length, 1);
    const third = install(fx);
    assert.equal(third.changed, false);
    assert.equal(readFileSync(fx.config, "utf8"), wrapped);

    reset(fx);
    deliver([...outer, turnPayload("agent-turn-complete")], fx);
    assert.deepEqual(recordOf(fx), ["sky", "hook", "legit"]);
    assert.equal(countOf(fx), 3);
    deliver([...outer, turnPayload("turn-ended")], fx);
    assert.deepEqual(recordOf(fx), ["sky", "hook", "legit", "sky", "hook", "legit"]);
    assert.equal(countOf(fx), 6);
    assertClean(fx, [fx.config]);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a legitimate outer chain is preserved and a later self-wrap does not replace it", () => {
  const fx = fixture();
  try {
    const prior = [fx.sky, "turn-ended", "--previous-notify", JSON.stringify([fx.legit])];
    writeFileSync(fx.config, `${notifyLine(prior)}\n`);
    const first = install(fx);
    assert.equal(first.changed, true);
    assert.deepEqual(first.forwards, prior);
    reset(fx);
    deliver([fx.wrapper, turnPayload("agent-turn-complete")], fx);
    assert.deepEqual(recordOf(fx), ["hook", "sky", "legit"]);
    assert.equal(countOf(fx), 3);

    const outer = [fx.sky, "turn-ended", "--previous-notify", JSON.stringify([fx.wrapper])];
    writeFileSync(fx.config, `${notifyLine(outer)}\n`);
    const kept = install(fx);
    assert.equal(kept.changed, false);
    assert.deepEqual(kept.forwards, prior);
    assert.equal(readFileSync(fx.config, "utf8"), `${notifyLine(outer)}\n`);
    reset(fx);
    deliver([...outer, turnPayload("turn-ended")], fx);
    assert.deepEqual(recordOf(fx), ["sky", "hook", "sky", "legit"]);
    assert.equal(countOf(fx), 4);
    assertClean(fx);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("self-reference is removed when no safe prior exists, including nested and poisoned forwards", () => {
  const fx = fixture();
  try {
    const outer = [fx.sky, "turn-ended", "--previous-notify", JSON.stringify([fx.wrapper])];
    const original = `${notifyLine(outer)}\n`;
    writeFileSync(fx.config, original);
    const removed = install(fx);
    assert.equal(removed.changed, true);
    assert.equal(removed.why, "removed self-reference");
    assert.deepEqual(removed.forwards, []);
    assert.equal(readFileSync(fx.config, "utf8"), original);
    assert.equal(readFileSync(fx.wrapper, "utf8").includes(fx.sky), false);
    assert.match(readFileSync(fx.wrapper, "utf8"), /^exit 0$/m);
    const repeat = install(fx);
    assert.equal(repeat.changed, false);
    reset(fx);
    deliver([...outer, turnPayload("agent-turn-complete")], fx);
    assert.deepEqual(recordOf(fx), ["sky", "hook"]);
    assert.equal(countOf(fx), 2);

    const nested = nest(3, [fx.wrapper]).map((part, index) => (index === 0 ? fx.sky : part));
    writeFileSync(fx.config, `${notifyLine(nested)}\n`);
    writeFileSync(join(fx.stateDir, "codex-notify-forward.json"), `${JSON.stringify({ forward: [fx.legit] }, null, 2)}\n`);
    const preserved = install(fx);
    assert.equal(preserved.why, "preserved prior notifier");
    assert.deepEqual(preserved.forwards, [fx.legit]);
    assert.equal(readFileSync(fx.config, "utf8"), `${notifyLine(nested)}\n`);
    reset(fx);
    deliver([fx.wrapper, turnPayload("agent-turn-complete")], fx);
    assert.deepEqual(recordOf(fx), ["hook", "legit"]);

    const poisoned = [fx.sky, "turn-ended", "--previous-notify", JSON.stringify([fx.wrapper])];
    writeFileSync(fx.config, `${notifyLine(poisoned)}\n`);
    writeFileSync(join(fx.stateDir, "codex-notify-forward.json"), `${JSON.stringify({ forward: poisoned }, null, 2)}\n`);
    const cleared = install(fx);
    assert.equal(cleared.why, "removed self-reference");
    assert.deepEqual(cleared.forwards, []);
    assert.equal(readFileSync(fx.wrapper, "utf8").includes(fx.sky), false);
    assertClean(fx);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("malformed, over-deep, and lookalike commands do not adopt a cycle", () => {
  const fx = fixture();
  try {
    const samples = [
      "notify = ['/tmp/legit']\n",
      "notify = [1]\n",
      "notify = [/tmp/unterminated\n",
      `${notifyLine([fx.sky, "--previous-notify"])}\n`,
      `${notifyLine([fx.sky, "--previous-notify", "{"])}\n`,
      `${notifyLine([fx.sky, "--previous-notify", JSON.stringify({ not: "argv" })])}\n`,
      `${notifyLine(nest(NOTIFY_CHAIN_MAX_DEPTH + 1, [fx.legit]))}\n`,
    ];
    for (const sample of samples) {
      rmSync(fx.wrapper, { force: true });
      rmSync(join(fx.stateDir, "codex-notify-forward.json"), { force: true });
      writeFileSync(fx.config, sample);
      const result = install(fx);
      assert.equal(result.changed, false, sample);
      assert.equal(readFileSync(fx.config, "utf8"), sample);
      assert.equal(existsSync(fx.wrapper), false, sample);
      assert.match(result.why, /malformed notify|notify chain too deep/);
    }

    const atLimit = nest(NOTIFY_CHAIN_MAX_DEPTH, [fx.legit]);
    atLimit[0] = fx.sky;
    writeFileSync(fx.config, `${notifyLine(atLimit)}\n`);
    const adopted = install(fx);
    assert.equal(adopted.changed, true);
    assert.deepEqual(adopted.forwards, atLimit);
    const check = spawnSync("bash", ["-n", fx.wrapper], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);

    rmSync(fx.wrapper, { force: true });
    const helper = join(fx.bin, "oracle-codex-notify-helper");
    writeFake(helper, { name: "helper", record: fx.record, count: fx.count });
    writeFileSync(fx.config, `${notifyLine([helper])}\n`);
    const lookalike = install(fx);
    assert.deepEqual(lookalike.forwards, [helper]);
    reset(fx);
    deliver([fx.wrapper, turnPayload("agent-turn-complete")], fx);
    assert.deepEqual(recordOf(fx), ["hook", "helper"]);
    assert.equal(countOf(fx), 2);

    const quoted = join(fx.bin, "a'b");
    writeFake(quoted, { name: "quoted", record: fx.record, count: fx.count });
    writeFileSync(fx.config, `${notifyLine([quoted, "turn-ended"])}\n`);
    install(fx);
    reset(fx);
    deliver([fx.wrapper, turnPayload("turn-ended")], fx);
    assert.deepEqual(recordOf(fx), ["hook", "quoted"]);
    assertClean(fx);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("re-entry and a bouncing forward stop without a second hook delivery", () => {
  const fx = fixture();
  try {
    writeFileSync(fx.config, `${notifyLine([fx.legit])}\n`);
    install(fx);
    reset(fx);
    fx.env = { ORACLE_CODEX_NOTIFY_DEPTH: "1" };
    const reentry = deliver([fx.wrapper, turnPayload("agent-turn-complete")], fx);
    fx.env = {};
    assert.equal(reentry.stdout, "");
    assert.equal(reentry.stderr, "");
    assert.deepEqual(recordOf(fx), []);
    assert.equal(countOf(fx), 0);

    const bounce = join(fx.bin, "bounce");
    writeFake(bounce, { name: "bounce", record: fx.record, count: fx.count, bounceTarget: fx.wrapper });
    writeFileSync(fx.config, `${notifyLine([bounce])}\n`);
    install(fx);
    reset(fx);
    deliver([fx.wrapper, turnPayload("agent-turn-complete")], fx);
    assert.deepEqual(recordOf(fx), ["hook", "bounce"]);
    assert.equal(countOf(fx), 2);
    assertClean(fx);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("missing codex config leaves the wrapper unwritten", () => {
  const fx = fixture();
  try {
    const result = install(fx);
    assert.equal(result.changed, false);
    assert.equal(result.why, "no codex config");
    assert.equal(existsSync(fx.wrapper), false);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
