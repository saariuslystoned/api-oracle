import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { loadConfig, ROOT } from "../src/config.mjs";
import {
  DEFAULT_GEMINI_THINKING_LEVEL,
  DEFAULT_ROUNDTABLE_MAX_RETRIES,
  MAX_ROUNDTABLE_RETRIES,
  resolveRoundtableMaxRetries,
  roundtableProfile,
  summarizeRoundtableReviewers,
} from "../src/roundtable/core.mjs";
import { runRoundtable } from "../src/roundtable/run.mjs";
import { callSubFallbackChild, DEFAULT_GEMINI_SUB_THINKING, subFallbackSpec } from "../src/roundtable/sub-fallback.mjs";
import { isCompatiblePanel, panelFor, panelSlotsFor } from "../src/roundtable/converge-dispatch.mjs";
import { runConverge } from "../src/roundtable/converge.mjs";
import { hash } from "../src/roundtable/converge-state.mjs";

const temp = (t, prefix = "oracle-d12-") => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const okAudit = (label = "ok") => ({
  verdict: label,
  states: ["idle"],
  invariants: ["safe"],
  findings: [
    {
      severity: "medium",
      location: "src/state.ts:10",
      title: `Finding ${label}`,
      interleaving: "concurrent update across await",
      suggested_guard: "serialize state transition",
    },
  ],
  skipped: "nothing",
});

const okAdj = {
  consensus_groups: [],
  notes: "no cross-provider consensus",
};

function makeAuditDeps(root, { closures = {}, ledger = [], callProvider, subFallbackFn, retryDelay } = {}) {
  const briefs = [];
  const closed = [];
  return {
    briefs,
    closed,
    deps: {
      now: () => new Date("2026-12-31T12:00:00Z"),
      newId: () => "20261231-120000-d12t",
      readLedger: () => ledger,
      appendLedger: (e) => ledger.push(e),
      readClosures: () => closures,
      closeProvider: (p, r, u) => closed.push({ p, r, u }),
      resolveKey: (_c, p, opts) => ({ value: `k-${p}-${opts?.field ?? "primary"}`, field: opts?.field ?? `${p.toUpperCase()}_API_KEY`, source: "test" }),
      collectFreshRemoteFiles: () => ({
        base: "main",
        baseSha: "abc1234567890def",
        fileContents: [{ file: "src/state.ts", content: "export const v = 1;\n", bytes: 19, truncated: false }],
      }),
      fetchOpenGithubWork: () => ({ openPrs: [], openIssues: [], skipped: null }),
      writeBrief: (b) => {
        const dir = join(root, "briefs", b.ticket.id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "brief.md"), b.text);
        briefs.push({ ...b, dir });
        return { dir };
      },
      ...(retryDelay ? { retryDelay } : { retryDelay: async () => {} }),
      ...(callProvider ? { callProvider } : {}),
      ...(subFallbackFn ? { subFallbackFn } : {}),
    },
  };
}

