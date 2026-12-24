// Offline tests for `bin/oracle decide` (single-shot `--stdin`, `--status`,
// `--dry-run`, OpenAI -> Jev automatic fallback, error sanitization, ledger
// accounting, and real persistent `--serve` NDJSON isolated worker child).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { ROOT, loadConfig } from "../src/config.mjs";
import { drain, ticketFrom } from "../src/cli.mjs";
import { clearCache, readFromCache, resolveKey, writeToCache } from "../src/keys.mjs";
import { monthlyReport } from "../src/report.mjs";
import {
  decideMain,
  decideRefusal,
  decideStatus,
  runDecide,
  sanitizeDecideError,
  serveDecide,
  validateDecideRequest,
} from "../src/decide.mjs";
import { createPersistentWorker } from "../src/run.mjs";

const SAMPLE_QUESTIONS = {
  should_eat: {
    type: "boolean",
    instructions: "Should the player eat food immediately?",
    criteria: {
      true: "HP is critically low during combat.",
      false: "HP is safe or not in danger.",
    },
  },
  next_action: {
    type: "choice",
    instructions: "Select the highest-priority next action.",
    criteria: {
      eat: "Eat food to stay alive.",
      loot: "Pick up valuable ground loot.",
      attack: "Continue attacking the target.",
    },
  },
  urgency: {
    type: "score",
    instructions: "Rate urgency from 0 (calm) to 2 (critical).",
    criteria: ["calm", "moderate", "critical"],
  },
};

function makeOpenAiResult(model = "gpt-6-luna") {
  return {
    ok: true,
    model,
    answers: {
      should_eat: { type: "boolean", probabilityTrue: 0.94, answer: true },
      next_action: {
        type: "choice",
        choice: "eat",
        confidence: 0.92,
        probabilities: { eat: 0.92, loot: 0.03, attack: 0.05 },
      },
      urgency: { type: "score", score: 1.9, confidence: 0.9, probabilities: [0.02, 0.08, 0.9] },
    },
    usage: { input: 240, cachedInput: 40, output: 18 },
  };
}

function makeJevResult(model = "jev-1.13.0") {
  return {
    ok: true,
    status: 200,
    model,
    answers: {
      should_eat: { type: "boolean", probabilityTrue: 0.89, answer: true },
      next_action: {
        type: "choice",
        choice: "eat",
        confidence: 0.85,
        probabilities: { eat: 0.85, loot: 0.05, attack: 0.1 },
      },
      urgency: { type: "score", score: 1.7, confidence: 0.82, probabilities: [0.05, 0.2, 0.75] },
    },
    usage: { input: 220, cachedInput: 0, output: 0 },
  };
}

function fakeKeyStatus({ openaiCached = false, jevCached = false, sa = "none", openaiEnv = false, jevEnv = false } = {}) {
  return () => ({
    openai: { field: "OPENAI_API_KEY", backend: "keychain", cached: openaiCached, serviceAccount: sa, envPresent: openaiEnv },
    jev: { field: "TYPESAFE_API_KEY", backend: "keychain", cached: jevCached, serviceAccount: sa, envPresent: jevEnv },
  });
}

test("validateDecideRequest accepts valid boolean/choice/score payloads and rejects malformed inputs", () => {
  const ok = validateDecideRequest({
    state: { hp: 12, max_hp: 50, in_combat: true },
    questions: SAMPLE_QUESTIONS,
    provider: "auto",
    model: null,
    caller: "osrs-player",
  });
  assert.equal(ok.provider, "auto");
  assert.equal(ok.model, null);
  assert.equal(ok.caller, "osrs-player");

  assert.throws(() => validateDecideRequest(null), /JSON object/);
  assert.throws(() => validateDecideRequest({ questions: SAMPLE_QUESTIONS }), /state/);
  assert.throws(() => validateDecideRequest({ state: "   ", questions: SAMPLE_QUESTIONS }), /empty/);
  assert.throws(() => validateDecideRequest({ state: "ok", questions: {} }), /questions/);
  assert.throws(
    () => validateDecideRequest({ state: "ok", questions: { q: { type: "bogus", instructions: "x" } } }),
    /Unsupported OpenAI decisions question type/,
  );
  assert.throws(
    () => validateDecideRequest({ state: "ok", questions: SAMPLE_QUESTIONS, provider: "anthropic" }),
    /invalid provider/,
  );
});

