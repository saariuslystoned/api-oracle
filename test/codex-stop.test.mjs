// Native Codex Stop install and delivery. Fixtures use a temp HOME.
// Sky and the saved notifier are ceiling-bounded and must not run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, STATE_DIR } from "../src/config.mjs";
import { listBriefs } from "../src/brief.mjs";
import { CODEX_STOP_RESPONSE, handleCodexStop } from "../src/hooks.mjs";
import {
  CODEX_STOP_TIMEOUT_SEC,
  NOTIFY_CHAIN_MAX_DEPTH,
  codexStopCommand,
  configHasInlineHooks,
  installCodexStop,
  pruneHooks,
  setup,
} from "../src/setup.mjs";

const PROCESS_CEILING = 8;
const TOKEN = "STOP_PAYLOAD_TOKEN_7f3a";
const ORACLE = join(ROOT, "bin", "oracle");

function writeCeiling(path, record, count) {
  const source = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const ceiling = ${PROCESS_CEILING};
const countPath = ${JSON.stringify(count)};
const recordPath = ${JSON.stringify(record)};
let count = 0;
try { count = Number(readFileSync(countPath, "utf8")) || 0; } catch {}
count += 1;
writeFileSync(countPath, String(count));
appendFileSync(recordPath, "sky\\n");
if (count >= ceiling) process.exit(0);
const child = spawnSync(process.execPath, [process.argv[1]], { stdio: "ignore" });
process.exit(child.status ?? 1);
`;
  writeFileSync(path, source, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function nest(depth, leaf) {
  let argv = leaf;
  for (let i = 0; i < depth; i += 1) {
    argv = [`/tmp/wrap-${i}`, "--previous-notify", JSON.stringify(argv)];
  }
  return argv;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "oracle-codex-stop-"));
  const home = join(root, "home");
  const stateDir = join(root, "state");
  const bin = join(root, "bin");
  const serviceBin = join(root, "service-bin");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(serviceBin, { recursive: true });
  const record = join(root, "record");
  const count = join(root, "count");
  const serviceRecord = join(root, "service-record");
  writeFileSync(record, "");
  writeFileSync(count, "0");
  writeFileSync(serviceRecord, "");
  const sky = join(bin, "SkyComputerUseClient");
  const legit = join(bin, "legit-notify");
  const wrapper = join(bin, "oracle-codex-notify");
  writeCeiling(sky, record, count);
  writeFileSync(legit, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(wrapper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const service of ["launchctl", "systemctl"]) {
    writeFileSync(join(serviceBin, service), `#!/bin/sh
printf '%s %s\\n' ${JSON.stringify(service)} "$*" >> ${JSON.stringify(serviceRecord)}
exit 0
`, { mode: 0o755 });
  }
  chmodSync(legit, 0o755);
  chmodSync(wrapper, 0o755);
  const other = join(home, ".codex", "plugin-hooks.json");
  writeFileSync(other, "{\"kept\":true}\n");
  return {
    root,
    home,
    stateDir,
    sky,
    legit,
    wrapper,
    record,
    count,
    serviceBin,
    serviceRecord,
    other,
    config: join(home, ".codex", "config.toml"),
    hooks: join(home, ".codex", "hooks.json"),
    forward: join(stateDir, "codex-notify-forward.json"),
    oracleBin: join(bin, "oracle"),
  };
}

function install(fx, extra = {}) {
  return installCodexStop(fx.config, {
    hooksPath: fx.hooks,
    stateDir: fx.stateDir,
    wrapper: fx.wrapper,
    oracleBin: fx.oracleBin,
    ...extra,
  });
}

function stage(fx) {
  const result = install(fx);
  assert.equal(result.changed, true);
  assert.equal(result.hook, "installed");
  return result;
}

function notifyLine(argv) {
  return `notify = ${JSON.stringify(argv)}`;
}

function hooksOf(fx) {
  return JSON.parse(readFileSync(fx.hooks, "utf8"));
}

function stopCommands(fx) {
  return hooksOf(fx).hooks.Stop.flatMap((group) => group.hooks.map((handler) => handler.command));
}

function backups(fx) {
  return readdirSync(join(fx.home, ".codex")).filter((name) => name.includes(".bak-oracle-"));
}

const payload = (extra = {}) => ({
  hook_event_name: "Stop",
  session_id: "s",
  cwd: "/repo",
  turn_id: "turn-1",
  stop_hook_active: false,
  last_assistant_message: TOKEN,
  transcript_path: "/tmp/oracle-stop-transcript-absent",
  ...extra,
});

test("native Stop uses cwd, ignores transcript text, and answers continue", () => {
  const seen = [];
  const result = handleCodexStop(payload(), {
    onTurnEnd: (arg) => {
      seen.push(arg);
      return { enqueued: true, id: "t1" };
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].cwd, "/repo");
  assert.equal(seen[0].source, "codex");
  assert.equal(JSON.stringify(seen[0]).includes(TOKEN), false);
  assert.equal(JSON.stringify(seen[0]).includes("transcript"), false);
  assert.deepEqual(result.response, CODEX_STOP_RESPONSE);
  assert.equal(JSON.stringify(result.response), '{"continue":true}');
  assert.equal(Object.hasOwn(result.response, "decision"), false);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
});

test("a legacy notify payload adapts onto the same enqueue and does not continue the turn", () => {
  let cwd;
  const result = handleCodexStop({
    type: "turn-ended",
    cwd: "/legacy",
    transcript_path: "/tmp/oracle-stop-transcript-absent",
    last_assistant_message: TOKEN,
  }, {
    onTurnEnd: (arg) => {
      cwd = arg.cwd;
      return { enqueued: false, why: "on main" };
    },
  });
  assert.equal(cwd, "/legacy");
  assert.equal(result.why, "on main");
  assert.equal(JSON.stringify(result.response), '{"continue":true}');
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
  const skipped = handleCodexStop({ type: "task-complete", cwd: "/legacy" }, {
    onTurnEnd: () => { throw new Error("non turn payload was enqueued"); },
  });
  assert.equal(skipped.why, "not a turn end");
  const wrong = handleCodexStop(payload({ hook_event_name: "SessionEnd" }), {
    onTurnEnd: () => { throw new Error("wrong event was enqueued"); },
  });
  assert.equal(wrong.why, "not a Stop event");
});

test("repeated Stop delivery enqueues once and stop_hook_active does not enter the queue", () => {
  const tickets = [];
  const turn = {
    cfg: { policy: { diffAuditMinLines: 1 } },
    gitTop: () => "/repo",
    branch: () => "topic",
    currentDiff: () => ({ lines: 20, net: "diff --git a/f b/f\n@@ -1 +1 @@\n-a\n+bb\n", untracked: "" }),
    markers: () => ({}),
    writeMarkers: () => {},
    listBriefs: () => [],
    pending: () => tickets.map((ticket) => ({ ...ticket })),
    enqueue: (ticket) => {
      const stored = { id: "t1", createdAt: "2026-11-01T00:00:00.000Z", ...ticket };
      tickets.push(stored);
      return stored;
    },
  };
  const first = handleCodexStop(payload(), { turn });
  const second = handleCodexStop(payload({ turn_id: "turn-1" }), { turn });
  assert.equal(first.enqueued, true);
  assert.equal(second.enqueued, false);
  assert.equal(second.why, "already queued");
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].lane, "diff-audit");
  assert.equal(tickets[0].source, "codex");
  assert.equal(JSON.stringify(second.response), '{"continue":true}');
  const reentry = handleCodexStop(payload({ stop_hook_active: true }), {
    onTurnEnd: () => { throw new Error("reentry enqueued"); },
  });
  assert.equal(reentry.enqueued, false);
  assert.equal(reentry.why, "stop hook already active");
  assert.equal(JSON.stringify(reentry.response), '{"continue":true}');
  assert.equal(JSON.stringify(reentry).includes(TOKEN), false);
});

test("the Stop command stays inside a child-process ceiling and prints no payload", () => {
  const fx = fixture();
  try {
    const input = JSON.stringify(payload({ cwd: fx.root }));
    const run = () => spawnSync(process.execPath, [ORACLE, "hook", "codex-stop"], {
      input,
      encoding: "utf8",
      timeout: 5_000,
      env: {
        PATH: process.env.PATH,
        HOME: fx.home,
        ORACLE_NO_PROMPT: "1",
        ORACLE_HOOK_DEBUG: "1",
        ORACLE_UNAVAILABLE_PROVIDERS: "openai,anthropic,gemini",
      },
    });
    const first = run();
    const second = run();
    assert.equal(first.status, 0);
    assert.equal(second.status, 0);
    assert.equal(first.stdout, '{"continue":true}');
    assert.equal(second.stdout, '{"continue":true}');
    assert.equal(first.stdout.includes(TOKEN), false);
    assert.equal(second.stderr.includes(TOKEN), false);
    assert.match(first.stderr, /"enqueued":false/);
    assert.doesNotMatch(first.stdout, /"decision"/);
    assert.equal(readFileSync(fx.count, "utf8"), "0");
    assert.equal(readFileSync(fx.record, "utf8").includes(TOKEN), false);
    const log = join(STATE_DIR, "hooks.log");
    if (existsSync(log)) assert.equal(readFileSync(log, "utf8").includes(TOKEN), false);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("setup installs the Stop hook once and keeps an unrelated notifier and a second hook file", () => {
  const fx = fixture();
  const original = `model = "gpt"\n${notifyLine(["/tmp/unrelated-notify"])}\nsandbox = "read-only"\n`;
  writeFileSync(fx.config, original);
  try {
    const first = install(fx);
    const installed = readFileSync(fx.hooks, "utf8");
    const second = install(fx);
    assert.equal(first.changed, true);
    assert.equal(first.notify, "preserved");
    assert.equal(first.why, "installed codex stop hook");
    assert.equal(second.changed, false);
    assert.equal(second.why, "already installed");
    assert.equal(readFileSync(fx.config, "utf8"), original);
    assert.equal(readFileSync(fx.hooks, "utf8"), installed);
    assert.equal(readFileSync(fx.other, "utf8"), "{\"kept\":true}\n");
    assert.deepEqual(stopCommands(fx), [codexStopCommand(fx.oracleBin)]);
    assert.equal(hooksOf(fx).hooks.Stop[0].hooks[0].timeout, CODEX_STOP_TIMEOUT_SEC);
    assert.equal(backups(fx).length, 0);
    assert.equal(existsSync(fx.forward), false);
    assert.equal(readFileSync(fx.count, "utf8"), "0");
    assert.equal(installed.includes("SkyComputerUseClient"), false);
    assert.equal(installed.includes("dangerously-bypass-hook-trust"), false);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("an existing Stop hook and SessionStart hook stay beside the oracle hook", () => {
  const fx = fixture();
  const existing = {
    description: "kept",
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: "/tmp/session-hook", timeout: 10 }] }],
      Stop: [{ hooks: [{ type: "command", command: "/tmp/other-stop", timeout: 5 }] }],
    },
  };
  writeFileSync(fx.hooks, `${JSON.stringify(existing, null, 2)}\n`);
  writeFileSync(fx.config, "model = \"gpt\"\n");
  try {
    const first = install(fx);
    const text = readFileSync(fx.hooks, "utf8");
    const second = install(fx);
    const doc = hooksOf(fx);
    assert.equal(first.changed, true);
    assert.equal(second.changed, false);
    assert.equal(readFileSync(fx.hooks, "utf8"), text);
    assert.equal(doc.description, "kept");
    assert.deepEqual(doc.hooks.SessionStart, existing.hooks.SessionStart);
    assert.equal(doc.hooks.Stop[0].hooks[0].command, "/tmp/other-stop");
    assert.equal(doc.hooks.Stop[0].hooks[0].timeout, 5);
    assert.equal(doc.hooks.Stop[1].hooks[0].command, codexStopCommand(fx.oracleBin));
    assert.equal(doc.hooks.Stop.length, 2);
    assert.equal(backups(fx).length, 1);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a known oracle wrapper restores its saved notifier and does not run it", () => {
  const fx = fixture();
  const wrapperBefore = readFileSync(fx.wrapper, "utf8");
  writeFileSync(fx.config, `model = "gpt"\n${notifyLine([fx.wrapper])}\nsandbox = "read-only"\n`);
  writeFileSync(fx.forward, `${JSON.stringify({ forward: [fx.legit] }, null, 2)}\n`);
  const forwardBefore = readFileSync(fx.forward, "utf8");
  try {
    stage(fx);
    const result = install(fx, { cutover: true });
    assert.equal(result.notify, "restore");
    assert.equal(result.why, "restored prior notifier");
    assert.equal(readFileSync(fx.config, "utf8"), `model = "gpt"\n${notifyLine([fx.legit])}\nsandbox = "read-only"\n`);
    assert.equal(readFileSync(fx.forward, "utf8"), forwardBefore);
    assert.equal(readFileSync(fx.wrapper, "utf8"), wrapperBefore);
    assert.deepEqual(stopCommands(fx), [codexStopCommand(fx.oracleBin)]);
    assert.equal(readFileSync(fx.count, "utf8"), "0");
    assert.equal(readFileSync(fx.record, "utf8"), "");
    const again = install(fx);
    assert.equal(again.changed, false);
    assert.equal(again.notify, "preserved");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a known Sky chain loses the oracle link and Sky is not executed", () => {
  const fx = fixture();
  const outer = [fx.sky, "turn-ended", "--previous-notify", JSON.stringify([fx.wrapper])];
  writeFileSync(fx.config, `model = "gpt"\n${notifyLine(outer)}\n`);
  try {
    stage(fx);
    const result = install(fx, { cutover: true });
    assert.equal(result.notify, "restore");
    assert.equal(result.why, "unwound oracle notify wrapper");
    assert.equal(readFileSync(fx.config, "utf8"), `model = "gpt"\n${notifyLine([fx.sky, "turn-ended"])}\n`);
    assert.equal(stopCommands(fx)[0].includes("SkyComputerUseClient"), false);
    assert.equal(stopCommands(fx)[0].includes("previous-notify"), false);
    assert.equal(readFileSync(fx.count, "utf8"), "0");
    assert.equal(readFileSync(fx.record, "utf8"), "");
    assert.equal(install(fx).changed, false);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("an owned wrapper with an empty or self-referential forward is removed and not run", () => {
  const fx = fixture();
  try {
    writeFileSync(fx.config, `${notifyLine([fx.wrapper])}\n`);
    stage(fx);
    const removed = install(fx, { cutover: true });
    assert.equal(removed.notify, "remove");
    assert.equal(readFileSync(fx.config, "utf8"), "");
    assert.equal(readFileSync(fx.count, "utf8"), "0");
    rmSync(fx.hooks, { force: true });
    writeFileSync(fx.config, `${notifyLine([fx.wrapper])}\n`);
    writeFileSync(fx.forward, `${JSON.stringify({ forward: [fx.sky, "turn-ended", "--previous-notify", JSON.stringify([fx.wrapper])] }, null, 2)}\n`);
    stage(fx);
    const poisoned = install(fx, { cutover: true });
    assert.equal(poisoned.notify, "remove");
    assert.equal(readFileSync(fx.config, "utf8").includes("SkyComputerUseClient"), false);
    assert.equal(readFileSync(fx.config, "utf8").includes("notify"), false);
    assert.equal(readFileSync(fx.count, "utf8"), "0");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("ambiguous, malformed, deep, inline, and duplicate notify config is preserved", () => {
  const fx = fixture();
  const cases = [];
  const skyChain = [fx.sky, "turn-ended", "--previous-notify", JSON.stringify([fx.wrapper])];
  cases.push({
    name: "two candidates",
    config: `${notifyLine(skyChain)}\n`,
    forward: [fx.legit],
    hooks: null,
    why: "ambiguous notify chain",
  });
  cases.push({
    name: "malformed",
    config: "notify = ['/tmp/legit']\n",
    why: "malformed notify",
  });
  cases.push({
    name: "too deep",
    config: `${notifyLine(nest(NOTIFY_CHAIN_MAX_DEPTH + 1, [fx.wrapper]))}\n`,
    why: "notify chain too deep",
  });
  cases.push({
    name: "inline hooks",
    config: `model = "gpt"\n${notifyLine([fx.wrapper])}\n\n[hooks]\n\n[[hooks.Stop]]\n`,
    why: "inline hooks present",
  });
  cases.push({
    name: "quoted inline hooks",
    config: `model = "gpt"\n${notifyLine([fx.wrapper])}\n\n["hooks"."Stop"]\n\n[["hooks" . "SessionStart"]]\n`,
    why: "inline hooks present",
  });
  cases.push({
    name: "duplicate notify",
    config: `${notifyLine(["/tmp/a"])}\n${notifyLine(["/tmp/b"])}\n`,
    why: "ambiguous notify",
  });
  cases.push({
    name: "malformed hooks",
    config: `${notifyLine([fx.wrapper])}\n`,
    hooks: "{",
    why: "malformed hooks",
  });
  try {
    for (const item of cases) {
      rmSync(fx.hooks, { force: true });
      rmSync(fx.forward, { force: true });
      for (const name of backups(fx)) rmSync(join(fx.home, ".codex", name), { force: true });
      writeFileSync(fx.config, item.config);
      if (item.forward) writeFileSync(fx.forward, `${JSON.stringify({ forward: item.forward }, null, 2)}\n`);
      if (item.hooks != null) writeFileSync(fx.hooks, item.hooks);
      else if (item.name !== "inline hooks" && item.name !== "quoted inline hooks") stage(fx);
      const result = install(fx, { cutover: true });
      assert.equal(result.changed, false, item.name);
      assert.equal(result.why, item.why, item.name);
      assert.equal(result.hook, "refused", item.name);
      assert.equal(readFileSync(fx.config, "utf8"), item.config, item.name);
      if (item.hooks == null) {
        const staged = item.name !== "inline hooks" && item.name !== "quoted inline hooks";
        assert.equal(existsSync(fx.hooks), staged, item.name);
      }
      else assert.equal(readFileSync(fx.hooks, "utf8"), item.hooks, item.name);
      assert.equal(backups(fx).length, 0, item.name);
    }
    assert.equal(readFileSync(fx.count, "utf8"), "0");
    assert.equal(readFileSync(fx.record, "utf8"), "");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("setup does not rewrite the repo wrapper or execute a notifier", () => {
  const fx = fixture();
  const repoWrapper = join(ROOT, "bin", "oracle-codex-notify");
  const before = readFileSync(repoWrapper, "utf8");
  writeFileSync(fx.config, "model = \"gpt\"\n");
  try {
    const out = setup({
      hooks: false,
      antigravity: false,
      daemon: false,
      codex: true,
      home: fx.home,
      stateDir: fx.stateDir,
      exec: () => { throw new Error("setup executed a child"); },
    });
    assert.equal(out.codex.changed, true);
    assert.equal(out.codex.hook, "installed");
    assert.equal(readFileSync(repoWrapper, "utf8"), before);
    assert.equal(readFileSync(join(fx.home, ".codex", "hooks.json"), "utf8").includes(codexStopCommand(ORACLE)), true);
    assert.equal(readFileSync(fx.count, "utf8"), "0");
    assert.equal(readFileSync(fx.other, "utf8"), "{\"kept\":true}\n");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("cutover refuses without an unchanged staged Stop hook", () => {
  const fx = fixture();
  const original = `model = "gpt"\n${notifyLine([fx.wrapper])}\n`;
  try {
    writeFileSync(fx.config, original);
    const missing = install(fx, { cutover: true });
    assert.equal(missing.changed, false);
    assert.equal(missing.why, "codex stop hook not staged unchanged");
    assert.equal(readFileSync(fx.config, "utf8"), original);
    stage(fx);
    const altered = JSON.parse(readFileSync(fx.hooks, "utf8"));
    altered.hooks.Stop[0].hooks[0].timeout = CODEX_STOP_TIMEOUT_SEC + 1;
    writeFileSync(fx.hooks, `${JSON.stringify(altered, null, 2)}\n`);
    const refused = install(fx, { cutover: true });
    assert.equal(refused.changed, false);
    assert.equal(refused.why, "codex stop hook not staged unchanged");
    assert.equal(readFileSync(fx.config, "utf8"), original);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("setup help is raw-argv read-only and conflicting cutover modes fail first", () => {
  const fx = fixture();
  try {
    const helpArgs = [
      ["setup", "--help"],
      ["setup", "-h"],
      ["setup", "--no-daemon", "--help"],
      ["setup", "--codex-cutover", "-h"],
      ["setup", "--no-hooks", "--no-codex", "--no-antigravity", "-h"],
    ];
    for (const args of helpArgs) {
      const result = spawnSync(process.execPath, [ORACLE, ...args], {
        encoding: "utf8",
        timeout: 5_000,
        env: { PATH: fx.serviceBin, HOME: fx.home },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /oracle setup/);
      assert.equal(result.stderr, "");
    }
    assert.deepEqual(readdirSync(fx.home, { withFileTypes: true }).map((entry) => entry.name), [".codex"]);
    assert.equal(existsSync(join(fx.home, ".codex", "hooks.json")), false);
    assert.equal(existsSync(join(fx.home, ".codex", "config.toml")), false);
    assert.equal(readFileSync(fx.serviceRecord, "utf8"), "");

    for (const args of [
      ["setup", "--codex-cutover", "--no-codex"],
      ["setup", "--codex-cutover", "--service-account-only"],
    ]) {
      const conflict = spawnSync(process.execPath, [ORACLE, ...args], {
        encoding: "utf8",
        timeout: 5_000,
        env: { PATH: fx.serviceBin, HOME: fx.home },
      });
      assert.equal(conflict.status, 1, args.join(" "));
      assert.match(conflict.stderr, /cannot be combined/, args.join(" "));
    }
    assert.equal(readFileSync(fx.serviceRecord, "utf8"), "");
    assert.equal(existsSync(join(fx.home, "Library")), false);
    assert.throws(
      () => setup({ serviceAccountOnly: true, codexCutover: true, home: fx.home, stateDir: fx.stateDir, exec: () => { throw new Error("service called"); } }),
      /cannot be combined/,
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a Stop command with a space and a single quote in its path runs and stays idempotent", () => {
  const fx = fixture();
  const dir = join(fx.root, "o'oracle tools");
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "oracle");
  const record = join(fx.root, "marker");
  writeFileSync(record, "");
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(record)}, "HOOK_PATH_OK\\n");
process.stdout.write("HOOK_PATH_OK\\n");
`, { mode: 0o755 });
  chmodSync(bin, 0o755);
  const run = (command) => spawnSync("/bin/sh", ["-c", command], {
    encoding: "utf8",
    timeout: 5_000,
  });
  try {
    const command = codexStopCommand(bin);
    assert.notEqual(command, `${bin} hook codex-stop`);
    const direct = run(command);
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(direct.stdout, "HOOK_PATH_OK\n");
    writeFileSync(fx.config, "model = \"gpt\"\n");
    const installed = installCodexStop(fx.config, {
      hooksPath: fx.hooks,
      stateDir: fx.stateDir,
      wrapper: fx.wrapper,
      oracleBin: bin,
    });
    const again = installCodexStop(fx.config, {
      hooksPath: fx.hooks,
      stateDir: fx.stateDir,
      wrapper: fx.wrapper,
      oracleBin: bin,
    });
    assert.equal(installed.changed, true);
    assert.equal(again.changed, false);
    assert.equal(again.why, "already installed");
    assert.deepEqual(stopCommands(fx), [command]);
    const stored = run(stopCommands(fx)[0]);
    assert.equal(stored.status, 0, stored.stderr);
    assert.equal(stored.stdout, "HOOK_PATH_OK\n");
    const unquoted = {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "/tmp/session-hook", timeout: 10 }] }],
        Stop: [
          { hooks: [{ type: "command", command: "/tmp/other-stop", timeout: 5 }] },
          { hooks: [{ type: "command", command: `${bin} hook codex-stop`, timeout: CODEX_STOP_TIMEOUT_SEC }] },
        ],
      },
    };
    writeFileSync(fx.hooks, `${JSON.stringify(unquoted, null, 2)}\n`);
    const repaired = installCodexStop(fx.config, {
      hooksPath: fx.hooks,
      stateDir: fx.stateDir,
      wrapper: fx.wrapper,
      oracleBin: bin,
    });
    const settled = installCodexStop(fx.config, {
      hooksPath: fx.hooks,
      stateDir: fx.stateDir,
      wrapper: fx.wrapper,
      oracleBin: bin,
    });
    const doc = hooksOf(fx);
    assert.equal(repaired.changed, true);
    assert.equal(settled.changed, false);
    assert.equal(settled.why, "already installed");
    assert.deepEqual(doc.hooks.SessionStart, unquoted.hooks.SessionStart);
    assert.equal(doc.hooks.Stop[0].hooks[0].command, "/tmp/other-stop");
    assert.equal(doc.hooks.Stop[1].hooks[0].command, command);
    assert.equal(doc.hooks.Stop.length, 2);
    const rewritten = run(doc.hooks.Stop[1].hooks[0].command);
    assert.equal(rewritten.status, 0, rewritten.stderr);
    assert.equal(rewritten.stdout, "HOOK_PATH_OK\n");
    assert.equal(readFileSync(record, "utf8"), "HOOK_PATH_OK\n".repeat(3));
    assert.equal(readFileSync(fx.count, "utf8"), "0");
    assert.equal(readFileSync(fx.record, "utf8"), "");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("disabled native hooks policy is preserved and does not install a hooks file", () => {
  const fx = fixture();
  const cases = [
    "hooks = false\nmodel = \"gpt\"\n",
    "codex_hooks = false\nmodel = \"gpt\"\n",
    "[features]\nhooks = false\n",
    "[features]\ncodex_hooks = false\n",
    "features.hooks = false\n",
    "features.codex_hooks = false\n",
    "[features]\n\"hooks\" = false\n",
    "[features]\n'codex_hooks' = false\n",
    'features = { "hooks" = false }\n',
    "features = { codex_hooks = false }\n",
    "features = { codex_hooks = true, hooks = false }\n",
    "features = { 'hooks' = false, \"codex_hooks\" = true }\n",
    'features = { hooks = "true" }\n',
  ];
  try {
    for (const config of cases) {
      rmSync(fx.hooks, { force: true });
      writeFileSync(fx.config, config);
      const result = install(fx);
      assert.equal(result.changed, false, config);
      assert.equal(result.why, "native hooks disabled", config);
      assert.equal(result.hook, "refused", config);
      assert.equal(readFileSync(fx.config, "utf8"), config);
      assert.equal(existsSync(fx.hooks), false, config);
      assert.equal(backups(fx).length, 0, config);
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("enabled native hooks forms install and remain idempotent", () => {
  const fx = fixture();
  const cases = [
    "[features]\nhooks = true\n",
    "[features]\n\"hooks\" = true\n",
    "[features]\n'codex_hooks' = true\n",
    'features = { "hooks" = true }\n',
    "features = { codex_hooks = true, hooks = true }\n",
    "features = { 'hooks' = true, \"codex_hooks\" = true }\n",
  ];
  try {
    for (const config of cases) {
      rmSync(fx.hooks, { force: true });
      writeFileSync(fx.config, config);
      const first = install(fx);
      const installed = readFileSync(fx.hooks, "utf8");
      const second = install(fx);
      assert.equal(first.changed, true, config);
      assert.equal(first.hook, "installed", config);
      assert.equal(second.changed, false, config);
      assert.equal(second.why, "already installed", config);
      assert.equal(readFileSync(fx.hooks, "utf8"), installed, config);
      assert.equal(readFileSync(fx.config, "utf8"), config, config);
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("trust metadata added after staging survives restage and idempotent cutover", () => {
  const fx = fixture();
  const original = [
    'model = "gpt"',
    notifyLine([fx.wrapper]),
    'sandbox = "read-only"',
    "",
  ].join("\n");
  const trusted = [
    original,
    "[hooks.state]",
    "",
    '[hooks.state."/tmp/proof/.codex/hooks.json:stop:0:0"]',
    'trusted_hash = "fixture"',
    "",
  ].join("\n");
  try {
    writeFileSync(fx.config, original);
    const staged = stage(fx);
    assert.equal(staged.why, "installed codex stop hook");
    assert.equal(readFileSync(fx.config, "utf8"), original);

    // Codex writes these trust records after the operator trusts the staged
    // hook. They must not be mistaken for an inline [hooks] definition.
    writeFileSync(fx.config, trusted);
    const restaged = install(fx);
    assert.equal(restaged.changed, false);
    assert.equal(restaged.why, "already installed");
    assert.equal(readFileSync(fx.config, "utf8"), trusted);

    const cutover = install(fx, { cutover: true });
    assert.equal(cutover.notify, "remove");
    assert.equal(
      readFileSync(fx.config, "utf8"),
      trusted.replace(`${notifyLine([fx.wrapper])}\n`, ""),
    );
    assert.equal(stopCommands(fx).length, 1);
    assert.equal(readFileSync(fx.count, "utf8"), "0");
    assert.equal(readFileSync(fx.record, "utf8"), "");

    const repeat = install(fx, { cutover: true });
    assert.equal(repeat.changed, false);
    assert.equal(repeat.why, "already installed");
    assert.equal(readFileSync(fx.config, "utf8"), trusted.replace(`${notifyLine([fx.wrapper])}\n`, ""));
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("inline hook and feature candidates are refused even when helper syntax is quoted", () => {
  assert.equal(configHasInlineHooks('["hooks"."Stop"]\n'), true);
  assert.equal(configHasInlineHooks("[[ 'hooks' . 'Stop' ]]\n"), true);
  assert.equal(configHasInlineHooks("[hooks . \"Stop\"]\n"), true);
  assert.equal(configHasInlineHooks("[hooks.unknown]\n"), true);
  assert.equal(configHasInlineHooks("[other.hooks]\n"), true);
  assert.equal(configHasInlineHooks("[hooks.state]\n"), false);
  assert.equal(configHasInlineHooks('[hooks.state."/tmp/proof/.codex/hooks.json:stop:0:0"]\n'), false);
  assert.equal(configHasInlineHooks('[hooks.state]\n\n[hooks.state."/tmp/proof/.codex/hooks.json:stop:0:0"]\ntrusted_hash = "fixture"\n\n[hooks.Stop]\n'), true);
  assert.equal(configHasInlineHooks("[profile]\n"), false);
});

test("invalid saved forward metadata refuses a wrapper-only notify without changing either file", () => {
  const fx = fixture();
  const config = `${notifyLine([fx.wrapper])}\n`;
  const saved = "{\"forward\": [\n";
  try {
    writeFileSync(fx.config, config);
    writeFileSync(fx.forward, saved);
    stage(fx);
    const result = install(fx, { cutover: true });
    assert.equal(result.changed, false);
    assert.equal(result.why, "ambiguous notify chain");
    assert.equal(result.hook, "refused");
    assert.equal(readFileSync(fx.config, "utf8"), config);
    assert.equal(readFileSync(fx.forward, "utf8"), saved);
    assert.equal(existsSync(fx.hooks), true);
    assert.equal(backups(fx).length, 0);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("an unreadable saved forward refuses a wrapper-only notify", () => {
  const fx = fixture();
  const config = `${notifyLine([fx.wrapper])}\n`;
  try {
    writeFileSync(fx.config, config);
    writeFileSync(fx.forward, "{\"forward\": [\"/tmp/legit\"]}\n");
    stage(fx);
    chmodSync(fx.forward, 0o000);
    const result = install(fx, { cutover: true });
    assert.equal(result.changed, false);
    assert.equal(result.why, "ambiguous notify chain");
    assert.equal(result.hook, "refused");
    assert.equal(readFileSync(fx.config, "utf8"), config);
    assert.equal(existsSync(fx.hooks), true);
    assert.equal(backups(fx).length, 0);
  } finally {
    chmodSync(fx.forward, 0o600);
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("commented and quoted inline hook headers are preserved", () => {
  const fx = fixture();
  const cases = [
    "[hooks] # local\n",
    "[[hooks.Stop]] # handler\n",
    "[\"hooks\"]\n",
  ];
  try {
    for (const config of cases) {
      rmSync(fx.hooks, { force: true });
      writeFileSync(fx.config, config);
      const result = install(fx);
      assert.equal(result.changed, false, config);
      assert.equal(result.why, "inline hooks present", config);
      assert.equal(result.hook, "refused", config);
      assert.equal(readFileSync(fx.config, "utf8"), config);
      assert.equal(existsSync(fx.hooks), false, config);
      assert.equal(backups(fx).length, 0, config);
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("setup defaults to daemon-only without harness hooks, supports explicit opt-in, and pruneHooks removes oracle hooks safely", () => {
  const fx = fixture();
  const claudeDir = join(fx.home, ".claude");
  const agDir = join(fx.home, ".gemini", "config");
  const claudePath = join(claudeDir, "settings.json");
  const agPath = join(agDir, "hooks.json");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(agDir, { recursive: true });
  writeFileSync(fx.config, "model = \"gpt\"\n");
  writeFileSync(claudePath, JSON.stringify({
    model: "fable",
    statusLine: { type: "command", command: "/tmp/statusline.sh" },
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "/tmp/custom-claude-stop", timeout: 5 }] }],
    },
  }, null, 2) + "\n");
  writeFileSync(agPath, JSON.stringify({
    "other-tool": { SessionStart: [{ type: "command", command: "/tmp/other-ag", timeout: 5 }] },
  }, null, 2) + "\n");
  writeFileSync(fx.hooks, JSON.stringify({
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "/tmp/custom-codex-stop", timeout: 5 }] }],
    },
  }, null, 2) + "\n");
  try {
    const def = setup({
      home: fx.home,
      osPlatform: "darwin",
      stateDir: fx.stateDir,
      exec: () => {},
    });
    assert.equal(def.claude, undefined);
    assert.equal(def.codex, undefined);
    assert.equal(def.antigravity, undefined);
    assert.equal(def.daemon.kind, "launchd");
    assert.equal(JSON.parse(readFileSync(claudePath, "utf8")).hooks.Stop.length, 1);
    assert.equal(JSON.parse(readFileSync(agPath, "utf8"))["api-oracle"], undefined);
    assert.equal(JSON.parse(readFileSync(fx.hooks, "utf8")).hooks.Stop.length, 1);

    const optIn = setup({
      hooks: true,
      antigravity: true,
      codex: true,
      daemon: false,
      home: fx.home,
      osPlatform: "darwin",
      stateDir: fx.stateDir,
      exec: () => { throw new Error("daemon should not install"); },
    });
    assert.equal(optIn.claude.changed, true);
    assert.equal(optIn.codex.changed, true);
    assert.equal(optIn.antigravity.changed, true);
    assert.equal(JSON.parse(readFileSync(claudePath, "utf8")).hooks.Stop.length, 2);
    assert.ok(JSON.parse(readFileSync(agPath, "utf8"))["api-oracle"]);
    assert.equal(JSON.parse(readFileSync(fx.hooks, "utf8")).hooks.Stop.length, 2);

    const pruned = pruneHooks({ home: fx.home });
    assert.equal(pruned.claude.changed, true);
    assert.equal(pruned.antigravity.changed, true);
    assert.equal(pruned.codex.changed, true);
    const claudeAfter = JSON.parse(readFileSync(claudePath, "utf8"));
    assert.equal(claudeAfter.statusLine.command, "/tmp/statusline.sh");
    assert.deepEqual(claudeAfter.hooks, {
      Stop: [{ hooks: [{ type: "command", command: "/tmp/custom-claude-stop", timeout: 5 }] }],
    });
    assert.deepEqual(JSON.parse(readFileSync(agPath, "utf8")), {
      "other-tool": { SessionStart: [{ type: "command", command: "/tmp/other-ag", timeout: 5 }] },
    });
    assert.deepEqual(JSON.parse(readFileSync(fx.hooks, "utf8")), {
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "/tmp/custom-codex-stop", timeout: 5 }] }],
      },
    });
    const secondPrune = pruneHooks({ home: fx.home });
    assert.equal(secondPrune.claude.changed, false);
    assert.equal(secondPrune.antigravity.changed, false);
    assert.equal(secondPrune.codex.changed, false);

    // codexCutover without explicit codex flag remains valid (only explicit codex: false is refused).
    writeFileSync(fx.config, `model = "gpt"\n${notifyLine([join(ROOT, "bin", "oracle-codex-notify")])}\n`);
    setup({ codex: true, daemon: false, home: fx.home, stateDir: fx.stateDir });
    const cut = setup({ codexCutover: true, home: fx.home, stateDir: fx.stateDir });
    assert.equal(cut.codex.notify, "remove");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("upgrade compatibility: realistic pre-upgrade Claude/Antigravity/Codex hook configs and legacy brief metadata survive setup + pruneHooks", () => {
  const fx = fixture();
  const claudeDir = join(fx.home, ".claude");
  const agDir = join(fx.home, ".gemini", "config");
  const claudePath = join(claudeDir, "settings.json");
  const agPath = join(agDir, "hooks.json");
  const runsDir = join(fx.root, "runs");
  const legacyBriefDir = join(runsDir, "example-org--api-oracle", "20261101-120000-0001");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(agDir, { recursive: true });
  mkdirSync(legacyBriefDir, { recursive: true });
  writeFileSync(fx.config, "model = \"gpt-5.4\"\n");
  writeFileSync(claudePath, JSON.stringify({
    model: "opus",
    permissions: { allow: ["Bash(git status)"] },
    statusLine: { type: "command", command: "/usr/local/bin/statusline" },
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/safety", timeout: 5 }] }],
      Stop: [
        { hooks: [{ type: "command", command: "/usr/local/bin/user-stop", timeout: 5 }] },
        { hooks: [{ type: "command", command: join(ROOT, "bin", "oracle") + " hook stop", timeout: 5 }] },
      ],
      SessionStart: [{ hooks: [{ type: "command", command: join(ROOT, "bin", "oracle") + " hook session-start", timeout: 5 }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: join(ROOT, "bin", "oracle") + " hook prompt", timeout: 5 }] }],
    },
  }, null, 2) + "\n");
  writeFileSync(agPath, JSON.stringify({
    "custom-plugin": { Stop: [{ type: "command", command: "/usr/local/bin/custom-ag", timeout: 5 }] },
    "api-oracle": {
      Stop: [{ type: "command", command: join(ROOT, "bin", "oracle") + " hook antigravity-stop", timeout: 5 }],
      SessionStart: [{ type: "command", command: join(ROOT, "bin", "oracle") + " hook antigravity-session-start", timeout: 5 }],
    },
  }, null, 2) + "\n");
  writeFileSync(fx.hooks, JSON.stringify({
    hooks: {
      Stop: [
        { hooks: [{ type: "command", command: "/usr/local/bin/custom-codex-stop", timeout: 5 }] },
        { hooks: [{ type: "command", command: join(ROOT, "bin", "oracle") + " hook codex-stop", timeout: 20 }] },
      ],
    },
  }, null, 2) + "\n");
  writeFileSync(join(legacyBriefDir, "meta.json"), JSON.stringify({
    id: "20261101-120000-0001",
    lane: "diff-audit",
    ghRepo: "example-org/api-oracle",
    provider: "openai",
    read: false,
    verdict: "clean",
    createdAt: "2026-11-01T12:00:00Z",
  }, null, 2));
  try {
    setup({ home: fx.home, osPlatform: "darwin", stateDir: fx.stateDir, exec: () => {} });
    pruneHooks({ home: fx.home });
    const claude = JSON.parse(readFileSync(claudePath, "utf8"));
    assert.equal(claude.model, "opus");
    assert.deepEqual(claude.permissions, { allow: ["Bash(git status)"] });
    assert.equal(claude.hooks.PreToolUse.length, 1);
    assert.equal(claude.hooks.Stop.length, 1);
    assert.equal(claude.hooks.SessionStart, undefined);
    assert.equal(claude.hooks.UserPromptSubmit, undefined);
    assert.deepEqual(JSON.parse(readFileSync(agPath, "utf8")), {
      "custom-plugin": { Stop: [{ type: "command", command: "/usr/local/bin/custom-ag", timeout: 5 }] },
    });
    assert.deepEqual(JSON.parse(readFileSync(fx.hooks, "utf8")), {
      hooks: { Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/custom-codex-stop", timeout: 5 }] }] },
    });
    const briefs = listBriefs({ runsDir, unreadOnly: true });
    assert.equal(briefs.length, 1);
    assert.equal(briefs[0].id, "20261101-120000-0001");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("setup writes refuse to follow a symlinked hooks or settings file", () => {
  const fx = fixture();
  try {
    writeFileSync(fx.config, "model = \"gpt\"\n");
    const sentinel = join(fx.root, "sentinel");
    const original = "{ \"kept\": true }\n";
    writeFileSync(sentinel, original);
    symlinkSync(sentinel, fx.hooks);
    assert.throws(() => install(fx), /symlink/);
    assert.equal(readFileSync(sentinel, "utf8"), original);
    assert.equal(lstatSync(fx.hooks).isSymbolicLink(), true);

    const claudeDir = join(fx.home, ".claude");
    mkdirSync(claudeDir);
    const settingsSentinel = join(fx.root, "settings-sentinel");
    writeFileSync(settingsSentinel, original);
    symlinkSync(settingsSentinel, join(claudeDir, "settings.json"));
    assert.throws(() => setup({
      hooks: true,
      daemon: false,
      codex: false,
      antigravity: false,
      home: fx.home,
      stateDir: fx.stateDir,
      exec: () => { throw new Error("daemon must not run"); },
    }), /symlink/);
    assert.equal(readFileSync(settingsSentinel, "utf8"), original);
    assert.equal(lstatSync(join(claudeDir, "settings.json")).isSymbolicLink(), true);

    // Dangling leaf symlink at destination must be refused without creating its target.
    const danglingTarget = join(fx.root, "must-not-be-created.json");
    const agDir = join(fx.home, ".gemini", "config");
    mkdirSync(agDir, { recursive: true });
    symlinkSync(danglingTarget, join(agDir, "hooks.json"));
    assert.throws(() => setup({
      hooks: false,
      daemon: false,
      codex: false,
      antigravity: true,
      home: fx.home,
      stateDir: fx.stateDir,
      exec: () => { throw new Error("daemon must not run"); },
    }), /symlink/);
    assert.equal(existsSync(danglingTarget), false);
    assert.equal(lstatSync(join(agDir, "hooks.json")).isSymbolicLink(), true);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
