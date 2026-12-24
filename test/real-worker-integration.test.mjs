// Real authority-chain integration tests: live loopback HTTP stubs +
// real isolated child workers + real resolveKey/resolveJevKey through a
// temp 0400 service-account token file and a fake `op` binary stub.
// No mocked resolveKey and no mocked callFn anywhere in this file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.mjs";
import { childEnv, resolveJevKey, resolveKey } from "../src/keys.mjs";
import { jevOp, openaiOp, runTicket } from "../src/run.mjs";
import { writeBrief } from "../src/brief.mjs";
import { runConverge } from "../src/roundtable/converge.mjs";

const CANONICAL_JEV = "op://Example Ops/Decision Service/credential";
const PRIMARY = "sk-FAKE-PRIMARY-9f2c";
const BACKUP = "sk-FAKE-BACKUP-7d31";
const ANTHROPIC_FAKE = "sk-ant-FAKE-4a1e";
const GEMINI_A = "AIzaFAKE-GEMINI-SLOT-A-1111";
const GEMINI_B = "AIzaFAKE-GEMINI-SLOT-B-2222";
const GEMINI_C = "AIzaFAKE-GEMINI-SLOT-C-3333";
const JEV_SECRET = "ts_FAKE_JEV_8x2k";
const GEMINI_QUOTA_ERR = "RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.";

const SAMPLE_Q = {
  should_eat: { type: "boolean", instructions: "Eat?", criteria: { true: "low hp", false: "safe" } },
  next_action: {
    type: "choice",
    instructions: "Action?",
    criteria: { eat: "eat food", loot: "loot", attack: "attack" },
  },
  urgency: { type: "score", instructions: "Urgency?", criteria: ["calm", "moderate", "critical"] },
};

function makeTokenFile(tmp) {
  const dir = join(tmp, ".config", "api-oracle");
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  const file = join(dir, "token");
  writeFileSync(file, "opsvc-fake-token-9f2c1\n", { mode: 0o400 });
  chmodSync(file, 0o400);
  return file;
}

// Fake `op` binary. Records every selector to a log file and answers each
// selector with a distinct fake secret. The log path is baked into the
// script because opEnv() does not forward tracer env vars.
function makeOpBin(tmp, { failing = false } = {}) {
  const binDir = join(tmp, "bin");
  mkdirSync(binDir, { recursive: true });
  const log = join(tmp, "op.log");
  writeFileSync(log, "");
  const script = failing
    ? `#!/bin/sh\nprintf '%s\\n' "$3" >> '${log}'\necho 'service account revoked' >&2\nexit 1\n`
    : `#!/bin/sh
printf '%s\\n' "$3" >> '${log}'
case "$3" in
  *OPENAI_API_KEY_B) printf '${BACKUP}' ;;
  *OPENAI_API_KEY) printf '${PRIMARY}' ;;
  *ANTHROPIC_API_KEY) printf '${ANTHROPIC_FAKE}' ;;
  *GEMINI_API_KEY_B) printf '${GEMINI_B}' ;;
  *GEMINI_API_KEY_C) printf '${GEMINI_C}' ;;
  *GEMINI_API_KEY) printf '${GEMINI_A}' ;;
  *"Decision Service"*) printf '${JEV_SECRET}' ;;
  *) echo 'unknown selector' >&2; exit 1 ;;
esac
`;
  const bin = join(binDir, "op");
  writeFileSync(bin, script, { mode: 0o755 });
  chmodSync(bin, 0o755);
  return { binDir, log };
}

function withOpPath(binDir, fn) {
  const savedPath = process.env.PATH;
  const savedTokenFile = process.env.ORACLE_SERVICE_ACCOUNT_TOKEN_FILE;
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;
  delete process.env.ORACLE_SERVICE_ACCOUNT_TOKEN_FILE;
  return Promise.resolve(fn()).finally(() => {
    process.env.PATH = savedPath;
    if (savedTokenFile === undefined) delete process.env.ORACLE_SERVICE_ACCOUNT_TOKEN_FILE;
    else process.env.ORACLE_SERVICE_ACCOUNT_TOKEN_FILE = savedTokenFile;
  });
}

function readBody(req, done) {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => done(body));
}