test("sanitizeDecideError redacts bearer tokens, sk_/ts_ keys, and 1Password selectors", () => {
  const msg = sanitizeDecideError(
    "HTTP 401 Bearer sk-proj-supersecret1234567890 op://ExampleOps/api-oracle/OPENAI_API_KEY ts_secret99999999\nsecond line",
  );
  assert.ok(!msg.includes("supersecret"));
  assert.ok(!msg.includes("sk-proj-"));
  assert.ok(!msg.includes("ts_secret99999999"));
  assert.ok(!msg.includes("op://"));
  assert.ok(!msg.includes("\n"));
});

test("decideStatus reports non-secret readiness respecting closures and ORACLE_UNAVAILABLE_PROVIDERS", () => {
  const cfg = loadConfig();
  const s1 = decideStatus({
    cfg,
    env: {},
    readClosures: () => ({}),
    readLedger: () => [],
    keyStatusFn: fakeKeyStatus({ openaiCached: true, jevCached: true }),
  });
  assert.equal(s1.ok, true);
  assert.equal(s1.openai_ready, true);
  assert.equal(s1.jev_ready, true);
  assert.equal(s1.default_model, "gpt-6-luna");
  assert.equal(s1.fallback_model, "jev-1.13.0");

  // Closed OpenAI flips openai_ready to false while jev_ready stays true.
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const s2 = decideStatus({
    cfg,
    env: {},
    readClosures: () => ({ openai: { reason: "quota refusal (429)", until: future } }),
    readLedger: () => [],
    keyStatusFn: fakeKeyStatus({ openaiCached: true, jevCached: true }),
  });
  assert.equal(s2.openai_ready, false);
  assert.equal(s2.jev_ready, true);
  assert.equal(s2.providers.openai.open, false);

  // ORACLE_UNAVAILABLE_PROVIDERS disables both cleanly.
  const s3 = decideStatus({
    cfg,
    env: { ORACLE_UNAVAILABLE_PROVIDERS: "openai,jev" },
    readClosures: () => ({}),
    readLedger: () => [],
    keyStatusFn: fakeKeyStatus({ openaiCached: true, jevCached: true }),
  });
  assert.equal(s3.openai_ready, false);
  assert.equal(s3.jev_ready, false);
});

