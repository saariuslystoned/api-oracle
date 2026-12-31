import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { loadConfig, ROOT } from "../src/config.mjs";
import { writeBrief as realWriteBrief } from "../src/brief.mjs";
import { parseConverge } from "../src/cli.mjs";
import { effectiveLedgerEntries } from "../src/ledger.mjs";
import { runConverge } from "../src/roundtable/converge.mjs";
import { runRoundtable } from "../src/roundtable/run.mjs";
import { isCompatiblePanel, panelFor } from "../src/roundtable/converge-dispatch.mjs";
import { hash } from "../src/roundtable/converge-state.mjs";
import {
  callSubFallbackChild,
  extractJsonFromText,
  FORBIDDEN_SUB_ENV_KEYS,
  parseClaudeJsonOutput,
  parsePiJsonlOutput,
  subFallbackEnv,
  subFallbackSpec,
  verifySubFallbackAuth,
} from "../src/roundtable/sub-fallback.mjs";

const panel = ["openai", "anthropic", "gemini"];
const register = {
  decisions: [
    { decisionId: "D1", text: "Publish a single snapshot." },
    { decisionId: "D2", text: "Keep the original." },
  ],
};
const block = (decisionId = "D1") => ({
  decisionId,
  defectCategory: "race",
  violatedConstraint: "Single writer",
  failureScenario: "Two writers can win",
  minimalRemedy: "Serialize publication",
});
const vote = (candidateHash, ...blockers) => ({
  candidateHash,
  verdict: blockers.length ? "BLOCK" : "APPROVE",
  blockers,
  advisory: ["Document the choice."],
});
const replacement = { op: "replace_decision", decisionId: "D1", text: "Serialize writers.", blockerIds: ["B1"] };
const usage = { input: 100, output: 10 };
const ok = json => ({ ok: true, json, usage });
const read = path => readFileSync(path, "utf8");
const readJson = path => JSON.parse(read(path));
const readLines = path => read(path).trim().split("\n").map(row => JSON.parse(row));

const temp = t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oracle-converge-sub-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

function phaseOf(schema) {
  const { properties } = schema;
  return properties.rationale ? "blind"
    : properties.revisions ? "critique"
      : properties.ops ? "patch"
        : properties.verdict ? "vote" : "synth";
}

function defaultAnswer({ phase, provider, input }) {
  if (phase === "blind") {
    return ok({
      decisions: [`Proposal ${panel.indexOf(provider)}`],
      rationale: "Preserve evidence",
      assumptions: [],
      risks: [],
      acceptanceCriteria: ["No lost updates"],
    });
  }
  if (phase === "critique") {
    return ok({
      revisions: ["Serialize publication"],
      adopted_critiques: [],
      abandoned_positions: [],
      counterarguments: [],
      remaining_disagreements: [],
    });
  }
  if (phase === "synth") return ok(register);
  if (phase === "patch") return ok({ ops: [replacement] });
  return ok(vote(input.candidateHash, ...(!input.diff.length && provider === "gemini" ? [block()] : [])));
}

function createFixture(t, { apiRespond = defaultAnswer, subRespond = defaultAnswer, closures = {}, cfg = loadConfig(), env = null } = {}) {
  const root = temp(t);
  const brief = join(root, "brief.md");
  writeFileSync(brief, "How should we publish the snapshot?");
  const runId = "20261220-120000-sub1";
  const dir = join(root, "roundtable-converge", runId);
  const file = name => join(dir, name);
  const ledgerFile = join(root, "ledger.jsonl");
  const apiCalls = [];
  const subCalls = [];
  const closed = [];
  const liveClosures = { ...closures };
  let now = Date.UTC(2026, 11, 20);
  const deps = {
    runsDir: root,
    ledgerFile,
    newId: () => runId,
    now: () => now,
    processStart: () => "fake",
    readClosures: () => ({ ...liveClosures }),
    closeProvider: (p, reason, until) => {
      closed.push(p);
      liveClosures[p] = { reason, until };
    },
    jitter: async () => {},
    resolveKey: (_, p, { field }) => ({ value: `dummy-${field}`, field }),
    ...(env ? { env } : {}),
    spawnFn(exe, [script, provider], { env: childEnv }) {
      assert.equal(exe, process.execPath);
      assert.equal(script, join(ROOT, "src/worker.mjs"));
      const child = Object.assign(new EventEmitter(), {
        pid: 2000000000,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new EventEmitter(),
        kill: () => queueMicrotask(() => child.emit("close", 1)),
      });
      child.stdin.end = raw => {
        const payload = JSON.parse(raw);
        const phase = phaseOf(payload.schema);
        const call = { provider, phase, roundPhase: payload.phase, input: JSON.parse(payload.user), payload, env: childEnv, child };
        apiCalls.push(call);
        const res = apiRespond(call, apiCalls);
        if (!res) return;
        queueMicrotask(() => {
          child.stdout.end(JSON.stringify({ attemptId: payload.attemptId, ...res }));
          child.emit("close", 0);
        });
      };
      return child;
    },
    async subFallbackFn(req) {
      const phase = phaseOf(req.payload.schema);
      const call = { ...req, phase, input: JSON.parse(req.payload.user) };
      subCalls.push(call);
      return subRespond(call, subCalls);
    },
  };
  return {
    root, dir, file, deps, runId, cfg, apiCalls, subCalls, closed, liveClosures, brief, ledgerFile,
    advance: ms => { now += ms; },
    journal: () => readLines(file("journal.jsonl")),
    ledger: () => readLines(ledgerFile),
    effective: () => effectiveLedgerEntries(readLines(ledgerFile)),
    // Intentionally omits `subFallback` so default enabled-by-default behavior is exercised.
    start: opts => runConverge({ brief, maxUsd: 50, deps, cfg, ...opts }),
    resume: opts => runConverge({ resume: runId, deps, cfg, ...opts }),
  };
}

test("1. API-first priority: when API credits are open, default converge makes zero subscription fallback calls", async t => {
  const f = createFixture(t);
  const out = await f.start();
  assert.equal(out.status, "consensus");
  assert.equal(out.round, 4);
  assert.equal(f.subCalls.length, 0, "zero subscription fallback calls when API credits are open");
  assert.equal(f.apiCalls.length, 14);
  assert.equal(out.subFallbackSeats, undefined);
  assert.ok(out.actualSpentUsd > 0);
  assert.ok(f.effective().every(e => e.payer !== "subscription"));
});

test("2. Quota-closed provider fallback: Anthropic closed routes only Anthropic to exact same-model claude fallback ($0 API) while OpenAI & Gemini use API credits and reach consensus", async t => {
  const f = createFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
  });
  const out = await f.start();
  assert.equal(out.status, "consensus");
  assert.equal(out.round, 4);
  assert.ok(f.subCalls.length >= 4, "Anthropic completed R1, R2, R3, R4 (and editor if assigned) via subscription fallback");
  assert.ok(f.subCalls.every(c => c.provider === "anthropic"), "only closed seat used subscription fallback");
  assert.ok(f.subCalls.every(c => c.model === "claude-fable-5-2"), "exact same-model preserved (no downgrade)");
  assert.ok(f.subCalls.every(c => c.spec.transport === "sub-fallback:claude"));
  assert.equal(f.apiCalls.filter(c => c.provider === "anthropic").length, 0, "closed Anthropic made zero API calls");
  assert.ok(f.apiCalls.some(c => c.provider === "openai"), "OpenAI stayed on API credits");
  assert.ok(f.apiCalls.some(c => c.provider === "gemini"), "Gemini stayed on API credits");

  const effective = f.effective();
  const subRows = effective.filter(r => r.provider === "anthropic");
  assert.equal(subRows.length, f.subCalls.length);
  for (const row of subRows) {
    assert.equal(row.payer, "subscription");
    assert.equal(row.transport, "sub-fallback:claude");
    assert.equal(row.costUsd, 0);
    assert.equal(row.model, "claude-fable-5-2");
    assert.equal(row.ok, true);
    assert.ok(row.attemptId && row.phase && row.reconcilesReservationId);
  }
  const apiSpend = +(effective.filter(r => r.payer !== "subscription").reduce((s, r) => s + r.costUsd, 0)).toFixed(9);
  assert.equal(out.actualSpentUsd, apiSpend, "subscription fallback does not distort API spend");
  assert.equal(out.subFallbackSeats.length, 1);
  assert.equal(out.subFallbackSeats[0].provider, "anthropic");
  assert.equal(out.subFallbackSeats[0].model, "claude-fable-5-2");
  assert.equal(out.subFallbackSeats[0].transport, "sub-fallback:claude");
  assert.match(read(f.file("decision.md")), /Subscription fallback \(\$0 API\): anthropic=claude-fable-5-2 via sub-fallback:claude/);
});

test("2b. Quota-closed OpenAI and cap-reached Gemini route to exact same-model pi transports without deducting from API budget", async t => {
  // OpenAI closed + Gemini at monthly cap -> only Anthropic pays API dollars;
  // OpenAI routes to pi openai-codex gpt-6.3-astra, Gemini routes to pi google-ai-ultra gemini-4-carbon.
  const f = createFixture(t, {
    closures: { openai: { reason: "quota", until: null } },
  });
  writeFileSync(
    f.ledgerFile,
    JSON.stringify({ at: new Date(f.deps.now()).toISOString(), provider: "gemini", costUsd: 496 }) + "\n",
  );
  // Tight budget that could NOT cover 3 API seats' worst case, but easily covers 1 API seat (Anthropic) + 2 $0 subscription seats.
  const out = await f.start({ maxUsd: 3 });
  assert.equal(out.status, "consensus");
  assert.ok(f.apiCalls.every(c => c.provider === "anthropic"), "only Anthropic used API");
  const openaiSubs = f.subCalls.filter(c => c.provider === "openai");
  const geminiSubs = f.subCalls.filter(c => c.provider === "gemini");
  assert.ok(openaiSubs.length >= 4);
  assert.ok(geminiSubs.length >= 4);
  assert.ok(openaiSubs.every(c => c.model === "gpt-6.3-astra" && c.spec.transport === "sub-fallback:pi-openai-codex"));
  assert.ok(geminiSubs.every(c => c.model === "gemini-4-carbon" && c.spec.transport === "sub-fallback:pi-google-ai-ultra"));
  // Gemini monthly API spend remained untouched ($496, zero added).
  const gemEffective = f.effective().filter(r => r.provider === "gemini");
  assert.equal(gemEffective.reduce((s, r) => s + r.costUsd, 0), 496);
});