function makeConvergeFixture(t, { closures = {}, apiRespond, subRespond } = {}) {
  const root = temp(t, "oracle-d12-conv-");
  const brief = join(root, "brief.md");
  writeFileSync(brief, "Decide checkpoint reliability.");
  const runId = "20261231-120500-conv";
  const dir = join(root, "roundtable-converge", runId);
  const ledgerFile = join(root, "ledger.jsonl");
  const cfg = loadConfig({ env: { ORACLE_IGNORE_USER_CONFIG: "1" } });
  const apiCalls = [];
  const subCalls = [];
  const now = Date.UTC(2026, 11, 31, 12, 5, 0);
  const defaultAnswer = (phase, provider, input) => {
    if (phase === "blind") {
      return { ok: true, json: { decisions: [`Decision ${provider}`], rationale: "Keep atomic", assumptions: [], risks: [], acceptanceCriteria: ["Zero loss"] }, usage: { input: 100, output: 10 } };
    }
    if (phase === "critique") {
      return { ok: true, json: { revisions: ["Keep atomic"], adopted_critiques: [], abandoned_positions: [], counterarguments: [], remaining_disagreements: [] }, usage: { input: 100, output: 10 } };
    }
    if (phase === "synth") {
      return { ok: true, json: { decisions: [{ decisionId: "D1", text: "Keep atomic updates." }] }, usage: { input: 100, output: 10 } };
    }
    if (phase === "vote") {
      return { ok: true, json: { candidateHash: input.candidateHash, verdict: "APPROVE", blockers: [], advisory: [] }, usage: { input: 100, output: 10 } };
    }
    return { ok: true, json: { ops: [] }, usage: { input: 100, output: 10 } };
  };
  const deps = {
    runsDir: root,
    ledgerFile,
    newId: () => runId,
    now: () => now,
    processStart: () => "fake",
    readClosures: () => closures,
    closeProvider: () => {},
    jitter: async () => {},
    resolveKey: (_c, p, { field }) => ({ value: `dummy-${field ?? p}`, field }),
    spawnFn(_exe, [_script, provider]) {
      const child = Object.assign(new EventEmitter(), {
        pid: 2000000002,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new EventEmitter(),
        kill: () => queueMicrotask(() => child.emit("close", 1)),
      });
      child.stdin.end = (raw) => {
        const payload = JSON.parse(raw);
        const { properties } = payload.schema;
        const phase = properties.rationale ? "blind" : properties.revisions ? "critique" : properties.ops ? "patch" : properties.verdict ? "vote" : "synth";
        const input = JSON.parse(payload.user);
        const call = { provider, phase, payload, input };
        apiCalls.push(call);
        const res = apiRespond ? apiRespond(call) : defaultAnswer(phase, provider, input);
        queueMicrotask(() => {
          child.stdout.end(JSON.stringify({ attemptId: payload.attemptId, ...res }));
          child.emit("close", 0);
        });
      };
      return child;
    },
    subFallbackFn: async (req) => {
      const props = req.payload.schema.properties;
      const phase = props.rationale ? "blind" : props.revisions ? "critique" : props.ops ? "patch" : props.verdict ? "vote" : "synth";
      const input = JSON.parse(req.payload.user);
      const call = { ...req, phase, input };
      subCalls.push(call);
      if (subRespond) {
        const custom = await subRespond(call);
        if (custom) return custom;
      }
      return { ...defaultAnswer(phase, req.provider, input), subAuth: req.provider === "anthropic" ? "claude.ai:max" : `oauth:${req.spec.piProvider}` };
    },
  };
  return {
    root,
    brief,
    runId,
    dir,
    cfg,
    deps,
    apiCalls,
    subCalls,
    start: (opts = {}) => runConverge({ brief, maxUsd: 50, maxRounds: 3, cfg, deps, ...opts }),
    resume: (opts = {}) => runConverge({ resume: runId, cfg, deps, ...opts }),
  };
}