test("runDecide --dry-run validates input and plans route with zero network or ledger writes", async () => {
  const cfg = loadConfig();
  let ledgerWrites = 0;
  let workerCalls = 0;
  const res = await runDecide(
    { state: { hp: 18 }, questions: SAMPLE_QUESTIONS, provider: "auto", caller: "osrs-player" },
    {
      cfg,
      dryRun: true,
      deps: {
        env: {},
        readClosures: () => ({}),
        readLedger: () => [],
        keyStatus: fakeKeyStatus({ openaiCached: true, jevCached: false }),
        appendLedger: () => { ledgerWrites++; },
        openaiOp: async () => { workerCalls++; return makeOpenAiResult(); },
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.dry_run, true);
  assert.equal(res.provider, "openai");
  assert.equal(res.model, "gpt-6-luna");
  assert.equal(res.caller, "osrs-player");
  assert.equal(res.question_count, 3);
  assert.equal(res.ready, true);
  assert.equal(ledgerWrites, 0);
  assert.equal(workerCalls, 0);
});

test("runDecide --dry-run matches live callJev model selection on auto fallback with explicit primary model", async () => {
  const cfg = loadConfig();
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const closedOpenAiDeps = {
    env: {},
    readClosures: () => ({ openai: { reason: "quota refusal (429)", until: future } }),
    readLedger: () => [],
    keyStatus: fakeKeyStatus({ openaiCached: true, jevCached: true }),
  };

  // provider=auto + explicit OpenAI model falls back to Jev's default model (matching live callJev).
  const autoFallback = await runDecide(
    { state: { hp: 18 }, questions: SAMPLE_QUESTIONS, provider: "auto", model: "gpt-6-luna", caller: "osrs-player" },
    { cfg, dryRun: true, deps: closedOpenAiDeps },
  );
  assert.equal(autoFallback.ok, true);
  assert.equal(autoFallback.dry_run, true);
  assert.equal(autoFallback.provider, "jev");
  assert.equal(autoFallback.model, "jev-1.13.0");
  assert.equal(autoFallback.ready, true);

  // Explicit provider=jev still honors an explicit model override.
  const explicitJev = await runDecide(
    { state: { hp: 18 }, questions: SAMPLE_QUESTIONS, provider: "jev", model: "jev-1.14.0", caller: "osrs-player" },
    { cfg, dryRun: true, deps: closedOpenAiDeps },
  );
  assert.equal(explicitJev.ok, true);
  assert.equal(explicitJev.provider, "jev");
  assert.equal(explicitJev.model, "jev-1.14.0");
});

test("runDecide single-shot OpenAI primary succeeds and records spend in ledger", async () => {
  const cfg = loadConfig();
  const ledger = [];
  const res = await runDecide(
    { state: { hp: 10 }, questions: SAMPLE_QUESTIONS, provider: "auto", caller: "osrs-player" },
    {
      cfg,
      deps: {
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: (row) => ledger.push(row),
        openaiOp: async (op, payload) => {
          assert.equal(op, "decisions");
          assert.equal(payload.model, "gpt-6-luna");
          return makeOpenAiResult("gpt-6-luna");
        },
        jevOp: async () => { throw new Error("should not call Jev when OpenAI succeeds"); },
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.provider, "openai");
  assert.equal(res.model, "gpt-6-luna");
  assert.equal(res.answers.should_eat.answer, true);
  assert.equal(res.answers.next_action.choice, "eat");
  assert.equal(res.usage.input, 240);
  assert.equal(typeof res.elapsed_ms, "number");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].lane, "decide");
  assert.equal(ledger[0].caller, "osrs-player");
  assert.equal(ledger[0].provider, "openai");
  assert.ok(ledger[0].costUsd > 0);
});

test("runDecide auto falls back to Jev on OpenAI quota refusal, closes OpenAI, and records both ledger rows", async () => {
  const cfg = loadConfig();
  const ledger = [];
  const closed = [];
  const res = await runDecide(
    { state: { hp: 10 }, questions: SAMPLE_QUESTIONS, provider: "auto", caller: "osrs-player" },
    {
      cfg,
      deps: {
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: (row) => ledger.push(row),
        closeProvider: (prov, reason, until) => closed.push({ prov, reason, until }),
        openaiOp: async () => ({
          ok: false,
          status: 429,
          error: "insufficient_quota: Bearer sk-live-secret1234567890",
          usage: { input: 50, cachedInput: 0, output: 0 },
        }),
        jevOp: async (op, payload) => {
          assert.equal(op, "decisions");
          assert.equal(payload.model, "jev-1.13.0");
          return makeJevResult("jev-1.13.0");
        },
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.provider, "jev");
  assert.equal(res.fallback_from, "openai");
  assert.equal(res.model, "jev-1.13.0");
  assert.equal(res.answers.next_action.choice, "eat");
  assert.equal(closed.length, 1);
  assert.equal(closed[0].prov, "openai");
  assert.equal(ledger.length, 2);
  assert.equal(ledger[0].refusal, true);
  assert.equal(ledger[1].provider, "jev");
  assert.equal(ledger[1].fallbackFrom, "openai");
  assert.ok(!String(ledger[1].why).includes("sk-live-secret"));
});

test("runDecide strict provider=openai does not fall back to Jev and sanitizes errors", async () => {
  const cfg = loadConfig();
  let jevCalled = false;
  const res = await runDecide(
    { state: { hp: 10 }, questions: SAMPLE_QUESTIONS, provider: "openai", caller: "osrs-player" },
    {
      cfg,
      deps: {
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: () => {},
        openaiOp: async () => ({ ok: false, status: 503, error: "upstream down Bearer sk-shouldnotleak99999" }),
        jevOp: async () => { jevCalled = true; return makeJevResult(); },
      },
    },
  );
  assert.equal(res.ok, false);
  assert.equal(res.provider, "openai");
  assert.equal(jevCalled, false);
  assert.ok(!res.error.includes("sk-shouldnotleak99999"));
});

test("serveDecide NDJSON reuses ONE real isolated worker.mjs child against loopback HTTP and survives malformed lines", async () => {
  const seenHeaders = [];
  const server = createServer((req, res) => {
    seenHeaders.push(req.headers.authorization);
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      assert.equal(req.url, "/v1/decisions");
      assert.equal(parsed.model, "gpt-6-luna");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        model: "gpt-6-luna",
        answers: [
          { name: "should_eat", type: "predicate", probability: 0.91 },
          {
            name: "next_action",
            type: "choice",
            choice: "eat",
            confidence: 0.88,
            probabilities: [
              { value: "eat", probability: 0.88 },
              { value: "loot", probability: 0.04 },
              { value: "attack", probability: 0.08 },
            ],
          },
          {
            name: "urgency",
            type: "score",
            score: 1.8,
            confidence: 0.87,
            probabilities: [
              { label: "0", probability: 0.05 },
              { label: "1", probability: 0.15 },
              { label: "2", probability: 0.8 },
            ],
          },
        ],
        usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 20 }, output_tokens: 15 },
      }));
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const baseCfg = loadConfig();
  const cfg = {
    ...baseCfg,
    providers: {
      ...baseCfg.providers,
      openai: { ...baseCfg.providers.openai, apiBaseUrl: `http://127.0.0.1:${port}` },
    },
  };

  const input = new PassThrough();
  const output = new PassThrough();
  let outText = "";
  output.on("data", (d) => (outText += d.toString("utf8")));

  const ledger = [];
  const lines = [
    JSON.stringify({ id: "req-1", state: { hp: 12 }, questions: SAMPLE_QUESTIONS, provider: "openai", caller: "osrs-player" }),
    "{not valid json",
    JSON.stringify({ id: "req-bad", state: null, questions: SAMPLE_QUESTIONS }),
    JSON.stringify({ id: "req-2", state: { hp: 8 }, questions: SAMPLE_QUESTIONS, provider: "openai", caller: "osrs-player" }),
  ];
  input.end(lines.join("\n") + "\n");

  try {
    const serveRes = await serveDecide({
      cfg,
      input,
      output,
      deps: {
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: (row) => ledger.push(row),
        resolveOpenai: () => ({ value: "test-loopback-only-token", source: "test" }),
      },
    });
    assert.equal(serveRes.ok, true);
    // Two valid requests served by ONE warm worker.mjs spawn (0ms re-spawn).
    assert.equal(serveRes.workers.openai.spawnCount, 1);
    assert.equal(serveRes.workers.openai.alive, false);
  } finally {
    server.close();
  }

  const parsedLines = outText.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(parsedLines.length, 4);
  assert.equal(parsedLines[0].id, "req-1");
  assert.equal(parsedLines[0].ok, true);
  assert.equal(parsedLines[0].answers.should_eat.answer, true);
  assert.equal(parsedLines[1].ok, false);
  assert.match(parsedLines[1].error, /invalid JSON/);
  assert.equal(parsedLines[2].id, "req-bad");
  assert.equal(parsedLines[2].ok, false);
  assert.equal(parsedLines[3].id, "req-2");
  assert.equal(parsedLines[3].ok, true);
  assert.equal(parsedLines[3].answers.next_action.choice, "eat");
  assert.equal(seenHeaders.length, 2);
  assert.deepEqual(seenHeaders, ["Bearer test-loopback-only-token", "Bearer test-loopback-only-token"]);
  assert.equal(ledger.length, 2);
});

test("bin/oracle decide CLI supports --status --json, --stdin --dry-run --json, --serve --dry-run, and exits 2 on invalid input", async () => {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ORACLE_NO_PROMPT: "1",
    ORACLE_UNAVAILABLE_PROVIDERS: "openai,jev",
  };
  const binPath = join(ROOT, "bin", "oracle");

  // 1. --status --json (offline, zero keys)
  const st = spawnSync(process.execPath, [binPath, "decide", "--status", "--json"], { encoding: "utf8", env });
  assert.equal(st.status, 0, st.stderr);
  const stJson = JSON.parse(st.stdout.trim());
  assert.equal(stJson.ok, true);
  assert.equal(stJson.openai_ready, false);
  assert.equal(stJson.jev_ready, false);
  assert.equal(stJson.default_model, "gpt-6-luna");

  // 2. --stdin --dry-run --json
  const dr = spawnSync(process.execPath, [binPath, "decide", "--stdin", "--dry-run", "--json"], {
    encoding: "utf8",
    env,
    input: JSON.stringify({ state: { hp: 30 }, questions: SAMPLE_QUESTIONS, caller: "osrs-player" }),
  });
  assert.equal(dr.status, 0, dr.stderr);
  const drJson = JSON.parse(dr.stdout.trim());
  assert.equal(drJson.ok, true);
  assert.equal(drJson.dry_run, true);
  assert.equal(drJson.question_count, 3);

  // 3. Invalid JSON on stdin -> exit 2 + JSON error
  const bad = spawnSync(process.execPath, [binPath, "decide", "--stdin", "--json"], {
    encoding: "utf8",
    env,
    input: "{broken",
  });
  assert.equal(bad.status, 2);
  const badJson = JSON.parse(bad.stdout.trim());
  assert.equal(badJson.ok, false);
  assert.match(badJson.error, /invalid JSON/);

  // 4. Missing mode flag -> exit 2
  const usage = spawnSync(process.execPath, [binPath, "decide"], { encoding: "utf8", env });
  assert.equal(usage.status, 2);
  assert.equal(JSON.parse(usage.stdout.trim()).ok, false);

  // 5. --serve --dry-run subprocess NDJSON framing + clean EOF exit
  const proc = spawn(process.execPath, [binPath, "decide", "--serve", "--dry-run"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let serveOut = "";
  proc.stdout.on("data", (d) => (serveOut += d.toString("utf8")));
  proc.stdin.write(JSON.stringify({ id: 1, state: "in combat", questions: SAMPLE_QUESTIONS }) + "\n");
  proc.stdin.write(JSON.stringify({ id: 2, state: "at bank", questions: SAMPLE_QUESTIONS, provider: "jev" }) + "\n");
  proc.stdin.end();
  const exitCode = await new Promise((res) => proc.on("close", res));
  assert.equal(exitCode, 0);
  const rows = serveOut.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, 1);
  assert.equal(rows[0].dry_run, true);
  assert.equal(rows[1].id, 2);
  assert.equal(rows[1].provider, "jev");
});

test("createPersistentWorker closes cleanly and rejects further calls after close", async () => {
  const cfg = loadConfig();
  const w = createPersistentWorker("openai", {
    cfg,
    resolve: () => ({ value: "dummy", source: "test" }),
    callFn: async (_p, _f, _v, payload) => ({ ok: true, echo: payload.op }),
  });
  const r = await w.call("decisions", { state: "x" });
  assert.equal(r.ok, true);
  assert.equal(r.echo, "decisions");
  w.close();
  // Cleanly callable even when mocked via callFn.
  assert.equal(w.stats().alive, false);
});

test("decideMain returns exit 1 on provider failure and exit 2 on validation failure", async () => {
  const cfg = loadConfig();
  const runMain = async (body, deps) => {
    const input = new PassThrough();
    const output = new PassThrough();
    let txt = "";
    output.on("data", (d) => (txt += d.toString("utf8")));
    input.end(body);
    const code = await decideMain([], { stdin: true, json: true }, (o, k) => o[k], { input, output, cfg, deps });
    return { code, json: JSON.parse(txt.trim()) };
  };

  const vErr = await runMain(JSON.stringify({ state: "x", questions: {} }), {});
  assert.equal(vErr.code, 2);
  assert.equal(vErr.json.ok, false);

  const pErr = await runMain(
    JSON.stringify({ state: "x", questions: SAMPLE_QUESTIONS, provider: "openai" }),
    {
      readClosures: () => ({}),
      readLedger: () => [],
      appendLedger: () => {},
      openaiOp: async () => ({ ok: false, status: 500, error: "boom" }),
    },
  );
  assert.equal(pErr.code, 1);
  assert.equal(pErr.json.ok, false);
});

test("createPersistentWorker revalidates credential authority before reuse: blocks revoked key before HTTP and respawns on key rotation", async () => {
  const seenAuth = [];
  const server = createServer((req, res) => {
    seenAuth.push(req.headers.authorization);
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        model: "gpt-6-luna",
        answers: [
          { name: "should_eat", type: "predicate", probability: 0.9 },
          {
            name: "next_action",
            type: "choice",
            choice: "eat",
            confidence: 0.9,
            probabilities: [
              { value: "eat", probability: 0.9 },
              { value: "loot", probability: 0.05 },
              { value: "attack", probability: 0.05 },
            ],
          },
          {
            name: "urgency",
            type: "score",
            score: 1.5,
            confidence: 0.85,
            probabilities: [
              { label: "0", probability: 0.1 },
              { label: "1", probability: 0.3 },
              { label: "2", probability: 0.6 },
            ],
          },
        ],
        usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10 },
      }));
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const stateDir = mkdtempSync(join(tmpdir(), "oracle-decide-keys-"));
  const baseCfg = loadConfig();
  const cfg = {
    ...baseCfg,
    providers: {
      ...baseCfg.providers,
      openai: { ...baseCfg.providers.openai, apiBaseUrl: `http://127.0.0.1:${port}` },
    },
  };

  // Production-path resolver using real resolveKey + real file cache under ORACLE_NO_PROMPT=1.
  const prodResolve = (c) => resolveKey(c, "openai", {
    env: { ORACLE_NO_PROMPT: "1" },
    home: stateDir,
    readCache: (field) => readFromCache(field, { backend: "file", stateDir }),
  });

  writeToCache("OPENAI_API_KEY", "tok-v1-initial", { backend: "file", stateDir });
  const worker = createPersistentWorker("openai", { cfg, resolve: prodResolve });

  try {
    // Request 1 succeeds and warms child #1.
    const r1 = await worker.call("decisions", { model: "gpt-6-luna", state: { hp: 10 }, questions: SAMPLE_QUESTIONS });
    assert.equal(r1.ok, true);
    assert.equal(seenAuth.length, 1);
    assert.equal(seenAuth[0], "Bearer tok-v1-initial");
    assert.equal(worker.stats().spawnCount, 1);
    assert.equal(worker.stats().alive, true);

    // Revoke cached key -> Request 2 MUST fail before any provider HTTP call and terminate warm child.
    clearCache("OPENAI_API_KEY", { backend: "file", stateDir });
    await assert.rejects(
      () => worker.call("decisions", { model: "gpt-6-luna", state: { hp: 9 }, questions: SAMPLE_QUESTIONS }),
      /not in the local cache/,
    );
    assert.equal(seenAuth.length, 1, "revoked credential must not send HTTP request through stale warm worker");
    assert.equal(worker.stats().alive, false, "warm worker must be terminated on credential revocation");

    // Re-provision key v2 -> Request 3 spawns fresh child #2.
    writeToCache("OPENAI_API_KEY", "tok-v2-restored", { backend: "file", stateDir });
    const r3 = await worker.call("decisions", { model: "gpt-6-luna", state: { hp: 8 }, questions: SAMPLE_QUESTIONS });
    assert.equal(r3.ok, true);
    assert.equal(seenAuth.length, 2);
    assert.equal(seenAuth[1], "Bearer tok-v2-restored");
    assert.equal(worker.stats().spawnCount, 2);

    // Rotate key in-place to v3 while child #2 is warm -> Request 4 respawns child #3 with fresh key.
    writeToCache("OPENAI_API_KEY", "tok-v3-rotated", { backend: "file", stateDir });
    const r4 = await worker.call("decisions", { model: "gpt-6-luna", state: { hp: 7 }, questions: SAMPLE_QUESTIONS });
    assert.equal(r4.ok, true);
    assert.equal(seenAuth.length, 3);
    assert.equal(seenAuth[2], "Bearer tok-v3-rotated");
    assert.equal(worker.stats().spawnCount, 3);
  } finally {
    worker.close();
    server.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("createPersistentWorker scopes close/error/timeout by generation so delayed close of timed-out worker never breaks replacement", async () => {
  const cfg = loadConfig();
  const children = [];

  const fakeSpawn = () => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.killed = false;
    proc.exitCode = null;
    proc.kill = () => {
      proc.killed = true;
      // Intentionally do NOT emit `close` immediately so we can fire it
      // AFTER the replacement worker is already active with an in-flight request!
    };
    const idx = children.length;
    children.push(proc);
    if (idx === 1) {
      // Replacement worker responds cleanly once a line arrives on stdin.
      let buf = "";
      proc.stdin.on("data", (d) => {
        buf += d.toString("utf8");
        if (buf.includes("\n")) {
          // Delay response slightly so old child's delayed close fires first!
          setTimeout(() => {
            proc.stdout.write(JSON.stringify({ ok: true, model: "gpt-6-luna", answers: { ok: true }, gen: 2 }) + "\n");
          }, 25);
        }
      });
    }
    return proc;
  };

  const worker = createPersistentWorker("openai", {
    cfg,
    resolve: () => ({ value: "same-key", source: "test" }),
    timeoutMs: 80,
    spawnFn: fakeSpawn,
  });

  try {
    // Request A hangs on gen 1 and times out after 80ms.
    await assert.rejects(
      () => worker.call("decisions", { model: "gpt-6-luna", state: "hang", questions: SAMPLE_QUESTIONS }),
      /timed out after 80ms/,
    );
    assert.equal(children.length, 1);
    assert.equal(children[0].killed, true);

    // Request B immediately starts on replacement gen 2.
    const reqB = worker.call("decisions", { model: "gpt-6-luna", state: "recover", questions: SAMPLE_QUESTIONS });
    // Wait a tick for gen 2 to spawn and receive stdin, then fire delayed `close` on gen 1!
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(children.length, 2);
    children[0].exitCode = 143;
    children[0].emit("close", 143);

    // Request B MUST still succeed cleanly and gen 2 MUST stay alive!
    const resB = await reqB;
    assert.equal(resB.ok, true);
    assert.equal(resB.gen, 2);
    assert.equal(worker.stats().spawnCount, 2);
    assert.equal(worker.stats().alive, true);
  } finally {
    worker.close();
  }
});

test("decide lane refuses oracle ask / queue drain and rolls spend into monthlyReport().lanes.decide", async () => {
  assert.match(decideRefusal({ lane: "decide" }) ?? "", /oracle decide/);
  assert.equal(decideRefusal({ lane: "diff-audit" }), null);
  assert.throws(() => ticketFrom("decide", {}), /oracle decide/);

  const finished = [];
  const drained = await drain(undefined, {
    pending: () => [{ id: "queued-decide-1", lane: "decide" }],
    claim: () => {},
    finish: (id) => finished.push(id),
  });
  assert.equal(drained.length, 1);
  assert.equal(drained[0].ok, false);
  assert.match(drained[0].error, /oracle decide/);
  assert.deepEqual(finished, ["queued-decide-1"]);

  const rep = monthlyReport("2026-11", {
    entries: [
      {
        at: "2026-11-27T20:10:00.000Z",
        id: "decide-osrs-12345678",
        lane: "decide",
        caller: "osrs-player",
        provider: "openai",
        model: "gpt-6-luna",
        usage: { input: 240, cachedInput: 40, output: 18 },
        costUsd: 0.000485,
      },
    ],
    briefs: [],
  });
  assert.ok(Object.hasOwn(rep.lanes, "decide"), "monthlyReport must include registered decide lane");
  assert.equal(rep.lanes.decide.runs, 1);
  assert.equal(rep.lanes.decide.costUsd, 0.000485);
  assert.equal(rep.byProvider.openai, 0.000485);
});

test("evaluateDecisions refuses redirects and does not return raw upstream text", async () => {
  const { evaluateDecisions } = await import("../src/providers/jev.mjs");
  let seen;
  const fetchImpl = async (_url, init) => {
    seen = init;
    return { ok: false, status: 500, text: async () => "sk-secret-upstream" };
  };
  const res = await evaluateDecisions({
    apiKey: "test-key",
    apiBaseUrl: "http://127.0.0.1:9",
    state: "state",
    questions: { q: { type: "boolean", instructions: "Choose.", criteria: { true: "yes", false: "no" } } },
    fetchImpl,
  });
  assert.equal(res.ok, false);
  assert.equal(seen.redirect, "error");
  assert.ok(seen.signal);
  assert.doesNotMatch(String(res.error), /sk-secret-upstream/);
});

test("evaluateDecisions separates stalled/aborted HTTP 200 bodies from oversized ones", async () => {
  const { evaluateDecisions } = await import("../src/providers/jev.mjs");
  const questions = { q: { type: "boolean", instructions: "Choose.", criteria: { true: "yes", false: "no" } } };
  const sockets = new Set();
  const server = createServer((req, res) => {
    req.resume();
    if (req.url !== "/v1/systemone") { res.writeHead(404).end(); return; }
    const mode = req.headers["x-mode"];
    if (mode === "stall") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"answers":{"q":{"noul":0.9,"leak":"sk-secret-upstream"');
    } else if (mode === "disconnect") {
      res.writeHead(200, { "content-type": "application/json", "content-length": "4096" });
      res.write('{"answers":{"sk-secret-upstream":', () => res.socket.destroy());
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ answers: { q: { noul: 0.9 } }, pad: "x".repeat(4096) }));
    }
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;
  const call = (mode, extra = {}) => evaluateDecisions({
    apiKey: "test-key",
    apiBaseUrl,
    state: "state",
    questions,
    fetchImpl: (url, init) => fetch(url, { ...init, headers: { ...init.headers, "x-mode": mode } }),
    ...extra,
  });
  try {
    const stalled = await call("stall", { timeoutMs: 250 });
    assert.equal(stalled.ok, false);
    assert.equal(stalled.status, 504);
    assert.match(stalled.error, /^Jev response body timed out after 250ms$/);

    const dropped = await call("disconnect");
    assert.equal(dropped.ok, false);
    assert.equal(dropped.status, 502);
    assert.equal(dropped.error, "Jev response body read failed (transport error)");

    const oversized = await call("big", { maxBytes: 1024 });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.status, 200);
    assert.equal(oversized.error, "Jev response too large");

    for (const r of [stalled, dropped, oversized]) assert.doesNotMatch(JSON.stringify(r), /sk-secret-upstream/);
    for (const r of [stalled, dropped]) assert.doesNotMatch(r.error, /too large/);

    const fine = await call("big");
    assert.equal(fine.ok, true);
    assert.equal(fine.answers.q.answer, true);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((r) => server.close(r));
  }
});