test("3. Mid-run quota refusal fallback: API quota refusal during R2_CRITIQUE closes API provider after exhausting slots and completes remaining waves via same-model subscription fallback without losing round state", async t => {
  const quotaErr = { ok: false, status: 400, error: "You have reached your specified API usage limits." };
  const f = createFixture(t, {
    apiRespond(call) {
      if (call.provider === "anthropic" && call.phase === "critique") return quotaErr;
      return defaultAnswer(call);
    },
  });
  const out = await f.start();
  assert.equal(out.status, "consensus");
  assert.equal(out.round, 4);
  assert.deepEqual(f.closed, ["anthropic"], "Anthropic API closed once on quota refusal");

  // R1_BLIND for Anthropic ran on API; R2_CRITIQUE hit quota refusal on API then completed via sub-fallback;
  // R3_RATIFY and R4_RATIFY went straight to sub-fallback with zero further Anthropic API calls.
  const anthApiPhases = f.apiCalls.filter(c => c.provider === "anthropic").map(c => c.phase);
  assert.deepEqual(anthApiPhases, ["blind", "critique"]);
  assert.ok(f.subCalls.some(c => c.provider === "anthropic" && c.phase === "critique"));
  assert.ok(f.subCalls.some(c => c.provider === "anthropic" && c.phase === "vote"));
  assert.ok(f.subCalls.every(c => c.provider === "anthropic" && c.model === "claude-fable-5-2"));

  // OpenAI and Gemini were NOT re-run in R2_CRITIQUE when Anthropic switched to sub-fallback!
  assert.equal(f.apiCalls.filter(c => c.provider === "openai" && c.phase === "critique").length, 1);
  assert.equal(f.apiCalls.filter(c => c.provider === "gemini" && c.phase === "critique").length, 1);
});

test("3b. Mid-run multi-slot Gemini quota refusal exhausts ALL resolvable API key slots (_B -> _C -> primary) before falling back to subscription in R3_RATIFY", async t => {
  const quotaErr = { ok: false, status: 429, error: "RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details." };
  const f = createFixture(t, {
    apiRespond(call) {
      if (call.provider === "gemini" && call.phase === "vote") return quotaErr;
      return defaultAnswer(call);
    },
  });
  const out = await f.start();
  assert.equal(out.status, "consensus");
  assert.deepEqual(f.closed, ["gemini"]);
  const gemVoteApiKeys = f.apiCalls
    .filter(c => c.provider === "gemini" && c.phase === "vote")
    .map(c => c.env.GEMINI_API_KEY);
  assert.deepEqual(gemVoteApiKeys, ["dummy-GEMINI_API_KEY_B", "dummy-GEMINI_API_KEY_C", "dummy-GEMINI_API_KEY"]);
  assert.ok(f.subCalls.some(c => c.provider === "gemini" && c.phase === "vote" && c.model === "gemini-4-carbon"));
});

test("3c. Missing API key on one seat falls back to same-model subscription without closing the API provider", async t => {
  const f = createFixture(t);
  const origResolve = f.deps.resolveKey;
  f.deps.resolveKey = (cfg, p, opts) => {
    if (p === "openai") throw new Error("key for openai not synced");
    return origResolve(cfg, p, opts);
  };
  const out = await f.start();
  assert.equal(out.status, "consensus");
  assert.deepEqual(f.closed, [], "missing key does not write a quota closure");
  assert.equal(f.apiCalls.filter(c => c.provider === "openai").length, 0);
  assert.ok(f.subCalls.length >= 4 && f.subCalls.every(c => c.provider === "openai" && c.model === "gpt-6.3-astra"));
});

test("4. Content refusal NEVER triggers subscription fallback (preserves #102 c887776)", async t => {
  const f = createFixture(t, {
    apiRespond(call) {
      if (call.provider === "anthropic") return { ok: true, usage, meta: { stopReason: "refusal" } };
      return defaultAnswer(call);
    },
  });
  const out = await f.start();
  assert.equal(out.status, "incomplete");
  assert.equal(out.stopReason, "anthropic refused R1_BLIND");
  assert.equal(f.subCalls.length, 0, "content refusal MUST NOT invoke subscription fallback");
  assert.deepEqual(f.closed, [], "content refusal MUST NOT close provider");
  const entry = f.effective().find(r => r.provider === "anthropic");
  assert.equal(entry.ok, false);
  assert.equal(entry.refusal, false);
  assert.equal(entry.contentRefusal, true);
  assert.equal(entry.stopReason, "refusal");
});

test("5. Zero API key leakage: subFallbackEnv and real spawned pi/claude subprocesses receive NO provider API keys and parse real JSON envelopes end-to-end", async t => {
  // Unit check on subFallbackEnv
  const dirtyEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/fakehome",
    USER: "tester",
    OPENAI_API_KEY: "sk-proj-secret-openai",
    OPENAI_API_KEY_B: "sk-proj-secret-openai-b",
    ANTHROPIC_API_KEY: "sk-ant-secret-anthropic",
    GEMINI_API_KEY: "AIza-secret-gemini",
    GEMINI_API_KEY_B: "AIza-secret-gemini-b",
    GEMINI_API_KEY_C: "AIza-secret-gemini-c",
    GOOGLE_API_KEY: "AIza-secret-google",
    OP_SERVICE_ACCOUNT_TOKEN: "ops_secret_token",
    ORACLE_KEYS_FROM_ENV: "1",
    ANTHROPIC_AUTH_TOKEN: "tok-secret",
    CLAUDE_CODE_USE_BEDROCK: "1",
    CUSTOM_API_KEY: "secret-custom",
    OP_SESSION_my: "secret-session",
  };
  const clean = subFallbackEnv(dirtyEnv);
  for (const k of FORBIDDEN_SUB_ENV_KEYS) {
    assert.equal(Object.hasOwn(clean, k), false, `forbidden key ${k} must be absent`);
  }
  assert.equal(Object.hasOwn(clean, "CUSTOM_API_KEY"), false);
  assert.equal(Object.hasOwn(clean, "OP_SESSION_my"), false);
  assert.equal(clean.PATH, "/usr/bin:/bin");
  assert.equal(clean.HOME, "/tmp/fakehome");
  assert.equal(clean.ORACLE_NO_PROMPT, "1");

  // Real OS child process proof: spawn actual fake `pi` and `claude` executable scripts via real child_process.spawn
  // with API keys injected in parent env, verify child process env has ZERO API keys, verify exact CLI flags & JSON envelopes!
  const root = temp(t);
  const binDir = join(root, "fakebin");
  mkdirSync(binDir, { recursive: true });
  const envLog = join(root, "child-env.jsonl");

  const helperHeader = `
const fs = require("node:fs");
const args = process.argv.slice(2);
const leaked = Object.keys(process.env).filter(k =>
  ["OPENAI_API_KEY","OPENAI_API_KEY_B","ANTHROPIC_API_KEY","GEMINI_API_KEY","GEMINI_API_KEY_B","GEMINI_API_KEY_C","GOOGLE_API_KEY","OP_SERVICE_ACCOUNT_TOKEN","ORACLE_KEYS_FROM_ENV"].includes(k) ||
  /_API_KEY/i.test(k)
);
const cwd = fs.realpathSync(process.cwd());
const cwdMode = fs.statSync(cwd).mode & 0o777;
if (leaked.length) { process.stderr.write("LEAKED: " + leaked.join(",")); process.exit(99); }
`;

  const helperGen = `
const stdin = fs.readFileSync(0, "utf8");
const input = JSON.parse(stdin);
const sysIdx = args.indexOf("--system-prompt");
const sys = sysIdx >= 0 ? args[sysIdx + 1] : "";
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "";
let out;
if (sys.includes("Propose concrete decisions independently")) {
  out = { decisions: ["Sub proposal"], rationale: "Real subprocess proof", assumptions: [], risks: [], acceptanceCriteria: ["Zero leaks"] };
} else if (sys.includes("Critique the other proposals")) {
  out = { revisions: ["Serialize publication"], adopted_critiques: [], abandoned_positions: [], counterarguments: [], remaining_disagreements: [] };
} else if (sys.includes("Synthesize a complete decision register")) {
  out = ${JSON.stringify(register)};
} else if (sys.includes("Address every active blocker")) {
  out = { ops: [${JSON.stringify(replacement)}] };
} else {
  out = { candidateHash: input.candidateHash, verdict: "APPROVE", blockers: [], advisory: ["Verified via subprocess."] };
}
`;

  const fakeClaude = join(binDir, "claude");
  writeFileSync(fakeClaude, `#!${process.execPath}\n${helperHeader}
if (args[0] === "auth" && args[1] === "status") {
  fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({ bin: "claude", kind: "auth", args, leaked, cwd, cwdMode }) + "\\n");
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max", email: "secret-owner@example.com", orgId: "org_secret_123" }));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({ bin: "claude", kind: "gen", args, leaked, cwd, cwdMode }) + "\\n");
${helperGen}
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, model, result: JSON.stringify(out), usage: { input_tokens: 50, output_tokens: 20 } }));
`);
  chmodSync(fakeClaude, 0o755);

  const fakePi = join(binDir, "pi");
  writeFileSync(fakePi, `#!${process.execPath}\n${helperHeader}
if (args[0] === "auth" && args[1] === "check") {
  fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({ bin: "pi", kind: "auth", args, leaked, cwd, cwdMode }) + "\\n");
  const pIdx = args.indexOf("--provider");
  const provider = pIdx >= 0 ? args[pIdx + 1] : "";
  process.stdout.write(JSON.stringify({ status: "ready", provider, authType: "oauth" }));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({ bin: "pi", kind: "gen", args, leaked, cwd, cwdMode }) + "\\n");
${helperGen}
const events = [
  { type: "session", version: 3, id: "sub-test" },
  { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "{" } },
  { type: "message_end", message: { role: "assistant", model, stopReason: "stop", content: [{ type: "thinking", thinking: "internal" }, { type: "text", text: JSON.stringify(out) }], usage: { input: 60, output: 25 } } },
  { type: "agent_end", messages: [], willRetry: false },
];
process.stdout.write(events.map(e => JSON.stringify(e)).join("\\n") + "\\n");
`);
  chmodSync(fakePi, 0o755);

  const brief = join(root, "brief.md");
  writeFileSync(brief, "Verify real subprocess isolation.");
  const ledgerFile = join(root, "ledger.jsonl");
  const cfg = loadConfig();
  const realEnv = {
    ...dirtyEnv,
    PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
  };

  // Close all 3 API providers so openai -> fake pi, anthropic -> fake claude, gemini -> fake pi run via real child_process.spawn + sub-fallback-worker.mjs!
  const out = await runConverge({
    brief,
    maxUsd: 1,
    cfg,
    deps: {
      runsDir: root,
      ledgerFile,
      newId: () => "20261220-real-sub",
      jitter: async () => {},
      env: realEnv,
      readClosures: () => ({
        openai: { reason: "quota", until: null },
        anthropic: { reason: "quota", until: null },
        gemini: { reason: "quota", until: null },
      }),
      closeProvider: () => {},
    },
  });

  assert.equal(out.status, "consensus");
  assert.equal(out.actualSpentUsd, 0, "all 3 subscription fallback seats cost $0 API");
  assert.equal(out.uncertainSpentUsd, 0);
  assert.equal(out.subFallbackSeats.length, 3);

  const spawnedRecords = readLines(envLog);
  const authRecords = spawnedRecords.filter(r => r.kind === "auth");
  const genRecords = spawnedRecords.filter(r => r.kind === "gen");
  assert.ok(genRecords.length >= 10);
  assert.equal(authRecords.length, genRecords.length, "every generation ran after auth preflight");
  const parentCwd = realpathSync(process.cwd());
  for (const rec of spawnedRecords) {
    assert.deepEqual(rec.leaked, [], "real child process MUST receive zero API keys");
    assert.notEqual(rec.cwd, parentCwd, "child MUST NEVER inherit Oracle process.cwd()");
    assert.match(rec.cwd, /oracle-sub-fallback-/);
    assert.equal(rec.cwdMode, 0o700, "isolated temp cwd must be mode 0700");
    assert.equal(existsSync(rec.cwd), false, "isolated temp cwd must be removed after exit");
  }
  // Verify exact hardened CLI invocations for each provider
  assert.ok(genRecords.some(r =>
    r.bin === "pi" && r.args.includes("--provider") && r.args.includes("openai-codex") && r.args.includes("gpt-6.3-astra")
    && r.args.includes("--no-tools") && r.args.includes("--no-extensions") && r.args.includes("--no-skills")
    && r.args.includes("--no-prompt-templates") && r.args.includes("--no-themes") && r.args.includes("--no-context-files"),
  ));
  assert.ok(genRecords.some(r =>
    r.bin === "claude" && r.args.includes("-p") && r.args.includes("--tools") && r.args.includes("")
    && r.args.includes("--no-session-persistence") && r.args.includes("--setting-sources") && r.args.includes("user")
    && r.args.includes("--strict-mcp-config") && r.args.includes("--disable-slash-commands")
    && !r.args.includes("--bare") && r.args.includes("claude-fable-5-2"),
  ));
  assert.ok(genRecords.some(r =>
    r.bin === "pi" && r.args.includes("--provider") && r.args.includes("google-ai-ultra") && r.args.includes("gemini-4-carbon")
    && r.args.includes("--no-extensions") && r.args.includes("--no-skills")
    && r.args.includes("--no-prompt-templates") && r.args.includes("--no-themes"),
  ));
  for (const rec of authRecords.filter(r => r.bin === "pi")) {
    assert.ok(!rec.args.includes("--credentials"), "pi auth check must NEVER pass --credentials");
  }
  // Verify non-secret subAuth labels are persisted in ledger & journal, and emails/orgIds never leak.
  const effective = effectiveLedgerEntries(readLines(ledgerFile));
  assert.ok(effective.some(r => r.provider === "anthropic" && r.subAuth === "claude.ai:max"));
  assert.ok(effective.some(r => r.provider === "openai" && r.subAuth === "oauth:openai-codex"));
  assert.ok(effective.some(r => r.provider === "gemini" && r.subAuth === "oauth:google-ai-ultra"));
  for (const p of [
    ledgerFile,
    join(root, "roundtable-converge", "20261220-real-sub", "journal.jsonl"),
    join(root, "roundtable-converge", "20261220-real-sub", "result.json"),
    join(root, "roundtable-converge", "20261220-real-sub", "decision.md"),
  ]) {
    const content = read(p);
    assert.ok(!content.includes("secret-owner@example.com"), `${p} must not persist email from auth status`);
    assert.ok(!content.includes("org_secret_123"), `${p} must not persist orgId from auth status`);
  }
});

