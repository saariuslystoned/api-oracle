import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import {
  DISTILL_PROVIDERS,
  appendCheckpointRecord,
  buildOutputsFromCheckpoint,
  distillRefusal,
  loadCheckpoint,
  loadPrompts,
  runDistill,
  runVerifier,
} from "../src/distill/run.mjs";
import { buildSubFallbackPrompts } from "../src/roundtable/sub-fallback.mjs";
import { drain, ticketFrom } from "../src/cli.mjs";
import { monthlyReport } from "../src/report.mjs";

function writeJsonl(path, rows) {
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

function readJsonl(path) {
  const raw = readFileSync(path, "utf8").trim();
  if (!raw) return [];
  return raw.split("\n").map((l) => JSON.parse(l));
}

test("distillRefusal blocks oracle ask distill and queued distill tickets, and monthlyReport tracks lane distill", async () => {
  assert.match(distillRefusal({ lane: "distill" }) ?? "", /oracle distill/);
  assert.equal(distillRefusal({ lane: "diff-audit" }), null);
  assert.throws(() => ticketFrom("distill", {}), /oracle distill/);

  const claimed = [];
  const finished = [];
  const drained = await drain(undefined, {
    pending: () => [{ id: "queued-distill-1", lane: "distill" }],
    claim: (id) => claimed.push(id),
    finish: (id) => finished.push(id),
  });
  assert.equal(drained.length, 1);
  assert.equal(drained[0].ok, false);
  assert.match(drained[0].error, /oracle distill/);
  assert.deepEqual(claimed, ["queued-distill-1"]);
  assert.deepEqual(finished, ["queued-distill-1"]);

  const rep = monthlyReport("2026-11", {
    entries: [
      {
        id: "r1-p1-openai",
        at: "2026-11-28T12:00:00Z",
        lane: "distill",
        provider: "openai",
        model: "gpt-6.2-astra",
        costUsd: 0.042,
      },
    ],
    briefs: [],
  });
  assert.ok(Object.hasOwn(rep.lanes, "distill"));
  assert.equal(rep.lanes.distill.runs, 1);
  assert.equal(rep.lanes.distill.costUsd, 0.042);
});

test("oracle distill --dry-run --json creates zero state/, writes no ledger, reports planned providers, and optionally executes verifier on dry_run_response", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oracle-distill-dry-")));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    writeJsonl(promptsFile, [
      {
        id: "p1",
        verify_kind: "json_tool",
        prompt: "Return JSON with tool=ping",
        dry_run_response: '{"tool":"ping","args":{}}',
        dry_run_rejected: '{"bad":true}',
      },
    ]);

    const binPath = join(process.cwd(), "bin", "oracle");
    const emptyState = join(root, "state-check");
    const emptyRuns = join(root, "runs-check");
    mkdirSync(emptyState, { recursive: true });
    mkdirSync(emptyRuns, { recursive: true });

    const res = spawnSync(
      process.execPath,
      [binPath, "distill", "--prompts", promptsFile, "--dry-run", "--json"],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: root,
          ORACLE_NO_PROMPT: "1",
          ORACLE_STATE_DIR: emptyState,
          ORACLE_RUNS_DIR: emptyRuns,
        },
      },
    );
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.dry_run, true);
    assert.equal(parsed.verifier_executed, false);
    assert.equal(parsed.out_dir, null);
    assert.deepEqual(
      parsed.planned.map((p) => ({ provider: p.provider, model: p.model })),
      [
        { provider: "openai", model: "gpt-6.3-astra" },
        { provider: "anthropic", model: "claude-opus-5-6" },
        { provider: "gemini", model: "gemini-4-carbon" },
      ],
    );
    assert.equal(existsSync(join(emptyState, "queue")), false, "must not call ensureStateDirs / create queue/");
    assert.equal(existsSync(join(emptyState, "ledger.jsonl")), false, "must not write ledger.jsonl");
    assert.equal(existsSync(join(emptyState, "closures.json")), false, "must not write closures.json");
    assert.equal(existsSync(join(emptyRuns, "distill")), false, "dry-run without --out must not create runs/distill");

    // Also verify human-readable dry-run CLI output works without creating checkout-local state/
    const hadLocalState = existsSync(join(process.cwd(), "state"));
    const humanRes = spawnSync(
      process.execPath,
      [binPath, "distill", "--prompts", promptsFile, "--dry-run"],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: root, ORACLE_NO_PROMPT: "1" },
      },
    );
    assert.equal(humanRes.status, 0, `stderr: ${humanRes.stderr}`);
    assert.match(humanRes.stdout, /distill dry-run/);
    assert.match(humanRes.stdout, /openai\/gpt-6\.3-astra/);
    if (!hadLocalState) {
      assert.equal(existsSync(join(process.cwd(), "state")), false, "dry-run must NEVER create state/ in a fresh checkout");
    }

    // Dry-run WITH --verifier and --out executes verifier on dry_run_response and writes artifacts at $0, zero ledger writes.
    const dryOut = join(root, "dry-out");
    const verifierCmd = `${JSON.stringify(process.execPath)} -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); const ok = d.text.includes("ping"); console.log(JSON.stringify({pass: ok, reason: ok ? "pass_ping" : "fail_ping", reward: ok ? 1.0 : 0.0}));'`;
    const ledgerWrites = [];
    const dryWithVer = await runDistill({
      promptsPath: promptsFile,
      verifier: verifierCmd,
      outDir: dryOut,
      dryRun: true,
      deps: {
        readLedger: () => [],
        readClosures: () => ({}),
        appendLedger: (e) => ledgerWrites.push(e),
      },
    });
    assert.equal(dryWithVer.ok, true);
    assert.equal(dryWithVer.dry_run, true);
    assert.equal(dryWithVer.verifier_executed, true);
    assert.equal(ledgerWrites.length, 0);
    assert.equal(dryWithVer.leaderboard.prompts_accepted, 1);
    assert.equal(dryWithVer.leaderboard.dpo_pairs, 1);
    assert.equal(dryWithVer.leaderboard.total_cost_usd, 0);
    assert.equal(dryWithVer.checkpoint_path, join(dryOut, "dry_run_checkpoint.jsonl"));
    assert.equal(dryWithVer.sft_path, join(dryOut, "dry_run_accepted_sft.jsonl"));
    assert.equal(dryWithVer.dpo_path, join(dryOut, "dry_run_dpo_pairs.jsonl"));
    assert.equal(dryWithVer.leaderboard_path, join(dryOut, "dry_run_leaderboard.json"));
    assert.deepEqual(dryWithVer.leaderboard.paths, {
      checkpoint_path: join(dryOut, "dry_run_checkpoint.jsonl"),
      sft_path: join(dryOut, "dry_run_accepted_sft.jsonl"),
      dpo_path: join(dryOut, "dry_run_dpo_pairs.jsonl"),
      leaderboard_path: join(dryOut, "dry_run_leaderboard.json"),
    });
    assert.equal(existsSync(join(dryOut, "dry_run_checkpoint.jsonl")), true);
    assert.equal(existsSync(join(dryOut, "dry_run_accepted_sft.jsonl")), true);
    assert.equal(existsSync(join(dryOut, "dry_run_dpo_pairs.jsonl")), true);
    assert.equal(existsSync(join(dryOut, "dry_run_leaderboard.json")), true);
    assert.equal(existsSync(join(dryOut, "checkpoint.jsonl")), false);
    assert.equal(existsSync(join(dryOut, "accepted_sft.jsonl")), false);
    assert.equal(existsSync(join(dryOut, "dpo_pairs.jsonl")), false);
    assert.equal(existsSync(join(dryOut, "leaderboard.json")), false);

    // Input validation: missing --verifier on live run and invalid --max-usd fail closed.
    await assert.rejects(
      () => runDistill({ promptsPath: promptsFile, dryRun: false }),
      /--verifier <cmd> is required/,
    );
    await assert.rejects(
      () => runDistill({ promptsPath: promptsFile, verifier: "true", maxUsd: 0 }),
      /--max-usd must be a finite positive number/,
    );
    await assert.rejects(
      () => runDistill({ promptsPath: promptsFile, verifier: "true", maxUsd: -5 }),
      /--max-usd must be a finite positive number/,
    );
    await assert.rejects(
      () => runDistill({ promptsPath: promptsFile, verifier: "true", maxUsd: Number.NaN }),
      /--max-usd must be a finite positive number/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runVerifier executes real subprocesses, handles pass/reward/fail, fails closed on bad exit/JSON/pass/timeout, and strips API keys from env", async () => {
  const nodeBin = JSON.stringify(process.execPath);
  const sampleInput = {
    id: "v1",
    prompt: "say hello",
    item: { id: "v1", verify_kind: "unit", prompt: "say hello", tag: "check" },
    provider: "openai",
    model: "gpt-6.2-astra",
    text: "hello world",
  };

  // 1. Pass with reward and extra diagnostic lines before the final JSON line
  const passRes = await runVerifier(
    `${nodeBin} -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log("debug log line"); console.log(JSON.stringify({pass: d.text === "hello world" && d.item.tag === "check", reason: "exact_match", reward: 0.875, meta: { len: d.text.length }}));'`,
    sampleInput,
  );
  assert.deepEqual(passRes, {
    pass: true,
    reason: "exact_match",
    reward: 0.875,
    meta: { len: 11 },
  });

  // 2. Explicit fail
  const failRes = await runVerifier(
    `${nodeBin} -e 'console.log(JSON.stringify({pass: false, reason: "wrong_output", reward: 0}));'`,
    sampleInput,
  );
  assert.equal(failRes.pass, false);
  assert.equal(failRes.reason, "wrong_output");
  assert.equal(failRes.reward, 0);

  // 3. Non-zero exit fails closed even if stdout printed pass: true
  const nonZeroRes = await runVerifier(
    `${nodeBin} -e 'console.log(JSON.stringify({pass: true})); console.error("compiler crashed"); process.exit(2);'`,
    sampleInput,
  );
  assert.equal(nonZeroRes.pass, false);
  assert.match(nonZeroRes.reason, /verifier_exit_2: compiler crashed/);

  // 4. Malformed JSON fails closed
  const badJsonRes = await runVerifier(
    `${nodeBin} -e 'console.log("{not-valid-json");'`,
    sampleInput,
  );
  assert.equal(badJsonRes.pass, false);
  assert.match(badJsonRes.reason, /verifier_invalid_json/);

  // 5. Non-boolean pass fails closed
  const badPassRes = await runVerifier(
    `${nodeBin} -e 'console.log(JSON.stringify({pass: "yes"}));'`,
    sampleInput,
  );
  assert.equal(badPassRes.pass, false);
  assert.equal(badPassRes.reason, "verifier_invalid_pass");

  // 6. Timeout fails closed and reaps child quickly
  const t0 = Date.now();
  const timeoutRes = await runVerifier("sleep 30", sampleInput, { timeoutMs: 150 });
  const elapsed = Date.now() - t0;
  assert.equal(timeoutRes.pass, false);
  assert.match(timeoutRes.reason, /verifier_timeout:150ms/);
  assert.ok(elapsed < 3000, `timeout should settle promptly, took ${elapsed}ms`);

  // 7. Sanitized env explicitly strips all provider/1Password secret env vars
  const envCheckRes = await runVerifier(
    `${nodeBin} -e 'const leaked = ["OPENAI_API_KEY","ANTHROPIC_API_KEY","GEMINI_API_KEY","TYPESAFE_API_KEY","OP_SERVICE_ACCOUNT_TOKEN"].filter((k) => Boolean(process.env[k])); console.log(JSON.stringify({pass: leaked.length === 0, reason: leaked.length ? "leaked:" + leaked.join(",") : "clean_env", meta: { leaked }}));'`,
    sampleInput,
    {
      env: {
        ...process.env,
        OPENAI_API_KEY: "sk-secret-openai",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        GEMINI_API_KEY: "gem-secret",
        TYPESAFE_API_KEY: "ts-secret",
        OP_SERVICE_ACCOUNT_TOKEN: "ops-secret",
      },
    },
  );
  assert.equal(envCheckRes.pass, true);
  assert.equal(envCheckRes.reason, "clean_env");
  assert.deepEqual(envCheckRes.meta.leaked, []);
});