// Loopback OpenAI stub: primary key gets a quota 429, backup key succeeds
// with a schema-valid verdict message.
function startOpenAiStub(auths) {
  const server = createServer((req, res) => {
    readBody(req, (body) => {
      auths.push(req.headers.authorization ?? "");
      if (req.url !== "/v1/responses") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const auth = req.headers.authorization ?? "";
      if (auth === `Bearer ${PRIMARY}`) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "insufficient_quota", type: "invalid_request_error", code: "insufficient_quota" } }));
        return;
      }
      if (auth === `Bearer ${BACKUP}`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          output: [{
            type: "message",
            content: [{ type: "output_text", text: JSON.stringify({ verdict: "rotated-ok", findings: [], skipped: "nothing" }) }],
          }],
          usage: { input_tokens: 110, input_tokens_details: { cached_tokens: 10 }, output_tokens: 10 },
        }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad key" }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function startJevStub(count) {
  const server = createServer((req, res) => {
    readBody(req, () => {
      count.bearer = req.headers.authorization ?? "";
      count.hits += 1;
      if (req.url !== "/v1/systemone" || count.bearer !== `Bearer ${JEV_SECRET}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "bad jev key" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        model: "jev-1.13.0",
        answers: {
          should_eat: { noul: 0.92 },
          next_action: { choice: "eat", confidence: 0.88 },
          urgency: { score: 1.8, confidence: 0.87 },
        },
        usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 20 }, output_tokens: 0 },
      }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

test("(a) real worker + real resolver: 429 on primary rotates to OPENAI_API_KEY_B and succeeds", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-real-a-"));
  const auths = [];
  const server = await startOpenAiStub(auths);
  try {
    const tokenFile = makeTokenFile(tmp);
    const { binDir, log } = makeOpBin(tmp);
    const base = loadConfig();
    const { port } = server.address();
    const cfg = {
      ...base,
      providers: { ...base.providers, openai: { ...base.providers.openai, apiBaseUrl: `http://127.0.0.1:${port}` } },
      keys: { ...base.keys, serviceAccountTokenFile: tokenFile },
    };
    writeFileSync(join(tmp, "a.txt"), "hello\n");
    await withOpPath(binDir, async () => {
      // Sanity: the real resolver resolves both slots through the fake op.
      assert.equal(resolveKey(cfg, "openai").value, PRIMARY);
      assert.equal(resolveKey(cfg, "openai", { field: "OPENAI_API_KEY_B" }).value, BACKUP);
      const closed = {};
      let ledger = [];
      let captured = null;
      const res = await runTicket(
        { id: "real-rot-1", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q" },
        {
          deps: {
            cfg,
            now: new Date("2026-11-10T12:00:00Z"),
            readLedger: () => ledger,
            readClosures: () => closed,
            appendLedger: (e) => ledger.push(e),
            closeProvider: (p, reason, until) => { closed[p] = { reason, until }; },
            writeBrief: (b) => { captured = b; return writeBrief({ ...b, runsDir: join(tmp, "runs") }); },
            // NOTE: no resolveKey and no callFn overrides -- real authority
            // chain and real isolated src/worker.mjs children only.
          },
        },
      );
      assert.equal(res.ok, true, JSON.stringify(ledger));
      assert.equal(closed.openai, undefined, "provider not closed when backup succeeds");
      assert.deepEqual(auths, [`Bearer ${PRIMARY}`, `Bearer ${BACKUP}`], "primary 429 then backup success at stub");
      traceProof([{ auth: PRIMARY, status: 429 }, { auth: BACKUP, status: 200 }]);
      assert.ok(res.decision.reasons.join(" ").includes("rotated to OPENAI_API_KEY_B"));
      // Secrets never leak into ledger/brief surfaces.
      assert.ok(!JSON.stringify(ledger).includes(PRIMARY));
      assert.ok(!JSON.stringify(ledger).includes(BACKUP));
      assert.ok(!JSON.stringify(captured).includes(BACKUP));
    });
    const opLog = readFileSync(log, "utf8").trim().split("\n");
    assert.ok(opLog.includes("op://Example Ops/api-oracle/OPENAI_API_KEY"));
    assert.ok(opLog.includes("op://Example Ops/api-oracle/OPENAI_API_KEY_B"));
  } finally {
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("(b) real Jev resolver resolves the canonical service-account-only ref and dispatches to the loopback Jev stub", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-real-b-"));
  const count = { bearer: "", hits: 0 };
  const server = await startJevStub(count);
  try {
    const tokenFile = makeTokenFile(tmp);
    const { binDir, log } = makeOpBin(tmp);
    const base = loadConfig();
    const { port } = server.address();
    const cfg = { ...base, keys: { ...base.keys, serviceAccountTokenFile: tokenFile } };
    await withOpPath(binDir, async () => {
      const resolved = resolveJevKey(cfg);
      assert.equal(resolved.value, JEV_SECRET);
      assert.equal(resolved.source, "op-service-account");
      const res2 = await jevOp("decisions", {
        model: "jev-1.13.0",
        apiBaseUrl: `http://127.0.0.1:${port}`,
        state: { hp: 10 },
        questions: SAMPLE_Q,
      }, { cfg });
      assert.equal(res2.ok, true, JSON.stringify(res2));
      assert.equal(res2.answers.should_eat.answer, true);
      assert.equal(count.hits >= 1, true);
      assert.equal(count.bearer, `Bearer ${JEV_SECRET}`);
      traceProof([{ auth: JEV_SECRET, status: 200 }]);
    });
    const opLog = readFileSync(log, "utf8");
    assert.ok(opLog.includes(CANONICAL_JEV), "canonical Jev selector requested via op");
  } finally {
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("(c) revoked/invalid service-account-only authority fails closed before any HTTP request reaches the stubs", async () => {
  // Variant 1: bad permission bits on the service-account token file.
  {
    const tmp = mkdtempSync(join(tmpdir(), "oracle-real-c1-"));
    const auths = [];
    const server = await startOpenAiStub(auths);
    try {
      const tokenFile = makeTokenFile(tmp);
      const { binDir } = makeOpBin(tmp);
      chmodSync(tokenFile, 0o644); // invalid: must be 0400
      const base = loadConfig();
      const { port } = server.address();
      const cfg = {
        ...base,
        providers: { ...base.providers, openai: { ...base.providers.openai, apiBaseUrl: `http://127.0.0.1:${port}` } },
        keys: { ...base.keys, serviceAccountTokenFile: tokenFile },
      };
      await withOpPath(binDir, async () => {
        await assert.rejects(() => openaiOp("decisions", { model: "gpt-6-luna" }, { cfg }), /0400/);
        assert.equal(auths.length, 0, "zero OpenAI HTTP requests with invalid token file");
      });
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  // Variant 2: failing `op` service-account read (revoked account).
  {
    const tmp = mkdtempSync(join(tmpdir(), "oracle-real-c2-"));
    const count = { bearer: "", hits: 0 };
    const server = await startJevStub(count);
    try {
      const tokenFile = makeTokenFile(tmp);
      const { binDir } = makeOpBin(tmp, { failing: true });
      const base = loadConfig();
      const { port } = server.address();
      const cfg = { ...base, keys: { ...base.keys, serviceAccountTokenFile: tokenFile } };
      await withOpPath(binDir, async () => {
        await assert.rejects(() => jevOp("decisions", {
          model: "jev-1.13.0",
          apiBaseUrl: `http://127.0.0.1:${port}`,
          state: { hp: 10 },
          questions: SAMPLE_Q,
        }, { cfg }), /1Password read failed/);
        assert.equal(count.hits, 0, "zero Jev HTTP requests with revoked op account");
      });
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

// Redacted final-effect trace for PR paste. Run with
// `ORACLE_TRACE_PROOF=1 node --test test/real-worker-integration.test.mjs`
// to print the exact redacted trace (no credential bytes ever printed).
function traceProof(events) {
  if (process.env.ORACLE_TRACE_PROOF !== "1") return;
  const lines = events.map((e) => {
    const label = e.label ? `[${e.label}] ` : "";
    if (e.auth === PRIMARY) return `${label}<redacted:slot=OPENAI_API_KEY> -> HTTP ${e.status}`;
    if (e.auth === BACKUP) return `${label}<redacted:slot=OPENAI_API_KEY_B> -> HTTP ${e.status}`;
    if (e.auth === GEMINI_A) return `${label}<redacted:slot=GEMINI_API_KEY> -> HTTP ${e.status}`;
    if (e.auth === GEMINI_B) return `${label}<redacted:slot=GEMINI_API_KEY_B> -> HTTP ${e.status}`;
    if (e.auth === GEMINI_C) return `${label}<redacted:slot=GEMINI_API_KEY_C> -> HTTP ${e.status}`;
    if (e.auth === JEV_SECRET) return `${label}canonical Jev selector -> HTTP ${e.status}`;
    return `${label}${e.auth} -> ${e.status}`;
  });
  // eslint-disable-next-line no-console
  console.log(lines.join("\n"));
}

test("(d) mid-flight revocation: token file broken while primary request pending fails backup closed with 0 backup HTTP", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-real-d-"));
  const auths = [];
  let releasePrimary;
  const primaryGate = new Promise((resolve) => { releasePrimary = resolve; });
  let primarySeenResolve;
  const primarySeen = new Promise((resolve) => { primarySeenResolve = resolve; });
  const server = createServer((req, res) => {
    readBody(req, async (_body) => {
      auths.push(req.headers.authorization ?? "");
      if (req.url !== "/v1/responses" && req.url !== "/v1/decisions") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const auth = req.headers.authorization ?? "";
      if (auth === `Bearer ${PRIMARY}`) {
        primarySeenResolve();
        await primaryGate;
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "insufficient_quota", type: "invalid_request_error", code: "insufficient_quota" } }));
        return;
      }
      if (auth === `Bearer ${BACKUP}`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ verdict: "rotated-ok", findings: [], skipped: "nothing" }) }] }],
          usage: { input_tokens: 110, input_tokens_details: { cached_tokens: 10 }, output_tokens: 10 },
        }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad key" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const tokenFile = makeTokenFile(tmp);
    const { binDir } = makeOpBin(tmp);
    const base = loadConfig();
    const { port } = server.address();
    const cfg = {
      ...base,
      providers: { ...base.providers, openai: { ...base.providers.openai, apiBaseUrl: `http://127.0.0.1:${port}` } },
      keys: { ...base.keys, serviceAccountTokenFile: tokenFile },
    };
    await withOpPath(binDir, async () => {
      const inFlight = openaiOp("decisions", { model: "gpt-6-luna", state: { hp: 10 }, questions: SAMPLE_Q }, { cfg }).then(
        (res) => ({ res }),
        (err) => ({ err }),
      );
      await primarySeen;
      assert.equal(auths.length, 1, "primary request in-flight on stub");
      // Revoke mid-flight: break service-account-only token-file authority while the primary
      // 429 is still pending, then let the primary return its 429.
      chmodSync(tokenFile, 0o644);
      releasePrimary();
      const outcome = await inFlight;
      // Backup resolution must fail closed: zero backup HTTP reaches the stub.
      assert.deepEqual(auths, [`Bearer ${PRIMARY}`], "0 backup HTTP requests after mid-flight revocation");
      traceProof([
        { auth: PRIMARY, status: 429 },
        { auth: "revoked", status: "0 HTTP requests" },
      ]);
      if (outcome.err) {
        assert.match(String(outcome.err.message ?? outcome.err), /0400|service-account|1Password|unavailable/i);
      } else {
        assert.equal(outcome.res.ok, false);
        assert.equal(outcome.res.status, 429);
      }
    });
  } finally {
    releasePrimary();
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// Loopback Gemini stub: records every x-goog-api-key and auth headers seen at the
// real HTTP transport boundary. Supports per-key hooks for mid-flight admission tests.
function startGeminiStub(records, { onRequest } = {}) {
  const server = createServer((req, res) => {
    readBody(req, async (body) => {
      const key = req.headers["x-goog-api-key"] ?? "";
      const seenAuthHeaders = ["authorization", "x-api-key", "x-goog-api-key"].filter((h) => Boolean(req.headers[h]));
      records.push({ key, seenAuthHeaders, url: req.url });
      if (onRequest) {
        const handled = await onRequest({ req, res, body, key });
        if (handled) return;
      }
      if (key === GEMINI_B || key === GEMINI_C) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: 429, message: GEMINI_QUOTA_ERR, status: "RESOURCE_EXHAUSTED" } }));
        return;
      }
      if (key === GEMINI_A) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ verdict: "rotated-to-primary", findings: [], skipped: "nothing" }) }] } }],
          usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 0, candidatesTokenCount: 20 },
        }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad gemini key" }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