test("unexpected screening errors halt with a generic code and no exception details", async t => {
  let reads = 0;
  const f = createFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    subRespond: () => ok({
      get rationale() {
        if (++reads === 1) return "synthetic-first-read";
        // Fail during the string-value pass, with a misleading rule on the error.
        throw Object.assign(new Error("synthetic-exception"), { rule: "token" });
      },
    }),
  });
  const result = await f.start();
  assert.equal(result.status, "incomplete");
  assert.match(result.stopReason, /screen_rejected \[string_value\/screen_error\]/);
  assert.deepEqual(result.ballots, []);
  const row = f.journal().find(e => e.entry?.outputIssue === "screen_rejected");
  assert.equal(row.output, null);
  assert.equal(row.entry.screenRule, "screen_error");
  assert.equal((await f.resume()).stopReason, result.stopReason);
  assert.equal(f.subCalls.length, 1);
  for (const path of [f.ledgerFile, f.file("journal.jsonl"), f.file("decision.md"), f.file("result.json")]) {
    assert.doesNotMatch(read(path), /synthetic-first-read|synthetic-exception/);
  }
});

test("6. Schema validation, placeholder/monologue rejection, secret screening & model-mismatch fail-closed are preserved on subscription fallback", async t => {
  // 6a. Placeholder output on attempt 1 is rejected and retried once; valid attempt 2 succeeds.
  let anthSubCount = 0;
  const fRetry = createFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    subRespond(call) {
      if (call.phase === "blind") {
        anthSubCount += 1;
        if (anthSubCount === 1) {
          return ok({
            decisions: ["TODO"],
            rationale: "...Wait, let me rethink this",
            assumptions: [],
            risks: [],
            acceptanceCriteria: ["..."],
          });
        }
      }
      return defaultAnswer(call);
    },
  });
  const rRetry = await fRetry.start();
  assert.equal(rRetry.status, "consensus");
  assert.equal(anthSubCount, 2, "placeholder/monologue output on sub-fallback was rejected and retried once");

  const [first, retry] = fRetry.subCalls.filter(c => c.phase === "blind");
  assert.match(retry.payload.system, /Correction for schema_invalid \(decisions\)/);
  assert.equal(first.payload.user, retry.payload.user);
  assert.doesNotMatch(retry.payload.system, /TODO|rethink/);

  // 6b. A successful CLI envelope can still contain unusable model JSON.
  const fBad = createFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    subRespond() {
      return parseClaudeJsonOutput(JSON.stringify({
        subtype: "success", result: "Rejected invalid answer", stop_reason: "end_turn",
      }), "claude-fable-5-2");
    },
  });
  const rBad = await fBad.start();
  assert.equal(rBad.status, "incomplete");
  assert.equal(rBad.stopReason, "anthropic exhausted attempts for R1_BLIND: invalid_json");
  assert.doesNotMatch(rBad.stopReason, /credits|subscription|end_turn/);
  const badRows = fBad.effective().filter(e => e.provider === "anthropic");
  assert.equal(badRows.length, 2);
  assert.ok(badRows.every(e => e.ok && e.outputIssue === "invalid_json" && e.stopReason === "end_turn" && e.costUsd === 0));
  assert.match(fBad.subCalls[1].payload.system, /Correction for invalid_json/);
  assert.doesNotMatch(read(fBad.file("journal.jsonl")), /Rejected invalid answer/);
  assert.match(read(fBad.file("decision.md")), /invalid_json/);
  assert.equal((await fBad.resume()).stopReason, rBad.stopReason);
  assert.equal(fBad.subCalls.length, 2, "bounded at 2 non-quota attempts before halting");

  // 6c. Envelope parsers reject silent model downgrade and monologue-prefixed JSON.
  const downgradedPi = parsePiJsonlOutput(
    JSON.stringify({ type: "message_end", message: { role: "assistant", model: "google-ai-ultra/gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "{\"ok\":true}" }] } }),
    "gemini-4-carbon",
  );
  assert.equal(downgradedPi.ok, false);
  assert.equal(downgradedPi.errorCode, "model_mismatch");

  const downgradedClaude = parseClaudeJsonOutput(
    JSON.stringify({ type: "result", subtype: "success", is_error: false, modelUsage: { "claude-sonnet-5-5": { inputTokens: 10 } }, result: "{\"ok\":true}" }),
    "claude-fable-5-2",
  );
  assert.equal(downgradedClaude.ok, false);
  assert.equal(downgradedClaude.errorCode, "model_mismatch");

  assert.equal(extractJsonFromText("...Wait let me think\n{\"decisions\":[]}").json, undefined);
  assert.deepEqual(extractJsonFromText("```json\n{\"a\":1}\n```").json, { a: 1 });

  // 6d. Optional codex harness mapping preserves exact seat model and isolated read-only flags.
  const codexSpec = subFallbackSpec("openai", "gpt-6.3-astra", { roundtable: { subFallback: { openaiHarness: "codex" } } });
  assert.equal(codexSpec.transport, "sub-fallback:codex");
  assert.throws(() => codexSpec.buildArgs("sys"), /isolated cwd/);
  assert.deepEqual(
    codexSpec.buildArgs("sys", "/tmp/oracle-sub-fallback-demo"),
    ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-C", "/tmp/oracle-sub-fallback-demo", "--model", "gpt-6.3-astra", "-"],
  );

  // 6e. Secret-bearing output from subscription fallback is rejected and never persisted to disk.
  const secret = "sk-proj-" + "z".repeat(28);
  const fSecret = createFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    subRespond: call => ({
      ...defaultAnswer(call),
      json: { ...defaultAnswer(call).json, rationale: secret },
    }),
  });
  const rSecret = await fSecret.start();
  assert.equal(rSecret.status, "incomplete");
  assert.match(rSecret.stopReason, /anthropic R1_BLIND: screen_rejected \[serialized\/token\]/);
  assert.equal(fSecret.subCalls.length, 1);
  assert.ok(!read(fSecret.ledgerFile).includes(secret));
  for (const name of ["journal.jsonl", "decision.md", "result.json"]) {
    assert.ok(!read(fSecret.file(name)).includes(secret), `${name} must never contain unredacted secret`);
  }

  // 6f. Explicit --seat-model override carries exact overridden model into subscription fallback & ledger.
  const fOverride = createFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
  });
  const rOverride = await fOverride.start({ seatModels: { anthropic: "claude-opus-5-5" } });
  assert.equal(rOverride.status, "consensus");
  assert.ok(fOverride.subCalls.length >= 4);
  assert.ok(fOverride.subCalls.every(c => c.provider === "anthropic" && c.model === "claude-opus-5-5"));
  const overrideRow = fOverride.effective().find(r => r.provider === "anthropic");
  assert.equal(overrideRow.model, "claude-opus-5-5");
  assert.equal(overrideRow.seatSource, "override");
  assert.equal(overrideRow.payer, "subscription");
  assert.equal(overrideRow.costUsd, 0);
});