test("runDistill executes 3 providers concurrently, prices ledger accurately, picks winners by reward then shortest text, emits DPO pairs & leaderboard", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-full-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    const outDir = join(root, "out");
    writeJsonl(promptsFile, [
      { id: "p1", verify_kind: "twin_eval", prompt: "Schedule kernel A" },
      { id: "p2", verify_kind: "c11_compile", prompt: "Write ring buffer" },
    ]);

    const cfg = loadConfig();
    const ledger = [];
    const seenPayloads = [];

    const res = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock-verifier",
      outDir,
      effort: "high",
      fastTier: false,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: (_c, p) => ({ value: `key-${p}`, source: "test" }),
        newId: () => "20261128-210000-d001",
        now: () => new Date("2026-11-28T21:00:00Z"),
        callProvider: async (provider, _pcfg, _keyVal, payload) => {
          seenPayloads.push({ provider, payload });
          const isP1 = payload.user.includes("Schedule kernel A");
          if (isP1) {
            // p1: openai passes with reward 0.70 (short), anthropic passes with reward 0.95 (longer) -> anthropic wins on higher reward!
            // gemini returns non-empty text that fails verification -> creates 1 DPO pair!
            if (provider === "openai") {
              return { ok: true, text: "short-pass", usage: { input: 10_000, cachedInput: 0, output: 1_000 } };
            }
            if (provider === "anthropic") {
              return { ok: true, text: "longer-higher-reward-pass", usage: { input: 10_000, cachedInput: 0, output: 1_000 } };
            }
            return { ok: true, text: "bad-schedule-output", usage: { input: 10_000, cachedInput: 0, output: 1_000 } };
          }
          // p2: no reward returned; openai passes (len 25), anthropic passes (len 12) -> anthropic wins on shortest text!
          // gemini fails verification with empty-ish? No, give it non-empty rejected text -> 1 DPO pair.
          if (provider === "openai") {
            return { ok: true, text: "int f(void) { return 42; }", usage: { input: 5_000, cachedInput: 0, output: 500 } };
          }
          if (provider === "anthropic") {
            return { ok: true, text: "int f(){}", usage: { input: 5_000, cachedInput: 0, output: 500 } };
          }
          return { ok: true, text: "broken C code {", usage: { input: 5_000, cachedInput: 0, output: 500 } };
        },
        runVerifier: async (_cmd, input) => {
          if (input.id === "p1") {
            if (input.provider === "openai") return { pass: true, reason: "pass_twin", reward: 0.7, meta: {} };
            if (input.provider === "anthropic") return { pass: true, reason: "pass_twin", reward: 0.95, meta: {} };
            return { pass: false, reason: "twin_reject:oob", reward: -1, meta: {} };
          }
          if (input.provider === "gemini") return { pass: false, reason: "c11_compile_fail", reward: null, meta: {} };
          return { pass: true, reason: "pass_c11", reward: null, meta: {} };
        },
      },
    });

    assert.equal(res.ok, true);
    assert.equal(ledger.length, 6);
    assert.ok(ledger.every((e) => e.lane === "distill" && e.runId === "20261128-210000-d001"));

    // Standard tier by default (fastTier: false -> NO serviceTier/speed in payload, 1x pricing)
    const oaiPay = seenPayloads.find((x) => x.provider === "openai").payload;
    const antPay = seenPayloads.find((x) => x.provider === "anthropic").payload;
    const gemPay = seenPayloads.find((x) => x.provider === "gemini").payload;
    assert.equal(oaiPay.model, "gpt-6.3-astra");
    assert.equal(oaiPay.reasoning, "high");
    assert.equal(oaiPay.serviceTier, undefined);
    assert.equal(antPay.model, "claude-opus-5-6");
    assert.equal(antPay.effort, "high");
    assert.equal(antPay.speed, undefined);
    assert.equal(gemPay.model, "gemini-4-carbon");
    assert.equal(gemPay.thinkingLevel, "high");

    // Exact 1x pricing check on p1:
    // openai gpt-6.2-astra: 10k/1M * $8 + 1k/1M * $40 = $0.08 + $0.04 = $0.12
    // anthropic claude-opus-5-6: 10k/1M * $4 + 1k/1M * $20 = $0.04 + $0.02 = $0.06
    // gemini gemini-4-carbon: 10k/1M * $4 + 1k/1M * $20 = $0.04 + $0.02 = $0.06
    const p1Oai = ledger.find((e) => e.promptId === "p1" && e.provider === "openai");
    const p1Ant = ledger.find((e) => e.promptId === "p1" && e.provider === "anthropic");
    const p1Gem = ledger.find((e) => e.promptId === "p1" && e.provider === "gemini");
    assert.ok(Math.abs(p1Oai.costUsd - 0.12) < 1e-7);
    assert.ok(Math.abs(p1Ant.costUsd - 0.06) < 1e-7);
    assert.ok(Math.abs(p1Gem.costUsd - 0.06) < 1e-7);

    // SFT outputs: verify winner tie-breakers (p1 highest reward, p2 shortest text)
    const sft = readJsonl(join(outDir, "accepted_sft.jsonl"));
    assert.equal(sft.length, 2);
    assert.equal(sft[0].id, "p1");
    assert.equal(sft[0].messages[2].content, "longer-higher-reward-pass");
    assert.equal(sft[0].provenance.winner_provider, "anthropic");
    assert.equal(sft[0].provenance.reward, 0.95);
    assert.equal(sft[0].provenance.teacher_votes, 2);
    assert.deepEqual(sft[0].provenance.passed_providers, ["anthropic", "openai"]);
    assert.equal(sft[0].provenance.lane, "distill");

    assert.equal(sft[1].id, "p2");
    assert.equal(sft[1].messages[2].content, "int f(){}");
    assert.equal(sft[1].provenance.winner_provider, "anthropic");
    assert.equal(sft[1].provenance.reward, null);

    // DPO outputs: 2 rejected candidates across 2 prompts
    const dpo = readJsonl(join(outDir, "dpo_pairs.jsonl"));
    assert.equal(dpo.length, 2);
    assert.equal(dpo[0].chosen_provider, "anthropic");
    assert.equal(dpo[0].rejected_provider, "gemini");
    assert.equal(dpo[0].rejected, "bad-schedule-output");
    assert.equal(dpo[0].rejected_reason, "twin_reject:oob");
    assert.equal(dpo[1].id, "p2");
    assert.equal(dpo[1].rejected, "broken C code {");

    // Leaderboard metrics
    const lb = JSON.parse(readFileSync(join(outDir, "leaderboard.json"), "utf8"));
    assert.equal(lb.run_id, "20261128-210000-d001");
    assert.equal(lb.prompts_total, 2);
    assert.equal(lb.prompts_completed, 2);
    assert.equal(lb.prompts_accepted, 2);
    assert.equal(lb.accept_rate_pct, 100);
    assert.equal(lb.dpo_pairs, 2);
    assert.equal(lb.budget_stopped, false);
    assert.ok(Math.abs(lb.total_cost_usd - 0.36) < 1e-6); // p1=$0.24, p2=$0.12 (opus-5-6 1x)
    assert.equal(lb.domains.twin_eval.accepted, 1);
    assert.equal(lb.domains.c11_compile.accepted, 1);
    const antStats = lb.providers.find((p) => p.provider === "anthropic");
    const gemStats = lb.providers.find((p) => p.provider === "gemini");
    assert.equal(antStats.wins, 2);
    assert.equal(antStats.verified_pass, 2);
    assert.equal(antStats.pass_rate_pct, 100);
    assert.ok(Math.abs(antStats.cost_per_verified_trace_usd - 0.045) < 1e-6);
    assert.equal(gemStats.verified_pass, 0);
    assert.equal(gemStats.cost_per_verified_trace_usd, null);
    assert.deepEqual(gemStats.failure_reasons, { c11_compile_fail: 1, "twin_reject:oob": 1 });

    // Also verify --fast-tier applies 2x multiplier to OpenAI & Anthropic only
    const fastLedger = [];
    await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["openai", "anthropic", "gemini"],
      outDir: join(root, "out-fast"),
      fastTier: true,
      limit: 1,
      cfg,
      deps: {
        readLedger: () => fastLedger,
        appendLedger: (e) => fastLedger.push(e),
        readClosures: () => ({}),
        resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
        callProvider: async (provider, _pcfg, _k, payload) => {
          if (provider === "openai") assert.equal(payload.serviceTier, "fast");
          if (provider === "anthropic") assert.equal(payload.speed, "fast");
          return { ok: true, text: "ok", usage: { input: 10_000, cachedInput: 0, output: 1_000 } };
        },
        runVerifier: async () => ({ pass: true, reason: "ok", reward: 1 }),
      },
    });
    assert.ok(Math.abs(fastLedger.find((e) => e.provider === "openai").costUsd - 0.24) < 1e-7);
    assert.ok(Math.abs(fastLedger.find((e) => e.provider === "anthropic").costUsd - 0.12) < 1e-7);
    assert.ok(Math.abs(fastLedger.find((e) => e.provider === "gemini").costUsd - 0.06) < 1e-7);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Gemini falls back once from gemini-4-carbon to gemini-4-neon on 404/unavailable and records fallback metadata in ledger, checkpoint, and leaderboard", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-gem-fb-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    const outDir = join(root, "out");
    writeJsonl(promptsFile, [
      { id: "g1", verify_kind: "unit", prompt: "Prompt 1 (404 fallback)" },
      { id: "g2", verify_kind: "unit", prompt: "Prompt 2 (500 no fallback)" },
    ]);

    const cfg = loadConfig();
    const ledger = [];
    const modelsCalled = [];

    const res = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["gemini"],
      concurrency: 1,
      outDir,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: () => ({ value: "k-gem", source: "test" }),
        callProvider: async (_p, _pcfg, _k, payload) => {
          modelsCalled.push({ prompt: payload.user, model: payload.model });
          if (payload.user.includes("Prompt 1")) {
            if (payload.model === "gemini-4-carbon") {
              return { ok: false, status: 404, error: "models/gemini-4-carbon is not found for API version v1beta" };
            }
            return { ok: true, text: "fallback-answer", usage: { input: 10_000, cachedInput: 0, output: 1_000 } };
          }
          // Prompt 2: ordinary 500 internal error must NOT trigger fallback
          return { ok: false, status: 500, error: "internal backend error" };
        },
        runVerifier: async () => ({ pass: true, reason: "pass", reward: 1 }),
      },
    });

    assert.equal(res.ok, true);
    assert.deepEqual(modelsCalled, [
      { prompt: "Prompt 1 (404 fallback)", model: "gemini-4-carbon" },
      { prompt: "Prompt 1 (404 fallback)", model: "gemini-4-neon" },
      { prompt: "Prompt 2 (500 no fallback)", model: "gemini-4-carbon" },
    ]);

    // Check ledger entry for g1
    const lg1 = ledger.find((e) => e.promptId === "g1");
    assert.equal(lg1.model, "gemini-4-neon");
    assert.equal(lg1.requestedModel, "gemini-4-carbon");
    assert.equal(lg1.fallbackUsed, true);
    assert.equal(lg1.fallbackFrom, "gemini-4-carbon");
    assert.match(lg1.fallbackReason, /status=404/);
    // Priced at gemini-4-neon ($3/$15): 10k/1M * 3 + 1k/1M * 15 = $0.045
    assert.ok(Math.abs(lg1.costUsd - 0.045) < 1e-7);

    // Check checkpoint record
    const ckpt = readJsonl(join(outDir, "checkpoint.jsonl"));
    assert.equal(ckpt[0].candidates[0].fallback_used, true);
    assert.equal(ckpt[0].candidates[0].fallback_from, "gemini-4-carbon");
    assert.match(ckpt[0].candidates[0].fallback_reason, /status=404/);
    assert.equal(ckpt[0].candidates[0].model, "gemini-4-neon");
    assert.equal(ckpt[1].candidates[0].fallback_used, false);
    assert.equal(ckpt[1].candidates[0].api_ok, false);

    // Check leaderboard
    const lb = JSON.parse(readFileSync(join(outDir, "leaderboard.json"), "utf8"));
    const gemProv = lb.providers.find((p) => p.provider === "gemini");
    assert.equal(gemProv.fallbacks, 1);
    assert.equal(gemProv.fallback_events.length, 1);
    assert.equal(gemProv.fallback_events[0].fallback_from, "gemini-4-carbon");
    assert.equal(gemProv.fallback_events[0].fallback_to, "gemini-4-neon");
    assert.match(gemProv.fallback_events[0].fallback_reason, /status=404/);

    // Check SFT provenance
    const sft = readJsonl(join(outDir, "accepted_sft.jsonl"));
    assert.equal(sft.length, 1);
    assert.equal(sft[0].provenance.winner_model, "gemini-4-neon");
    assert.equal(sft[0].provenance.requested_model, "gemini-4-carbon");
    assert.equal(sft[0].provenance.fallback_used, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("quota refusal calls closeProvider and per-prompt providerOpen skips newly closed providers on subsequent prompts", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-quota-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    const outDir = join(root, "out");
    writeJsonl(promptsFile, [
      { id: "q1", prompt: "First" },
      { id: "q2", prompt: "Second" },
    ]);

    const cfg = loadConfig();
    const ledger = [];
    const closures = {};
    const closedCalls = [];
    const dispatched = [];

    const res = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["openai", "anthropic"],
      concurrency: 1,
      outDir,
      cfg,
      deps: {
        now: () => new Date("2026-11-28T12:00:00Z"),
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => closures,
        closeProvider: (p, reason, until) => {
          closedCalls.push({ p, reason, until });
          closures[p] = { reason, until: until ?? "2026-12-01T00:00:00Z" };
        },
        resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
        callProvider: async (provider, _pcfg, _k, payload) => {
          dispatched.push({ provider, prompt: payload.user });
          if (provider === "openai") {
            return { ok: false, status: 429, error: '{"error":{"type":"insufficient_quota"}}' };
          }
          return { ok: true, text: `ok-${payload.user}`, usage: { input: 1000, cachedInput: 0, output: 100 } };
        },
        runVerifier: async () => ({ pass: true, reason: "pass", reward: 1 }),
      },
    });

    assert.equal(res.ok, true);
    assert.equal(closedCalls.length, 1);
    assert.equal(closedCalls[0].p, "openai");
    assert.equal(ledger.find((e) => e.promptId === "q1" && e.provider === "openai").refusal, true);
    // On q2, openai was NOT dispatched because providerOpen re-checked fresh closures!
    assert.deepEqual(
      dispatched.filter((d) => d.prompt === "Second").map((d) => d.provider),
      ["anthropic"],
    );
    assert.equal(res.leaderboard.prompts_accepted, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hard --max-usd budget cap stops before dispatching the next prompt and sets budget_stopped: true", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-budget-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    const outDir = join(root, "out");
    writeJsonl(promptsFile, [
      { id: "b1", prompt: "Prompt 1" },
      { id: "b2", prompt: "Prompt 2" },
      { id: "b3", prompt: "Prompt 3" },
    ]);

    const cfg = loadConfig();
    const ledger = [];
    const calledIds = [];

    // Each call to openai gpt-6.2-astra with 10k input ($0.08) + 1k output ($0.04) = $0.12.
    // With maxUsd = 0.20: b1 spends $0.12 (< 0.20), b2 spends $0.12 (total $0.24 >= 0.20),
    // then BEFORE dispatching b3, runSpentUsd >= maxUsd halts cleanly!
    const res = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["openai"],
      maxUsd: 0.2,
      concurrency: 1,
      outDir,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: () => ({ value: "k-oai", source: "test" }),
        callProvider: async (_p, _pcfg, _k, payload) => {
          calledIds.push(payload.user);
          return { ok: true, text: "valid", usage: { input: 10_000, cachedInput: 0, output: 1_000 } };
        },
        runVerifier: async () => ({ pass: true, reason: "ok", reward: 1 }),
      },
    });

    assert.equal(res.ok, true);
    assert.deepEqual(calledIds, ["Prompt 1", "Prompt 2"]);
    assert.equal(res.leaderboard.budget_stopped, true);
    assert.equal(res.leaderboard.prompts_total, 3);
    assert.equal(res.leaderboard.prompts_completed, 2);
    assert.equal(res.leaderboard.prompts_accepted, 2);
    assert.ok(Math.abs(res.leaderboard.run_spent_usd - 0.24) < 1e-6);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resumable checkpoint.jsonl skips completed prompt IDs without re-billing and --no-resume restarts cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-resume-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    const outDir = join(root, "out");
    writeJsonl(promptsFile, [
      { id: "r1", prompt: "First prompt" },
      { id: "r2", prompt: "Second prompt" },
      { id: "r3", prompt: "Third prompt" },
    ]);

    const cfg = loadConfig();
    const ledger = [];
    const dispatchedRun1 = [];

    // Run 1: maxUsd stops after r1 ($0.12 >= $0.10)
    const run1 = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["openai"],
      maxUsd: 0.1,
      concurrency: 1,
      outDir,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: () => ({ value: "k-oai", source: "test" }),
        newId: () => "run-1",
        callProvider: async (_p, _pcfg, _k, payload) => {
          dispatchedRun1.push(payload.user);
          return { ok: true, text: `ans-${payload.user}`, usage: { input: 10_000, cachedInput: 0, output: 1_000 } };
        },
        runVerifier: async () => ({ pass: true, reason: "ok", reward: 1 }),
      },
    });
    assert.deepEqual(dispatchedRun1, ["First prompt"]);
    assert.equal(run1.leaderboard.budget_stopped, true);
    assert.equal(run1.leaderboard.prompts_completed, 1);
    assert.equal(ledger.length, 1);

    // Run 2 (resume): r1 is skipped (NEVER re-billed); r2 and r3 execute; outputs contain all 3!
    const dispatchedRun2 = [];
    const run2 = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["openai"],
      maxUsd: 5.0,
      outDir,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: () => ({ value: "k-oai", source: "test" }),
        newId: () => "run-2",
        callProvider: async (_p, _pcfg, _k, payload) => {
          dispatchedRun2.push(payload.user);
          return { ok: true, text: `ans-${payload.user}`, usage: { input: 10_000, cachedInput: 0, output: 1_000 } };
        },
        runVerifier: async () => ({ pass: true, reason: "ok", reward: 1 }),
      },
    });
    assert.deepEqual(dispatchedRun2, ["Second prompt", "Third prompt"]);
    assert.equal(run2.skipped_resumed, 1);
    assert.equal(run2.newly_completed, 2);
    assert.equal(ledger.length, 3); // 1 from run1 + 2 from run2; r1 was NEVER re-billed!
    assert.equal(run2.leaderboard.prompts_completed, 3);
    assert.equal(run2.leaderboard.prompts_accepted, 3);
    assert.ok(Math.abs(run2.leaderboard.run_spent_usd - 0.24) < 1e-6);
    assert.ok(Math.abs(run2.leaderboard.total_cost_usd - 0.36) < 1e-6);
    const sft = readJsonl(join(outDir, "accepted_sft.jsonl"));
    assert.deepEqual(sft.map((r) => r.id), ["r1", "r2", "r3"]);

    // Run 3 (--no-resume): starts fresh and dispatches r1..r3 again
    const dispatchedRun3 = [];
    const run3 = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["openai"],
      maxUsd: 5.0,
      outDir,
      noResume: true,
      limit: 2,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: () => ({ value: "k-oai", source: "test" }),
        newId: () => "run-3",
        callProvider: async (_p, _pcfg, _k, payload) => {
          dispatchedRun3.push(payload.user);
          return { ok: true, text: `fresh-${payload.user}`, usage: { input: 1000, cachedInput: 0, output: 100 } };
        },
        runVerifier: async () => ({ pass: true, reason: "ok", reward: 1 }),
      },
    });
    assert.deepEqual(dispatchedRun3, ["First prompt", "Second prompt"]);
    assert.equal(run3.skipped_resumed, 0);
    assert.equal(run3.leaderboard.prompts_completed, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real e2e src/worker.mjs subprocesses isolate single-provider keys over loopback HTTP and run real verifier subprocess", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-worker-e2e-"));
  let server = null;
  try {
    const promptsFile = join(root, "prompts.jsonl");
    const outDir = join(root, "out");
    writeJsonl(promptsFile, [
      { id: "e2e-1", verify_kind: "json_tool", prompt: "Emit JSON with ok=true" },
    ]);

    const seenReqs = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; });
      req.on("end", () => {
        seenReqs.push({
          url: req.url,
          authorization: req.headers.authorization ?? null,
          xApiKey: req.headers["x-api-key"] ?? null,
          xGoogKey: req.headers["x-goog-api-key"] ?? null,
        });
        if (req.url === "/v1/responses") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: '{"ok":true,"src":"openai"}' }] }],
            usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50 },
          }));
          return;
        }
        if (req.url === "/v1/messages") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            stop_reason: "end_turn",
            content: [{ type: "text", text: '{"ok":true}' }],
            usage: { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 40 },
          }));
          return;
        }
        if (req.url.includes("gemini-4-carbon:generateContent")) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "models/gemini-4-carbon is not found" } }));
          return;
        }
        if (req.url.includes("gemini-4-neon:generateContent")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"ok":false}' }] } }],
            usageMetadata: { promptTokenCount: 400, cachedContentTokenCount: 0, candidatesTokenCount: 30 },
          }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;

    const baseCfg = loadConfig();
    const cfg = {
      ...baseCfg,
      providers: {
        openai: { ...baseCfg.providers.openai, apiBaseUrl },
        anthropic: { ...baseCfg.providers.anthropic, apiBaseUrl },
        gemini: { ...baseCfg.providers.gemini, apiBaseUrl },
      },
    };
    const ledger = [];
    const verifierCmd = `${JSON.stringify(process.execPath)} -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); const obj = JSON.parse(d.text); console.log(JSON.stringify({pass: obj.ok === true, reason: obj.ok ? "pass_json" : "fail_json"}));'`;

    const out = await runDistill({
      promptsPath: promptsFile,
      verifier: verifierCmd,
      providers: DISTILL_PROVIDERS,
      outDir,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: (_c, p) => ({ value: `secret-${p}-tok`, source: "test" }),
        newId: () => "e2e-run-1",
      },
    });

    assert.equal(out.ok, true);
    assert.equal(seenReqs.length, 4); // openai + anthropic + gemini-4-carbon (404) + gemini-4-neon (fallback)
    const oaiReq = seenReqs.find((r) => r.url === "/v1/responses");
    const antReq = seenReqs.find((r) => r.url === "/v1/messages");
    const gemReqs = seenReqs.filter((r) => r.url.startsWith("/v1beta/models/"));
    assert.equal(oaiReq.authorization, "Bearer secret-openai-tok");
    assert.equal(oaiReq.xApiKey, null);
    assert.equal(oaiReq.xGoogKey, null);
    assert.equal(antReq.xApiKey, "secret-anthropic-tok");
    assert.equal(antReq.authorization, null);
    assert.equal(gemReqs.length, 2);
    for (const g of gemReqs) {
      assert.equal(g.xGoogKey, "secret-gemini-tok");
      assert.equal(g.authorization, null);
      assert.equal(g.xApiKey, null);
    }

    // Anthropic returned shorter '{"ok":true}' so it beats OpenAI's '{"ok":true,"src":"openai"}'; Gemini's '{"ok":false}' creates 1 DPO pair!
    const sft = readJsonl(join(outDir, "accepted_sft.jsonl"));
    assert.equal(sft.length, 1);
    assert.equal(sft[0].provenance.winner_provider, "anthropic");
    assert.equal(sft[0].messages[2].content, '{"ok":true}');
    const dpo = readJsonl(join(outDir, "dpo_pairs.jsonl"));
    assert.equal(dpo.length, 1);
    assert.equal(dpo[0].rejected_provider, "gemini");
    assert.equal(dpo[0].rejected_model, "gemini-4-neon");
    assert.equal(out.leaderboard.providers.find((p) => p.provider === "gemini").fallbacks, 1);

    // Pure helpers sanity check: loadPrompts & buildOutputsFromCheckpoint
    const loaded = loadPrompts(promptsFile);
    assert.equal(loaded.length, 1);
    const rebuilt = buildOutputsFromCheckpoint(readJsonl(join(outDir, "checkpoint.jsonl")), {
      runId: "e2e-run-1",
      maxUsd: 15,
      runSpentUsd: out.leaderboard.run_spent_usd,
    });
    assert.equal(rebuilt.sftRows.length, 1);
    assert.equal(rebuilt.dpoRows.length, 1);
  } finally {
    server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("real authority-chain Gemini fallback revalidates 0400 service-account token and providerOpen: honors rotation, fails closed on mid-flight revocation and closure", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oracle-distill-auth-chain-")));
  const binDir = join(root, "bin");
  const saDir = join(root, ".config", "api-oracle");
  const tokenPath = join(saDir, "1password-service-account-token");
  const secretFile = join(root, "op-gemini-secret.txt");
  const traceFile = join(root, "auth-trace.jsonl");
  const expectedSaToken = "ops_distill_sa_token_fixture_e2e";

  const prevPath = process.env.PATH;
  const prevNoPrompt = process.env.ORACLE_NO_PROMPT;
  const prevOpAccount = process.env.OP_ACCOUNT;
  let server = null;

  const writeSaTokenFile = () => {
    mkdirSync(saDir, { recursive: true, mode: 0o700 });
    chmodSync(saDir, 0o700);
    if (existsSync(tokenPath)) chmodSync(tokenPath, 0o600);
    writeFileSync(tokenPath, `${expectedSaToken}\n`, { mode: 0o600 });
    chmodSync(tokenPath, 0o400);
  };
  const readTrace = () => (existsSync(traceFile)
    ? readFileSync(traceFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : []);
  const resetTrace = () => rmSync(traceFile, { force: true });

  try {
    mkdirSync(binDir, { recursive: true });

    // Real executable `op` shim: verifies OP_SERVICE_ACCOUNT_TOKEN and reads current secret from secretFile.
    const opShimPath = join(binDir, "op");
    writeFileSync(
      opShimPath,
      `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const selector = args[args.length - 1] ?? "";
appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({
  tool: "op",
  subcommand: args[0],
  selectorField: selector.split("/").pop(),
  hasSaToken: process.env.OP_SERVICE_ACCOUNT_TOKEN === ${JSON.stringify(expectedSaToken)},
  hasOpAccount: Boolean(process.env.OP_ACCOUNT),
}) + "\\n");
if (process.env.OP_SERVICE_ACCOUNT_TOKEN !== ${JSON.stringify(expectedSaToken)}) {
  process.stderr.write("op shim: invalid or missing OP_SERVICE_ACCOUNT_TOKEN\\n");
  process.exit(1);
}
if (["GEMINI_API_KEY", "GEMINI_API_KEY_B", "GEMINI_API_KEY_C"].includes(selector.split("/").pop())) {
  process.stdout.write(readFileSync(${JSON.stringify(secretFile)}, "utf8").trim());
} else {
  process.stderr.write("op shim: unknown selector\\n");
  process.exit(1);
}
`,
      { mode: 0o755 },
    );
    chmodSync(opShimPath, 0o755);

    // Real executable `security` shim: proves workstation cache is NEVER touched in service-account mode.
    const securityShimPath = join(binDir, "security");
    writeFileSync(
      securityShimPath,
      `#!${process.execPath}
const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ tool: "security", subcommand: process.argv[2] ?? null }) + "\\n");
process.stdout.write("stale_keychain_secret_must_never_be_used\\n");
`,
      { mode: 0o755 },
    );
    chmodSync(securityShimPath, 0o755);

    let mode = "rotate";
    let requests = [];
    let closures = {};

    server = createServer((req, res) => {
      res.setHeader("connection", "close");
      let body = "";
      req.on("data", (d) => { body += d; });
      req.on("end", () => {
        requests.push({
          url: req.url,
          xGoogKey: req.headers["x-goog-api-key"] ?? null,
        });
        if (req.url.includes("gemini-4-carbon:generateContent")) {
          if (mode === "rotate") {
            writeFileSync(secretFile, "key-v2\n", { mode: 0o600 });
          } else if (mode === "revoke") {
            unlinkSync(tokenPath);
          } else if (mode === "close") {
            closures.gemini = { reason: "quota", until: "2026-12-01T00:00:00Z" };
          }
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "models/gemini-4-carbon is not found for API version v1beta" } }));
          return;
        }
        if (req.url.includes("gemini-4-neon:generateContent")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"ok":true,"via":"fallback-v2"}' }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 200, cachedContentTokenCount: 0, candidatesTokenCount: 20 },
          }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;

    const baseCfg = loadConfig();
    const cfg = {
      ...baseCfg,
      keys: { ...baseCfg.keys, serviceAccountTokenFile: tokenPath },
      providers: {
        ...baseCfg.providers,
        gemini: { ...baseCfg.providers.gemini, apiBaseUrl },
      },
    };
    const promptsFile = join(root, "prompts.jsonl");
    writeJsonl(promptsFile, [
      { id: "auth-1", verify_kind: "json_tool", prompt: "Return JSON ok=true" },
    ]);
    const verifierCmd = `${JSON.stringify(process.execPath)} -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); const obj = JSON.parse(d.text); console.log(JSON.stringify({pass: obj.ok === true, reason: obj.ok ? "pass_json" : "fail_json", reward: obj.ok ? 1 : 0}));'`;

    process.env.PATH = `${binDir}:${prevPath ?? "/usr/bin:/bin"}`;
    process.env.ORACLE_NO_PROMPT = "1";
    process.env.OP_ACCOUNT = "desktop.1password.com";

    // Sub-case 1: Allowed fallback + live secret rotation (key-v1 -> key-v2 via real op shim + real worker + real gemini.mjs).
    mode = "rotate";
    requests = [];
    closures = {};
    resetTrace();
    writeSaTokenFile();
    writeFileSync(secretFile, "key-v1\n", { mode: 0o600 });
    const rotateLedger = [];
    const rotateOutDir = join(root, "out-rotate");

    const rotateRes = await runDistill({
      promptsPath: promptsFile,
      verifier: verifierCmd,
      providers: ["gemini"],
      outDir: rotateOutDir,
      cfg,
      deps: {
        readLedger: () => rotateLedger,
        appendLedger: (e) => rotateLedger.push(e),
        readClosures: () => closures,
        newId: () => "auth-rotate-1",
        now: () => new Date("2026-11-28T22:00:00Z"),
      },
    });

    assert.equal(rotateRes.ok, true);
    assert.equal(requests.length, 2, "primary + fallback requests both sent");
    assert.match(requests[0].url, /gemini-4-carbon:generateContent/);
    assert.equal(requests[0].xGoogKey, "key-v1");
    assert.match(requests[1].url, /gemini-4-neon:generateContent/);
    assert.equal(requests[1].xGoogKey, "key-v2", "fallback MUST use freshly rotated key-v2");
    assert.equal(rotateLedger.length, 1);
    assert.equal(rotateLedger[0].fallbackUsed, true);
    assert.equal(rotateLedger[0].fallbackFrom, "gemini-4-carbon");
    assert.equal(rotateLedger[0].model, "gemini-4-neon");
    assert.equal(rotateLedger[0].keySource, "op-service-account");
    assert.equal(rotateLedger[0].ok, true);
    const rotateTrace = readTrace();
    assert.equal(rotateTrace.filter((t) => t.tool === "security").length, 0, "local keychain never consulted");
    const rotateOpCalls = rotateTrace.filter((t) => t.tool === "op");
    assert.equal(rotateOpCalls.length, 2, "op invoked freshly for primary AND fallback");
    assert.ok(rotateOpCalls.every((t) => t.hasSaToken === true && t.hasOpAccount === false));
    const rotateSft = readJsonl(join(rotateOutDir, "accepted_sft.jsonl"));
    assert.equal(rotateSft.length, 1);
    assert.equal(rotateSft[0].messages[2].content, '{"ok":true,"via":"fallback-v2"}');

    // Sub-case 2: Revocation mid-flight — server unlinks 0400 service-account token file before returning 404.
    mode = "revoke";
    requests = [];
    closures = {};
    resetTrace();
    writeSaTokenFile();
    writeFileSync(secretFile, "key-v1\n", { mode: 0o600 });
    const revokeLedger = [];
    const revokeOutDir = join(root, "out-revoke");

    const revokeRes = await runDistill({
      promptsPath: promptsFile,
      verifier: verifierCmd,
      providers: ["gemini"],
      outDir: revokeOutDir,
      cfg,
      deps: {
        readLedger: () => revokeLedger,
        appendLedger: (e) => revokeLedger.push(e),
        readClosures: () => closures,
        newId: () => "auth-revoke-1",
        now: () => new Date("2026-11-28T22:05:00Z"),
      },
    });

    assert.equal(revokeRes.ok, false);
    assert.equal(existsSync(tokenPath), false, "token file was unlinked during primary request");
    assert.equal(requests.length, 1, "ZERO fallback HTTP requests may arrive after mid-flight token revocation");
    assert.match(requests[0].url, /gemini-4-carbon:generateContent/);
    assert.equal(requests[0].xGoogKey, "key-v1");
    assert.equal(revokeLedger.length, 1, "primary ledger entry remains intact");
    assert.equal(revokeLedger[0].model, "gemini-4-carbon");
    assert.equal(revokeLedger[0].fallbackUsed, false);
    assert.equal(revokeLedger[0].keySource, "op-service-account");
    assert.equal(revokeLedger[0].ok, false);
    assert.equal(revokeLedger[0].errorCode, "key_unavailable");
    const revokeCkpt = readJsonl(join(revokeOutDir, "checkpoint.jsonl"));
    assert.equal(revokeCkpt.length, 1);
    assert.equal(revokeCkpt[0].candidates[0].fallback_used, false);
    assert.equal(revokeCkpt[0].candidates[0].error_code, "key_unavailable");
    const revokeTrace = readTrace();
    assert.equal(revokeTrace.filter((t) => t.tool === "security").length, 0);
    assert.equal(revokeTrace.filter((t) => t.tool === "op").length, 1, "op not spawned on fallback when 0400 token file is gone");

    // Sub-case 3: Mid-flight provider closure before fallback fails closed with provider_closed and 0 fallback requests.
    mode = "close";
    requests = [];
    closures = {};
    resetTrace();
    writeSaTokenFile();
    writeFileSync(secretFile, "key-v1\n", { mode: 0o600 });
    const closeLedger = [];
    const closeOutDir = join(root, "out-close");

    const closeRes = await runDistill({
      promptsPath: promptsFile,
      verifier: verifierCmd,
      providers: ["gemini"],
      outDir: closeOutDir,
      cfg,
      deps: {
        readLedger: () => closeLedger,
        appendLedger: (e) => closeLedger.push(e),
        readClosures: () => closures,
        newId: () => "auth-close-1",
        now: () => new Date("2026-11-28T22:10:00Z"),
      },
    });

    assert.equal(closeRes.ok, false);
    assert.equal(requests.length, 1, "ZERO fallback HTTP requests may arrive when providerOpen turns closed mid-flight");
    assert.equal(closeLedger.length, 1);
    assert.equal(closeLedger[0].model, "gemini-4-carbon");
    assert.equal(closeLedger[0].fallbackUsed, false);
    assert.equal(closeLedger[0].errorCode, "provider_closed");
    assert.equal(readTrace().filter((t) => t.tool === "op").length, 1, "resolveKey not invoked when providerOpen fails closed");
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevNoPrompt === undefined) delete process.env.ORACLE_NO_PROMPT;
    else process.env.ORACLE_NO_PROMPT = prevNoPrompt;
    if (prevOpAccount === undefined) delete process.env.OP_ACCOUNT;
    else process.env.OP_ACCOUNT = prevOpAccount;
    server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("dry-run checkpoints stay isolated from live checkpoint.jsonl and pre-existing dry_run records are excluded from live resume and exports", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-dry-live-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    const outDir = join(root, "shared-out");
    writeJsonl(promptsFile, [
      {
        id: "dl-1",
        verify_kind: "json_tool",
        prompt: "Return JSON with ok=true",
        dry_run_response: '{"ok":true,"source":"SYNTHETIC_DRY_RUN"}',
        dry_run_rejected: '{"ok":false,"source":"SYNTHETIC_DRY_REJECT"}',
      },
    ]);

    const verifierCmd = `${JSON.stringify(process.execPath)} -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); const obj = JSON.parse(d.text); console.log(JSON.stringify({pass: obj.ok === true, reason: obj.ok ? "pass" : "fail", reward: obj.ok ? 1 : 0}));'`;
    const cfg = loadConfig();

    // 1. Run --dry-run with --verifier and --out <dir>
    const dryRes = await runDistill({
      promptsPath: promptsFile,
      verifier: verifierCmd,
      outDir,
      dryRun: true,
      cfg,
      deps: {
        readLedger: () => [],
        readClosures: () => ({}),
        newId: () => "dry-1",
      },
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.verifier_executed, true);
    assert.equal(existsSync(join(outDir, "dry_run_checkpoint.jsonl")), true, "dry-run writes dry_run_checkpoint.jsonl");
    assert.equal(existsSync(join(outDir, "dry_run_accepted_sft.jsonl")), true, "dry-run writes dry_run_accepted_sft.jsonl");
    assert.equal(existsSync(join(outDir, "dry_run_dpo_pairs.jsonl")), true, "dry-run writes dry_run_dpo_pairs.jsonl");
    assert.equal(existsSync(join(outDir, "dry_run_leaderboard.json")), true, "dry-run writes dry_run_leaderboard.json");
    assert.equal(existsSync(join(outDir, "checkpoint.jsonl")), false, "dry-run MUST NOT write live checkpoint.jsonl");
    assert.equal(existsSync(join(outDir, "accepted_sft.jsonl")), false, "dry-run MUST NOT write live accepted_sft.jsonl");
    assert.equal(existsSync(join(outDir, "dpo_pairs.jsonl")), false, "dry-run MUST NOT write live dpo_pairs.jsonl");
    assert.equal(existsSync(join(outDir, "leaderboard.json")), false, "dry-run MUST NOT write live leaderboard.json");

    // 2. Now run live against the exact same --out <dir> -> live providers MUST run and overwrite exports cleanly!
    const liveLedger = [];
    const liveCalls = [];
    const liveRes = await runDistill({
      promptsPath: promptsFile,
      verifier: verifierCmd,
      providers: ["openai"],
      outDir,
      dryRun: false,
      cfg,
      deps: {
        readLedger: () => liveLedger,
        appendLedger: (e) => liveLedger.push(e),
        readClosures: () => ({}),
        resolveKey: () => ({ value: "k-oai", source: "test" }),
        newId: () => "live-1",
        callProvider: async (provider) => {
          liveCalls.push(provider);
          return {
            ok: true,
            text: '{"ok":true,"source":"LIVE_FRONTIER_OUTPUT"}',
            usage: { input: 1000, cachedInput: 0, output: 100 },
          };
        },
      },
    });
    assert.equal(liveRes.ok, true);
    assert.deepEqual(liveCalls, ["openai"], "live provider must be called despite prior dry-run in same --out dir");
    assert.equal(liveRes.skipped_resumed, 0);
    assert.equal(liveRes.newly_completed, 1);
    const liveSft = readJsonl(join(outDir, "accepted_sft.jsonl"));
    assert.equal(liveSft.length, 1);
    assert.equal(liveSft[0].messages[2].content, '{"ok":true,"source":"LIVE_FRONTIER_OUTPUT"}');
    assert.equal(liveSft[0].messages[2].content.includes("SYNTHETIC_DRY_RUN"), false);
    const liveLb = JSON.parse(readFileSync(join(outDir, "leaderboard.json"), "utf8"));
    assert.equal(liveLb.dry_run, false);
    assert.equal(liveLb.prompts_accepted, 1);

    // 3. Defense-in-depth: pre-existing dry_run: true line manually inside live checkpoint.jsonl is ignored on load, resume, and export!
    const contaminatedOutDir = join(root, "contaminated-out");
    mkdirSync(contaminatedOutDir, { recursive: true });
    const contaminatedCkpt = join(contaminatedOutDir, "checkpoint.jsonl");
    const dryRecord = {
      id: "dl-1",
      verify_kind: "json_tool",
      system: "sys",
      prompt: "Return JSON with ok=true",
      run_id: "legacy-dry",
      lane: "distill",
      dry_run: true,
      completed_at: "2026-11-28T00:00:00Z",
      candidates: [
        {
          provider: "openai",
          model: "gpt-6.2-astra",
          requested_model: "gpt-6.2-astra",
          api_ok: true,
          skipped: false,
          text: '{"ok":true,"source":"CONTAMINATED_DRY_RUN"}',
          cost_usd: 0,
          verified: true,
          verify_reason: "pass",
          reward: 1,
        },
      ],
    };
    writeJsonl(contaminatedCkpt, [dryRecord]);

    assert.equal(loadCheckpoint(contaminatedCkpt).size, 0, "loadCheckpoint excludes dry_run: true records by default");
    const directExport = buildOutputsFromCheckpoint([dryRecord], { dryRun: false });
    assert.equal(directExport.sftRows.length, 0, "buildOutputsFromCheckpoint excludes dry_run: true in live mode");
    assert.equal(directExport.dpoRows.length, 0);
    assert.equal(directExport.leaderboard.prompts_completed, 0);

    const liveAfterContamCalls = [];
    const liveAfterContam = await runDistill({
      promptsPath: promptsFile,
      verifier: verifierCmd,
      providers: ["openai"],
      outDir: contaminatedOutDir,
      dryRun: false,
      cfg,
      deps: {
        readLedger: () => [],
        appendLedger: () => {},
        readClosures: () => ({}),
        resolveKey: () => ({ value: "k-oai", source: "test" }),
        newId: () => "live-clean-2",
        callProvider: async (provider) => {
          liveAfterContamCalls.push(provider);
          return {
            ok: true,
            text: '{"ok":true,"source":"FRESH_LIVE_OUTPUT"}',
            usage: { input: 1000, cachedInput: 0, output: 100 },
          };
        },
      },
    });
    assert.equal(liveAfterContam.ok, true);
    assert.deepEqual(liveAfterContamCalls, ["openai"], "pre-existing dry_run line must NOT skip live execution");
    const cleanSft = readJsonl(join(contaminatedOutDir, "accepted_sft.jsonl"));
    assert.equal(cleanSft.length, 1);
    assert.equal(cleanSft[0].messages[2].content, '{"ok":true,"source":"FRESH_LIVE_OUTPUT"}');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("torn-tail checkpoint without trailing newline restores JSONL boundary on append and recovers paid records on resume", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-torn-tail-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    const outDir = join(root, "out");
    mkdirSync(outDir, { recursive: true });
    writeJsonl(promptsFile, [
      { id: "p1", verify_kind: "unit", prompt: "Prompt one" },
      { id: "p2", verify_kind: "unit", prompt: "Prompt two" },
    ]);

    const ckptPath = join(outDir, "checkpoint.jsonl");
    const validP1 = {
      id: "p1",
      verify_kind: "unit",
      system: "sys",
      prompt: "Prompt one",
      run_id: "prior-run",
      lane: "distill",
      dry_run: false,
      completed_at: "2026-11-28T20:00:00Z",
      candidates: [
        {
          provider: "openai",
          model: "gpt-6.2-astra",
          requested_model: "gpt-6.2-astra",
          api_ok: true,
          skipped: false,
          text: "paid-answer-p1",
          latency_s: 0.5,
          usage: { input: 1000, cachedInput: 0, output: 100 },
          cost_usd: 0.012,
          verified: true,
          verify_reason: "pass",
          reward: 1,
        },
      ],
    };
    // Seed 1 valid line + partial corrupt tail with NO trailing newline!
    writeFileSync(ckptPath, `${JSON.stringify(validP1)}\n{"id":"p2","candidates":[`, "utf8");

    const cfg = loadConfig();
    const ledger = [];
    const dispatchedRun1 = [];

    const run1 = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["openai"],
      outDir,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: () => ({ value: "k-oai", source: "test" }),
        newId: () => "torn-resume-1",
        callProvider: async (_p, _pcfg, _k, payload) => {
          dispatchedRun1.push(payload.user);
          return { ok: true, text: "paid-answer-p2", usage: { input: 1000, cachedInput: 0, output: 100 } };
        },
        runVerifier: async () => ({ pass: true, reason: "pass", reward: 1 }),
      },
    });
    assert.equal(run1.ok, true);
    assert.deepEqual(dispatchedRun1, ["Prompt two"], "p1 resumed from valid line; p2 executed after torn tail");
    assert.equal(run1.skipped_resumed, 1);
    assert.equal(run1.newly_completed, 1);

    // Raw file must have 3 lines: valid p1, torn partial line, and clean newly appended p2!
    const rawLines = readFileSync(ckptPath, "utf8").split("\n").filter(Boolean);
    assert.equal(rawLines.length, 3);
    assert.equal(rawLines[1], '{"id":"p2","candidates":[');
    assert.equal(JSON.parse(rawLines[2]).id, "p2");

    // loadCheckpoint skips the torn line and cleanly recovers both p1 and p2!
    const loaded = loadCheckpoint(ckptPath);
    assert.equal(loaded.size, 2);
    assert.equal(loaded.has("p1"), true);
    assert.equal(loaded.has("p2"), true);
    assert.equal(loaded.get("p2").candidates[0].text, "paid-answer-p2");

    // Second resume makes ZERO provider calls for p1 or p2!
    const dispatchedRun2 = [];
    const run2 = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["openai"],
      outDir,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: () => ({ value: "k-oai", source: "test" }),
        newId: () => "torn-resume-2",
        callProvider: async (_p, _pcfg, _k, payload) => {
          dispatchedRun2.push(payload.user);
          return { ok: true, text: "should-not-run", usage: { input: 100, cachedInput: 0, output: 10 } };
        },
        runVerifier: async () => ({ pass: true, reason: "pass", reward: 1 }),
      },
    });
    assert.equal(run2.ok, true);
    assert.deepEqual(dispatchedRun2, [], "second resume must make ZERO provider calls for p1 or p2");
    assert.equal(run2.skipped_resumed, 2);
    assert.equal(run2.newly_completed, 0);
    const sft = readJsonl(join(outDir, "accepted_sft.jsonl"));
    assert.deepEqual(sft.map((r) => r.id), ["p1", "p2"]);

    // Direct appendCheckpointRecord helper check on non-newline-terminated file
    const helperFile = join(root, "helper-torn.jsonl");
    writeFileSync(helperFile, '{"corrupt":', "utf8");
    appendCheckpointRecord(helperFile, {
      id: "h1",
      dry_run: false,
      candidates: [{ provider: "openai", skipped: false, api_ok: true, text: "ok", verified: true }],
    });
    assert.equal(loadCheckpoint(helperFile).has("h1"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("entirely skipped live prompts are not persisted as completed and remain eligible for resume once providers recover", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-all-skipped-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    const outDir = join(root, "out");
    writeJsonl(promptsFile, [
      { id: "s1", verify_kind: "unit", prompt: "First unattempted" },
      { id: "s2", verify_kind: "unit", prompt: "Second unattempted" },
    ]);

    const cfg = loadConfig();
    const ledger = [];
    let closures = {
      openai: { reason: "quota", until: "2026-12-01T00:00:00Z" },
    };
    let anthropicKeyAvailable = false;
    const callsRun1 = [];

    // 1. All requested providers unavailable (openai closed, anthropic key unavailable)
    const run1 = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["openai", "anthropic"],
      outDir,
      cfg,
      deps: {
        now: () => new Date("2026-11-28T22:00:00Z"),
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => closures,
        resolveKey: (_c, p) => {
          if (p === "anthropic" && !anthropicKeyAvailable) throw new Error("key unavailable");
          return { value: `k-${p}`, source: "test" };
        },
        callProvider: async (p, _pcfg, _k, payload) => {
          callsRun1.push({ p, user: payload.user });
          return { ok: true, text: "should-not-run", usage: { input: 100, cachedInput: 0, output: 10 } };
        },
        runVerifier: async () => ({ pass: true, reason: "pass", reward: 1 }),
      },
    });
    assert.equal(run1.ok, false);
    assert.equal(run1.all_providers_unavailable, true);
    assert.equal(run1.leaderboard.all_providers_unavailable, true);
    assert.equal(run1.newly_completed, 0);
    assert.equal(run1.leaderboard.prompts_completed, 0);
    assert.equal(callsRun1.length, 0);
    assert.equal(ledger.length, 0);
    assert.equal(loadCheckpoint(join(outDir, "checkpoint.jsonl")).size, 0, "unattempted prompts must NOT be persisted in checkpoint.jsonl");

    // 2. Restore provider availability -> resume against same --out <dir> executes BOTH prompts!
    closures = {};
    anthropicKeyAvailable = true;
    const callsRun2 = [];
    const run2 = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["openai", "anthropic"],
      outDir,
      cfg,
      deps: {
        now: () => new Date("2026-11-28T22:10:00Z"),
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => closures,
        resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
        callProvider: async (p, _pcfg, _k, payload) => {
          callsRun2.push({ p, user: payload.user });
          return { ok: true, text: `recovered-${p}-${payload.user}`, usage: { input: 1000, cachedInput: 0, output: 100 } };
        },
        runVerifier: async () => ({ pass: true, reason: "pass", reward: 1 }),
      },
    });
    assert.equal(run2.ok, true);
    assert.equal(run2.all_providers_unavailable, false);
    assert.equal(run2.newly_completed, 2);
    assert.equal(run2.skipped_resumed, 0);
    assert.equal(callsRun2.length, 4, "both providers called for both recovered prompts");
    const sft = readJsonl(join(outDir, "accepted_sft.jsonl"));
    assert.deepEqual(sft.map((r) => r.id), ["s1", "s2"]);

    // 3. Defense-in-depth: pre-existing all-skipped / empty-candidate lines in checkpoint.jsonl are ignored on load & export,
    //    while previously completed prompts stay preserved when a later prompt hits all_providers_unavailable.
    const defenseOut = join(root, "defense-out");
    mkdirSync(defenseOut, { recursive: true });
    const defensePrompts = join(root, "defense-prompts.jsonl");
    writeJsonl(defensePrompts, [
      { id: "m1", verify_kind: "unit", prompt: "Already completed" },
      { id: "m2", verify_kind: "unit", prompt: "Legacy all-skipped" },
      { id: "m3", verify_kind: "unit", prompt: "Legacy empty candidates" },
    ]);
    const validM1 = {
      id: "m1",
      verify_kind: "unit",
      system: "sys",
      prompt: "Already completed",
      run_id: "r0",
      lane: "distill",
      dry_run: false,
      completed_at: "2026-11-28T20:00:00Z",
      candidates: [
        {
          provider: "openai",
          model: "gpt-6.2-astra",
          requested_model: "gpt-6.2-astra",
          api_ok: true,
          skipped: false,
          text: "m1-prior-winner",
          cost_usd: 0.01,
          verified: true,
          verify_reason: "pass",
          reward: 1,
        },
      ],
    };
    const skippedM2 = {
      id: "m2",
      verify_kind: "unit",
      system: "sys",
      prompt: "Legacy all-skipped",
      run_id: "r0",
      lane: "distill",
      dry_run: false,
      completed_at: "2026-11-28T20:01:00Z",
      candidates: [
        { provider: "openai", model: "gpt-6.2-astra", skipped: true, api_ok: false, error_code: "provider_closed" },
      ],
    };
    const emptyM3 = {
      id: "m3",
      verify_kind: "unit",
      system: "sys",
      prompt: "Legacy empty candidates",
      run_id: "r0",
      lane: "distill",
      dry_run: false,
      completed_at: "2026-11-28T20:02:00Z",
      candidates: [],
    };
    const defenseCkpt = join(defenseOut, "checkpoint.jsonl");
    writeJsonl(defenseCkpt, [validM1, skippedM2, emptyM3]);

    const loadedDefense = loadCheckpoint(defenseCkpt);
    assert.deepEqual([...loadedDefense.keys()], ["m1"], "loadCheckpoint excludes all-skipped and empty-candidate records");
    const rebuiltDefense = buildOutputsFromCheckpoint([validM1, skippedM2, emptyM3], { dryRun: false });
    assert.equal(rebuiltDefense.leaderboard.prompts_completed, 1);
    assert.deepEqual(rebuiltDefense.sftRows.map((r) => r.id), ["m1"]);

    // While closed, m1 stays preserved in outputs, m2/m3 are not written as completed
    const pausedRes = await runDistill({
      promptsPath: defensePrompts,
      verifier: "mock",
      providers: ["openai"],
      outDir: defenseOut,
      cfg,
      deps: {
        now: () => new Date("2026-11-28T22:00:00Z"),
        readLedger: () => [],
        appendLedger: () => {},
        readClosures: () => ({ openai: { reason: "quota", until: "2026-12-01T00:00:00Z" } }),
        resolveKey: () => ({ value: "k-oai", source: "test" }),
        callProvider: async () => { throw new Error("must not call closed provider"); },
        runVerifier: async () => ({ pass: true, reason: "pass", reward: 1 }),
      },
    });
    assert.equal(pausedRes.ok, false);
    assert.equal(pausedRes.all_providers_unavailable, true);
    assert.equal(pausedRes.skipped_resumed, 1);
    assert.equal(pausedRes.newly_completed, 0);
    assert.deepEqual(readJsonl(join(defenseOut, "accepted_sft.jsonl")).map((r) => r.id), ["m1"]);

    // Once reopened, m1 (legacy gpt-6.2-astra) is skipped (not re-billed) while m2 and m3 run on upgraded gpt-6.3-astra and succeed!
    const resumedPrompts = [];
    const resumedModels = [];
    const recoveredRes = await runDistill({
      promptsPath: defensePrompts,
      verifier: "mock",
      providers: ["openai"],
      outDir: defenseOut,
      cfg,
      deps: {
        now: () => new Date("2026-11-28T22:15:00Z"),
        readLedger: () => [],
        appendLedger: () => {},
        readClosures: () => ({}),
        resolveKey: () => ({ value: "k-oai", source: "test" }),
        callProvider: async (_p, _pcfg, _k, payload) => {
          resumedPrompts.push(payload.user);
          resumedModels.push(payload.model);
          return { ok: true, text: `ok-${payload.user}`, usage: { input: 500, cachedInput: 0, output: 50 } };
        },
        runVerifier: async () => ({ pass: true, reason: "pass", reward: 1 }),
      },
    });
    assert.equal(recoveredRes.ok, true);
    assert.equal(recoveredRes.all_providers_unavailable, false);
    assert.deepEqual(resumedPrompts, ["Legacy all-skipped", "Legacy empty candidates"]);
    assert.deepEqual(resumedModels, ["gpt-6.3-astra", "gpt-6.3-astra"]);
    assert.equal(recoveredRes.skipped_resumed, 1);
    assert.equal(recoveredRes.newly_completed, 2);
    const recoveredSft = readJsonl(join(defenseOut, "accepted_sft.jsonl"));
    assert.deepEqual(recoveredSft.map((r) => r.id), ["m1", "m2", "m3"]);
    assert.deepEqual(recoveredSft.map((r) => r.provenance?.winner_model), ["gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.3-astra"]);
    assert.ok(cfg.providers.openai.prices["gpt-6.2-astra"], "historical gpt-6.2-astra pricing must remain intact after upgrade");
    assert.ok(cfg.providers.openai.prices["gpt-6.3-astra"], "upgraded gpt-6.3-astra pricing must be present");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live-then-dry against the same --out dir preserves all 4 live training artifacts byte-for-byte with and without --verifier", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oracle-distill-live-then-dry-")));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    const outDir = join(root, "distill-out");
    writeJsonl(promptsFile, [
      {
        id: "ltd-1",
        verify_kind: "json_tool",
        prompt: "Return JSON with ok=true",
        dry_run_response: '{"ok":true,"source":"SYNTHETIC_DRY_WIN"}',
        dry_run_rejected: '{"ok":false,"source":"SYNTHETIC_DRY_REJECT"}',
      },
    ]);

    const verifierCmd = `${JSON.stringify(process.execPath)} -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); const obj = JSON.parse(d.text); console.log(JSON.stringify({pass: obj.ok === true, reason: obj.ok ? "pass_json" : "fail_json", reward: obj.ok ? 0.9 : 0.0}));'`;
    const cfg = loadConfig();
    const liveLedger = [];

    // a. Live run writes accepted_sft.jsonl, dpo_pairs.jsonl, leaderboard.json, and checkpoint.jsonl.
    const liveRes = await runDistill({
      promptsPath: promptsFile,
      verifier: verifierCmd,
      providers: ["openai", "anthropic"],
      outDir,
      dryRun: false,
      cfg,
      deps: {
        readLedger: () => liveLedger,
        appendLedger: (e) => liveLedger.push(e),
        readClosures: () => ({}),
        resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
        newId: () => "live-ltd-1",
        now: () => new Date("2026-11-28T23:00:00Z"),
        callProvider: async (provider) => {
          if (provider === "openai") {
            return {
              ok: true,
              text: '{"ok":true,"source":"LIVE_OPENAI_WIN"}',
              usage: { input: 2000, cachedInput: 0, output: 200 },
            };
          }
          return {
            ok: true,
            text: '{"ok":false,"source":"LIVE_ANTHROPIC_REJECT"}',
            usage: { input: 2000, cachedInput: 0, output: 200 },
          };
        },
      },
    });
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.checkpoint_path, join(outDir, "checkpoint.jsonl"));
    assert.equal(liveRes.sft_path, join(outDir, "accepted_sft.jsonl"));
    assert.equal(liveRes.dpo_path, join(outDir, "dpo_pairs.jsonl"));
    assert.equal(liveRes.leaderboard_path, join(outDir, "leaderboard.json"));
    assert.equal(liveRes.leaderboard.prompts_accepted, 1);
    assert.equal(liveRes.leaderboard.dpo_pairs, 1);

    const liveFiles = [
      "accepted_sft.jsonl",
      "dpo_pairs.jsonl",
      "leaderboard.json",
      "checkpoint.jsonl",
    ];
    const liveSnapshots = Object.fromEntries(
      liveFiles.map((name) => [name, readFileSync(join(outDir, name))]),
    );
    assert.ok(liveSnapshots["accepted_sft.jsonl"].length > 0);
    assert.ok(liveSnapshots["dpo_pairs.jsonl"].length > 0);
    assert.ok(liveSnapshots["leaderboard.json"].length > 0);
    assert.ok(liveSnapshots["checkpoint.jsonl"].length > 0);

    // b. Run --dry-run --out <dir> WITHOUT --verifier -> all 4 live files remain byte-identical.
    const dryNoVer = await runDistill({
      promptsPath: promptsFile,
      verifier: null,
      providers: ["openai", "anthropic"],
      outDir,
      dryRun: true,
      cfg,
      deps: {
        readLedger: () => liveLedger,
        readClosures: () => ({}),
        newId: () => "dry-ltd-nover",
        now: () => new Date("2026-11-28T23:05:00Z"),
      },
    });
    assert.equal(dryNoVer.ok, true);
    assert.equal(dryNoVer.dry_run, true);
    assert.equal(dryNoVer.verifier_executed, false);
    assert.equal(dryNoVer.checkpoint_path, join(outDir, "dry_run_checkpoint.jsonl"));
    assert.equal(dryNoVer.sft_path, join(outDir, "dry_run_accepted_sft.jsonl"));
    assert.equal(dryNoVer.dpo_path, join(outDir, "dry_run_dpo_pairs.jsonl"));
    assert.equal(dryNoVer.leaderboard_path, join(outDir, "dry_run_leaderboard.json"));
    assert.deepEqual(dryNoVer.leaderboard.paths, {
      checkpoint_path: join(outDir, "dry_run_checkpoint.jsonl"),
      sft_path: join(outDir, "dry_run_accepted_sft.jsonl"),
      dpo_path: join(outDir, "dry_run_dpo_pairs.jsonl"),
      leaderboard_path: join(outDir, "dry_run_leaderboard.json"),
    });
    assert.equal(existsSync(join(outDir, "dry_run_accepted_sft.jsonl")), true);
    assert.equal(existsSync(join(outDir, "dry_run_dpo_pairs.jsonl")), true);
    assert.equal(existsSync(join(outDir, "dry_run_leaderboard.json")), true);
    assert.equal(JSON.parse(readFileSync(join(outDir, "dry_run_leaderboard.json"), "utf8")).dry_run, true);
    for (const name of liveFiles) {
      assert.deepEqual(
        readFileSync(join(outDir, name)),
        liveSnapshots[name],
        `dry-run without --verifier must leave live ${name} byte-identical`,
      );
    }

    // c. Run --dry-run --verifier <cmd> --out <dir> WITH synthetic dry_run_response fixtures ->
    //    all 4 live files remain byte-identical while dry_run_* artifacts hold the preview outputs.
    const dryWithVer = await runDistill({
      promptsPath: promptsFile,
      verifier: verifierCmd,
      providers: ["openai", "anthropic"],
      outDir,
      dryRun: true,
      cfg,
      deps: {
        readLedger: () => liveLedger,
        readClosures: () => ({}),
        newId: () => "dry-ltd-ver",
        now: () => new Date("2026-11-28T23:10:00Z"),
      },
    });
    assert.equal(dryWithVer.ok, true);
    assert.equal(dryWithVer.dry_run, true);
    assert.equal(dryWithVer.verifier_executed, true);
    assert.equal(dryWithVer.leaderboard.prompts_accepted, 1);
    assert.equal(dryWithVer.leaderboard.dpo_pairs, 1);

    for (const name of liveFiles) {
      assert.deepEqual(
        readFileSync(join(outDir, name)),
        liveSnapshots[name],
        `dry-run with --verifier must leave live ${name} byte-identical`,
      );
    }

    const drySft = readJsonl(join(outDir, "dry_run_accepted_sft.jsonl"));
    assert.equal(drySft.length, 1);
    assert.equal(drySft[0].messages[2].content, '{"ok":true,"source":"SYNTHETIC_DRY_WIN"}');
    const dryDpo = readJsonl(join(outDir, "dry_run_dpo_pairs.jsonl"));
    assert.equal(dryDpo.length, 1);
    assert.equal(dryDpo[0].chosen, '{"ok":true,"source":"SYNTHETIC_DRY_WIN"}');
    assert.equal(dryDpo[0].rejected, '{"ok":false,"source":"SYNTHETIC_DRY_REJECT"}');
    const dryLb = JSON.parse(readFileSync(join(outDir, "dry_run_leaderboard.json"), "utf8"));
    assert.equal(dryLb.dry_run, true);
    assert.equal(dryLb.run_id, "dry-ltd-ver");
    assert.equal(dryLb.prompts_accepted, 1);
    assert.equal(dryLb.dpo_pairs, 1);
    const dryCkpt = readJsonl(join(outDir, "dry_run_checkpoint.jsonl"));
    assert.equal(dryCkpt.length, 1);
    assert.equal(dryCkpt[0].dry_run, true);
    assert.equal(dryCkpt[0].id, "ltd-1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildSubFallbackPrompts omits JSON-schema suffix when schema is absent and preserves it when present", () => {
  const free = buildSubFallbackPrompts({ system: "Write clean Python.", user: "Sort a list." });
  assert.equal(free.systemPrompt, "Write clean Python.");
  assert.equal(free.userPrompt, "Sort a list.");
  assert.equal(/JSON Schema/i.test(free.systemPrompt), false);

  const structured = buildSubFallbackPrompts({ system: "Audit.", user: "Diff.", schema: { type: "object" } });
  assert.match(structured.systemPrompt, /Return ONLY a single valid JSON object/);
  assert.match(structured.systemPrompt, /\{"type":"object"\}/);
});