test("(e) real worker + real resolver: Gemini 429 quota rotates expiring-first _B -> _C -> GEMINI_API_KEY with single-key worker isolation", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-real-gem-e-"));
  const records = [];
  const server = await startGeminiStub(records);
  try {
    const tokenFile = makeTokenFile(tmp);
    const { binDir, log } = makeOpBin(tmp);
    const base = loadConfig();
    const { port } = server.address();
    const cfg = {
      ...base,
      providers: { ...base.providers, gemini: { ...base.providers.gemini, apiBaseUrl: `http://127.0.0.1:${port}` } },
      keys: { ...base.keys, serviceAccountTokenFile: tokenFile },
    };
    writeFileSync(join(tmp, "a.txt"), "hello gemini\n");
    // Verify active expiring trial grants on _B and _C match config/grants.json
    // shape and expire before primary GEMINI_API_KEY (expires: null, stacks: true).
    const now = new Date("2026-12-15T12:00:00Z");
    const trialB = cfg.grants.find((g) => g.keyField === "GEMINI_API_KEY_B" && g.expires);
    const trialC = cfg.grants.find((g) => g.keyField === "GEMINI_API_KEY_C" && g.expires);
    const ultraPrimary = cfg.grants.find((g) => g.keyField === "GEMINI_API_KEY");
    assert.ok(trialB && new Date(trialB.expires) > now && trialB.stacks === false, "active expiring trial grant on _B");
    assert.ok(trialC && new Date(trialC.expires) > now && trialC.stacks === false, "active expiring trial grant on _C");
    assert.equal(ultraPrimary?.expires ?? null, null, "primary slot is non-expiring");
    // Direct childEnv isolation check: only the selected credential under GEMINI_API_KEY.
    const isolated = childEnv("GEMINI_API_KEY", GEMINI_C, {
      PATH: "/usr/bin", HOME: tmp,
      GEMINI_API_KEY: GEMINI_A, GEMINI_API_KEY_B: GEMINI_B, GEMINI_API_KEY_C: GEMINI_C,
      OP_SERVICE_ACCOUNT_TOKEN: "opsvc-must-not-leak", OPENAI_API_KEY: PRIMARY, ANTHROPIC_API_KEY: ANTHROPIC_FAKE,
    });
    assert.deepEqual(Object.keys(isolated).filter((k) => /KEY|TOKEN/i.test(k)), ["GEMINI_API_KEY"]);
    assert.equal(isolated.GEMINI_API_KEY, GEMINI_C);

    await withOpPath(binDir, async () => {
      const closed = {};
      const ledger = [];
      let captured = null;
      const res = await runTicket(
        { id: "real-gem-rot-1", lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q", provider: "gemini", strict: true },
        {
          deps: {
            cfg,
            now,
            readLedger: () => ledger,
            readClosures: () => closed,
            appendLedger: (e) => ledger.push(e),
            closeProvider: (p, reason, until) => { closed[p] = { reason, until }; },
            writeBrief: (b) => { captured = b; return writeBrief({ ...b, runsDir: join(tmp, "runs") }); },
          },
        },
      );
      assert.equal(res.ok, true, JSON.stringify(ledger));
      assert.equal(closed.gemini, undefined, "gemini stays open when primary fallback succeeds");
      assert.deepEqual(records.map((r) => r.key), [GEMINI_B, GEMINI_C, GEMINI_A]);
      assert.ok(records.every((r) => r.seenAuthHeaders.length === 1 && r.seenAuthHeaders[0] === "x-goog-api-key"));
      const row = ledger.find((e) => e.keySlot);
      assert.equal(row.keySlot, "GEMINI_API_KEY");
      assert.deepEqual(row.exhaustedKeySlots, ["GEMINI_API_KEY_B", "GEMINI_API_KEY_C"]);
      for (const secret of [GEMINI_A, GEMINI_B, GEMINI_C]) {
        assert.ok(!JSON.stringify(ledger).includes(secret));
        assert.ok(!JSON.stringify(captured).includes(secret));
      }
      traceProof([
        { label: "runTicket/gemini-rotation", auth: GEMINI_B, status: 429 },
        { label: "runTicket/gemini-rotation", auth: GEMINI_C, status: 429 },
        { label: "runTicket/gemini-rotation", auth: GEMINI_A, status: 200 },
      ]);
    });
    const opLog = readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(opLog, [
      "op://Example Ops/api-oracle/GEMINI_API_KEY_B",
      "op://Example Ops/api-oracle/GEMINI_API_KEY_C",
      "op://Example Ops/api-oracle/GEMINI_API_KEY",
    ], "real op resolver invoked in expiring-first B -> C -> primary order");
  } finally {
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("(f) real worker + real resolver: Gemini mid-flight admission closure, $500 cap, and service-account-only revocation yield 0 backup HTTP", async () => {
  for (const mode of ["closure", "cap", "revoke-token"]) {
    const tmp = mkdtempSync(join(tmpdir(), `oracle-real-gem-f-${mode}-`));
    const records = [];
    let releasePrimary;
    const primaryGate = new Promise((resolve) => { releasePrimary = resolve; });
    let primarySeenResolve;
    const primarySeen = new Promise((resolve) => { primarySeenResolve = resolve; });
    const server = await startGeminiStub(records, {
      async onRequest({ key, res }) {
        if (key === GEMINI_B) {
          primarySeenResolve();
          await primaryGate;
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: 429, message: GEMINI_QUOTA_ERR, status: "RESOURCE_EXHAUSTED" } }));
          return true;
        }
        return false;
      },
    });
    try {
      const tokenFile = makeTokenFile(tmp);
      const { binDir, log } = makeOpBin(tmp);
      const base = loadConfig();
      const { port } = server.address();
      const cfg = {
        ...base,
        providers: { ...base.providers, gemini: { ...base.providers.gemini, apiBaseUrl: `http://127.0.0.1:${port}` } },
        keys: { ...base.keys, serviceAccountTokenFile: tokenFile },
      };
      writeFileSync(join(tmp, "a.txt"), "hello\n");
      await withOpPath(binDir, async () => {
        const closed = {};
        const ledger = [];
        let closeCalls = 0;
        const runP = runTicket(
          { id: `real-gem-f-${mode}`, lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q", provider: "gemini", strict: true },
          {
            deps: {
              cfg,
              now: new Date("2026-12-15T12:00:00Z"),
              readLedger: () => ledger,
              readClosures: () => closed,
              appendLedger: (e) => ledger.push(e),
              closeProvider: (p, reason, until) => { closeCalls += 1; closed[p] = { reason, until }; },
              writeBrief: (b) => writeBrief({ ...b, runsDir: join(tmp, "runs") }),
            },
          },
        );
        await primarySeen;
        assert.equal(records.length, 1, `${mode}: primary in-flight`);
        if (mode === "closure") {
          closed.gemini = { reason: "external closure", until: null };
        } else if (mode === "cap") {
          ledger.push({ at: "2026-12-15T01:00:00Z", provider: "gemini", costUsd: 496 });
        } else {
          chmodSync(tokenFile, 0o644);
        }
        releasePrimary();
        const res = await runP;
        assert.equal(res.ok, false);
        assert.deepEqual(records.map((r) => r.key), [GEMINI_B], `${mode}: 0 backup HTTP requests after mid-flight ${mode}`);
        if (mode !== "revoke-token") {
          assert.equal(res.admissionRefused, true);
          assert.equal(closeCalls, 0, `${mode}: admission refusal must not re-close gemini`);
        }
        traceProof([
          { label: `runTicket/mid-flight-${mode}`, auth: GEMINI_B, status: 429 },
          { label: `runTicket/mid-flight-${mode}`, auth: `backup blocked (${mode})`, status: "0 HTTP requests" },
        ]);
      });
      const opLog = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
      assert.equal(opLog[0], "op://Example Ops/api-oracle/GEMINI_API_KEY_B", `${mode}: expiring-first slot _B resolved first`);
      if (mode === "revoke-token") {
        assert.deepEqual(opLog, ["op://Example Ops/api-oracle/GEMINI_API_KEY_B"], "revoked token prevents any subsequent op read");
      }
    } finally {
      releasePrimary();
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("(g) real worker + real resolver: roundtable converge rotates Gemini expiring-first (_B -> _C -> A), blocks A on mid-flight closure, and closes only after all 3 refuse", async () => {
  const convergeAnswer = (phase, provider, input) => {
    const idx = ["openai", "anthropic", "gemini"].indexOf(provider);
    if (phase === "blind") return { decisions: [`Proposal ${idx}`], rationale: "Preserve evidence", assumptions: [], risks: [], acceptanceCriteria: ["No lost updates"] };
    if (phase === "critique") return { revisions: ["Serialize publication"], adopted_critiques: [], abandoned_positions: [], counterarguments: [], remaining_disagreements: [] };
    if (phase === "synth") return { decisions: [{ decisionId: "D1", text: "Publish a single snapshot." }, { decisionId: "D2", text: "Keep the original." }] };
    if (phase === "patch") return { ops: [{ op: "replace_decision", decisionId: "D1", text: "Serialize writers.", blockerIds: ["B1"] }] };
    return { candidateHash: input.candidateHash, verdict: "APPROVE", blockers: [], advisory: ["Document the choice."] };
  };

  for (const mode of ["rotate-to-c", "close-before-c", "all-3-exhausted"]) {
    const tmp = mkdtempSync(join(tmpdir(), `oracle-real-conv-${mode}-`));
    const geminiSeen = [];
    const closures = {};
    let closeCalls = 0;
    let releaseB;
    const gateB = new Promise((resolve) => { releaseB = resolve; });
    let seenBResolve;
    const seenB = new Promise((resolve) => { seenBResolve = resolve; });
    const server = createServer((req, res) => {
      readBody(req, async (raw) => {
        const body = JSON.parse(raw);
        const provider = body.instructions ? "openai" : body.messages ? "anthropic" : "gemini";
        const expectedHeader = { openai: "authorization", anthropic: "x-api-key", gemini: "x-goog-api-key" }[provider];
        const present = ["authorization", "x-api-key", "x-goog-api-key"].filter((h) => Boolean(req.headers[h]));
        assert.deepEqual(present, [expectedHeader], `single provider auth header for ${provider}`);
        const schema = body.text?.format.schema ?? body.output_config?.format.schema ?? body.generationConfig.responseJsonSchema;
        const input = JSON.parse(body.input ?? body.messages?.[0].content ?? body.contents[0].parts[0].text);
        const props = schema.properties;
        const phase = props.rationale ? "blind" : props.revisions ? "critique" : props.ops ? "patch" : props.verdict ? "vote" : "synth";
        if (provider === "gemini") {
          const gKey = req.headers["x-goog-api-key"];
          geminiSeen.push({ phase, key: gKey });
          if (mode === "close-before-c" && gKey === GEMINI_C) {
            seenBResolve();
            await gateB;
          }
          const shouldQuota =
            (mode === "all-3-exhausted")
            || (mode === "rotate-to-c" && phase === "blind" && gKey !== GEMINI_A)
            || (mode === "close-before-c" && gKey !== GEMINI_A);
          if (shouldQuota) {
            res.writeHead(429, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { code: 429, message: GEMINI_QUOTA_ERR, status: "RESOURCE_EXHAUSTED" } }));
            return;
          }
        }
        const text = JSON.stringify(convergeAnswer(phase, provider, input));
        const usage = { input_tokens: 100, output_tokens: 10 };
        const reply = {
          openai: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage },
          anthropic: { stop_reason: "end_turn", content: [{ type: "text", text }], usage },
          gemini: { candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 } },
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply[provider]));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const tokenFile = makeTokenFile(tmp);
      const { binDir } = makeOpBin(tmp);
      const base = loadConfig();
      const { port } = server.address();
      const baseUrl = `http://127.0.0.1:${port}`;
      const cfg = {
        ...base,
        providers: {
          ...base.providers,
          openai: { ...base.providers.openai, apiBaseUrl: baseUrl },
          anthropic: { ...base.providers.anthropic, apiBaseUrl: baseUrl },
          gemini: { ...base.providers.gemini, apiBaseUrl: baseUrl },
        },
        keys: { ...base.keys, serviceAccountTokenFile: tokenFile },
      };
      const brief = join(tmp, "brief.md");
      writeFileSync(brief, "Choose a publication strategy.");
      const ledgerFile = join(tmp, "ledger.jsonl");
      await withOpPath(binDir, async () => {
        const runP = runConverge({
          brief, maxUsd: 50, subFallback: false, cfg,
          deps: {
            runsDir: tmp, ledgerFile, newId: () => `real-conv-${mode}`, jitter: async () => {},
            readClosures: () => closures,
            closeProvider: (p, reason, until) => { closeCalls += 1; closures[p] = { reason, until }; },
          },
        });
        if (mode === "close-before-c") {
          await seenB;
          closures.gemini = { reason: "mid-flight external closure", until: null };
          releaseB();
        }
        const out = await runP;
        const blindKeys = geminiSeen.filter((g) => g.phase === "blind").map((g) => g.key);
        if (mode === "rotate-to-c") {
          assert.equal(out.status, "consensus");
          assert.deepEqual(blindKeys, [GEMINI_B, GEMINI_C, GEMINI_A]);
          assert.equal(closeCalls, 0);
          traceProof([
            { label: "converge/rotate-to-primary", auth: GEMINI_B, status: 429 },
            { label: "converge/rotate-to-primary", auth: GEMINI_C, status: 429 },
            { label: "converge/rotate-to-primary", auth: GEMINI_A, status: 200 },
          ]);
        } else if (mode === "close-before-c") {
          assert.equal(out.status, "incomplete");
          assert.equal(out.stopReason, "gemini closed");
          assert.deepEqual(blindKeys, [GEMINI_B, GEMINI_C], "0 HTTP requests on GEMINI_API_KEY after mid-flight closure");
          assert.equal(closeCalls, 0);
          traceProof([
            { label: "converge/close-before-primary", auth: GEMINI_B, status: 429 },
            { label: "converge/close-before-primary", auth: GEMINI_C, status: 429 },
            { label: "converge/close-before-primary", auth: "slot A blocked (admission closed)", status: "0 HTTP requests" },
          ]);
        } else {
          assert.equal(out.status, "incomplete");
          assert.equal(out.stopReason, "gemini quota refusal");
          assert.deepEqual(blindKeys, [GEMINI_B, GEMINI_C, GEMINI_A]);
          assert.equal(closeCalls, 1, "gemini closes only after all 3 resolvable slots refused");
          traceProof([
            { label: "converge/all-3-exhausted", auth: GEMINI_B, status: 429 },
            { label: "converge/all-3-exhausted", auth: GEMINI_C, status: 429 },
            { label: "converge/all-3-exhausted", auth: GEMINI_A, status: 429 },
            { label: "converge/all-3-exhausted", auth: "all 3 slots exhausted", status: "closeProvider(gemini)" },
          ]);
        }
      });
    } finally {
      releaseB();
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("(h) real worker + real resolver: expiring-first Gemini pre-dispatch revocation (0400 perms, revoked op account) and pre-dispatch closure yield 0 HTTP", async () => {
  for (const mode of ["revoke-perms", "revoke-op", "closure"]) {
    const tmp = mkdtempSync(join(tmpdir(), `oracle-real-gem-h-${mode}-`));
    const records = [];
    const server = await startGeminiStub(records);
    try {
      const tokenFile = makeTokenFile(tmp);
      if (mode === "revoke-perms") chmodSync(tokenFile, 0o644);
      const { binDir, log } = makeOpBin(tmp, { failing: mode === "revoke-op" });
      const base = loadConfig();
      const { port } = server.address();
      const cfg = {
        ...base,
        providers: { ...base.providers, gemini: { ...base.providers.gemini, apiBaseUrl: `http://127.0.0.1:${port}` } },
        keys: { ...base.keys, serviceAccountTokenFile: tokenFile },
      };
      writeFileSync(join(tmp, "a.txt"), "hello gemini\n");
      await withOpPath(binDir, async () => {
        const closed = mode === "closure" ? { gemini: { reason: "external closure", until: null } } : {};
        const ledger = [];
        let captured = null;
        const res = await runTicket(
          { id: `real-gem-h-${mode}`, lane: "synthesis", repo: tmp, files: ["a.txt"], question: "q", provider: "gemini", strict: true },
          {
            deps: {
              cfg,
              now: new Date("2026-12-15T12:00:00Z"),
              readLedger: () => ledger,
              readClosures: () => closed,
              appendLedger: (e) => ledger.push(e),
              closeProvider: (p, reason, until) => { closed[p] = { reason, until }; },
              writeBrief: (b) => { captured = b; return writeBrief({ ...b, runsDir: join(tmp, "runs") }); },
            },
          },
        );
        assert.equal(res.ok, false, `${mode}: must refuse dispatch`);
        assert.equal(res.decision.provider, null, `${mode}: strict probe has no provider fallback`);
        assert.equal(records.length, 0, `${mode}: 0 HTTP requests reached loopback Gemini stub`);
        const reasons = res.decision.reasons.join(" ");
        if (mode === "revoke-perms") {
          assert.match(reasons, /gemini key unavailable.*0400/i);
        } else if (mode === "revoke-op") {
          assert.match(reasons, /gemini key unavailable.*1Password read failed/i);
        } else {
          assert.match(reasons, /external closure/i);
        }
        for (const secret of [GEMINI_A, GEMINI_B, GEMINI_C]) {
          assert.ok(!JSON.stringify(ledger).includes(secret));
          assert.ok(!JSON.stringify(captured).includes(secret));
        }
        const traceAuth =
          mode === "revoke-perms" ? "<redacted:slot=GEMINI_API_KEY_B> revoked before dispatch (0400)"
          : mode === "revoke-op" ? "<redacted:slot=GEMINI_API_KEY_B> revoked before dispatch (op failure)"
          : "admission closed before dispatch";
        traceProof([
          { label: `runTicket/pre-dispatch-${mode}`, auth: traceAuth, status: "0 HTTP requests" },
        ]);
      });
      const opLog = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
      if (mode === "revoke-op") {
        assert.deepEqual(opLog, [
          "op://Example Ops/api-oracle/GEMINI_API_KEY_B",
          "op://Example Ops/api-oracle/GEMINI_API_KEY_C",
          "op://Example Ops/api-oracle/GEMINI_API_KEY",
        ], "revoked op fails closed after probing slots in expiring-first B -> C -> primary order");
      } else {
        assert.deepEqual(opLog, [], `${mode}: op never invoked before failing closed`);
      }
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});