test("7. --no-sub-fallback & unavailable/failing subscription harness fail closed", async t => {
  // 7a. CLI parser accepts --no-sub-fallback on start and resume, rejects duplicates/values.
  assert.equal(parseConverge(["--brief", "-", "--max-usd", "3"]).subFallback, true);
  assert.equal(parseConverge(["--brief", "-", "--max-usd", "3", "--no-sub-fallback"]).subFallback, false);
  assert.equal(parseConverge(["--resume", "run-1"]).subFallback, true);
  assert.equal(parseConverge(["--resume", "run-1", "--no-sub-fallback"]).subFallback, false);
  assert.throws(() => parseConverge(["--brief", "-", "--max-usd", "3", "--no-sub-fallback", "--no-sub-fallback"]), /duplicate/);

  // 7b. Shipped CLI dry-run echoes subFallback boolean in JSON.
  const root = temp(t);
  const state = join(root, "state"), runs = join(root, "runs");
  mkdirSync(state); mkdirSync(runs);
  const dry = flag => JSON.parse(spawnSync(
    process.execPath,
    [join(ROOT, "bin/oracle"), "roundtable", "converge", "--brief", "-", "--max-usd", "3", "--dry-run", "--json", ...(flag ? [flag] : [])],
    {
      input: "Decide transport",
      encoding: "utf8",
      env: { HOME: root, PATH: "", ORACLE_STATE_DIR: state, ORACLE_RUNS_DIR: runs, ORACLE_NO_PROMPT: "1" },
    },
  ).stdout);
  assert.equal(dry().subFallback, true);
  assert.equal(dry("--no-sub-fallback").subFallback, false);

  // 7c. --no-sub-fallback preserves original `incomplete: "${provider} closed"` behavior.
  const fOff = createFixture(t, { closures: { anthropic: { reason: "quota", until: null } } });
  const rOff = await fOff.start({ subFallback: false });
  assert.equal(rOff.status, "incomplete");
  assert.equal(rOff.stopReason, "anthropic closed");
  assert.equal(fOff.subCalls.length, 0);
  assert.equal(fOff.apiCalls.length, 0);

  // 7d. Missing subscription harness binary fails closed with actionable `unavailable` message and releases $0 hold cleanly.
  const fMissing = createFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    subRespond: () => ({ ok: false, unavailable: true, errorCode: "ENOENT" }),
  });
  const rMissing = await fMissing.start();
  assert.equal(rMissing.status, "incomplete");
  assert.ok(rMissing.stopReason.startsWith("anthropic subscription fallback unavailable"));
  assert.match(rMissing.stopReason, /'claude'/);
  assert.ok(rMissing.stopReason.includes(`--resume ${fMissing.runId}`));
  assert.ok(rMissing.stopReason.includes("--no-sub-fallback"));
  assert.equal(rMissing.uncertainSpentUsd, 0);
  assert.ok(!fMissing.effective().some(r => r.reservation), "no dangling reservation left after unspawned fallback");

  // 7e. Subscription harness auth/429/timeout error fails closed cleanly with `failed` and $0 API cost.
  const fFail = createFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    subRespond: () => ({ ok: false, errorCode: "exit_nonzero", error: "429 rate limited" }),
  });
  const rFail = await fFail.start();
  assert.equal(rFail.status, "incomplete");
  assert.match(rFail.stopReason, /^anthropic subscription fallback failed during R1_BLIND \(exit_nonzero via sub-fallback:claude;/);
  assert.match(rFail.stopReason, /check subscription CLI rate limits\/health or restore anthropic API credits/);
  assert.match(rFail.stopReason, /fresh 'oracle roundtable converge' run/);
  assert.match(rFail.stopReason, /--no-sub-fallback/);
  assert.doesNotMatch(rFail.stopReason, /--resume/);

  // Timeout failure also uses the shared screened diagnostic with cause + non-resume recovery action
  const fTimeout = createFixture(t, {
    closures: { anthropic: { reason: "quota", until: "2027-01-01T00:00:00Z" } },
    subRespond: () => ({ ok: false, timeout: true, errorCode: "timeout", error: "subscription fallback timed out after 300000ms" }),
  });
  const rTimeout = await fTimeout.start();
  assert.equal(rTimeout.status, "incomplete");
  assert.match(rTimeout.stopReason, /^anthropic subscription fallback failed during R1_BLIND \(timeout via sub-fallback:claude;/);
  assert.match(rTimeout.stopReason, /fresh 'oracle roundtable converge' run/);
  assert.doesNotMatch(rTimeout.stopReason, /--resume/);
  const anthRow = fFail.effective().find(r => r.provider === "anthropic");
  assert.equal(anthRow.payer, "subscription");
  assert.equal(anthRow.costUsd, 0);
  assert.equal(anthRow.ok, false);
  assert.equal(anthRow.subFallbackError, true);

  // 7f. Real missing binary (ENOENT via spawn) fails closed cleanly with actionable recovery guidance.
  const fNoBin = createFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    cfg: {
      ...loadConfig(),
      roundtable: {
        ...loadConfig().roundtable,
        subFallback: { claudeBin: "/nonexistent/path/to/claude-missing-bin" },
      },
    },
  });
  delete fNoBin.deps.subFallbackFn;
  const rNoBin = await fNoBin.start();
  assert.equal(rNoBin.status, "incomplete");
  assert.ok(rNoBin.stopReason.startsWith("anthropic subscription fallback unavailable"));
  assert.ok(rNoBin.stopReason.includes("'/nonexistent/path/to/claude-missing-bin'"));
  assert.ok(rNoBin.stopReason.includes(`--resume ${fNoBin.runId}`));
  assert.ok(rNoBin.stopReason.includes("--no-sub-fallback"));
});

test("8. Backward-compatible resume: pre-PR-2b checkpoint resumes cleanly without breaking profileHash and completes via subscription fallback if a provider closes before resume", async t => {
  const f = createFixture(t);
  // Step 1: Run R1_BLIND cleanly on API (simulate pre-PR-2b run stopping after R1_BLIND via budget cap or external abort).
  // Capture R1_BLIND with maxUsd large enough for R1, then simulate pause by halting on R2_CRITIQUE via --no-sub-fallback + closed anthropic.
  let inR2 = false;
  const origApi = f.deps.spawnFn;
  f.deps.spawnFn = (exe, args, opts) => {
    const child = origApi(exe, args, opts);
    const origEnd = child.stdin.end;
    child.stdin.end = raw => {
      const payload = JSON.parse(raw);
      if (phaseOf(payload.schema) === "critique") inR2 = true;
      origEnd(raw);
    };
    return child;
  };
  // Pause right after R1_BLIND by closing anthropic as soon as R1_BLIND finishes (simulating a pre-PR-2b run paused with --no-sub-fallback).
  f.deps.afterDurableWrite = (type, event) => {
    if (type === "LEDGER_SETTLED" && f.journal().filter(e => e.type === "LEDGER_SETTLED").length === 3) {
      f.liveClosures.anthropic = { reason: "quota", until: null };
    }
  };
  const paused = await f.start({ subFallback: false });
  assert.equal(paused.status, "incomplete");
  assert.equal(paused.stopReason, "anthropic closed");
  assert.equal(inR2, false);
  assert.equal(f.apiCalls.length, 3, "only R1_BLIND ran before pause");

  // Verify pre-PR-2b panel/evidence compatibility directly.
  const evidence = readJson(f.file("evidence.json"));
  assert.equal(isCompatiblePanel(evidence.panel, f.cfg, { resume: true }), true);
  assert.equal(hash(evidence.panel), hash(panelFor(f.cfg)));

  // Step 2: Resume under PR 2b (default subFallback: true) — R1_BLIND is NOT rebilled,
  // Anthropic seamlessly completes R2_CRITIQUE..R4_RATIFY via subscription fallback, and the run reaches consensus!
  delete f.deps.afterDurableWrite;
  const resumed = await f.resume();
  assert.equal(resumed.status, "consensus");
  assert.equal(resumed.round, 4);
  assert.equal(f.apiCalls.filter(c => c.phase === "blind").length, 3, "R1_BLIND was replayed without rebilling");
  assert.equal(f.apiCalls.filter(c => c.provider === "anthropic").length, 1, "Anthropic only made its pre-pause R1_BLIND API call");
  assert.ok(f.subCalls.length >= 3 && f.subCalls.every(c => c.provider === "anthropic" && c.model === "claude-fable-5-2"));
  assert.ok(existsSync(f.file("decision.md")));
});