test("runDistill routes closed Anthropic lane through sub-fallback at $0 API cost when subFallback is enabled and skips when disabled", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-subfb-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    writeJsonl(promptsFile, [{ id: "sf1", prompt: "Implement helper()" }]);
    const cfg = loadConfig();
    const closed = { anthropic: { reason: "quota", until: "2027-01-03T00:00:00Z" } };

    let disabledCalls = 0;
    const offRes = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["anthropic"],
      subFallback: false,
      outDir: join(root, "off"),
      cfg,
      deps: {
        readLedger: () => [],
        readClosures: () => closed,
        appendLedger: () => {},
        callSubFallback: async () => { disabledCalls += 1; return { ok: true, text: "nope" }; },
        runVerifier: async () => ({ pass: true, reason: "ok", reward: 1 }),
      },
    });
    assert.equal(offRes.ok, false);
    assert.equal(offRes.all_providers_unavailable, true);
    assert.equal(disabledCalls, 0);

    const ledger = [];
    const subCalls = [];
    const onRes = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["anthropic"],
      subFallback: true,
      outDir: join(root, "on"),
      cfg,
      deps: {
        readLedger: () => ledger,
        readClosures: () => closed,
        appendLedger: (e) => ledger.push(e),
        callSubFallback: async (provider, model, payload) => {
          subCalls.push({ provider, model, payload });
          return { ok: true, text: "def helper(): return 1", subAuth: "claude.ai:max", transport: "sub-fallback:claude" };
        },
        runVerifier: async () => ({ pass: true, reason: "ok", reward: 1 }),
      },
    });
    assert.equal(onRes.ok, true);
    assert.equal(subCalls.length, 1);
    assert.equal(subCalls[0].provider, "anthropic");
    assert.equal(subCalls[0].model, "claude-opus-5-6");
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].costUsd, 0);
    assert.equal(ledger[0].keySource, "sub-fallback");
    assert.equal(ledger[0].transport, "sub-fallback:claude");
    assert.equal(onRes.leaderboard.prompts_accepted, 1);
    assert.equal(onRes.leaderboard.total_cost_usd, 0);

    const unavailRes = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["anthropic"],
      subFallback: true,
      outDir: join(root, "unavail"),
      cfg,
      deps: {
        readLedger: () => [],
        readClosures: () => closed,
        appendLedger: () => {},
        callSubFallback: async () => ({ ok: false, unavailable: true, errorCode: "sub_auth_not_subscription", error: "not logged in" }),
        runVerifier: async () => ({ pass: true, reason: "ok", reward: 1 }),
      },
    });
    assert.equal(unavailRes.ok, false);
    assert.equal(unavailRes.all_providers_unavailable, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runDistill executes prompts concurrently up to --concurrency and rejects invalid values", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-distill-conc-"));
  try {
    const promptsFile = join(root, "prompts.jsonl");
    const items = Array.from({ length: 6 }, (_, i) => ({ id: `c${i + 1}`, prompt: `Task ${i + 1}` }));
    writeJsonl(promptsFile, items);
    const cfg = loadConfig();

    for (const bad of [0, -1, 1.5, 99]) {
      await assert.rejects(
        () => runDistill({ promptsPath: promptsFile, verifier: "mock", concurrency: bad, cfg }),
        /--concurrency/,
      );
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const outDir = join(root, "out");
    const res = await runDistill({
      promptsPath: promptsFile,
      verifier: "mock",
      providers: ["openai"],
      concurrency: 4,
      outDir,
      cfg,
      deps: {
        readLedger: () => [],
        readClosures: () => ({}),
        appendLedger: () => {},
        resolveKey: () => ({ value: "k-oai", source: "test" }),
        callProvider: async (_p, _pcfg, _k, payload) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 25));
          inFlight -= 1;
          return { ok: true, text: `done-${payload.user}`, usage: { input: 100, cachedInput: 0, output: 10 } };
        },
        runVerifier: async () => ({ pass: true, reason: "ok", reward: 1 }),
      },
    });
    assert.equal(res.ok, true);
    assert.ok(maxInFlight >= 2 && maxInFlight <= 4, `expected 2 <= maxInFlight <= 4, got ${maxInFlight}`);
    assert.equal(res.leaderboard.prompts_accepted, 6);
    const sft = readJsonl(join(outDir, "accepted_sft.jsonl"));
    assert.deepEqual(sft.map((r) => r.id), ["c1", "c2", "c3", "c4", "c5", "c6"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