test("1. Gemini default thinkingLevel is medium across config, roundtableProfile, runRoundtable, subFallback, panelFor, and pre-D12 high checkpoints resume cleanly", async (t) => {
  const cfg = loadConfig({ env: { ORACLE_IGNORE_USER_CONFIG: "1" } });
  assert.equal(DEFAULT_GEMINI_THINKING_LEVEL, "medium");
  assert.equal(DEFAULT_GEMINI_SUB_THINKING, "medium");
  assert.equal(cfg.roundtable.profiles.gemini.thinkingLevel, "medium");
  assert.equal(cfg.roundtable.maxRetries, 1);

  // Providers.gemini.thinkingLevel ("high") and urgentBurn.thinkingLevel ("high") must NOT leak into roundtableProfile.
  const leakCfg = structuredClone(cfg);
  leakCfg.providers.gemini.thinkingLevel = "high";
  leakCfg.providers.gemini.urgentBurn = { model: "gemini-4-carbon", thinkingLevel: "high" };
  delete leakCfg.roundtable.profiles.gemini.thinkingLevel;
  assert.equal(roundtableProfile(leakCfg, "gemini").thinkingLevel, "medium");

  // Explicit roundtable.profiles.gemini.thinkingLevel is honored.
  const explicitHighCfg = structuredClone(cfg);
  explicitHighCfg.roundtable.profiles.gemini.thinkingLevel = "high";
  assert.equal(roundtableProfile(explicitHighCfg, "gemini").thinkingLevel, "high");

  // Dry-run & live API payloads carry thinkingLevel: "medium".
  const root = temp(t);
  const seenPayloads = [];
  const { deps } = makeAuditDeps(root, {
    callProvider: async (provider, _pcfg, _k, payload) => {
      seenPayloads.push({ provider, payload });
      return { ok: true, usage: { input: 100, cachedInput: 0, output: 20 }, json: okAudit(provider) };
    },
  });
  const dry = await runRoundtable({ repo: root, files: ["src/state.ts"], dryRun: true, cfg, deps });
  assert.equal(dry.planned.find((p) => p.provider === "gemini").thinkingLevel, "medium");

  await runRoundtable({ repo: root, files: ["src/state.ts"], includeGithub: false, cfg, deps });
  const gemPayload = seenPayloads.find((c) => c.provider === "gemini" && c.payload.op !== "roundtable-adjudicate").payload;
  assert.equal(gemPayload.thinkingLevel, "medium");

  // subFallbackSpec("gemini") defaults to --thinking medium, honors valid PI_THINKING_LEVELS, and forwards via callSubFallbackChild.
  const gemSpec = subFallbackSpec("gemini", "gemini-4-carbon");
  assert.ok(gemSpec.buildArgs("sys").includes("--thinking"));
  assert.equal(gemSpec.buildArgs("sys")[gemSpec.buildArgs("sys").indexOf("--thinking") + 1], "medium");
  assert.equal(gemSpec.buildArgs("sys", null, { thinkingLevel: " HIGH " })[gemSpec.buildArgs("sys", null, { thinkingLevel: " HIGH " }).indexOf("--thinking") + 1], "high");
  assert.equal(gemSpec.buildArgs("sys", null, { thinkingLevel: "bogus" })[gemSpec.buildArgs("sys", null, { thinkingLevel: "bogus" }).indexOf("--thinking") + 1], "medium");

  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const piLog = join(root, "pi-args.json");
  const fakePi = join(binDir, "pi");
  writeFileSync(fakePi, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "auth") {
  process.stdout.write(JSON.stringify({ status: "ready", provider: "google-ai-ultra", authType: "oauth" }));
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(piLog)}, JSON.stringify(args));
process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", model: "google-ai-ultra/gemini-4-carbon", stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } }) + "\\n");
`);
  chmodSync(fakePi, 0o755);
  const childSpec = subFallbackSpec("gemini", "gemini-4-carbon", { roundtable: { subFallback: { piBin: fakePi } } });
  const childRes = await callSubFallbackChild(childSpec, { system: "sys", user: "{}", schema: { type: "object" }, thinkingLevel: "medium" }, { timeoutMs: 10_000 });
  assert.equal(childRes.ok, true);
  const recordedArgs = JSON.parse(readFileSync(piLog, "utf8"));
  assert.equal(recordedArgs[recordedArgs.indexOf("--thinking") + 1], "medium");

  // panelFor defaults to medium.
  const currentPanel = panelFor(cfg);
  assert.equal(currentPanel.find((m) => m.provider === "gemini").thinkingLevel, "medium");

  // Pre-D12 checkpoints pinned with thinkingLevel: "high" (both multi-key and legacy single-slot) resume cleanly & keep pinned "high".
  const preD12MultiCfg = structuredClone(cfg);
  preD12MultiCfg.roundtable.profiles.gemini.thinkingLevel = "high";
  const preD12MultiPanel = panelFor(preD12MultiCfg);
  assert.equal(isCompatiblePanel(preD12MultiPanel, cfg, { resume: true }), true);
  assert.equal(isCompatiblePanel(preD12MultiPanel, cfg, { resume: false }), false);
  assert.deepEqual(
    panelSlotsFor(cfg, "gemini", preD12MultiPanel.find((m) => m.provider === "gemini")).slice().sort(),
    ["GEMINI_API_KEY", "GEMINI_API_KEY_B", "GEMINI_API_KEY_C"],
  );

  const preD12LegacyCfg = structuredClone(preD12MultiCfg);
  delete preD12LegacyCfg.providers.gemini.backupKeyFields;
  const preD12LegacyPanel = panelFor(preD12LegacyCfg);
  assert.equal(isCompatiblePanel(preD12LegacyPanel, cfg, { resume: true }), true);
  assert.deepEqual(
    panelSlotsFor(cfg, "gemini", preD12LegacyPanel.find((m) => m.provider === "gemini")),
    ["GEMINI_API_KEY"],
  );

  // Actual end-to-end converge checkpoint created with pre-D12 config resumes under D12 config and keeps pinned thinkingLevel: "high".
  const fPre = makeConvergeFixture(t);
  let stopped = false;
  fPre.deps.afterDurableWrite = (type) => {
    if (!stopped && type === "LEDGER_SETTLED" && fPre.apiCalls.filter((c) => c.phase === "blind").length === 3) {
      if (fPre.apiCalls.length === 3) {
        stopped = true;
        throw new Error("pre-d12-pause");
      }
    }
  };
  await assert.rejects(runConverge({ brief: fPre.brief, maxUsd: 50, maxRounds: 3, cfg: preD12MultiCfg, deps: fPre.deps }), /pre-d12-pause/);
  delete fPre.deps.afterDurableWrite;
  const resumed = await runConverge({ resume: fPre.runId, cfg, deps: fPre.deps });
  assert.equal(resumed.status, "consensus");
  const gemCritique = fPre.apiCalls.find((c) => c.provider === "gemini" && c.phase === "critique");
  assert.equal(gemCritique.payload.thinkingLevel, "high", "resumed pre-D12 checkpoint keeps pinned thinkingLevel: high");
});

test("2. runRoundtable bounds API and subscription-fallback retries to at most 1 retry (<=2 attempts), accumulates usage, rechecks admission, and never retries non-retryables", async (t) => {
  assert.equal(DEFAULT_ROUNDTABLE_MAX_RETRIES, 1);
  assert.equal(MAX_ROUNDTABLE_RETRIES, 1);
  assert.equal(resolveRoundtableMaxRetries(), 1);
  assert.equal(resolveRoundtableMaxRetries({ rcfg: { maxRetries: 5 } }), 1);
  assert.equal(resolveRoundtableMaxRetries({ rcfg: { maxRetries: 1, providerMaxRetries: { gemini: 0 } }, provider: "gemini" }), 0);
  assert.equal(resolveRoundtableMaxRetries({ profile: { maxRetries: 0 }, rcfg: { maxRetries: 1 } }), 0);
  assert.equal(resolveRoundtableMaxRetries({ maxRetries: 9, profile: { maxRetries: 0 } }), 1);

  const cfg = loadConfig({ env: { ORACLE_IGNORE_USER_CONFIG: "1" } });

  // 2a. API transient timeout/503/non-quota-429 recovers on attempt 2; persistent timeout caps at 2 attempts; usage accumulates.
  const rootA = temp(t, "oracle-d12-api-");
  const apiCounts = { openai: 0, anthropic: 0, gemini: 0 };
  const delays = [];
  const ledgerA = [];
  const { briefs: briefsA, deps: depsA } = makeAuditDeps(rootA, {
    ledger: ledgerA,
    retryDelay: async (ms) => { delays.push(ms); },
    callProvider: async (provider, _pcfg, _k, payload) => {
      if (payload.op === "roundtable-adjudicate") {
        return { ok: true, usage: { input: 50, cachedInput: 0, output: 10 }, json: okAdj };
      }
      apiCounts[provider] += 1;
      if (provider === "openai" && apiCounts.openai === 1) {
        return { ok: false, status: 503, error: "upstream unavailable", usage: { input: 100, cachedInput: 0, output: 10 } };
      }
      if (provider === "anthropic" && apiCounts.anthropic === 1) {
        return { ok: false, status: 429, error: "rate limit exceeded", usage: { input: 50, cachedInput: 0, output: 5 } };
      }
      if (provider === "gemini") {
        return { ok: false, status: 0, error: "roundtable worker gemini timed out after 500ms", usage: { input: 200, cachedInput: 0, output: 30 } };
      }
      return { ok: true, usage: { input: 1000, cachedInput: 0, output: 100 }, json: okAudit(provider) };
    },
  });
  const outA = await runRoundtable({ repo: rootA, files: ["src/state.ts"], includeGithub: false, subFallback: false, cfg, deps: depsA });
  assert.equal(apiCounts.openai, 2);
  assert.equal(apiCounts.anthropic, 2);
  assert.equal(apiCounts.gemini, 2, "persistent timeout caps at 2 attempts");
  assert.ok(delays.length >= 3);
  const oaiA = outA.results.find((r) => r.provider === "openai");
  assert.equal(oaiA.ok, true);
  assert.equal(oaiA.attempts, 2);
  assert.equal(oaiA.retried, true);
  assert.equal(oaiA.usage.input, 1100);
  const gemA = outA.results.find((r) => r.provider === "gemini");
  assert.equal(gemA.ok, false);
  assert.equal(gemA.errorCode, "timeout");
  assert.equal(gemA.attempts, 2);
  assert.equal(gemA.retried, true);
  assert.equal(gemA.usage.input, 400);
  assert.equal(gemA.usage.output, 60);
  assert.equal(briefsA[0].extra.providers.find((p) => p.provider === "gemini").attempts, 2);

  // 2b. API non-retryables: deterministic 400/401/403/404/422, content refusal, thinking_budget_exhausted, max_tokens_truncated.
  for (const [label, resp] of [
    ["400", { ok: false, status: 400, error: "invalid request" }],
    ["401", { ok: false, status: 401, error: "unauthorized" }],
    ["403", { ok: false, status: 403, error: "forbidden" }],
    ["404", { ok: false, status: 404, error: "not found" }],
    ["422", { ok: false, status: 422, error: "unprocessable" }],
    ["refusal", { ok: false, status: 200, refusal: true, meta: { stopReason: "SAFETY" } }],
    ["thinking_budget_exhausted", { ok: false, status: 200, errorCode: "thinking_budget_exhausted", meta: { stopReason: "MAX_TOKENS" }, usage: { input: 10, output: 100 } }],
    ["max_tokens_truncated", { ok: false, status: 200, errorCode: "max_tokens_truncated", text: "{\"partial\":", meta: { stopReason: "max_tokens" }, usage: { input: 10, output: 100 } }],
  ]) {
    const rootN = temp(t, `oracle-d12-nr-${label}-`);
    let count = 0;
    const { deps: depsN } = makeAuditDeps(rootN, {
      callProvider: async () => { count += 1; return resp; },
    });
    const outN = await runRoundtable({ repo: rootN, files: ["src/state.ts"], providers: ["openai"], includeGithub: false, subFallback: false, cfg, deps: depsN });
    assert.equal(count, 1, `API ${label} must not retry`);
    assert.equal(outN.results[0].attempts, 1);
    assert.equal(outN.results[0].retried, undefined);
  }

  // 2c. API fresh admission re-check before retry: provider closes mid-run -> no second API call, falls back to sub if enabled.
  const rootC = temp(t, "oracle-d12-closed-retry-");
  const closuresC = {};
  let apiCallsC = 0;
  let subCallsC = 0;
  const { deps: depsC } = makeAuditDeps(rootC, {
    closures: closuresC,
    callProvider: async () => {
      apiCallsC += 1;
      closuresC.openai = { reason: "quota", until: "2027-01-01T00:00:00Z" };
      return { ok: false, status: 503, error: "transient", usage: { input: 120, cachedInput: 0, output: 12 } };
    },
    subFallbackFn: async () => {
      subCallsC += 1;
      return { ok: true, subAuth: "oauth:openai-codex", usage: { input: 50, cachedInput: 0, output: 5 }, json: okAudit("sub") };
    },
  });
  const outC = await runRoundtable({ repo: rootC, files: ["src/state.ts"], providers: ["openai"], includeGithub: false, cfg, deps: depsC });
  assert.equal(apiCallsC, 1, "must not retry on API after provider closes mid-run");
  assert.equal(subCallsC, 1, "falls back cleanly to sub after mid-run closure");
  assert.equal(outC.results[0].ok, true);
  assert.equal(outC.results[0].payer, "subscription");
  assert.deepEqual(outC.results[0].apiUsage, { input: 120, cachedInput: 0, output: 12 });

  // 2d. Subscription fallback retryables recover on attempt 2, persistent failure caps at 2 attempts, non-retryables never retry.
  const rootS = temp(t, "oracle-d12-sub-");
  const subCounts = { openai: 0, anthropic: 0, gemini: 0 };
  const ledgerS = [];
  const { deps: depsS } = makeAuditDeps(rootS, {
    ledger: ledgerS,
    closures: {
      openai: { reason: "quota", until: "2027-01-01T00:00:00Z" },
      anthropic: { reason: "quota", until: "2027-01-01T00:00:00Z" },
      gemini: { reason: "quota", until: "2027-01-01T00:00:00Z" },
    },
    subFallbackFn: async (req) => {
      if (req.phase === "adjudicate") return { ok: true, subAuth: "oauth:openai-codex", usage: { input: 10, output: 5 }, json: okAdj };
      subCounts[req.provider] += 1;
      if (req.provider === "openai" && subCounts.openai === 1) {
        return { ok: false, timeout: true, errorCode: "timeout", error: "timed out", usage: { input: 40, cachedInput: 0, output: 0 } };
      }
      if (req.provider === "anthropic" && subCounts.anthropic === 1) {
        return { ok: false, errorCode: "exit_nonzero", error: "exited 1", usage: { input: 30, cachedInput: 0, output: 0 } };
      }
      if (req.provider === "gemini") {
        return { ok: false, timeout: true, errorCode: "timeout", error: "timed out", usage: { input: 25, cachedInput: 0, output: 0 } };
      }
      return { ok: true, subAuth: req.provider === "anthropic" ? "claude.ai:max" : "oauth:openai-codex", usage: { input: 100, cachedInput: 0, output: 20 }, json: okAudit(req.provider) };
    },
  });
  const outS = await runRoundtable({ repo: rootS, files: ["src/state.ts"], includeGithub: false, cfg, deps: depsS });
  assert.equal(subCounts.openai, 2);
  assert.equal(subCounts.anthropic, 2);
  assert.equal(subCounts.gemini, 2, "persistent sub timeout caps at 2 attempts");
  assert.equal(outS.results.find((r) => r.provider === "openai").usage.input, 140);
  assert.equal(outS.results.find((r) => r.provider === "openai").attempts, 2);
  assert.equal(outS.results.find((r) => r.provider === "openai").retried, true);
  assert.equal(outS.results.find((r) => r.provider === "gemini").usage.input, 50);
  assert.equal(outS.results.find((r) => r.provider === "gemini").attempts, 2);
  assert.equal(ledgerS.find((e) => e.provider === "openai").retried, true);

  for (const [label, resp] of [
    ["unavailable", { ok: false, unavailable: true, errorCode: "ENOENT" }],
    ["sub_auth_not_subscription", { ok: false, unavailable: true, errorCode: "sub_auth_not_subscription" }],
    ["contentRefusal", { ok: false, refusal: true, meta: { stopReason: "refusal" } }],
    ["model_mismatch", { ok: false, errorCode: "model_mismatch", error: "mismatch" }],
  ]) {
    const rootSN = temp(t, `oracle-d12-snr-${label}-`);
    let count = 0;
    const { deps: depsSN } = makeAuditDeps(rootSN, {
      closures: { anthropic: { reason: "quota", until: "2027-01-01T00:00:00Z" } },
      subFallbackFn: async () => { count += 1; return resp; },
    });
    const outSN = await runRoundtable({ repo: rootSN, files: ["src/state.ts"], providers: ["anthropic"], includeGithub: false, cfg, deps: depsSN });
    assert.equal(count, 1, `sub ${label} must not retry`);
    assert.equal(outSN.results[0].attempts, 1);
  }
});

test("3. runConverge retries subscription-fallback timeout/transient errors once (<=2 attempts) and never retries model_mismatch or unavailable", async (t) => {
  // 3a. Recovers on attempt 2 for timeout on R1_BLIND.
  let blindAttempts = 0;
  const fRecover = makeConvergeFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    subRespond: (call) => {
      if (call.provider === "anthropic" && call.phase === "blind") {
        blindAttempts += 1;
        if (blindAttempts === 1) {
          return { ok: false, timeout: true, errorCode: "timeout", error: "subscription fallback timed out" };
        }
      }
      return null;
    },
  });
  const resRecover = await fRecover.start();
  assert.equal(resRecover.status, "consensus");
  assert.equal(blindAttempts, 2);

  // 3b. Persistent sub failure caps at 2 attempts and halts incomplete with subFallbackFailedMessage.
  let persistentAttempts = 0;
  const fPersist = makeConvergeFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    subRespond: (call) => {
      if (call.provider === "anthropic" && call.phase === "blind") {
        persistentAttempts += 1;
        return { ok: false, errorCode: "exit_nonzero", error: "429 rate limited" };
      }
      return null;
    },
  });
  const resPersist = await fPersist.start();
  assert.equal(resPersist.status, "incomplete");
  assert.equal(persistentAttempts, 2, "converge subFallback caps at 2 attempts");
  assert.match(resPersist.stopReason, /^anthropic subscription fallback failed during R1_BLIND \(exit_nonzero via sub-fallback:claude;/);

  // 3c. model_mismatch and unavailable never retry.
  let mismatchAttempts = 0;
  const fMismatch = makeConvergeFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    subRespond: (call) => {
      if (call.provider === "anthropic" && call.phase === "blind") {
        mismatchAttempts += 1;
        return { ok: false, errorCode: "model_mismatch", error: "wrong model" };
      }
      return null;
    },
  });
  const resMismatch = await fMismatch.start();
  assert.equal(resMismatch.status, "incomplete");
  assert.equal(mismatchAttempts, 1, "model_mismatch must not retry");
  assert.match(resMismatch.stopReason, /model_mismatch via sub-fallback:claude/);

  let unavailAttempts = 0;
  const fUnavail = makeConvergeFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    subRespond: (call) => {
      if (call.provider === "anthropic" && call.phase === "blind") {
        unavailAttempts += 1;
        return { ok: false, unavailable: true, errorCode: "ENOENT" };
      }
      return null;
    },
  });
  const resUnavail = await fUnavail.start();
  assert.equal(resUnavail.status, "incomplete");
  assert.equal(unavailAttempts, 1, "unavailable must not retry");
  assert.match(resUnavail.stopReason, /^anthropic subscription fallback unavailable/);

  // 3d. Resuming with --no-sub-fallback after a committed subFallbackError fails closed without dispatching a sub retry.
  const fNoSubResume = makeConvergeFixture(t, {
    closures: { anthropic: { reason: "quota", until: null } },
    subRespond: (call) => {
      if (call.provider === "anthropic" && call.phase === "blind") {
        return { ok: false, timeout: true, errorCode: "timeout", error: "subscription fallback timed out" };
      }
      return null;
    },
  });
  let anthAttemptId = null;
  let pausedAfterSubErr = false;
  fNoSubResume.deps.afterDurableWrite = (type, event) => {
    if (type === "LEDGER_FSYNC" && event?.provider === "anthropic") {
      anthAttemptId = event.attemptId;
    }
    if (!pausedAfterSubErr && type === "LEDGER_SETTLED" && anthAttemptId && event?.attemptId === anthAttemptId) {
      pausedAfterSubErr = true;
      throw new Error("pause-after-sub-error");
    }
  };
  await assert.rejects(fNoSubResume.start(), /pause-after-sub-error/);
  assert.equal(fNoSubResume.subCalls.length, 1);
  delete fNoSubResume.deps.afterDurableWrite;
  const resNoSubResume = await fNoSubResume.resume({ subFallback: false });
  assert.equal(resNoSubResume.status, "incomplete");
  assert.match(resNoSubResume.stopReason, /^anthropic subscription fallback failed during R1_BLIND \(timeout via sub-fallback:claude;/);
  assert.equal(fNoSubResume.subCalls.length, 1, "resume with --no-sub-fallback must not retry via subscription fallback");
});

test("4. Explicit requested/completed/failed/quorum/status/degraded counts appear in JSON, markdown, converge result, and CLI stdout", async (t) => {
  assert.deepEqual(summarizeRoundtableReviewers({ requested: 3, results: [{ ok: true }, { ok: true }, { ok: true }] }), {
    requested: 3, completed: 3, failed: 0, quorum: 2, status: "complete", degraded: false,
  });
  assert.deepEqual(summarizeRoundtableReviewers({ requested: 3, results: [{ ok: true }, { ok: true }, { ok: false }] }), {
    requested: 3, completed: 2, failed: 1, quorum: 2, status: "partial", degraded: false,
  });
  assert.deepEqual(summarizeRoundtableReviewers({ requested: 3, results: [{ ok: true }, { ok: false }, { ok: false }] }), {
    requested: 3, completed: 1, failed: 2, quorum: 2, status: "degraded", degraded: true,
  });
  assert.deepEqual(summarizeRoundtableReviewers({ requested: 3, results: [{ ok: false }, { ok: false }, { ok: false }] }), {
    requested: 3, completed: 0, failed: 3, quorum: 2, status: "failed", degraded: true,
  });

  const cfg = loadConfig({ env: { ORACLE_IGNORE_USER_CONFIG: "1" } });
  const runCase = async (name, okSet) => {
    const root = temp(t, `oracle-d12-counts-${name}-`);
    const { briefs, deps } = makeAuditDeps(root, {
      callProvider: async (provider, _pcfg, _k, payload) => {
        if (payload.op === "roundtable-adjudicate") return { ok: true, usage: { input: 50, output: 10 }, json: okAdj };
        if (!okSet.has(provider)) return { ok: false, status: 400, error: "bad" };
        return { ok: true, usage: { input: 100, output: 20 }, json: okAudit(provider) };
      },
    });
    const out = await runRoundtable({ repo: root, files: ["src/state.ts"], includeGithub: false, subFallback: false, cfg, deps });
    return { out, md: readFileSync(join(briefs[0].dir, "brief.md"), "utf8") };
  };

  const c3 = await runCase("3of3", new Set(["openai", "anthropic", "gemini"]));
  assert.equal(c3.out.ok, true);
  assert.equal(c3.out.status, "complete");
  assert.equal(c3.out.degraded, false);
  assert.deepEqual(c3.out.reviewers, { requested: 3, completed: 3, failed: 0, quorum: 2, status: "complete", degraded: false });
  assert.match(c3.md, /- reviewers: requested=3, completed=3, failed=0, quorum=2, status=complete/);

  const c2 = await runCase("2of3", new Set(["openai", "anthropic"]));
  assert.equal(c2.out.ok, true);
  assert.equal(c2.out.status, "partial");
  assert.equal(c2.out.degraded, false);
  assert.deepEqual(c2.out.reviewers, { requested: 3, completed: 2, failed: 1, quorum: 2, status: "partial", degraded: false });
  assert.match(c2.md, /- reviewers: requested=3, completed=2, failed=1, quorum=2, status=partial/);

  const c1 = await runCase("1of3", new Set(["openai"]));
  assert.equal(c1.out.ok, true, "keep ok: settled.some(r => r.ok) backward compatibility");
  assert.equal(c1.out.status, "degraded");
  assert.equal(c1.out.degraded, true);
  assert.deepEqual(c1.out.reviewers, { requested: 3, completed: 1, failed: 2, quorum: 2, status: "degraded", degraded: true });
  assert.match(c1.out.synthesis.verdict, /^DEGRADED \(1\/3 reviewers completed, 2 failed; below 2-reviewer quorum — not a converged multi-lab review\)/);
  assert.match(c1.md, /- reviewers: requested=3, completed=1, failed=2, quorum=2, status=degraded/);

  const c0 = await runCase("0of3", new Set());
  assert.equal(c0.out.ok, false);
  assert.equal(c0.out.status, "failed");
  assert.equal(c0.out.degraded, true);
  assert.deepEqual(c0.out.reviewers, { requested: 3, completed: 0, failed: 3, quorum: 2, status: "failed", degraded: true });
  assert.match(c0.out.synthesis.verdict, /^DEGRADED \(0\/3 reviewers completed, 3 failed\): roundtable/);

  // Converge 1/3 halted run emits reviewers: { requested: 3, completed: 1, failed: 2, quorum: 2, status: "degraded", degraded: true }.
  const fConvDeg = makeConvergeFixture(t, {
    apiRespond: (call) => {
      if (call.provider === "openai") return { ok: true, json: { decisions: ["D"], rationale: "R", assumptions: [], risks: [], acceptanceCriteria: ["AC"] }, usage: { input: 50, output: 10 } };
      return { ok: false, status: 400, error: "bad request" };
    },
  });
  const convDeg = await fConvDeg.start({ subFallback: false });
  assert.equal(convDeg.status, "incomplete");
  assert.equal(convDeg.degraded, true);
  assert.deepEqual(convDeg.reviewers, { requested: 3, completed: 1, failed: 2, quorum: 2, status: "degraded", degraded: true });
  const savedResult = JSON.parse(readFileSync(join(fConvDeg.dir, "result.json"), "utf8"));
  assert.deepEqual(savedResult.reviewers, convDeg.reviewers);
  assert.equal(savedResult.degraded, true);
  const convMd = readFileSync(join(fConvDeg.dir, "decision.md"), "utf8");
  assert.match(convMd, /Reviewers: requested=3, completed=1, failed=2 \(degraded — not converged\)/);

  // Oversized phase_too_large draft whose :compress retry fails is NOT counted as completed in convergeReviewers.
  const fOversizeFail = makeConvergeFixture(t, {
    apiRespond: (call) => {
      if (call.provider === "openai") {
        return { ok: true, json: { decisions: ["D"], rationale: "R", assumptions: [], risks: [], acceptanceCriteria: ["AC"] }, usage: { input: 50, output: 10 } };
      }
      if (call.provider === "anthropic") {
        if (call.input.previousDraft) {
          return { ok: false, status: 400, error: "compression rejected" };
        }
        return {
          ok: true,
          json: { decisions: ["D"], rationale: "x ".repeat(11_000), assumptions: [], risks: [], acceptanceCriteria: ["AC"] },
          usage: { input: 50, output: 10 },
        };
      }
      return { ok: false, status: 400, error: "bad request" };
    },
  });
  const convOversize = await fOversizeFail.start({ subFallback: false });
  assert.equal(convOversize.status, "incomplete");
  assert.equal(convOversize.degraded, true);
  assert.deepEqual(convOversize.reviewers, { requested: 3, completed: 1, failed: 2, quorum: 2, status: "degraded", degraded: true });

  // CLI stdout lines for both `roundtable` and `roundtable converge` include reviewers summary.
  const cliRoot = temp(t, "oracle-d12-cli-");
  const stateDir = join(cliRoot, "state");
  const runsDir = join(cliRoot, "runs");
  const cfgDir = join(cliRoot, "cfg");
  const repoDir = join(cliRoot, "repo");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(stateDir, "closures.json"), JSON.stringify({
    openai: { reason: "quota", until: "2099-01-01T00:00:00Z" },
    anthropic: { reason: "quota", until: "2099-01-01T00:00:00Z" },
    gemini: { reason: "quota", until: "2099-01-01T00:00:00Z" },
  }));
  writeFileSync(join(cfgDir, "oracle.json"), JSON.stringify({ mode: "operator" }));

  // Minimal offline git repo with origin/main for plain `oracle roundtable`
  const bare = join(cliRoot, "origin.git");
  spawnSync("git", ["init", "--bare", "--initial-branch=main", bare], { stdio: "ignore" });
  spawnSync("git", ["clone", bare, repoDir], { stdio: "ignore" });
  spawnSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
  spawnSync("git", ["-C", repoDir, "config", "user.email", "t@e"], { stdio: "ignore" });
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "a.mjs"), "export const a = 1;\n");
  spawnSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
  spawnSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  spawnSync("git", ["-C", repoDir, "push", "-u", "origin", "main"], { stdio: "ignore" });

  const env = {
    HOME: cliRoot,
    PATH: process.env.PATH || "/usr/bin:/bin",
    ORACLE_STATE_DIR: stateDir,
    ORACLE_RUNS_DIR: runsDir,
    ORACLE_CONFIG_DIR: cfgDir,
    ORACLE_NO_PROMPT: "1",
  };
  const rtCli = spawnSync(
    process.execPath,
    [join(ROOT, "bin/oracle"), "roundtable", "--repo", repoDir, "--file", "src/a.mjs", "--no-github", "--no-sub-fallback"],
    { encoding: "utf8", env },
  );
  assert.equal(rtCli.status, 1, rtCli.stderr);
  assert.match(rtCli.stdout, /reviewers 0\/3 \(failed 3\) \[failed\]/);

  const convCli = spawnSync(
    process.execPath,
    [join(ROOT, "bin/oracle"), "roundtable", "converge", "--brief", "-", "--max-usd", "10", "--no-sub-fallback"],
    { input: "Decide CLI summary.", encoding: "utf8", env },
  );
  assert.equal(convCli.status, 1, convCli.stderr);
  assert.match(convCli.stdout, /reviewers 0\/3 \(failed 3\) \[failed\]/);
});