test("9. Finding 1: isolated 0700 temp cwd & repo-config-suppression flags across Claude, Pi, and Codex", async t => {
  const claudeSpec = subFallbackSpec("anthropic", "claude-fable-5-2");
  const claudeArgs = claudeSpec.buildArgs("sys-prompt");
  assert.deepEqual(claudeArgs, [
    "-p", "--model", "claude-fable-5-2",
    "--output-format", "json",
    "--no-session-persistence",
    "--setting-sources", "user",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--tools", "",
    "--system-prompt", "sys-prompt",
  ]);
  assert.ok(!claudeArgs.includes("--bare"), "must NOT pass --bare (disables keychain subscription OAuth)");

  const openaiSpec = subFallbackSpec("openai", "gpt-6.3-astra");
  assert.deepEqual(openaiSpec.buildArgs("sys-prompt"), [
    "--print", "--no-session", "--mode", "json",
    "--no-tools", "--no-extensions", "--no-skills",
    "--no-prompt-templates", "--no-themes", "--no-context-files",
    "--provider", "openai-codex", "--model", "gpt-6.3-astra",
    "--system-prompt", "sys-prompt",
  ]);
  const geminiSpec = subFallbackSpec("gemini", "gemini-4-carbon");
  assert.deepEqual(geminiSpec.buildArgs("sys-prompt"), [
    "--print", "--no-session", "--mode", "json",
    "--no-tools", "--no-extensions", "--no-skills",
    "--no-prompt-templates", "--no-themes", "--no-context-files",
    "--provider", "google-ai-ultra", "--model", "gemini-4-carbon",
    "--thinking", "medium",
    "--system-prompt", "sys-prompt",
  ]);

  // Real Codex subprocess proof: auth preflight + generation run inside fresh 0700 isolated temp cwd,
  // -C <isolatedCwd> matches actual process.cwd(), and temp dir is cleaned up after exit.
  const root = temp(t);
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const logFile = join(root, "codex.jsonl");
  const fakeCodex = join(binDir, "codex");
  writeFileSync(fakeCodex, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const cwd = fs.realpathSync(process.cwd());
const mode = fs.statSync(cwd).mode & 0o777;
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, cwd, mode }) + "\\n");
if (args[0] === "login" && args[1] === "status") {
  process.stdout.write("Logged in using ChatGPT\\n");
  process.exit(0);
}
fs.readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({ ok: true }));
`);
  chmodSync(fakeCodex, 0o755);

  const codexSpec = subFallbackSpec("openai", "gpt-6.3-astra", {
    roundtable: { subFallback: { openaiHarness: "codex", codexBin: fakeCodex } },
  });
  const res = await callSubFallbackChild(codexSpec, { system: "Return JSON", user: "{}", schema: { type: "object" } }, { timeoutMs: 10_000 });
  assert.equal(res.ok, true);
  assert.deepEqual(res.json, { ok: true });
  assert.equal(res.subAuth, "chatgpt");

  const records = readLines(logFile);
  assert.equal(records.length, 2, "auth preflight + exec invocation");
  const [authRec, execRec] = records;
  assert.deepEqual(authRec.args, ["login", "status"]);
  assert.equal(authRec.cwd, execRec.cwd);
  assert.notEqual(authRec.cwd, realpathSync(process.cwd()));
  assert.match(authRec.cwd, /oracle-sub-fallback-/);
  assert.equal(authRec.mode, 0o700);
  assert.deepEqual(execRec.args, [
    "exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-C", execRec.cwd, "--model", "gpt-6.3-astra", "-",
  ]);
  assert.equal(existsSync(execRec.cwd), false, "isolated temp cwd must be removed after exit");
});

test("10. Finding 2: fail-closed subscription-only CLI auth preflight accepts subscription logins and rejects API-key/Bedrock/Vertex/Foundry/logged-out BEFORE provider I/O", async t => {
  const root = temp(t);
  const makeBin = (name, script) => {
    const p = join(root, name);
    writeFileSync(p, `#!${process.execPath}\n${script}\n`);
    chmodSync(p, 0o755);
    return p;
  };

  // 10a. Claude accept + reject matrix
  const claudeCases = [
    { name: "claude-ok", code: 0, out: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }), ok: true, subAuth: "claude.ai:max" },
    { name: "claude-apikey", code: 0, out: JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", subscriptionType: "max" }), ok: false },
    { name: "claude-bedrock", code: 0, out: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "bedrock", subscriptionType: "max" }), ok: false },
    { name: "claude-vertex", code: 0, out: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "vertex", subscriptionType: "max" }), ok: false },
    { name: "claude-foundry", code: 0, out: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "foundry", subscriptionType: "max" }), ok: false },
    { name: "claude-loggedout", code: 0, out: JSON.stringify({ loggedIn: false, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }), ok: false },
    { name: "claude-nosub", code: 0, out: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "" }), ok: false },
    { name: "claude-exit1", code: 1, out: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }), ok: false },
    { name: "claude-badjson", code: 0, out: "not-json", ok: false },
  ];
  for (const c of claudeCases) {
    const bin = makeBin(c.name, `process.stdout.write(${JSON.stringify(c.out)}); process.exit(${c.code});`);
    const spec = subFallbackSpec("anthropic", "claude-fable-5-2", { roundtable: { subFallback: { claudeBin: bin } } });
    const res = await verifySubFallbackAuth(spec);
    assert.equal(res.ok, c.ok, `claude case ${c.name}`);
    if (c.ok) assert.equal(res.subAuth, c.subAuth);
    else {
      assert.equal(res.unavailable, true);
      assert.equal(res.errorCode, "sub_auth_not_subscription");
    }
  }

  // 10b. Pi accept + reject matrix (openai-codex and google-ai-ultra)
  const piArgsLog = join(root, "pi-auth-args.jsonl");
  const piCases = [
    { name: "pi-openai-ok", provider: "openai", model: "gpt-6.3-astra", code: 0, out: JSON.stringify({ status: "ready", provider: "openai-codex", authType: "oauth" }), ok: true, subAuth: "oauth:openai-codex" },
    { name: "pi-gemini-ok", provider: "gemini", model: "gemini-4-carbon", code: 0, out: JSON.stringify({ status: "ready", provider: "google-ai-ultra", authType: "oauth" }), ok: true, subAuth: "oauth:google-ai-ultra" },
    { name: "pi-apikey", provider: "openai", model: "gpt-6.3-astra", code: 0, out: JSON.stringify({ status: "ready", provider: "openai-codex", authType: "api_key" }), ok: false },
    { name: "pi-notready", provider: "gemini", model: "gemini-4-carbon", code: 0, out: JSON.stringify({ status: "not_ready", provider: "google-ai-ultra", authType: "oauth" }), ok: false },
    { name: "pi-invalid", provider: "gemini", model: "gemini-4-carbon", code: 0, out: JSON.stringify({ status: "invalid", provider: "google-ai-ultra", authType: "oauth" }), ok: false },
    { name: "pi-wrongprov", provider: "gemini", model: "gemini-4-carbon", code: 0, out: JSON.stringify({ status: "ready", provider: "openai-codex", authType: "oauth" }), ok: false },
    { name: "pi-exit1", provider: "openai", model: "gpt-6.3-astra", code: 1, out: JSON.stringify({ status: "ready", provider: "openai-codex", authType: "oauth" }), ok: false },
  ];
  for (const c of piCases) {
    const bin = makeBin(c.name, `require("node:fs").appendFileSync(${JSON.stringify(piArgsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n"); process.stdout.write(${JSON.stringify(c.out)}); process.exit(${c.code});`);
    const spec = subFallbackSpec(c.provider, c.model, { roundtable: { subFallback: { piBin: bin } } });
    const res = await verifySubFallbackAuth(spec);
    assert.equal(res.ok, c.ok, `pi case ${c.name}`);
    if (c.ok) assert.equal(res.subAuth, c.subAuth);
    else {
      assert.equal(res.unavailable, true);
      assert.equal(res.errorCode, "sub_auth_not_subscription");
    }
  }
  for (const args of readLines(piArgsLog)) {
    assert.ok(!args.includes("--credentials"), "pi auth check must NEVER pass --credentials");
  }

  // 10c. Codex accept + reject matrix
  const codexCases = [
    { name: "codex-ok", code: 0, out: "Logged in using ChatGPT\n", err: "", ok: true, subAuth: "chatgpt" },
    { name: "codex-stderr-ok", code: 0, out: "", err: "Logged in using ChatGPT\n", ok: true, subAuth: "chatgpt" },
    { name: "codex-apikey", code: 0, out: "Logged in using an API key\n", err: "", ok: false },
    { name: "codex-stderr-apikey", code: 0, out: "", err: "Logged in using an API key\n", ok: false },
    { name: "codex-loggedout", code: 0, out: "Not logged in\n", err: "", ok: false },
    { name: "codex-exit1", code: 1, out: "Logged in using ChatGPT\n", err: "", ok: false },
  ];
  for (const c of codexCases) {
    const bin = makeBin(c.name, `process.stdout.write(${JSON.stringify(c.out)}); process.stderr.write(${JSON.stringify(c.err)}); process.exit(${c.code});`);
    const spec = subFallbackSpec("openai", "gpt-6.3-astra", { roundtable: { subFallback: { openaiHarness: "codex", codexBin: bin } } });
    const res = await verifySubFallbackAuth(spec);
    assert.equal(res.ok, c.ok, `codex case ${c.name}`);
    if (c.ok) assert.equal(res.subAuth, c.subAuth);
    else {
      assert.equal(res.unavailable, true);
      assert.equal(res.errorCode, "sub_auth_not_subscription");
    }
  }

  // 10d. End-to-end: failed auth preflight NEVER spawns provider I/O (generation command) or calls onSpawn!
  const genSentinel = join(root, "generation-was-called");
  const apiKeyClaude = makeBin("claude-reject-io", `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", subscriptionType: "" }));
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(genSentinel)}, "SHOULD_NOT_RUN");
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "{}" }));
`);
  let onSpawnCalled = false;
  const specReject = subFallbackSpec("anthropic", "claude-fable-5-2", { roundtable: { subFallback: { claudeBin: apiKeyClaude } } });
  const directRes = await callSubFallbackChild(specReject, { system: "s", user: "{}", schema: { type: "object" } }, {
    onSpawn: () => { onSpawnCalled = true; },
  });
  assert.equal(directRes.ok, false);
  assert.equal(directRes.unavailable, true);
  assert.equal(directRes.errorCode, "sub_auth_not_subscription");
  assert.equal(onSpawnCalled, false, "onSpawn must NOT fire when auth preflight rejects");
  assert.equal(existsSync(genSentinel), false, "provider I/O must NEVER run when auth preflight rejects");

  // Also verify through full runConverge: $0 hold cleanly cancelled, zero provider I/O, actionable halt message!
  const f = createFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    cfg: {
      ...loadConfig(),
      roundtable: { ...loadConfig().roundtable, subFallback: { claudeBin: apiKeyClaude } },
    },
  });
  delete f.deps.subFallbackFn;
  const out = await f.start();
  assert.equal(out.status, "incomplete");
  assert.ok(out.stopReason.startsWith("anthropic subscription fallback unavailable"));
  assert.ok(out.stopReason.includes(`'${apiKeyClaude}'`));
  assert.equal(existsSync(genSentinel), false, "converge must NOT spawn generation after rejected auth preflight");
  assert.ok(!f.effective().some(r => r.reservation), "unspawned $0 hold must be cancelled cleanly");
});

test("11. Finding 3: missing-key fallback resolves BEFORE API budget check while preserving API-first and --no-sub-fallback budget halts", async t => {
  // 11a. All API keys missing + positive --max-usd (0.50) below API first-wave cost -> succeeds at $0 via sub-fallback!
  const fAllMissing = createFixture(t);
  fAllMissing.deps.resolveKey = () => { throw new Error("key not synced"); };
  const rAllMissing = await fAllMissing.start({ maxUsd: 0.5 });
  assert.equal(rAllMissing.status, "consensus");
  assert.equal(rAllMissing.actualSpentUsd, 0);
  assert.equal(fAllMissing.apiCalls.length, 0);
  assert.ok(fAllMissing.subCalls.length >= 10);

  // 11b. API keys ARE available + positive --max-usd (0.50) below API first-wave cost -> halts with budget_exhausted (API-first preserved!)
  const fKeysPresent = createFixture(t);
  const rKeysPresent = await fKeysPresent.start({ maxUsd: 0.5 });
  assert.equal(rKeysPresent.status, "budget_exhausted");
  assert.equal(rKeysPresent.stopReason, "before R1_BLIND");
  assert.equal(fKeysPresent.subCalls.length, 0);
  assert.equal(fKeysPresent.apiCalls.length, 0);

  // 11c. --no-sub-fallback + missing keys + --max-usd 0.50 -> halts with budget_exhausted with 0 key lookups!
  const fNoSub = createFixture(t);
  let noSubLookups = 0;
  fNoSub.deps.resolveKey = () => { noSubLookups += 1; throw new Error("key not synced"); };
  const rNoSub = await fNoSub.start({ maxUsd: 0.5, subFallback: false });
  assert.equal(rNoSub.status, "budget_exhausted");
  assert.equal(noSubLookups, 0);

  // 11d. Mixed: OpenAI & Gemini missing keys, Anthropic has key, --max-usd 3 (covers Anthropic only, NOT 3 API seats) -> consensus!
  // Also verifies Anthropic key is resolved once per wave (not redundantly re-resolved after jitter).
  let anthLookups = 0;
  let r1AnthRetried = false;
  const fMixed = createFixture(t, {
    apiRespond(call) {
      if (call.provider === "anthropic" && call.phase === "blind" && !r1AnthRetried) {
        r1AnthRetried = true;
        return { ok: true, text: "bad-json-triggers-retry", usage };
      }
      return defaultAnswer(call);
    },
  });
  const origResolve = fMixed.deps.resolveKey;
  fMixed.deps.resolveKey = (cfg, p, opts) => {
    if (p === "openai" || p === "gemini") throw new Error(`key for ${p} missing`);
    anthLookups += 1;
    return origResolve(cfg, p, opts);
  };
  const rMixed = await fMixed.start({ maxUsd: 3 });
  assert.equal(rMixed.status, "consensus");
  const anthApiCalls = fMixed.apiCalls.filter(c => c.provider === "anthropic").length;
  assert.equal(anthLookups, anthApiCalls, "each Anthropic API attempt resolves its key once (no redundant post-jitter lookup)");
  assert.equal(fMixed.apiCalls.filter(c => c.provider !== "anthropic").length, 0);
  assert.ok(fMixed.subCalls.some(c => c.provider === "openai"));
  assert.ok(fMixed.subCalls.some(c => c.provider === "gemini"));
});

test("12. Finding 4: real sub-fallback-worker.mjs child-side independent deadline kills hung SIGTERM-ignoring harness + grandchild tree and removes isolated cwd even with parent timeout disabled", async t => {
  const root = temp(t);
  const pidsFile = join(root, "pids.json");
  const hungHarness = join(root, "hung-harness");
  writeFileSync(hungHarness, `#!${process.execPath}
const fs = require("node:fs");
const { spawn } = require("node:child_process");
process.on("SIGTERM", () => { /* ignore SIGTERM to prove worker escalates to SIGKILL */ });
const grandchild = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"], {
  stdio: "ignore",
});
fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({
  childPid: process.pid,
  grandchildPid: grandchild.pid,
  cwd: fs.realpathSync(process.cwd()),
}));
setInterval(() => {}, 10000);
`);
  chmodSync(hungHarness, 0o755);

  const spec = subFallbackSpec("anthropic", "claude-fable-5-2", {
    roundtable: { subFallback: { claudeBin: hungHarness } },
  });
  const started = Date.now();
  // On macOS a freshly written executable can take over 300ms just to start.
  // Give the harness time to install the signal handler that this test exercises.
  const timeoutMs = process.platform === "darwin" ? 1_000 : 300;
  // Disable parent-side timeout (`parentTimeoutMs: 0`) so ONLY sub-fallback-worker.mjs's independent child-side timer can terminate the run!
  const res = await callSubFallbackChild(
    spec,
    { system: "Return JSON", user: "{}", schema: { type: "object" } },
    {
      timeoutMs,
      parentTimeoutMs: 0,
      authFn: async () => ({ ok: true, subAuth: "claude.ai:max" }),
    },
  );
  const elapsed = Date.now() - started;

  assert.equal(res.ok, false);
  assert.equal(res.timeout, true);
  assert.equal(res.errorCode, "timeout");
  assert.equal(res.subAuth, "claude.ai:max");
  assert.ok(elapsed >= timeoutMs - 50 && elapsed < 5_000, `expected worker-side deadline with SIGKILL grace, got ${elapsed}ms`);

  const recorded = readJson(pidsFile);
  assert.ok(Number.isInteger(recorded.childPid) && recorded.childPid > 0);
  assert.ok(Number.isInteger(recorded.grandchildPid) && recorded.grandchildPid > 0);
  assert.throws(() => process.kill(recorded.childPid, 0), { code: "ESRCH" }, "hung harness child must be dead");
  assert.throws(() => process.kill(recorded.grandchildPid, 0), { code: "ESRCH" }, "hung grandchild in process group must be dead");
  assert.equal(existsSync(recorded.cwd), false, "worker must clean up isolated temp cwd");
});

test("12b. Finding 4b: worker retains process-group SIGKILL escalation when harness exits immediately on SIGTERM but stdio-independent grandchild ignores SIGTERM", async t => {
  const root = temp(t);
  const makeSplitHarness = (pidsFile) => {
    const bin = join(root, `split-harness-${Math.random().toString(36).slice(2, 8)}`);
    writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const { spawn } = require("node:child_process");
// Direct harness exits immediately on SIGTERM, while grandchild with independent stdio ignores SIGTERM.
const grandchild = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"], {
  stdio: "ignore",
});
fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({
  childPid: process.pid,
  grandchildPid: grandchild.pid,
  cwd: fs.realpathSync(process.cwd()),
}));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 10000);
`);
    chmodSync(bin, 0o755);
    return bin;
  };

  // (a) Child-side deadline timeout
  const timeoutPids = join(root, "timeout-pids.json");
  const timeoutSpec = subFallbackSpec("anthropic", "claude-fable-5-2", {
    roundtable: { subFallback: { claudeBin: makeSplitHarness(timeoutPids) } },
  });
  const timeoutRes = await callSubFallbackChild(
    timeoutSpec,
    { system: "Return JSON", user: "{}", schema: { type: "object" } },
    {
      timeoutMs: process.platform === "darwin" ? 1_000 : 250,
      parentTimeoutMs: 0,
      authFn: async () => ({ ok: true, subAuth: "claude.ai:max" }),
    },
  );
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.timeout, true);
  assert.equal(timeoutRes.errorCode, "timeout");
  const recT = readJson(timeoutPids);
  assert.throws(() => process.kill(recT.childPid, 0), { code: "ESRCH" }, "harness must be dead");
  assert.throws(() => process.kill(recT.grandchildPid, 0), { code: "ESRCH" }, "SIGTERM-ignoring grandchild must be killed before timeout resolves");
  assert.equal(existsSync(recT.cwd), false, "isolated cwd must be removed on timeout");

  // (b) Worker SIGTERM interruption
  const sigtermPids = join(root, "sigterm-pids.json");
  const sigtermSpec = subFallbackSpec("anthropic", "claude-fable-5-2", {
    roundtable: { subFallback: { claudeBin: makeSplitHarness(sigtermPids) } },
  });
  let workerPid = null;
  const sigtermPromise = callSubFallbackChild(
    sigtermSpec,
    { system: "Return JSON", user: "{}", schema: { type: "object" } },
    {
      timeoutMs: 30_000,
      parentTimeoutMs: 0,
      authFn: async () => ({ ok: true, subAuth: "claude.ai:max" }),
      onSpawn: (pid) => { workerPid = pid; },
    },
  );
  const deadline = Date.now() + 5_000;
  while ((!workerPid || !existsSync(sigtermPids)) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.ok(workerPid > 0 && existsSync(sigtermPids), "expected worker and split harness to start");
  process.kill(workerPid, "SIGTERM");
  const sigtermRes = await sigtermPromise;
  assert.equal(sigtermRes.ok, false);
  const recS = readJson(sigtermPids);
  assert.throws(() => process.kill(recS.childPid, 0), { code: "ESRCH" }, "harness must be dead after SIGTERM");
  assert.throws(() => process.kill(recS.grandchildPid, 0), { code: "ESRCH" }, "SIGTERM-ignoring grandchild must be killed before interruption resolves");
  assert.equal(existsSync(recS.cwd), false, "isolated cwd must be removed on interruption");
});

test("13. Finding 5: onSpawn throw against a SIGTERM-ignoring real Node child waits for SIGKILL + close and guarantees child is dead before resolving", async t => {
  const root = temp(t);
  const readyFile = join(root, "sigterm-ready");
  const sigtermSeenFile = join(root, "sigterm-seen");
  let spawnedPid = null;
  let capturedCwd = null;
  const spec = subFallbackSpec("anthropic", "claude-fable-5-2");
  const started = Date.now();
  const res = await callSubFallbackChild(
    spec,
    { system: "Return JSON", user: "{}", schema: { type: "object" } },
    {
      timeoutMs: 30_000,
      authFn: async () => ({ ok: true, subAuth: "claude.ai:max" }),
      spawnFn(_exe, _args, opts) {
        capturedCwd = opts.cwd;
        const child = spawn(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs");
process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(sigtermSeenFile)}, "ignored"); });
fs.writeFileSync(${JSON.stringify(readyFile)}, "ready");
setInterval(() => {}, 10000);`,
          ],
          opts,
        );
        // Wait synchronously until the child has registered its SIGTERM trap before returning it to callSubFallbackChild.
        const waitBuf = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 5_000;
        while (!existsSync(readyFile) && Date.now() < deadline) {
          Atomics.wait(waitBuf, 0, 0, 10);
        }
        assert.equal(existsSync(readyFile), true, "child must register SIGTERM handler before onSpawn");
        return child;
      },
      onSpawn(pid) {
        spawnedPid = pid;
        throw new Error("simulated journal write failure");
      },
    },
  );
  const elapsed = Date.now() - started;

  assert.equal(res.ok, false);
  assert.equal(res.errorCode, "spawn_record_failed");
  assert.equal(res.spawnCallbackError?.message, "simulated journal write failure");
  assert.ok(Number.isInteger(spawnedPid) && spawnedPid > 0);
  assert.equal(existsSync(sigtermSeenFile), true, "child received and ignored SIGTERM before SIGKILL escalation");
  assert.ok(elapsed >= 450, `must wait for SIGTERM -> 500ms SIGKILL -> close (resolved too early at ${elapsed}ms)`);
  // Immediately upon resolution, the child MUST already be dead!
  assert.throws(() => process.kill(spawnedPid, 0), { code: "ESRCH" }, "child MUST be dead before callSubFallbackChild resolves");
  assert.ok(capturedCwd && existsSync(capturedCwd) === false, "isolated temp cwd must be cleaned up on onSpawn failure");
});

test("14. Finding 6: actionable unavailable recovery message identifies harness binary, --resume <runId>, and --no-sub-fallback", async t => {
  const cases = [
    { provider: "openai", cfgOverride: {}, expectedBin: "pi" },
    { provider: "openai", cfgOverride: { openaiHarness: "codex" }, expectedBin: "codex" },
    { provider: "anthropic", cfgOverride: {}, expectedBin: "claude" },
    { provider: "gemini", cfgOverride: {}, expectedBin: "pi" },
  ];
  for (const c of cases) {
    const f = createFixture(t, {
      closures: { [c.provider]: { reason: "quota", until: null } },
      cfg: {
        ...loadConfig(),
        roundtable: { ...loadConfig().roundtable, subFallback: c.cfgOverride },
      },
    });
    delete f.deps.subFallbackFn;
    f.deps.subAuthFn = async () => ({
      ok: false,
      unavailable: true,
      errorCode: "sub_auth_not_subscription",
      error: "not logged in with subscription",
    });
    const out = await f.start();
    assert.equal(out.status, "incomplete");
    assert.ok(out.stopReason.startsWith(`${c.provider} subscription fallback unavailable`), `prefix mismatch: ${out.stopReason}`);
    assert.ok(out.stopReason.includes(`'${c.expectedBin}'`), `missing binary name '${c.expectedBin}' in: ${out.stopReason}`);
    assert.ok(out.stopReason.includes(`oracle roundtable converge --resume ${f.runId}`), `missing resume command in: ${out.stopReason}`);
    assert.ok(out.stopReason.includes("--no-sub-fallback"), `missing --no-sub-fallback in: ${out.stopReason}`);
  }
});

function createAuditFixture(t, {
  closures = {},
  ledgerSeed = [],
  apiRespond = null,
  subRespond = null,
  cfg = loadConfig(),
  env = null,
} = {}) {
  const root = temp(t);
  const runId = "20261230-170000-rt1";
  const ledger = [...ledgerSeed];
  const closed = [];
  const liveClosures = { ...closures };
  const apiCalls = [];
  const subCalls = [];
  const briefs = [];
  const now = new Date("2026-12-30T17:00:00Z");
  const defaultAuditJson = (provider, via) => ({
    verdict: `${provider} via ${via} found race`,
    states: ["idle", "active"],
    invariants: ["single writer"],
    findings: [
      {
        severity: "high",
        location: "src/state.ts:12",
        title: `Race (${provider})`,
        interleaving: "concurrent update across await",
        suggested_guard: "serialize state write",
      },
    ],
    skipped: "nothing",
  });
  const defaultAdjJson = {
    consensus_groups: [
      {
        finding_ids: ["F1", "F2"],
        severity: "high",
        location: "src/state.ts:12",
        title: "Shared state race",
        interleaving: "concurrent update across await",
        suggested_guard: "serialize state write",
        rationale: "Both seats report the same race.",
      },
    ],
    notes: "consensus verified",
  };
  const deps = {
    now: () => now,
    newId: () => runId,
    readLedger: () => ledger,
    appendLedger: (e) => ledger.push(e),
    readClosures: () => ({ ...liveClosures }),
    closeProvider: (p, r, u) => {
      closed.push({ provider: p, reason: r, until: u });
      liveClosures[p] = { reason: r, until: u };
    },
    resolveKey: (_c, p, opts) => ({ value: `dummy-${opts?.field ?? p}`, field: opts?.field ?? `${p.toUpperCase()}_API_KEY`, source: "test" }),
    collectFreshRemoteFiles: () => ({
      base: "main",
      baseSha: "abc1234567890def",
      fileContents: [{ file: "src/state.ts", content: "export async function step() {}\n", bytes: 32, truncated: false }],
    }),
    fetchOpenGithubWork: () => ({ openPrs: [], openIssues: [], skipped: null }),
    writeBrief: (b) => realWriteBrief({ ...b, runsDir: join(root, "runs") }),
    ...(env ? { env } : {}),
    callProvider: async (provider, _pcfg, _keyVal, payload) => {
      const phase = payload.op === "roundtable-adjudicate" ? "adjudicate" : "audit";
      const call = { provider, phase, payload };
      apiCalls.push(call);
      if (apiRespond) {
        const custom = await apiRespond(call);
        if (custom) return custom;
      }
      return {
        ok: true,
        usage: { input: 1000, cachedInput: 0, output: 100 },
        json: phase === "adjudicate" ? defaultAdjJson : defaultAuditJson(provider, "api"),
      };
    },
    subFallbackFn: async (req) => {
      subCalls.push(req);
      if (subRespond) {
        const custom = await subRespond(req);
        if (custom) return custom;
      }
      return {
        ok: true,
        usage: { input: 500, cachedInput: 0, output: 80 },
        subAuth: req.provider === "anthropic" ? "claude.ai:max" : `oauth:${req.spec.piProvider}`,
        json: req.phase === "adjudicate" ? defaultAdjJson : defaultAuditJson(req.provider, "sub"),
      };
    },
  };
  return {
    root,
    runId,
    ledger,
    closed,
    liveClosures,
    apiCalls,
    subCalls,
    briefs,
    deps,
    cfg,
    run: (opts = {}) => runRoundtable({
      repo: root,
      ghRepo: "example-org/demo",
      base: "main",
      files: ["src/state.ts"],
      cfg,
      deps,
      ...opts,
    }),
  };
}

test("15. Plain oracle roundtable: closed/cap-reached/keyless seats fall back to exact same-model subscription ($0 API) while open API seats spend credits first", async t => {
  // 15a. Anthropic closed on quota + Gemini at monthly cap -> OpenAI runs on API first, Anthropic & Gemini fall back to subscription.
  const f = createAuditFixture(t, {
    closures: { anthropic: { reason: "quota", until: "2027-01-01T00:00:00Z" } },
    ledgerSeed: [{ id: "prior-gem", at: "2026-12-15T00:00:00Z", provider: "gemini", costUsd: 496 }],
  });
  const out = await f.run();
  assert.equal(out.ok, true);
  assert.equal(out.subFallback, true);
  assert.deepEqual(f.apiCalls.filter(c => c.phase === "audit").map(c => c.provider), ["openai"]);
  assert.deepEqual(f.subCalls.map(c => [c.provider, c.model, c.spec.transport]).sort((a, b) => a[0].localeCompare(b[0])), [
    ["anthropic", "claude-fable-5-2", "sub-fallback:claude"],
    ["gemini", "gemini-4-carbon", "sub-fallback:pi-google-ai-ultra"],
  ]);
  // Adjudication prefers open API seat (OpenAI).
  assert.equal(out.adjudication.provider, "openai");
  assert.equal(out.adjudication.payer, "api");
  assert.equal(out.synthesis.consensus.length, 1);

  const oaiRes = out.results.find(r => r.provider === "openai");
  const antRes = out.results.find(r => r.provider === "anthropic");
  const gemRes = out.results.find(r => r.provider === "gemini");
  assert.equal(oaiRes.payer, "api");
  assert.ok(oaiRes.costUsd > 0);
  assert.equal(antRes.payer, "subscription");
  assert.equal(antRes.transport, "sub-fallback:claude");
  assert.equal(antRes.subAuth, "claude.ai:max");
  assert.equal(antRes.costUsd, 0);
  assert.equal(gemRes.payer, "subscription");
  assert.equal(gemRes.transport, "sub-fallback:pi-google-ai-ultra");
  assert.equal(gemRes.subAuth, "oauth:google-ai-ultra");
  assert.equal(gemRes.costUsd, 0);

  assert.equal(out.subFallbackSeats.length, 2);
  assert.deepEqual(
    out.subFallbackSeats.map(s => ({ provider: s.provider, model: s.model, payer: s.payer, transport: s.transport })).sort((a, b) => a.provider.localeCompare(b.provider)),
    [
      { provider: "anthropic", model: "claude-fable-5-2", payer: "subscription", transport: "sub-fallback:claude" },
      { provider: "gemini", model: "gemini-4-carbon", payer: "subscription", transport: "sub-fallback:pi-google-ai-ultra" },
    ],
  );
  assert.equal(out.brief.extra?.subFallbackSeats?.length ?? JSON.parse(read(join(out.brief.dir, "meta.json"))).subFallbackSeats.length, 2);
  const meta = JSON.parse(read(join(out.brief.dir, "meta.json")));
  assert.equal(meta.subFallbackSeats.length, 2);
  assert.equal(meta.providers.find(p => p.provider === "anthropic").payer, "subscription");
  assert.equal(meta.providers.find(p => p.provider === "openai").payer, "api");

  const md = read(join(out.brief.dir, "brief.md"));
  assert.match(md, /- provider: .*anthropic: payer=subscription \(sub-fallback:claude\)/);
  assert.match(md, /- subscription fallback \(\$0 API\): anthropic=claude-fable-5-2 via sub-fallback:claude \(claude\.ai:max\), gemini=gemini-4-carbon via sub-fallback:pi-google-ai-ultra \(oauth:google-ai-ultra\)/);
  assert.match(md, /\| anthropic \| claude-fable-5-2 \| ok \(sub-fallback:claude\) \| \$0\.0000 \|/);
  assert.match(md, /\| gemini \| gemini-4-carbon \| ok \(sub-fallback:pi-google-ai-ultra\) \| \$0\.0000 \|/);

  const antLedger = f.ledger.find(e => e.provider === "anthropic");
  assert.equal(antLedger.payer, "subscription");
  assert.equal(antLedger.transport, "sub-fallback:claude");
  assert.equal(antLedger.subAuth, "claude.ai:max");
  assert.equal(antLedger.costUsd, 0);
  assert.equal(antLedger.keySlot, null);
  assert.equal(antLedger.keySource, "sub-fallback");

  // 15b. Missing API key on OpenAI falls back to pi-openai-codex without closing OpenAI.
  const fKey = createAuditFixture(t);
  const origResolve = fKey.deps.resolveKey;
  fKey.deps.resolveKey = (cfg, p, opts) => {
    if (p === "openai") throw new Error("OPENAI_API_KEY not synced");
    return origResolve(cfg, p, opts);
  };
  const outKey = await fKey.run();
  assert.equal(outKey.ok, true);
  assert.deepEqual(fKey.closed, []);
  assert.equal(fKey.apiCalls.filter(c => c.provider === "openai").length, 0);
  const oaiKeyRes = outKey.results.find(r => r.provider === "openai");
  assert.equal(oaiKeyRes.payer, "subscription");
  assert.equal(oaiKeyRes.model, "gpt-6.3-astra");
  assert.equal(oaiKeyRes.transport, "sub-fallback:pi-openai-codex");
  assert.equal(oaiKeyRes.costUsd, 0);
});

test("16. Plain oracle roundtable: live API quotaRefusal closes provider and falls back to subscription seat (including adjudication when all seats deplete)", async t => {
  const quota400 = {
    ok: false,
    status: 400,
    error: '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC."}}',
  };
  // 16a. Anthropic HTTP 400 quotaRefusal falls back to claude subscription while OpenAI + Gemini stay on API.
  const f = createAuditFixture(t, {
    apiRespond: (call) => (call.provider === "anthropic" ? quota400 : null),
  });
  const out = await f.run();
  assert.equal(out.ok, true);
  assert.deepEqual(f.closed.map(c => c.provider), ["anthropic"]);
  assert.equal(f.subCalls.length, 1);
  assert.equal(f.subCalls[0].provider, "anthropic");
  assert.equal(f.subCalls[0].model, "claude-fable-5-2");

  const antRes = out.results.find(r => r.provider === "anthropic");
  assert.equal(antRes.ok, true);
  assert.equal(antRes.payer, "subscription");
  assert.equal(antRes.transport, "sub-fallback:claude");
  assert.equal(antRes.apiQuotaRefusal, true);
  assert.equal(antRes.quotaRefusal, false);
  assert.equal(antRes.costUsd, 0);
  assert.equal(out.subFallbackSeats.length, 1);
  assert.equal(out.subFallbackSeats[0].provider, "anthropic");

  const antRows = f.ledger.filter(e => e.provider === "anthropic");
  assert.equal(antRows.length, 2, "records API refusal row + $0 subscription fallback row");
  assert.equal(antRows[0].refusal, true);
  assert.equal(antRows[1].payer, "subscription");
  assert.equal(antRows[1].costUsd, 0);
  assert.equal(antRows[1].ok, true);

  // 16b. When all 3 providers hit quotaRefusal, adjudication also falls back cleanly to subscription ($0 API).
  const fAll = createAuditFixture(t, {
    apiRespond: () => quota400,
  });
  const outAll = await fAll.run();
  assert.equal(outAll.ok, true);
  assert.equal(outAll.synthesis.totalCostUsd, 0);
  assert.equal(outAll.adjudication.ok, true);
  assert.equal(outAll.adjudication.payer, "subscription");
  assert.equal(outAll.adjudication.costUsd, 0);
  assert.equal(outAll.synthesis.consensus.length, 1);
  assert.equal(outAll.subFallbackSeats.length, 3);

  // 16c. Content refusal NEVER triggers subscription fallback.
  const fRefusal = createAuditFixture(t, {
    apiRespond: (call) => (call.provider === "anthropic" ? { ok: true, usage: { input: 100, output: 5 }, meta: { stopReason: "refusal" } } : null),
  });
  const outRefusal = await fRefusal.run();
  assert.equal(outRefusal.subFallbackSeats, undefined);
  assert.equal(fRefusal.subCalls.length, 0);
  assert.equal(fRefusal.closed.length, 0);
  assert.equal(outRefusal.results.find(r => r.provider === "anthropic").ok, false);
});

test("17. Plain oracle roundtable: --no-sub-fallback preserves old skip behavior for closed, keyless, and quota-refused seats", async t => {
  const quota400 = {
    ok: false,
    status: 400,
    error: '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits."}}',
  };
  const f = createAuditFixture(t, {
    closures: { gemini: { reason: "quota", until: "2027-01-01T00:00:00Z" } },
    apiRespond: (call) => (call.provider === "anthropic" ? quota400 : null),
  });
  const out = await f.run({ subFallback: false });
  assert.equal(out.subFallback, false);
  assert.equal(out.subFallbackSeats, undefined);
  assert.equal(f.subCalls.length, 0);
  assert.deepEqual(out.skippedProviders.map(s => s.provider), ["gemini"]);
  const antRes = out.results.find(r => r.provider === "anthropic");
  assert.equal(antRes.ok, false);
  assert.equal(antRes.quotaRefusal, true);
  assert.equal(antRes.payer, "api");
  assert.equal(out.results.find(r => r.provider === "openai").ok, true);
});

test("18. Plain oracle roundtable: --dry-run --json honestly shows API vs subscription fallback vs skipped seats", async t => {
  const root = temp(t);
  const bare = join(root, "origin.git");
  const clone = join(root, "repo");
  const stateDir = join(root, "state");
  const runsDir = join(root, "runs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bare], { stdio: "ignore" });
  execFileSync("git", ["clone", bare, clone], { stdio: "ignore" });
  execFileSync("git", ["-C", clone, "config", "user.name", "Test"], { stdio: "ignore" });
  execFileSync("git", ["-C", clone, "config", "user.email", "t@e"], { stdio: "ignore" });
  mkdirSync(join(clone, "src"), { recursive: true });
  writeFileSync(join(clone, "src", "state.ts"), "export const v = 1;\n");
  execFileSync("git", ["-C", clone, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", clone, "commit", "-m", "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", clone, "push", "-u", "origin", "main"], { stdio: "ignore" });

  writeFileSync(join(stateDir, "closures.json"), JSON.stringify({
    anthropic: { reason: "quota", until: "2099-01-01T00:00:00Z" },
  }));

  const cliEnv = {
    HOME: root,
    PATH: process.env.PATH || "/usr/bin:/bin",
    ORACLE_STATE_DIR: stateDir,
    ORACLE_RUNS_DIR: runsDir,
    ORACLE_NO_PROMPT: "1",
    ORACLE_IGNORE_USER_CONFIG: "1",
  };
  const runCli = (...extraArgs) => spawnSync(
    process.execPath,
    [join(ROOT, "bin/oracle"), "roundtable", "--repo", clone, "--file", "src/state.ts", "--no-github", "--dry-run", ...extraArgs],
    { encoding: "utf8", env: cliEnv },
  );

  // Default: Anthropic closed -> planned as subscription fallback; OpenAI & Gemini planned as API.
  const defaultDry = runCli("--json");
  assert.equal(defaultDry.status, 0, defaultDry.stderr);
  const defJson = JSON.parse(defaultDry.stdout);
  assert.equal(defJson.dryRun, true);
  assert.equal(defJson.subFallback, true);
  assert.deepEqual(defJson.skippedProviders, []);
  assert.deepEqual(
    defJson.planned.map(p => ({ provider: p.provider, model: p.model, payer: p.payer, transport: p.transport ?? null })),
    [
      { provider: "openai", model: "gpt-6.3-astra", payer: "api", transport: null },
      { provider: "anthropic", model: "claude-fable-5-2", payer: "subscription", transport: "sub-fallback:claude" },
      { provider: "gemini", model: "gemini-4-carbon", payer: "api", transport: null },
    ],
  );
  assert.deepEqual(defJson.subFallbackSeats, [
    { provider: "anthropic", model: "claude-fable-5-2", payer: "subscription", transport: "sub-fallback:claude", reason: "closed: quota until 2099-01-01T00:00:00Z" },
  ]);

  // Human dry-run line indicates subscription fallback transport.
  const humanDry = runCli();
  assert.equal(humanDry.status, 0);
  assert.match(humanDry.stdout, /anthropic\/claude-fable-5-2\[sub:sub-fallback:claude\]/);

  // --no-sub-fallback: Anthropic is skipped instead of planned as subscription.
  const noSubDry = runCli("--no-sub-fallback", "--json");
  assert.equal(noSubDry.status, 0, noSubDry.stderr);
  const noSubJson = JSON.parse(noSubDry.stdout);
  assert.equal(noSubJson.subFallback, false);
  assert.equal(noSubJson.subFallbackSeats, undefined);
  assert.deepEqual(noSubJson.planned.map(p => ({ provider: p.provider, payer: p.payer })), [
    { provider: "openai", payer: "api" },
    { provider: "gemini", payer: "api" },
  ]);
  assert.deepEqual(noSubJson.skippedProviders, [
    { provider: "anthropic", model: "claude-fable-5-2", reason: "closed: quota until 2099-01-01T00:00:00Z" },
  ]);
});

test("19. Plain oracle roundtable: fail-closed when subscription CLI auth is unavailable, preserves seat-model overrides, and isolates env in real subprocesses", async t => {
  // 19a. Unavailable subscription auth fails closed for that seat without aborting healthy API peers.
  const fAuth = createAuditFixture(t, {
    closures: { anthropic: { reason: "quota", until: "2027-01-01T00:00:00Z" } },
  });
  delete fAuth.deps.subFallbackFn;
  fAuth.deps.subAuthFn = async () => ({
    ok: false,
    unavailable: true,
    errorCode: "sub_auth_not_subscription",
    error: "not authenticated with subscription",
  });
  const outAuth = await fAuth.run();
  assert.equal(outAuth.ok, true, "healthy OpenAI & Gemini peers still finish");
  const antAuth = outAuth.results.find(r => r.provider === "anthropic");
  assert.equal(antAuth.ok, false);
  assert.equal(antAuth.payer, "subscription");
  assert.equal(antAuth.errorCode, "sub_auth_not_subscription");
  assert.match(antAuth.error, /^anthropic subscription fallback unavailable \(requires 'claude' CLI with active subscription login; repair install\/auth or pass '--no-sub-fallback'\)$/);
  const antAuthRow = fAuth.ledger.find(e => e.provider === "anthropic");
  assert.equal(antAuthRow.ok, false);
  assert.equal(antAuthRow.errorCode, "sub_auth_not_subscription");
  assert.equal(antAuthRow.costUsd, 0);

  // Single-provider unavailable seat returns ok: false (exit 1).
  const outSingleFail = await fAuth.run({ providers: ["anthropic"] });
  assert.equal(outSingleFail.ok, false);
  assert.match(outSingleFail.results[0].error, /anthropic subscription fallback unavailable/);

  // 19b. --seat-model override + real OS subprocess with dirty API keys in parent env.
  const binDir = join(fAuth.root, "fakebin");
  mkdirSync(binDir, { recursive: true });
  const spawnLog = join(fAuth.root, "rt-sub-env.jsonl");
  const fakeClaude = join(binDir, "claude");
  writeFileSync(fakeClaude, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const leaked = Object.keys(process.env).filter(k => /_API_KEY/i.test(k) || k === "OP_SERVICE_ACCOUNT_TOKEN");
if (args[0] === "auth" && args[1] === "status") {
  fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ kind: "auth", leaked, args }) + "\\n");
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }));
  process.exit(0);
}
const model = args[args.indexOf("--model") + 1];
fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ kind: "gen", leaked, model }) + "\\n");
const out = { verdict: "Real child ok", states: ["s0"], invariants: ["i0"], findings: [], skipped: "nothing" };
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, model, result: JSON.stringify(out), usage: { input_tokens: 40, output_tokens: 15 } }));
`);
  chmodSync(fakeClaude, 0o755);

  const fReal = createAuditFixture(t, {
    closures: { anthropic: { reason: "quota", until: "2027-01-01T00:00:00Z" } },
    env: {
      PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
      HOME: fAuth.root,
      ANTHROPIC_API_KEY: "sk-ant-secret-must-not-leak",
      OPENAI_API_KEY: "sk-proj-secret-must-not-leak",
    },
  });
  delete fReal.deps.subFallbackFn;
  const outReal = await fReal.run({
    providers: ["anthropic"],
    seatModels: { anthropic: "claude-opus-5-5" },
  });
  assert.equal(outReal.ok, true);
  assert.equal(outReal.seatRoster, "override");
  assert.equal(outReal.results[0].model, "claude-opus-5-5");
  assert.equal(outReal.results[0].payer, "subscription");
  assert.equal(outReal.results[0].subAuth, "claude.ai:max");
  assert.equal(outReal.results[0].costUsd, 0);
  const realRow = fReal.ledger.find(e => e.provider === "anthropic");
  assert.equal(realRow.model, "claude-opus-5-5");
  assert.equal(realRow.seatSource, "override");
  const records = readLines(spawnLog);
  assert.equal(records.length, 2);
  assert.deepEqual(records[0].leaked, []);
  assert.deepEqual(records[1].leaked, []);
  assert.equal(records[1].model, "claude-opus-5-5");
});
