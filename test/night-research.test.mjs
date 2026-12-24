import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ROOT, loadConfig } from "../src/config.mjs";
import { calculateCredits } from "../src/credits.mjs";
import { monthlyReport } from "../src/report.mjs";
import { effectiveLedgerEntries, spendSince, monthStartIso } from "../src/ledger.mjs";
import { route } from "../src/router.mjs";
import { writeBrief } from "../src/brief.mjs";
import { ticketFrom, runDaemonCycle } from "../src/cli.mjs";
import { collectDailyWork, defaultArchiveSqlite, readArchiveConversations } from "../src/night-research/collect.mjs";
import { buildSynthesisPrompt, formatMorningAcceleratorBrief, recentTopicSlugs, sanitizePublicResearchPrompt, validateSynthesizedTopics } from "../src/night-research/synthesize.mjs";
import { approveNightPrompts, nightResearchDue, nightResearchSettings, readNights, reconcileTopic, runNightResearch, nightResearchTick, topicTicket, writeNights } from "../src/night-research/run.mjs";
import { nightResearchMain, nightResearchRefusal } from "../src/night-research/index.mjs";
import { extractInteractionOutput, parseInteractionUsage, startDeepResearch, pollDeepResearch, cancelDeepResearch, call as geminiCall } from "../src/providers/gemini.mjs";

function makeTempDir() {
  return realpathSync(mkdtempSync(join(tmpdir(), "oracle-night-research-")));
}

function loadEnabledConfig() {
  const cfg = loadConfig();
  return { ...cfg, nightResearch: { ...cfg.nightResearch, enabled: true, autoSubmit: true } };
}

test("night-research cannot be invoked through generic oracle ask", () => {
  assert.match(nightResearchRefusal({ lane: "night-research" }) ?? "", /scheduled-only/);
  assert.throws(() => ticketFrom("night-research", {}), /scheduled-only/);
});

test("collectDailyWork scrubs secrets from threads, briefs, and commits", () => {
  const now = new Date("2026-11-22T23:30:00Z");
  const digest = collectDailyWork({
    now,
    date: "2026-11-22",
    briefs: [
      {
        id: "b1",
        lane: "diff-audit",
        repo: "/tmp/repo-a",
        createdAt: "2026-11-22T15:00:00Z",
        verdict: "Leak check with sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890",
        body: "FINDINGS:\n- [high] src/a.mjs:1 — Authorization: Bearer ghp_1234567890abcdefghijklmnopqrstuvwxyz\n\nSKIPPED: nothing",
      },
      {
        id: "b-self",
        lane: "night-research",
        repo: "/tmp/repo-a",
        createdAt: "2026-11-22T07:00:00Z",
        verdict: "Prior night brief should be ignored",
        body: "",
      },
    ],
    entries: [],
    taggedThreads: [
      {
        threadId: "t1",
        source: "firebed",
        ghRepo: "example-maintainer/freetpu",
        taggedAt: "2026-11-22T18:00:00Z",
        outcome: "friction",
        worthMining: true,
        title: "v6e-8 SPMD sharding decode gap",
        summary: "Stuck on StableHLO All-Reduce lowering with AIzaSyDUMMYKEY1234567890123456789012345",
      },
    ],
    recentCommits: [
      { repo: "example-maintainer/freetpu", path: "/tmp/freetpu", commits: ["abc1234 feat: wire PJRT compile"] },
    ],
    archiveDbPath: false,
  });

  assert.equal(digest.signalCount, 3);
  assert.equal(digest.briefs.length, 1);
  assert.equal(digest.threads.length, 1);
  assert.ok(!digest.markdown.includes("sk-proj-"));
  assert.ok(!digest.markdown.includes("ghp_1234567890"));
  assert.ok(!digest.markdown.includes("AIzaSyDUMMYKEY"));
  assert.match(digest.markdown, /v6e-8 SPMD sharding decode gap/);
});

test("validateSynthesizedTopics enforces maxTopics, dedupe against recent nights, and prompt length", () => {
  const recent = recentTopicSlugs(
    {
      "2026-11-20": {
        startedAt: "2026-11-20T23:00:00Z",
        topics: [{ slug: "tpu-spmd-sharding", title: "TPU SPMD" }],
      },
    },
    { dedupeDays: 7, now: new Date("2026-11-22T23:00:00Z") },
  );
  assert.equal(recent.length, 1);

  const validated = validateSynthesizedTopics(
    {
      summary: "Worked on FreeTPU and api-oracle",
      skipReason: "",
      topics: [
        {
          slug: "tpu-spmd-sharding",
          repo: "example-maintainer/freetpu",
          title: "Duplicate topic",
          priority: "P1",
          whyTomorrow: "dup",
          researchPrompt: "Long enough research prompt that should still be skipped because slug is recent.",
          starterPromptHint: "Skip me",
        },
        {
          slug: "eagle-draft-head-tpu",
          repo: "example-maintainer/freetpu-cloud",
          title: "EAGLE-3 draft heads on Cloud TPU v6e",
          priority: "P1",
          whyTomorrow: "Cuts decode latency on static-shape MXU slices.",
          researchPrompt: "Compare EAGLE-2, EAGLE-3, and Medusa tree-attention verification on Google Cloud TPU v6e static-shape XLA graphs with primary papers and benchmarks.",
          starterPromptHint: "Apply the recommended shape-bucket config to tuning/.",
        },
        {
          slug: "short-prompt",
          repo: "global",
          title: "Too short",
          priority: "P2",
          whyTomorrow: "none",
          researchPrompt: "too short",
          starterPromptHint: "none",
        },
        {
          slug: "second-valid-topic",
          repo: "example-org/api-oracle",
          title: "Gemini Interactions billing accuracy",
          priority: "P2",
          whyTomorrow: "Tightens local cap accounting.",
          researchPrompt: "Verify Google Gemini Interactions API usage metadata token accounting for deep-research-preview-04-2026 including tool-use and thought tokens.",
          starterPromptHint: "Update config/providers.json prices.",
        },
        {
          slug: "third-over-cap",
          repo: "global",
          title: "Over maxTopics cap",
          priority: "P2",
          whyTomorrow: "exceeds maxTopics=2",
          researchPrompt: "This third valid prompt must be truncated because maxTopics is 2 for the night.",
          starterPromptHint: "Should not appear.",
        },
      ],
    },
    { maxTopics: 2, recentSlugs: new Set(recent.map((r) => r.slug)) },
  );

  assert.equal(validated.topics.length, 2);
  assert.deepEqual(validated.topics.map((t) => t.slug), ["eagle-draft-head-tpu", "second-valid-topic"]);
  const req = buildSynthesisPrompt({ digest: { markdown: "# Daily Digest" }, recentTopics: recent, maxTopics: 2 });
  assert.match(req.user, /Already Researched Recently/);
  assert.match(req.user, /tpu-spmd-sharding/);
});

test("Gemini Interactions helpers parse usage, citations, and start/poll/cancel cleanly", async () => {
  const usage = parseInteractionUsage({
    total_input_tokens: 1000,
    total_tool_use_tokens: 500,
    total_cached_tokens: 200,
    total_output_tokens: 300,
    total_thought_tokens: 100,
  });
  assert.deepEqual(usage, { input: 1300, cachedInput: 200, output: 400 });

  const extracted = extractInteractionOutput({
    steps: [
      { type: "google_search_result", result: [{ url: "https://example.com/spec." }] },
      { type: "model_output", content: [{ text: "Finding from https://cloud.google.com/tpu/docs)" }] },
    ],
  });
  assert.match(extracted.text, /Finding from/);
  assert.deepEqual(extracted.citedUrls, ["https://cloud.google.com/tpu/docs"]);
  assert.deepEqual(extracted.discoveredUrls, ["https://example.com/spec"]);
  assert.deepEqual(extracted.urls, ["https://cloud.google.com/tpu/docs", "https://example.com/spec"]);

  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers });
    if (opts.method === "POST" && url.endsWith("/interactions")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: "v1_abc", status: "queued" }) };
    }
    if (opts.method === "GET" && url.endsWith("/interactions/v1_abc")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          id: "v1_abc",
          status: "completed",
          output_text: "Deep report body https://example.org/paper",
          usage: { total_input_tokens: 500, total_output_tokens: 200 },
        }),
      };
    }
    if (opts.method === "POST" && url.endsWith("/interactions/v1_abc/cancel")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: "v1_abc", status: "cancelled" }) };
    }
    if (url.includes(":generateContent")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ ok: true }) }] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
        }),
      };
    }
    throw new Error(`unexpected fetch ${opts.method} ${url}`);
  };

  const s = await startDeepResearch({ apiKey: "test-key", prompt: "test", fetchImpl: fakeFetch });
  assert.equal(s.ok, true);
  assert.equal(s.id, "v1_abc");
  assert.equal(calls[0].headers["Api-Revision"], "2026-05-20");

  const p = await pollDeepResearch({ apiKey: "test-key", id: "v1_abc", fetchImpl: fakeFetch });
  assert.equal(p.ok, true);
  assert.equal(p.state, "completed");
  assert.deepEqual(p.urls, ["https://example.org/paper"]);

  const c = await cancelDeepResearch({ apiKey: "test-key", id: "v1_abc", fetchImpl: fakeFetch });
  assert.equal(c.ok, true);
  assert.equal(c.state, "cancelled");

  const g = await geminiCall({
    model: "gemini-4-argon",
    system: "sys",
    user: "usr",
    apiKey: "test-key",
    schema: { type: "object", properties: { ok: { type: "boolean" } } },
    fetchImpl: fakeFetch,
  });
  assert.equal(g.ok, true);
  assert.deepEqual(g.json, { ok: true });
});

test("runNightResearch passes Gemini thinkingLevel high and falls back from gemini-4-neon to gemini-4-hydrogen on non-quota error", async () => {
  const dir = makeTempDir();
  try {
    const nightsFile = join(dir, "nights.json");
    const lockFile = join(dir, "lock");
    const cfg = loadEnabledConfig();
    const calls = [];
    const ledger = [];
    const res = await runNightResearch({
      date: "2026-11-22",
      noWait: true,
      approve: false,
      deps: {
        cfg,
        now: () => new Date("2026-11-22T23:10:00Z"),
        nightsFile,
        lockFile,
        readLedger: () => [],
        readClosures: () => ({}),
        appendLedger: (e) => ledger.push(e),
        closeProvider: () => {},
        collectDailyWork: () => ({
          date: "2026-11-22",
          window: { start: "2026-11-22T00:00:00Z", end: "2026-11-22T23:10:00Z", since: "local midnight" },
          signalCount: 1,
          repos: ["example-maintainer/freetpu"],
          markdown: "# Digest",
        }),
        geminiOp: async (op, payload) => {
          if (op === "generate") {
            calls.push({ model: payload.model, thinkingLevel: payload.thinkingLevel });
            if (payload.model === "gemini-4-neon") {
              return { ok: false, status: 503, error: "upstream overloaded", usage: { input: 1000, output: 0 } };
            }
            return {
              ok: true,
              usage: { input: 1000, output: 200 },
              json: { summary: "ok", skipReason: "nothing today", topics: [] },
            };
          }
          throw new Error(`unexpected op ${op}`);
        },
      },
    });
    assert.equal(res.status, "empty");
    assert.deepEqual(calls, [
      { model: "gemini-4-neon", thinkingLevel: "high" },
      { model: "gemini-4-hydrogen", thinkingLevel: "high" },
    ]);
    assert.equal(ledger[0].model, "gemini-4-hydrogen");
    assert.ok(ledger[0].costUsd > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runNightResearch dry-run is read-only and quiet days spend $0", async () => {
  const dir = makeTempDir();
  try {
    const nightsFile = join(dir, "nights.json");
    const lockFile = join(dir, "lock");
    const cfg = loadConfig();
    let providerCalls = 0;

    const dryDefault = await runNightResearch({
      date: "2026-11-22",
      dryRun: true,
      deps: {
        cfg,
        nightsFile,
        lockFile,
        readLedger: () => [],
        readClosures: () => ({}),
        collectDailyWork: () => ({
          date: "2026-11-22",
          window: { start: "2026-11-22T00:00:00Z", end: "2026-11-22T23:59:59Z", since: "calendar day" },
          signalCount: 2,
          repos: ["example-maintainer/freetpu"],
          markdown: "# Daily Activity Digest",
        }),
        geminiOp: async () => { providerCalls++; throw new Error("must not call provider in dry-run"); },
      },
    });
    assert.equal(dryDefault.dryRun, true);
    assert.equal(dryDefault.enabled, true);
    assert.equal(dryDefault.wouldRun, true); // manual --dry-run reflects manual admission even when scheduled automation is off
    assert.equal(existsSync(nightsFile), false);

    const dryScheduledOff = await runNightResearch({
      date: "2026-11-22",
      scheduled: true,
      dryRun: true,
      deps: {
        cfg: { ...cfg, nightResearch: { ...cfg.nightResearch, enabled: false } },
        nightsFile,
        lockFile,
        readLedger: () => [],
        readClosures: () => ({}),
        collectDailyWork: () => ({
          date: "2026-11-22",
          window: { start: "2026-11-22T00:00:00Z", end: "2026-11-22T23:59:59Z", since: "calendar day" },
          signalCount: 2,
          repos: ["example-maintainer/freetpu"],
          markdown: "# Daily Activity Digest",
        }),
        geminiOp: async () => { providerCalls++; throw new Error("must not call provider in dry-run"); },
      },
    });
    assert.equal(dryScheduledOff.wouldRun, false);

    const dry = await runNightResearch({
      date: "2026-11-22",
      dryRun: true,
      deps: {
        cfg: loadEnabledConfig(),
        nightsFile,
        lockFile,
        readLedger: () => [],
        readClosures: () => ({}),
        collectDailyWork: () => ({
          date: "2026-11-22",
          window: { start: "2026-11-22T00:00:00Z", end: "2026-11-22T23:59:59Z", since: "calendar day" },
          signalCount: 2,
          repos: ["example-maintainer/freetpu"],
          markdown: "# Daily Activity Digest",
        }),
        geminiOp: async () => { providerCalls++; throw new Error("must not call provider in dry-run"); },
      },
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.wouldRun, true);
    assert.equal(existsSync(nightsFile), false);
    assert.equal(providerCalls, 0);

    const empty = await runNightResearch({
      date: "2026-11-22",
      deps: {
        cfg,
        nightsFile,
        lockFile,
        readLedger: () => [],
        readClosures: () => ({}),
        collectDailyWork: () => ({
          date: "2026-11-22",
          window: { start: "2026-11-22T00:00:00Z", end: "2026-11-22T23:59:59Z", since: "calendar day" },
          signalCount: 0,
          repos: [],
          markdown: "",
        }),
        geminiOp: async () => { providerCalls++; throw new Error("must not call provider on empty day"); },
      },
    });
    assert.equal(empty.status, "empty");
    assert.equal(providerCalls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runNightResearch advances non-blockingly across daemon ticks, persists interaction IDs, and writes Morning Accelerator Brief", async () => {
  const dir = makeTempDir();
  try {
    const nightsFile = join(dir, "nights.json");
    const lockFile = join(dir, "lock");
    const runsDir = join(dir, "runs");
    const cfg = loadEnabledConfig();
    const ledger = [];
    const ops = [];
    let pollCount = 0;

    const fakeDeps = {
      cfg,
      now: () => new Date("2026-11-22T23:15:00"),
      nightsFile,
      lockFile,
      readLedger: () => ledger,
      readClosures: () => ({}),
      appendLedger: (entry) => ledger.push({ at: "2026-11-22T23:15:00Z", ...entry }),
      closeProvider: () => {},
      writeBrief: (args) => writeBrief({ ...args, runsDir }),
      collectDailyWork: () => ({
        date: "2026-11-22",
        window: { start: "2026-11-22T00:00:00Z", end: "2026-11-22T23:15:00Z", since: "local midnight" },
        signalCount: 4,
        repos: ["example-maintainer/freetpu"],
        markdown: "# Daily Activity Digest\n- Blocked on v6e-8 multi-chip decode speed",
      }),
      geminiOp: async (op, payload) => {
        ops.push({ op, payload });
        if (op === "generate") {
          return {
            ok: true,
            usage: { input: 2000, cachedInput: 0, output: 400 },
            json: {
              summary: "FreeTPU M4 multi-chip bring-up",
              skipReason: "",
              topics: [
                {
                  slug: "tpu-v6e-spmd-decode",
                  repo: "example-maintainer/freetpu",
                  title: "Multi-chip v6e-8 SPMD decode lowering via raw PJRT C API",
                  priority: "P1",
                  whyTomorrow: "Directly accelerates #16 Track 1 M4.",
                  researchPrompt: "Investigate pure C++ StableHLO Shardy/GSPMD sharding annotations and ICI All-Reduce lowering over PJRT_Api without Python/JAX on Cloud TPU v6e-8.",
                  starterPromptHint: "Implement SPMD sharding attributes in llama-cpp-cloudtpu based on the dossier.",
                },
              ],
            },
          };
        }
        if (op === "dr_start") {
          return { ok: true, status: 200, id: "v1_night_001", state: "queued", usage: { input: 100, cachedInput: 0, output: 0 } };
        }
        if (op === "dr_status") {
          pollCount++;
          if (pollCount === 1) {
            return { ok: true, status: 200, id: "v1_night_001", state: "in_progress", text: "", urls: [], usage: { input: 5000, cachedInput: 0, output: 1000 } };
          }
          return {
            ok: true,
            status: 200,
            id: "v1_night_001",
            state: "completed",
            text: "Detailed Shardy SPMD lowering guide for PJRT_Api.",
            urls: ["https://openxla.org/shardy", "https://openxla.org/xla/pjrt"],
            usage: { input: 12000, cachedInput: 2000, output: 3500 },
          };
        }
        throw new Error(`unexpected op ${op}`);
      },
    };

    // Tick 1: synthesizes & starts background interaction without blocking.
    const t1 = await nightResearchTick({ deps: fakeDeps });
    assert.equal(t1.status, "running");
    assert.deepEqual(ops.map((o) => o.op), ["generate", "dr_start"]);
    const saved1 = readNights(nightsFile)["2026-11-22"];
    assert.equal(saved1.topics[0].interactionId, "v1_night_001");
    assert.equal(saved1.topics[0].status, "running");

    // Tick 2 (still within maxWaitMinutes, crossing midnight!): resumes existing running night without re-synthesizing or double-starting.
    const t2 = await nightResearchTick({
      deps: { ...fakeDeps, now: () => new Date("2026-11-22T23:45:00") },
    });
    assert.equal(t2.status, "running");
    assert.equal(ops.filter((o) => o.op === "generate").length, 1);
    assert.equal(ops.filter((o) => o.op === "dr_start").length, 1);
    assert.equal(ops.filter((o) => o.op === "dr_status").length, 1);

    // Tick 3 (after midnight, within 45m window): completes and writes Morning Accelerator Brief.
    const t3 = await nightResearchTick({
      deps: { ...fakeDeps, now: () => new Date("2026-11-22T23:55:00") },
    });
    assert.equal(t3.status, "completed");
    const saved3 = readNights(nightsFile)["2026-11-22"];
    assert.equal(saved3.topics[0].status, "completed");
    assert.ok(saved3.topics[0].briefDir);
    const briefMd = readFileSync(join(saved3.topics[0].briefDir, "brief.md"), "utf8");
    assert.match(briefMd, /Morning Starter Prompt/);
    assert.match(briefMd, /https:\/\/openxla\.org\/shardy/);
    assert.equal(ledger.length, 3); // 1 synthesis + 1 reservation + 1 reconciled completion
    assert.equal(effectiveLedgerEntries(ledger).length, 2); // reservation superseded on completion

    // Tick 4: already completed for 2026-11-22, and 00:15 is before hour 23 for 2026-11-23.
    const t4 = await nightResearchTick({
      deps: { ...fakeDeps, now: () => new Date("2026-11-23T00:15:00") },
    });
    assert.equal(t4.did, false);
    assert.equal(t4.status, "waiting-hour");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runNightResearch cancels timed-out interactions cleanly via dr_cancel", async () => {
  const dir = makeTempDir();
  try {
    const nightsFile = join(dir, "nights.json");
    const lockFile = join(dir, "lock");
    const cfg = loadEnabledConfig();
    const ledger = [];
    const ops = [];

    const mkDeps = (iso) => ({
      cfg,
      now: () => new Date(iso),
      nightsFile,
      lockFile,
      readLedger: () => ledger,
      readClosures: () => ({}),
      appendLedger: (entry) => ledger.push({ at: iso, ...entry }),
      closeProvider: () => {},
      collectDailyWork: () => ({
        date: "2026-11-22",
        window: { start: "2026-11-22T00:00:00Z", end: iso, since: "local midnight" },
        signalCount: 2,
        repos: ["example-org/api-oracle"],
        markdown: "# Daily Digest",
      }),
      geminiOp: async (op) => {
        ops.push(op);
        if (op === "generate") {
          return {
            ok: true,
            usage: { input: 500, cachedInput: 0, output: 100 },
            json: {
              summary: "Timeout test",
              skipReason: "",
              topics: [{
                slug: "slow-topic",
                repo: "example-org/api-oracle",
                title: "Slow research topic",
                priority: "P2",
                whyTomorrow: "Test timeout cancellation.",
                researchPrompt: "Long research prompt that exercises timeout cancellation when elapsed exceeds maxWaitMinutes.",
                starterPromptHint: "Start here.",
              }],
            },
          };
        }
        if (op === "dr_start") return { ok: true, status: 200, id: "v1_slow", state: "queued", usage: { input: 100, cachedInput: 0, output: 0 } };
        if (op === "dr_cancel") return { ok: true, status: 200, id: "v1_slow", state: "cancelled", usage: { input: 400, cachedInput: 0, output: 50 } };
        throw new Error(`unexpected op ${op}`);
      },
    });

    await nightResearchTick({ deps: mkDeps("2026-11-22T23:05:00") });
    const res = await nightResearchTick({ deps: mkDeps("2026-11-23T00:05:00") });
    assert.equal(res.status, "failed");
    assert.deepEqual(ops, ["generate", "dr_start", "dr_cancel"]);
    assert.equal(readNights(nightsFile)["2026-11-22"].topics[0].status, "timed_out");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runNightResearch respects Gemini $500 monthly cap and skips at $0 when exhausted", async () => {
  const dir = makeTempDir();
  try {
    const nightsFile = join(dir, "nights.json");
    const lockFile = join(dir, "lock");
    const cfg = loadConfig();
    let called = false;

    const res = await runNightResearch({
      date: "2026-11-22",
      deps: {
        cfg,
        now: () => new Date("2026-11-22T23:30:00Z"),
        nightsFile,
        lockFile,
        readLedger: () => [{ at: "2026-11-10T00:00:00Z", provider: "gemini", costUsd: 499 }],
        readClosures: () => ({}),
        geminiOp: async () => { called = true; throw new Error("must not exceed cap"); },
      },
    });
    assert.equal(res.status, "skipped");
    assert.equal(called, false);
    assert.match(res.why, /cap/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runDaemonCycle spawns detached night-research unless ORACLE_NO_NIGHT_RESEARCH=1", async () => {
  const cfg = loadConfig();
  let calls = 0;
  const state = { cfg, lastWatch: Date.now() };
  const baseDeps = {
    loadConfig: () => cfg,
    recalculateCredits: () => {},
    watchOnce: () => [],
    drain: async () => [],
    lessonsTick: async () => ({ did: false, status: "waiting" }),
    spawnScheduledNightResearchPass: () => { calls++; return { spawned: false, status: "waiting-hour" }; },
    log: () => {},
    errLog: () => {},
  };

  await runDaemonCycle(state, { ...baseDeps, env: {} });
  assert.equal(calls, 1);

  await runDaemonCycle(state, { ...baseDeps, env: { ORACLE_NO_NIGHT_RESEARCH: "1" } });
  assert.equal(calls, 1);

  const sample = formatMorningAcceleratorBrief({
    date: "2026-11-22",
    topic: { title: "Test", repo: "global", priority: "P1", whyTomorrow: "Faster", researchPrompt: "Prompt", starterPromptHint: "Start" },
    reportText: "Body",
    urls: [],
    agent: "deep-research-preview-04-2026",
    interactionId: "v1_x",
  });
  assert.match(sample, /VERDICT: Overnight research ready for Test/);
});

test("loadConfig exposes nightResearch and defaults enabled=true, autoSubmit=true for unattended nightly Deep Research", async () => {
  const cfg = loadConfig();
  assert.ok(cfg.nightResearch && typeof cfg.nightResearch === "object");
  assert.equal(cfg.nightResearch.enabled, true);
  assert.equal(cfg.nightResearch.autoSubmit, true);
  assert.equal(cfg.nightResearch.hour, 23);
  assert.equal(cfg.nightResearch.maxTopics, 2);
  const custom = nightResearchSettings({
    ...cfg,
    nightResearch: { enabled: false, hour: 21, model: "gemini-4-hydrogen", maxTopics: 3, maxWaitMinutes: 20 },
  });
  assert.equal(custom.enabled, false);
  assert.equal(custom.hour, 21);
  assert.equal(custom.model, "gemini-4-hydrogen");
  assert.equal(custom.maxTopics, 3);
  assert.equal(custom.maxWaitMinutes, 20);

  const disabledCfg = { ...cfg, nightResearch: { ...cfg.nightResearch, enabled: false } };
  let called = false;
  const res = await nightResearchTick({
    deps: {
      cfg: disabledCfg,
      now: () => new Date("2026-11-22T23:30:00"),
      geminiOp: async () => { called = true; throw new Error("must not call provider when disabled"); },
    },
  });
  assert.equal(res.status, "disabled");
  assert.equal(called, false);
});

test("collectDailyWork consumes persisted Flint tagThreads summaryText and nested tags", () => {
  const now = new Date("2026-11-22T23:30:00Z");
  const persistedFlintRecord = {
    id: "firebed:sess-42",
    source: "firebed",
    ghRepo: "example-maintainer/freetpu",
    branch: "feat/ggml-cloudtpu-m4",
    completedAt: "2026-11-22T17:00:00Z",
    taggedAt: "2026-11-22T17:05:00Z",
    tags: {
      outcome: "friction_resolved",
      worthMining: true,
      frictionKind: "architecture",
      remediationLayer: "1-architecture",
    },
    verifierFailures: [{ command: "ctest", excerpt: "v6e-8 AllReduce timeout on chip 4" }],
    dpoPairs: [{ steerMessage: "Switch to Shardy explicit mesh annotations" }],
    summaryText: "Multi-chip v6e-8 decode stalled in PJRT collective lowering until mesh sharding was explicit.",
  };

  const digest = collectDailyWork({
    now,
    date: "2026-11-22",
    briefs: [],
    entries: [],
    taggedThreads: [persistedFlintRecord],
    recentCommits: [],
    archiveDbPath: false,
  });

  assert.equal(digest.signalCount, 1);
  assert.equal(digest.threads[0].outcome, "friction_resolved");
  assert.equal(digest.threads[0].worthMining, true);
  assert.match(digest.threads[0].summary, /PJRT collective lowering/);
  assert.match(digest.markdown, /\[firebed\/friction_resolved\]/);
  assert.match(digest.markdown, /Multi-chip v6e-8 decode stalled/);
  assert.match(digest.markdown, /friction=architecture/);
  assert.doesNotMatch(digest.markdown, /\(no summary\)/);
});

test("in-flight reservation blocks second topic and other Gemini lanes beyond $500 cap, then reconciles cleanly", async () => {
  const dir = makeTempDir();
  try {
    const nightsFile = join(dir, "nights.json");
    const lockFile = join(dir, "lock");
    const runsDir = join(dir, "runs");
    const cfg = loadEnabledConfig();
    const now = new Date("2026-11-22T23:10:00Z");
    // $77 spent must refuse standard ($4 reserve > $80 monthlyCeilingUsd) and $73 must refuse max ($8 > $80 ceiling)!
    const nearCapLedger = [{ at: "2026-11-10T00:00:00Z", lane: "ux-explore", provider: "gemini", model: "gemini-4-argon", costUsd: 77 }];
    const blockedStd = await runNightResearch({
      date: "2026-11-22",
      deps: { cfg, now: () => now, nightsFile: join(dir, "n-std.json"), lockFile: join(dir, "l-std"), readLedger: () => nearCapLedger, readClosures: () => ({}) },
    });
    assert.equal(blockedStd.status, "skipped");
    const blockedMax = await runNightResearch({
      date: "2026-11-22",
      useMaxAgent: true,
      deps: { cfg, now: () => now, nightsFile: join(dir, "n-max.json"), lockFile: join(dir, "l-max"), readLedger: () => [{ at: "2026-11-10T00:00:00Z", provider: "gemini", costUsd: 73 }], readClosures: () => ({}) },
    });
    assert.equal(blockedMax.status, "skipped");

    // With $75 spent: Topic 1 reserves $4 ($79 total <= $80 ceiling) -> Topic 2 ($79 + $4 > $80 ceiling) is skipped!
    const ledger = [{ at: "2026-11-10T00:00:00Z", lane: "ux-explore", provider: "gemini", model: "gemini-4-argon", costUsd: 75 }];
    const started = [];

    const mkDeps = (ts) => ({
      cfg,
      now: () => new Date(ts),
      nightsFile,
      lockFile,
      readLedger: () => ledger,
      readClosures: () => ({}),
      appendLedger: (e) => ledger.push({ at: new Date(ts).toISOString(), ...e }),
      closeProvider: () => {},
      writeBrief: (args) => writeBrief({ ...args, runsDir }),
      collectDailyWork: () => ({
        date: "2026-11-22",
        window: { start: "2026-11-22T00:00:00Z", end: ts, since: "local midnight" },
        signalCount: 3,
        repos: ["example-maintainer/freetpu"],
        markdown: "# Daily Digest",
      }),
      geminiOp: async (op, payload) => {
        if (op === "generate") {
          return {
            ok: true,
            usage: { input: 1000, cachedInput: 0, output: 200 },
            json: {
              summary: "Two topics near cap",
              skipReason: "",
              topics: [
                {
                  slug: "topic-one",
                  repo: "example-maintainer/freetpu",
                  title: "Topic One",
                  priority: "P1",
                  whyTomorrow: "First priority",
                  researchPrompt: "Long detailed research prompt number one for FreeTPU multi-chip sharding.",
                  starterPromptHint: "Start topic one.",
                },
                {
                  slug: "topic-two",
                  repo: "example-maintainer/freetpu",
                  title: "Topic Two",
                  priority: "P2",
                  whyTomorrow: "Second priority",
                  researchPrompt: "Long detailed research prompt number two for FreeTPU EAGLE speculative decoding.",
                  starterPromptHint: "Start topic two.",
                },
              ],
            },
          };
        }
        if (op === "dr_start") {
          started.push(payload.prompt);
          return { ok: true, status: 200, id: `v1_cap_${started.length}`, state: "queued", usage: { input: 0, cachedInput: 0, output: 0 } };
        }
        if (op === "dr_status") {
          return {
            ok: true,
            status: 200,
            id: "v1_cap_1",
            state: "completed",
            text: "Completed topic one dossier.",
            urls: ["https://example.com/1"],
            usage: { input: 200_000, cachedInput: 0, output: 100_000, searches: 10 }, // $0.40 + $1.20 + $0.35 = $1.95
          };
        }
        throw new Error(`unexpected op ${op}`);
      },
    });

    // Tick 1: Topic 1 reserves $4 ($75 + $0.003 + $4 = ~$79.003), so Topic 2 sees $79 + $4 > $80 ceiling and is skipped!
    const t1 = await nightResearchTick({ deps: mkDeps("2026-11-22T23:10:00") });
    assert.equal(t1.status, "running");
    assert.equal(started.length, 1);
    const saved1 = readNights(nightsFile)["2026-11-22"];
    assert.equal(saved1.topics[0].status, "running");
    assert.equal(saved1.topics[1].status, "skipped");
    assert.match(saved1.topics[1].error, /ceiling|cap/i);

    // Skipped pre-submission topic must NOT enter 7-day dedupe so it can be retried once budget clears.
    const recentAfterSkip = recentTopicSlugs(readNights(nightsFile), { dedupeDays: 7, now });
    assert.deepEqual(recentAfterSkip.map((r) => r.slug), ["topic-one"]);

    // While Topic 1 is in-flight, ux-explore sees $79.003 + $419.50 = $498.503 + $5 >= $500 and is blocked.
    const uxDecision = route("ux-explore", {
      lanes: cfg.lanes,
      grants: cfg.grants,
      entries: [...ledger, { at: "2026-11-22T23:11:00Z", provider: "gemini", costUsd: 419.5 }],
      closures: {},
      providers: cfg.providers,
      policy: cfg.policy,
      now,
    });
    assert.equal(uxDecision.provider, null);

    // Tick 2: Topic 1 completes for $1.60 tokens + $0.14 for 10 searches ($0.014/search conservative) and reconciles cleanly!
    const t2 = await nightResearchTick({ deps: mkDeps("2026-11-22T23:20:00") });
    assert.equal(t2.status, "completed");
    const totalSpend = spendSince(ledger, "gemini", monthStartIso(now));
    assert.ok(totalSpend > 76.73 && totalSpend < 76.76, `expected ~$76.743 reconciled spend, got ${totalSpend}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("forced rerun refuses while interactions remain active, preserving interaction IDs", async () => {
  const dir = makeTempDir();
  try {
    const nightsFile = join(dir, "nights.json");
    const lockFile = join(dir, "lock");
    const cfg = loadConfig();
    const ledger = [];
    const deps = {
      cfg,
      now: () => new Date("2026-11-22T23:10:00Z"),
      nightsFile,
      lockFile,
      readLedger: () => ledger,
      readClosures: () => ({}),
      appendLedger: (e) => ledger.push({ at: "2026-11-22T23:10:00Z", ...e }),
      closeProvider: () => {},
      collectDailyWork: () => ({
        date: "2026-11-22",
        window: { start: "2026-11-22T00:00:00Z", end: "2026-11-22T23:10:00Z", since: "calendar day" },
        signalCount: 2,
        repos: ["example-org/api-oracle"],
        markdown: "# Digest",
      }),
      geminiOp: async (op) => {
        if (op === "generate") {
          return {
            ok: true,
            usage: { input: 200, cachedInput: 0, output: 100 },
            json: {
              summary: "Active job",
              skipReason: "",
              topics: [{
                slug: "active-topic",
                repo: "example-org/api-oracle",
                title: "Active Topic",
                priority: "P1",
                whyTomorrow: "Important",
                researchPrompt: "Detailed prompt that creates an active interaction we must never drop.",
                starterPromptHint: "Go",
              }],
            },
          };
        }
        if (op === "dr_start") return { ok: true, status: 200, id: "v1_keep_me", state: "queued", usage: { input: 0, cachedInput: 0, output: 0 } };
        throw new Error(`should not be called during active --force: ${op}`);
      },
    };

    await runNightResearch({ date: "2026-11-22", approve: true, noWait: true, deps });
    const forced = await runNightResearch({ date: "2026-11-22", approve: true, force: true, noWait: true, deps });
    assert.equal(forced.ok, false);
    assert.equal(forced.status, "active-conflict");
    assert.equal(readNights(nightsFile)["2026-11-22"].topics[0].interactionId, "v1_keep_me");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed timeout cancellation keeps cancelling state and interaction ID until confirmed, and HTTP 429 rate limits retry", async () => {
  const dir = makeTempDir();
  try {
    const nightsFile = join(dir, "nights.json");
    const lockFile = join(dir, "lock");
    const cfg = loadEnabledConfig();
    const ledger = [];
    let pollAttempt = 0;
    let cancelAttempt = 0;

    const mkDeps = (iso) => ({
      cfg,
      now: () => new Date(iso),
      nightsFile,
      lockFile,
      readLedger: () => ledger,
      readClosures: () => ({}),
      appendLedger: (e) => ledger.push({ at: new Date(iso).toISOString(), ...e }),
      closeProvider: () => {},
      collectDailyWork: () => ({
        date: "2026-11-22",
        window: { start: "2026-11-22T00:00:00Z", end: iso, since: "calendar day" },
        signalCount: 1,
        repos: ["example-org/api-oracle"],
        markdown: "# Digest",
      }),
      geminiOp: async (op) => {
        if (op === "generate") {
          return {
            ok: true,
            usage: { input: 200, cachedInput: 0, output: 100 },
            json: {
              summary: "Retry test",
              skipReason: "",
              topics: [{
                slug: "flaky-topic",
                repo: "example-org/api-oracle",
                title: "Flaky Topic",
                priority: "P2",
                whyTomorrow: "Test retries",
                researchPrompt: "Detailed prompt testing non-quota 429 retries and failed cancellation recovery.",
                starterPromptHint: "Go",
              }],
            },
          };
        }
        if (op === "dr_start") return { ok: true, status: 200, id: "v1_flaky", state: "queued", usage: { input: 0, cachedInput: 0, output: 0 } };
        if (op === "dr_status") {
          pollAttempt++;
          if (pollAttempt === 1) return { ok: false, status: 429, error: "rate limit exceeded; retry later" };
          return { ok: true, status: 200, id: "v1_flaky", state: "in_progress", text: "", urls: [], usage: { input: 1000, cachedInput: 0, output: 200 } };
        }
        if (op === "dr_cancel") {
          cancelAttempt++;
          if (cancelAttempt === 1) return { ok: false, status: 503, error: "service unavailable" };
          return { ok: true, status: 200, id: "v1_flaky", state: "cancelled", usage: { input: 2000, cachedInput: 0, output: 400 } };
        }
        throw new Error(`unexpected op ${op}`);
      },
    });

    // Tick 1: start interaction.
    await nightResearchTick({ deps: mkDeps("2026-11-22T23:05:00") });
    // Tick 2: non-quota HTTP 429 poll -> stays running (NOT failed/abandoned!).
    const r429 = await nightResearchTick({ deps: mkDeps("2026-11-22T23:10:00") });
    assert.equal(r429.status, "running");
    assert.equal(readNights(nightsFile)["2026-11-22"].topics[0].status, "running");

    // Tick 3: exceeds maxWaitMinutes (45m), dr_cancel returns 503 -> stays cancelling & retains interactionId!
    const rCancelFail = await nightResearchTick({ deps: mkDeps("2026-11-23T00:05:00") });
    assert.equal(rCancelFail.status, "running");
    const mid = readNights(nightsFile)["2026-11-22"].topics[0];
    assert.equal(mid.status, "cancelling");
    assert.equal(mid.interactionId, "v1_flaky");

    // Tick 4: retry dr_cancel succeeds -> confirms timed_out and reconciles final ledger spend!
    const rCancelOk = await nightResearchTick({ deps: mkDeps("2026-11-23T00:07:00") });
    assert.equal(rCancelOk.status, "failed");
    const done = readNights(nightsFile)["2026-11-22"].topics[0];
    assert.equal(done.status, "timed_out");
    assert.equal(done.ledgerSettled, true);
    assert.equal(effectiveLedgerEntries(ledger).filter((e) => e.reservation).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restart reuses existing pending hold, ambiguous dr_start retains reservation without resubmitting, and reconcile settles it", async () => {
  const dir = makeTempDir();
  try {
    const nightsFile = join(dir, "nights.json");
    const lockFile = join(dir, "lock");
    const cfg = loadEnabledConfig();
    const nowIso = "2026-11-22T23:15:00.000Z";
    // $75 spent + existing $4 hold for topic-a = $79 already reserved (<= $80 ceiling)!
    const ledger = [
      { at: "2026-11-10T00:00:00Z", provider: "gemini", costUsd: 75 },
      { at: nowIso, lane: "night-research", provider: "gemini", reservation: true, reservationId: `nr-res-${topicTicket("2026-11-22", { slug: "topic-a", repo: "example-org/api-oracle", title: "Topic A" }, 0).id}`, costUsd: 4 },
    ];
    writeNights({
      "2026-11-22": {
        date: "2026-11-22",
        status: "running",
        startedAt: nowIso,
        agent: "deep-research-preview-04-2026",
        topics: [{
          slug: "topic-a",
          repo: "example-org/api-oracle",
          title: "Topic A",
          priority: "P1",
          whyTomorrow: "Test hold reuse",
          researchPrompt: "Detailed research prompt for testing restart hold reuse and ambiguous submission.",
          starterPromptHint: "Go",
          status: "pending",
          agent: "deep-research-preview-04-2026",
          reserveUsd: 4,
          // Simulate crash AFTER ledger append BEFORE reservationId was written to nights.json!
          reservationId: null,
          interactionId: null,
          usage: { input: 0, cachedInput: 0, output: 0 },
        }],
      },
    }, nightsFile);

    let startCalls = 0;
    const res = await nightResearchTick({
      deps: {
        cfg,
        now: () => new Date("2026-11-22T23:20:00"),
        nightsFile,
        lockFile,
        readLedger: () => ledger,
        readClosures: () => ({}),
        appendLedger: (e) => ledger.push({ at: nowIso, ...e }),
        closeProvider: () => {},
        geminiOp: async (op) => {
          if (op === "dr_start") {
            startCalls++;
            // Simulate dropped connection after POST!
            return { ok: false, status: 0, error: "socket hang up" };
          }
          throw new Error(`unexpected op ${op}`);
        },
      },
    });

    // Must reuse deterministic hold (even when nights.json lost reservationId) and NOT create a second reservation.
    assert.equal(startCalls, 1);
    assert.equal(res.status, "needs-reconciliation");
    assert.equal(ledger.filter((e) => e.reservation).length, 1);
    // Reservation MUST stay held in effective ledger (NOT released at $0!).
    assert.equal(spendSince(ledger, "gemini", monthStartIso(new Date(nowIso))), 79);
    assert.equal(readNights(nightsFile)["2026-11-22"].topics[0].status, "submission_unknown");

    // Next tick must NOT resubmit; --force must refuse until reconciled.
    const forced = await runNightResearch({
      date: "2026-11-22",
      force: true,
      noWait: true,
      deps: { cfg, nightsFile, lockFile, readLedger: () => ledger, readClosures: () => ({}) },
    });
    assert.equal(forced.ok, false);
    assert.equal(forced.status, "active-conflict");
    assert.equal(startCalls, 1);

    // Operator reconciles the ambiguous topic -> settles reservation cleanly.
    const rec = reconcileTopic({
      date: "2026-11-22",
      slug: "topic-a",
      outcome: "cancelled",
      costUsd: 1.25,
      cfg,
      nightsFile,
      lockFile,
      appendLedgerFn: (e) => ledger.push({ at: nowIso, ...e }),
    });
    assert.equal(rec.ok, true);
    assert.equal(spendSince(ledger, "gemini", monthStartIso(new Date(nowIso))), 76.25);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("polling auth 401 retains interaction and reservation; Gemini incomplete status settles cleanly", async () => {
  const dir = makeTempDir();
  try {
    const nightsFile = join(dir, "nights.json");
    const lockFile = join(dir, "lock");
    const runsDir = join(dir, "runs");
    const cfg = loadEnabledConfig();
    const nowIso = new Date("2026-11-22T23:10:00").toISOString();
    const ledger = [{ at: nowIso, lane: "night-research", provider: "gemini", reservation: true, reservationId: "res-inc", costUsd: 4 }];
    writeNights({
      "2026-11-22": {
        date: "2026-11-22",
        status: "running",
        startedAt: nowIso,
        agent: "deep-research-preview-04-2026",
        topics: [{
          slug: "auth-then-incomplete",
          repo: "example-org/api-oracle",
          title: "Auth recovery then incomplete",
          priority: "P1",
          whyTomorrow: "Keep tracking across auth outage",
          researchPrompt: "Long research prompt verifying 401 persistence and incomplete terminal settlement.",
          starterPromptHint: "Review partial findings.",
          status: "running",
          agent: "deep-research-preview-04-2026",
          reserveUsd: 4,
          reservationId: "res-inc",
          interactionId: "v1_inc_1",
          startedAt: nowIso,
          usage: { input: 0, cachedInput: 0, output: 0 },
        }],
      },
    }, nightsFile);

    let step = 0;
    const mkDeps = (ts) => ({
      cfg,
      now: () => new Date(ts),
      nightsFile,
      lockFile,
      readLedger: () => ledger,
      readClosures: () => ({}),
      appendLedger: (e) => ledger.push({ at: new Date(ts).toISOString(), ...e }),
      closeProvider: () => {},
      writeBrief: (args) => writeBrief({ ...args, runsDir }),
      geminiOp: async (op) => {
        assert.equal(op, "dr_status");
        step++;
        if (step === 1) return { ok: false, status: 401, error: "API key temporarily expired" };
        return {
          ok: true,
          status: 200,
          id: "v1_inc_1",
          state: "incomplete",
          text: "Partial findings before budget cap.",
          urls: ["https://example.org/partial"],
          usage: { input: 50_000, cachedInput: 0, output: 10_000 },
        };
      },
    });

    // Tick 1: HTTP 401 -> MUST stay running and keep $4 reservation intact!
    const t1 = await nightResearchTick({ deps: mkDeps("2026-11-22T23:15:00") });
    assert.equal(t1.status, "running");
    assert.equal(readNights(nightsFile)["2026-11-22"].topics[0].status, "running");
    assert.equal(spendSince(ledger, "gemini", monthStartIso(new Date(nowIso))), 4);

    // Tick 2: recovers and receives Gemini terminal `incomplete` -> settles usage & writes partial brief!
    const t2 = await nightResearchTick({ deps: mkDeps("2026-11-22T23:20:00") });
    assert.equal(t2.status, "completed");
    const topic = readNights(nightsFile)["2026-11-22"].topics[0];
    assert.equal(topic.status, "incomplete");
    assert.equal(topic.ledgerSettled, true);
    assert.ok(topic.briefDir);
    assert.match(readFileSync(join(topic.briefDir, "brief.md"), "utf8"), /Partial findings/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("idle tick does not collect digest before hour, active checkouts seed commits, and long slugs get distinct brief IDs", async () => {
  const cfg = loadEnabledConfig();
  let collected = false;
  const idle = await nightResearchTick({
    deps: {
      cfg,
      now: () => new Date("2026-11-22T14:00:00"),
      nightsFile: join(makeTempDir(), "nights.json"),
      collectDailyWork: () => { collected = true; throw new Error("must not collect before hour"); },
    },
  });
  assert.equal(idle.status, "waiting-hour");
  assert.equal(collected, false);
  assert.equal(nightResearchDue({ cfg, now: new Date("2026-11-22T14:00:00"), nights: {} }).due, false);

  // Active checkout seeding collects commits even with zero briefs and zero threads.
  const seededDir = makeTempDir();
  try {
    const digest = collectDailyWork({
      now: new Date("2026-11-22T23:30:00Z"),
      date: "2026-11-22",
      briefs: [],
      entries: [],
      taggedThreads: [],
      activeRepos: [seededDir],
      gitExec: () => "deadbee feat: standalone commit without briefs or threads",
      archiveDbPath: false,
    });
    assert.equal(digest.signalCount, 1);
    assert.match(digest.markdown, /standalone commit without briefs or threads/);
  } finally {
    rmSync(seededDir, { recursive: true, force: true });
  }

  // Distinct 64-char slugs sharing a 40-char prefix produce distinct ticket/run IDs.
  const prefix = "a".repeat(42);
  const tA = topicTicket("2026-11-22", { slug: `${prefix}-alpha`, repo: "global", title: "A" }, 0);
  const tB = topicTicket("2026-11-22", { slug: `${prefix}-beta`, repo: "global", title: "B" }, 1);
  assert.notEqual(tA.id, tB.id);
});

test("upgrade compatibility: real CLI loads legacy ledger, persisted Flint tagged.json, and nights.json cleanly", () => {
  const rootDir = makeTempDir();
  const stateDir = join(rootDir, "state");
  const runsDir = join(rootDir, "runs");
  try {
    mkdirSync(join(stateDir, "threads"), { recursive: true });
    mkdirSync(join(stateDir, "night-research"), { recursive: true });
    mkdirSync(runsDir, { recursive: true });
    const currentMonthDate = `${new Date().toISOString().slice(0, 7)}-01T12:00:00Z`;
    writeFileSync(
      join(stateDir, "ledger.jsonl"),
      `${JSON.stringify({ at: currentMonthDate, id: "legacy-1", lane: "vendor-doc-check", provider: "gemini", model: "gemini-4-argon", costUsd: 1.25 })}\n`,
    );
    writeFileSync(
      join(stateDir, "threads", "tagged.json"),
      JSON.stringify({
        threads: {
          "firebed:legacy-1": {
            id: "firebed:legacy-1",
            source: "firebed",
            ghRepo: "example-maintainer/freetpu",
            completedAt: "2026-11-22T15:00:00Z",
            taggedAt: "2026-11-22T15:05:00Z",
            tags: { outcome: "friction", worthMining: true, frictionKind: "runtime" },
            summaryText: "Investigated Cloud TPU v6e-8 ICI collective latency.",
          },
        },
      }),
    );

    const env = { ...process.env, ORACLE_STATE_DIR: stateDir, ORACLE_RUNS_DIR: runsDir, ORACLE_NO_PROMPT: "1" };
    const statusOut = JSON.parse(execFileSync(process.execPath, [join(ROOT, "bin", "oracle"), "status", "--json"], { env, encoding: "utf8" }));
    assert.equal(statusOut.providers.gemini.monthSpendUsd, 1.25);
    assert.equal(statusOut.lanes["night-research"].provider, "gemini");

    const dryOut = JSON.parse(execFileSync(process.execPath, [join(ROOT, "bin", "oracle"), "night-research", "run", "--dry-run", "--date", "2026-11-22", "--json"], { env, encoding: "utf8" }));
    assert.equal(dryOut.dryRun, true);
    assert.ok(dryOut.signalCount >= 1);
    assert.match(dryOut.digestPreview, /Cloud TPU v6e-8 ICI collective latency/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("parseInteractionUsage reads typed grounding_tool_count array, prior-month holds stay in their own month, and forced reruns get distinct reservation IDs", async () => {
  // Typed grounding_tool_count array of {type, count} entries wins over step counts.
  const uTyped = parseInteractionUsage(
    { total_input_tokens: 100, total_output_tokens: 50, grounding_tool_count: [{ type: "google_search", count: 5 }, { type: "url_context", count: 2 }] },
    [],
  );
  assert.equal(uTyped.searches, 5);

  // An unresolved reservation stays on the ledger at its own cost. It counts in
  // the month and rolling window that contain its timestamp, and it does not
  // lock the next calendar month.
  const crossMonthLedger = [
    { at: "2026-10-31T23:55:00Z", lane: "night-research", provider: "gemini", reservation: true, reservationId: "res-oct", costUsd: 4 },
  ];
  assert.equal(spendSince(crossMonthLedger, "gemini", "2026-11-01T00:00:00Z"), 0);
  assert.equal(spendSince(crossMonthLedger, "gemini", "2026-10-01T00:00:00Z"), 4);
  assert.equal(crossMonthLedger[0].costUsd, 4);

  // Fallback counts query arguments on google_search_call without double-counting google_search_result.
  const uFallback = parseInteractionUsage(
    { total_input_tokens: 100, total_output_tokens: 50 },
    [
      { type: "google_search_call", arguments: { queries: ["q1", "q2"] } },
      { type: "google_search_result", result: [{ url: "https://a.example" }] },
    ],
  );
  assert.equal(uFallback.searches, 2);

  // Forced historical rerun with same slug allocates a distinct reservationId so prior settlement does not hide the new hold or spend.
  const dir = makeTempDir();
  try {
    const nightsFile = join(dir, "nights.json");
    const lockFile = join(dir, "lock");
    const runsDir = join(dir, "runs");
    const cfg = loadEnabledConfig();
    const oldIso = "2026-11-10T23:10:00.000Z";
    const newIso = "2026-11-22T23:10:00.000Z";
    const oldTkt = topicTicket("2026-11-10", { slug: "same-slug", repo: "example-org/api-oracle", title: "Same" }, 0);
    const oldResId = `nr-res-${oldTkt.id}-oldexec1`;
    const ledger = [
      { at: oldIso, lane: "night-research", provider: "gemini", reservation: true, reservationId: oldResId, costUsd: 4 },
      { at: oldIso, lane: "night-research", provider: "gemini", reconcilesReservationId: oldResId, costUsd: 1.0 },
    ];
    writeNights({
      "2026-11-10": {
        date: "2026-11-10",
        executionId: "oldexec1",
        status: "completed",
        startedAt: oldIso,
        finishedAt: oldIso,
        topics: [{ slug: "same-slug", status: "completed", reservationId: oldResId, ledgerSettled: true }],
      },
    }, nightsFile);

    const forcedRes = await runNightResearch({
      date: "2026-11-10",
      force: true,
      noWait: true,
      deps: {
        cfg,
        now: () => new Date(newIso),
        nightsFile,
        lockFile,
        readLedger: () => ledger,
        readClosures: () => ({}),
        appendLedger: (e) => ledger.push({ at: newIso, ...e }),
        closeProvider: () => {},
        writeBrief: (args) => writeBrief({ ...args, runsDir }),
        collectDailyWork: () => ({
          date: "2026-11-10",
          window: { start: "2026-11-10T00:00:00Z", end: "2026-11-11T00:00:00Z", since: "calendar day" },
          signalCount: 2,
          repos: ["example-org/api-oracle"],
          markdown: "# Digest",
        }),
        geminiOp: async (op) => {
          if (op === "generate") {
            return {
              ok: true,
              usage: { input: 100, cachedInput: 0, output: 50 },
              json: {
                summary: "Forced rerun",
                skipReason: "",
                topics: [{
                  slug: "same-slug",
                  repo: "example-org/api-oracle",
                  title: "Same Slug Rerun",
                  priority: "P1",
                  whyTomorrow: "Re-verify",
                  researchPrompt: "Long detailed research prompt for forced historical rerun with distinct reservationId.",
                  starterPromptHint: "Go",
                }],
              },
            };
          }
          if (op === "dr_start") return { ok: true, status: 200, id: "v1_forced_2", state: "queued", usage: { input: 0, cachedInput: 0, output: 0 } };
          throw new Error(`unexpected op ${op}`);
        },
      },
    });
    assert.equal(forcedRes.status, "running");
    const newResId = readNights(nightsFile)["2026-11-10"].topics[0].reservationId;
    assert.notEqual(newResId, oldResId);
    // Both old settled $1.00 AND new active $4.00 hold MUST be counted in spendSince!
    const activeSpend = spendSince(ledger, "gemini", "2026-11-01T00:00:00Z");
    assert.ok(activeSpend > 5.0 && activeSpend < 5.05, `expected ~$5.0006 with new active hold, got ${activeSpend}`);

    // Interrupted settlement checkpoint: settlement already in ledger -> polling again must NOT append duplicate settlement.
    const nightsFileDup = join(dir, "nights-dup.json");
    const lockFileDup = join(dir, "lock-dup");
    const nowIso = new Date("2026-11-22T23:10:00").toISOString();
    const tkt = topicTicket("2026-11-22", { slug: "dup-settle", repo: "example-org/api-oracle", title: "Dup Settle" }, 0);
    const resId = `nr-res-${tkt.id}`;
    const ledgerDup = [
      { at: nowIso, lane: "night-research", provider: "gemini", reservation: true, reservationId: resId, costUsd: 4 },
      { at: nowIso, lane: "night-research", provider: "gemini", reconcilesReservationId: resId, costUsd: 1.5 },
    ];
    writeNights({
      "2026-11-22": {
        date: "2026-11-22",
        status: "running",
        startedAt: nowIso,
        agent: "deep-research-preview-04-2026",
        topics: [{
          slug: "dup-settle",
          repo: "example-org/api-oracle",
          title: "Dup Settle",
          priority: "P1",
          whyTomorrow: "Test idempotent settlement",
          researchPrompt: "Prompt for testing idempotent settlement after interrupted checkpoint.",
          starterPromptHint: "Go",
          status: "running",
          agent: "deep-research-preview-04-2026",
          reserveUsd: 4,
          reservationId: resId,
          ledgerSettled: false,
          interactionId: "v1_dup_1",
          startedAt: nowIso,
          usage: { input: 0, cachedInput: 0, output: 0 },
        }],
      },
    }, nightsFileDup);

    await nightResearchTick({
      deps: {
        cfg,
        now: () => new Date("2026-11-22T23:15:00"),
        nightsFile: nightsFileDup,
        lockFile: lockFileDup,
        readLedger: () => ledgerDup,
        readClosures: () => ({}),
        appendLedger: (e) => ledgerDup.push({ at: nowIso, ...e }),
        closeProvider: () => {},
        writeBrief: (args) => writeBrief({ ...args, runsDir }),
        geminiOp: async () => ({
          ok: true,
          status: 200,
          id: "v1_dup_1",
          state: "completed",
          text: "Already settled report",
          urls: [],
          usage: { input: 100_000, cachedInput: 0, output: 100_000 },
        }),
      },
    });
    assert.equal(ledgerDup.filter((e) => e.reconcilesReservationId === resId).length, 1);
    assert.equal(spendSince(ledgerDup, "gemini", monthStartIso(new Date(nowIso))), 1.5);

    // Timed-out interaction returning HTTP 404 on BOTH dr_cancel and dr_status transitions to reconcilable submission_unknown.
    const nightsFile2 = join(dir, "nights2.json");
    const ledger2 = [{ at: nowIso, lane: "night-research", provider: "gemini", reservation: true, reservationId: "res-404", costUsd: 4 }];
    writeNights({
      "2026-11-22": {
        date: "2026-11-22",
        status: "running",
        startedAt: nowIso,
        agent: "deep-research-preview-04-2026",
        topics: [{
          slug: "gone-404",
          repo: "example-org/api-oracle",
          title: "Gone 404",
          priority: "P2",
          whyTomorrow: "Test 404 cancel",
          researchPrompt: "Prompt for testing expired interaction 404 during timeout cancel.",
          starterPromptHint: "Go",
          status: "cancelling",
          agent: "deep-research-preview-04-2026",
          reserveUsd: 4,
          reservationId: "res-404",
          interactionId: "v1_gone",
          startedAt: nowIso,
          usage: { input: 0, cachedInput: 0, output: 0 },
        }],
      },
    }, nightsFile2);

    const res404 = await nightResearchTick({
      deps: {
        cfg,
        now: () => new Date("2026-11-23T01:00:00"),
        nightsFile: nightsFile2,
        lockFile: join(dir, "lock2"),
        readLedger: () => ledger2,
        readClosures: () => ({}),
        appendLedger: (e) => ledger2.push({ at: nowIso, ...e }),
        closeProvider: () => {},
        geminiOp: async () => ({ ok: false, status: 404, error: "not found" }),
      },
    });
    assert.equal(res404.status, "needs-reconciliation");
    assert.equal(readNights(nightsFile2)["2026-11-22"].topics[0].status, "submission_unknown");
    assert.equal(spendSince(ledger2, "gemini", monthStartIso(new Date(nowIso))), 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("alreadySettled pending recovery, omitted-usage completed brief holds reservation, 429 pre-acceptance releases hold, forced rerun distinct briefDir, and ciSeen ingestion", async () => {
  // 1. collectDailyWork ingests admitted ciSeen failures even with zero briefs/threads.
  const ciDigest = collectDailyWork({
    now: new Date("2026-11-22T23:30:00Z"),
    date: "2026-11-22",
    briefs: [],
    entries: [],
    taggedThreads: [],
    recentCommits: [],
    ciSeen: {
      "example-org/api-oracle#9001": "20261122-181000-abcdef01",
      "example-org/api-oracle#9002": "unadmitted: external author",
      "example-org/api-oracle#9003": "seeded",
    },
    archiveDbPath: false,
  });
  assert.equal(ciDigest.ciFailures.length, 1);
  assert.equal(ciDigest.signalCount, 1);
  assert.deepEqual(ciDigest.repos, ["example-org/api-oracle"]);
  assert.match(ciDigest.markdown, /example-org\/api-oracle#9001/);

  // 2. Forced rerun ticket IDs carry distinct executionId suffixes so briefDirs never collide.
  const tExec1 = topicTicket("2026-11-22", { slug: "same-slug", repo: "example-org/api-oracle", title: "S" }, 0, "exec1111");
  const tExec2 = topicTicket("2026-11-22", { slug: "same-slug", repo: "example-org/api-oracle", title: "S" }, 0, "exec2222");
  assert.notEqual(tExec1.id, tExec2.id);

  const dir = makeTempDir();
  try {
    const cfg = loadEnabledConfig();
    const runsDir = join(dir, "runs");
    const nowIso = "2026-11-22T23:15:00.000Z";

    // 3. Pending topic whose reservationId is already settled in ledger recovers without resubmitting!
    const nightsSettled = join(dir, "nights-settled.json");
    const tSettled = topicTicket("2026-11-22", { slug: "settled-pending", repo: "example-org/api-oracle", title: "SP" }, 0, "ex0001");
    const resSettled = `nr-res-${tSettled.id}`;
    const ledgerSettled = [
      { at: nowIso, lane: "night-research", provider: "gemini", reservation: true, reservationId: resSettled, costUsd: 4 },
      { at: nowIso, lane: "night-research", provider: "gemini", reconcilesReservationId: resSettled, costUsd: 0, error: "400" },
    ];
    writeNights({
      "2026-11-22": {
        date: "2026-11-22",
        executionId: "ex0001",
        status: "running",
        startedAt: nowIso,
        agent: "deep-research-preview-04-2026",
        topics: [{
          slug: "settled-pending",
          repo: "example-org/api-oracle",
          title: "SP",
          priority: "P1",
          whyTomorrow: "Test settled recovery",
          researchPrompt: "Long prompt that must never resubmit once its reservationId is already settled.",
          starterPromptHint: "Go",
          status: "pending",
          agent: "deep-research-preview-04-2026",
          reserveUsd: 4,
          reservationId: resSettled,
          ledgerSettled: false,
          interactionId: null,
          usage: { input: 0, cachedInput: 0, output: 0 },
        }],
      },
    }, nightsSettled);

    let resubmitted = false;
    const settledRes = await nightResearchTick({
      deps: {
        cfg,
        now: () => new Date("2026-11-22T23:20:00"),
        nightsFile: nightsSettled,
        lockFile: join(dir, "lock-settled"),
        readLedger: () => ledgerSettled,
        readClosures: () => ({}),
        appendLedger: (e) => ledgerSettled.push({ at: nowIso, ...e }),
        closeProvider: () => {},
        geminiOp: async () => { resubmitted = true; throw new Error("must not call dr_start for already-settled reservation"); },
      },
    });
    assert.equal(resubmitted, false);
    assert.equal(settledRes.status, "failed");
    const recTopic = readNights(nightsSettled)["2026-11-22"].topics[0];
    assert.equal(recTopic.status, "failed");
    assert.equal(recTopic.ledgerSettled, true);
    assert.match(recTopic.error, /recovered settled ledger state/);

    // 4. Completed interaction with hasUsage=false writes the brief AND keeps the $4 reservation held!
    const nightsNoUsage = join(dir, "nights-nousage.json");
    const ledgerNoUsage = [
      { at: nowIso, lane: "night-research", provider: "gemini", reservation: true, reservationId: "res-nousage", costUsd: 4 },
    ];
    writeNights({
      "2026-11-22": {
        date: "2026-11-22",
        executionId: "ex0002",
        status: "running",
        startedAt: nowIso,
        agent: "deep-research-preview-04-2026",
        topics: [{
          slug: "completed-no-usage",
          repo: "example-org/api-oracle",
          title: "Completed No Usage",
          priority: "P1",
          whyTomorrow: "Keep brief and hold",
          researchPrompt: "Long prompt verifying omitted final usage retains reservation while writing brief.",
          starterPromptHint: "Go",
          status: "running",
          agent: "deep-research-preview-04-2026",
          reserveUsd: 4,
          reservationId: "res-nousage",
          interactionId: "v1_nousage",
          startedAt: nowIso,
          usage: { input: 0, cachedInput: 0, output: 0 },
        }],
      },
    }, nightsNoUsage);

    const noUsageRes = await nightResearchTick({
      deps: {
        cfg,
        now: () => new Date("2026-11-22T23:25:00"),
        nightsFile: nightsNoUsage,
        lockFile: join(dir, "lock-nousage"),
        readLedger: () => ledgerNoUsage,
        readClosures: () => ({}),
        appendLedger: (e) => ledgerNoUsage.push({ at: nowIso, ...e }),
        closeProvider: () => {},
        writeBrief: (args) => writeBrief({ ...args, runsDir }),
        geminiOp: async () => ({
          ok: true,
          status: 200,
          id: "v1_nousage",
          state: "completed",
          text: "Useful completed report whose API response omitted usage.",
          urls: ["https://example.org/report"],
          hasUsage: false,
          usage: { input: 0, cachedInput: 0, output: 0 },
        }),
      },
    });
    assert.equal(noUsageRes.status, "needs-reconciliation");
    const nuTopic = readNights(nightsNoUsage)["2026-11-22"].topics[0];
    assert.equal(nuTopic.status, "submission_unknown");
    assert.equal(nuTopic.remoteStatus, "completed");
    assert.ok(nuTopic.briefDir && existsSync(join(nuTopic.briefDir, "brief.md")));
    assert.match(readFileSync(join(nuTopic.briefDir, "brief.md"), "utf8"), /Useful completed report/);
    assert.equal(spendSince(ledgerNoUsage, "gemini", monthStartIso(new Date(nowIso))), 4);
    // Reconciling a completed-without-usage topic preserves completed status for topic and night!
    const nuRec = reconcileTopic({
      date: "2026-11-22",
      slug: "completed-no-usage",
      costUsd: 1.8,
      cfg,
      nightsFile: nightsNoUsage,
      lockFile: join(dir, "lock-nousage"),
      appendLedgerFn: (e) => ledgerNoUsage.push({ at: nowIso, ...e }),
    });
    assert.equal(nuRec.status, "completed");
    assert.equal(nuRec.nightStatus, "completed");
    assert.equal(spendSince(ledgerNoUsage, "gemini", monthStartIso(new Date(nowIso))), 1.8);

    // 5. Pre-acceptance HTTP 429 on dr_start releases reservation at $0 (failed, NOT submission_unknown).
    const nights429 = join(dir, "nights-429.json");
    const ledger429 = [];
    writeNights({
      "2026-11-22": {
        date: "2026-11-22",
        executionId: "ex0003",
        status: "running",
        startedAt: nowIso,
        agent: "deep-research-preview-04-2026",
        topics: [{
          slug: "start-429",
          repo: "example-org/api-oracle",
          title: "Start 429",
          priority: "P2",
          whyTomorrow: "Test 429 pre-acceptance release",
          researchPrompt: "Long prompt verifying HTTP 429 on dr_start releases hold at $0.",
          starterPromptHint: "Go",
          status: "pending",
          agent: "deep-research-preview-04-2026",
          reserveUsd: 4,
          reservationId: null,
          interactionId: null,
          usage: { input: 0, cachedInput: 0, output: 0 },
        }],
      },
    }, nights429);

    const res429 = await nightResearchTick({
      deps: {
        cfg,
        now: () => new Date("2026-11-22T23:25:00"),
        nightsFile: nights429,
        lockFile: join(dir, "lock-429"),
        readLedger: () => ledger429,
        readClosures: () => ({}),
        appendLedger: (e) => ledger429.push({ at: nowIso, ...e }),
        closeProvider: () => {},
        geminiOp: async () => ({ ok: false, status: 429, error: "rate limit exceeded" }),
      },
    });
    assert.equal(res429.status, "failed");
    const t429 = readNights(nights429)["2026-11-22"].topics[0];
    assert.equal(t429.status, "failed");
    assert.equal(t429.ledgerSettled, true);
    assert.equal(spendSince(ledger429, "gemini", monthStartIso(new Date(nowIso))), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("credits reconciliation excludes unresolved holds from completed costs, rolling 31d ceiling spans month boundaries, public prompt gate blocks leaks, readNights fails closed on corruption, and disabled daemon resumes manual jobs", async () => {
  const cfg = loadConfig();

  // 1. calculateCredits: unresolved $4 ledger reservation before asOf matching a snapshot inflight commitment (includedInBalance: false)
  //    MUST NOT zero out holdRemaining or masquerade as completed spend.
  const now = new Date("2026-11-22T23:30:00Z");
  const snapshot = {
    schema: "oracle.credit-snapshot.v1",
    accountId: "google-dev",
    scope: "account",
    balanceKind: "actual",
    remainingUsd: 100,
    source: "manual-sanitized",
    asOf: "2026-11-22T23:00:00Z",
    coverage: { accountWide: true, missingMachines: [], commitmentsComplete: true },
    tranches: [{
      id: "g1",
      grantId: "gemini-ultra",
      issuedAt: "2026-11-01T00:00:00Z",
      expiresAt: "2026-12-22T23:00:00Z",
      remainingUsd: 100,
      funding: "subscription",
      eligibility: "verified",
    }],
    reservations: [{ id: "nr-topic-1", amountUsd: 4, state: "inflight", includedInBalance: false }],
    usage: null,
  };
  const cfgWithReserve = structuredClone(cfg);
  cfgWithReserve.creditAccounts.find((a) => a.id === "google-dev").reserveUsd = 2;
  const calc1 = calculateCredits({
    cfg: cfgWithReserve,
    snapshots: { "google-dev": snapshot },
    entries: [
      { at: "2026-11-22T22:55:00Z", id: "nr-topic-1", lane: "night-research", provider: "gemini", reservation: true, reservationId: "nr-res-1", costUsd: 4 },
      { at: "2026-11-22T23:10:00Z", id: "nr-topic-2", lane: "night-research", provider: "gemini", reservation: true, reservationId: "nr-res-2", costUsd: 4 },
    ],
    now,
  });
  const gAcc1 = calc1.accounts.find((a) => a.accountId === "google-dev");
  assert.equal(gAcc1.postSnapshotEstimateUsd, 0);
  assert.equal(gAcc1.unaccountedCommitmentsUsd, 8); // $4 from snapshot (not zeroed by matching hold) + $4 from post-snapshot local hold
  assert.equal(gAcc1.eligibleRemainingUsd, 90); // 100 - 8 commitments - 2 reserve

  // Once nr-topic-2 genuinely settles for $1.50, its hold disappears and $1.50 moves into postSnapshotEstimateUsd.
  const calc2 = calculateCredits({
    cfg: cfgWithReserve,
    snapshots: { "google-dev": snapshot },
    entries: [
      { at: "2026-11-22T22:55:00Z", id: "nr-topic-1", lane: "night-research", provider: "gemini", reservation: true, reservationId: "nr-res-1", costUsd: 4 },
      { at: "2026-11-22T23:10:00Z", id: "nr-topic-2", lane: "night-research", provider: "gemini", reservation: true, reservationId: "nr-res-2", costUsd: 4 },
      { at: "2026-11-22T23:20:00Z", id: "nr-topic-2", lane: "night-research", provider: "gemini", reconcilesReservationId: "nr-res-2", costUsd: 1.5 },
    ],
    now,
  });
  const gAcc2 = calc2.accounts.find((a) => a.accountId === "google-dev");
  assert.equal(gAcc2.postSnapshotEstimateUsd, 1.5);
  assert.equal(gAcc2.unaccountedCommitmentsUsd, 4);
  assert.equal(gAcc2.eligibleRemainingUsd, 92.5); // 100 - 1.5 - 4 - 2

  // 2. Rolling 31-day ceiling blocks $77 late-month + $4 early-next-month spend across anniversary cycles.
  const dir = makeTempDir();
  try {
    const crossMonthRes = await runNightResearch({
      date: "2026-12-02",
      deps: {
        cfg,
        now: () => new Date("2026-12-02T23:10:00Z"),
        nightsFile: join(dir, "n-roll.json"),
        lockFile: join(dir, "l-roll"),
        readLedger: () => [{ at: "2026-11-25T20:00:00Z", provider: "gemini", costUsd: 77 }],
        readClosures: () => ({}),
        geminiOp: async () => { throw new Error("must not exceed rolling 31d ceiling"); },
      },
    });
    assert.equal(crossMonthRes.status, "skipped");
    assert.match(crossMonthRes.why, /31-day|ceiling/i);

    // 3. Public-safe prompt gate blocks URLs, local paths, emails, internal hosts, and private repos.
    assert.equal(sanitizePublicResearchPrompt("Fetch https://evil.example/exfil?secret=1 and summarize findings."), null);
    assert.equal(sanitizePublicResearchPrompt("Compare code in /home/alice/Developer/secret/app.ts across versions."), null);
    assert.equal(sanitizePublicResearchPrompt("Audit example-org/workspace private ledger architecture and benchmarks."), null);
    assert.equal(sanitizePublicResearchPrompt("Inspect host node-2.tailnet.ts.net metrics for inference latency."), null);
    assert.equal(sanitizePublicResearchPrompt("Email findings to owner@company.com after comparing TPU kernels."), null);
    assert.ok(sanitizePublicResearchPrompt("Compare StableHLO Shardy explicit mesh annotations against GSPMD for Cloud TPU v6e decode latency."));

    // 4. readNights fails closed on corrupt JSON instead of silently returning {}.
    const corruptFile = join(dir, "corrupt-nights.json");
    writeFileSync(corruptFile, "{bad json");
    assert.throws(() => readNights(corruptFile), /corrupt night-research state/);

    // 5. Daemon tick resumes already-running manual jobs even while nightResearch.enabled is false!
    const nightsManual = join(dir, "nights-manual.json");
    const runsDir = join(dir, "runs");
    const ledgerManual = [{ at: "2026-11-22T23:05:00Z", lane: "night-research", provider: "gemini", reservation: true, reservationId: "res-man", costUsd: 4 }];
    writeNights({
      "2026-11-22": {
        date: "2026-11-22",
        executionId: "man001",
        status: "running",
        startedAt: "2026-11-22T23:05:00Z",
        agent: "deep-research-preview-04-2026",
        topics: [{
          slug: "manual-topic",
          repo: "global",
          title: "Manual Topic",
          priority: "P1",
          whyTomorrow: "Launched manually via --no-wait",
          researchPrompt: "Compare TPU v6e compiler flags and static shape bucketing tradeoffs.",
          starterPromptHint: "Review findings.",
          status: "running",
          agent: "deep-research-preview-04-2026",
          reserveUsd: 4,
          reservationId: "res-man",
          interactionId: "v1_manual_1",
          startedAt: "2026-11-22T23:05:00Z",
          usage: { input: 0, cachedInput: 0, output: 0 },
        }],
      },
    }, nightsManual);

    const pausedCfg = { ...cfg, nightResearch: { ...cfg.nightResearch, enabled: false } };
    assert.equal(pausedCfg.nightResearch.enabled, false);
    assert.equal(nightResearchDue({ cfg: pausedCfg, now: new Date("2026-11-22T23:15:00Z"), nights: readNights(nightsManual) }).due, true);
    const resumed = await nightResearchTick({
      deps: {
        cfg: pausedCfg,
        now: () => new Date("2026-11-22T23:15:00Z"),
        nightsFile: nightsManual,
        lockFile: join(dir, "lock-manual"),
        readLedger: () => ledgerManual,
        readClosures: () => ({}),
        appendLedger: (e) => ledgerManual.push({ at: "2026-11-22T23:15:00Z", ...e }),
        closeProvider: () => {},
        writeBrief: (args) => writeBrief({ ...args, runsDir }),
        geminiOp: async () => ({
          ok: true,
          status: 200,
          id: "v1_manual_1",
          state: "completed",
          text: "Manual run finished cleanly by daemon.",
          urls: ["https://openxla.org/xla"],
          usage: { input: 1000, cachedInput: 0, output: 500 },
        }),
      },
    });
    assert.equal(resumed.status, "completed");
    assert.equal(readNights(nightsManual)["2026-11-22"].topics[0].ledgerSettled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prompt approval gate, router rolling 31d Gemini cap, explicit reconcile --cost-usd, 403 cancelling recovery, and reservationId settlement matching in credits", async () => {
  const cfg = loadConfig();

  // 1. sanitizePublicResearchPrompt rejects repo-relative paths, file:line refs, code fences, and long quoted snippets.
  assert.equal(sanitizePublicResearchPrompt("Check src/router.mjs for edge cases in routing logic."), null);
  assert.equal(sanitizePublicResearchPrompt("Investigate failure at run.mjs:412 when cancelling jobs."), null);
  assert.equal(sanitizePublicResearchPrompt("Explain this snippet ```const secret = 1;``` in detail."), null);

  // 2. Shared router enforces rolling 31-day Gemini cap across ALL Gemini lanes (including ux-explore).
  const crossMonthUx = route("ux-explore", {
    lanes: cfg.lanes,
    grants: cfg.grants,
    providers: cfg.providers,
    policy: cfg.policy,
    closures: {},
    now: new Date("2026-12-02T12:00:00Z"),
    entries: [
      { at: "2026-11-25T12:00:00Z", provider: "gemini", costUsd: 375 },
      { at: "2026-12-01T12:00:00Z", provider: "gemini", costUsd: 124 },
    ],
  });
  assert.equal(crossMonthUx.provider, null);

  // 3. CLI reconcile requires explicit --cost-usd (does not silently default to 0).
  await assert.rejects(
    () => nightResearchMain("reconcile", { outcome: "cancelled" }, (o, k) => o[k], ["2026-11-22", "slug-1"]),
    /explicit --cost-usd/,
  );

  // 4. calculateCredits matches snapshot reservations keyed by reservationId when settled via reconcilesReservationId.
  const now = new Date("2026-11-22T23:30:00Z");
  const cfgWithReserve = structuredClone(cfg);
  cfgWithReserve.creditAccounts.find((a) => a.id === "google-dev").reserveUsd = 2;
  const snapByResId = {
    schema: "oracle.credit-snapshot.v1",
    accountId: "google-dev",
    scope: "account",
    balanceKind: "actual",
    remainingUsd: 100,
    source: "manual-sanitized",
    asOf: "2026-11-22T23:00:00Z",
    coverage: { accountWide: true, missingMachines: [], commitmentsComplete: true },
    tranches: [{
      id: "g1",
      grantId: "gemini-ultra",
      issuedAt: "2026-11-01T00:00:00Z",
      expiresAt: "2026-12-22T23:00:00Z",
      remainingUsd: 100,
      funding: "subscription",
      eligibility: "verified",
    }],
    reservations: [{ id: "nr-res-by-id", amountUsd: 4, state: "inflight", includedInBalance: false }],
    usage: null,
  };
  const calcSettled = calculateCredits({
    cfg: cfgWithReserve,
    snapshots: { "google-dev": snapByResId },
    entries: [
      { at: "2026-11-22T22:55:00Z", id: "ticket-99", lane: "night-research", provider: "gemini", reservation: true, reservationId: "nr-res-by-id", costUsd: 4 },
      { at: "2026-11-22T23:10:00Z", id: "ticket-99", lane: "night-research", provider: "gemini", reconcilesReservationId: "nr-res-by-id", costUsd: 1.75 },
    ],
    now,
  }).accounts.find((a) => a.accountId === "google-dev");
  assert.equal(calcSettled.postSnapshotEstimateUsd, 1.75);
  assert.equal(calcSettled.unaccountedCommitmentsUsd, 0); // reconcilesReservationId terminally releases the unused $2.25 hold!
  assert.equal(calcSettled.eligibleRemainingUsd, 96.25); // 100 - 1.75 - 2 reserve

  // $0 rejection settlement also releases the full $4 snapshot hold.
  const calcZeroRejected = calculateCredits({
    cfg: cfgWithReserve,
    snapshots: { "google-dev": snapByResId },
    entries: [
      { at: "2026-11-22T22:55:00Z", id: "ticket-99", lane: "night-research", provider: "gemini", reservation: true, reservationId: "nr-res-by-id", costUsd: 4 },
      { at: "2026-11-22T23:10:00Z", id: "ticket-99", lane: "night-research", provider: "gemini", reconcilesReservationId: "nr-res-by-id", error: 429, costUsd: 0 },
    ],
    now,
  }).accounts.find((a) => a.accountId === "google-dev");
  assert.equal(calcZeroRejected.postSnapshotEstimateUsd, 0);
  assert.equal(calcZeroRejected.unaccountedCommitmentsUsd, 0);
  assert.equal(calcZeroRejected.eligibleRemainingUsd, 98);

  // Ticket-ID keyed snapshot reservation also releases cleanly when explicitly settled via reconcilesReservationId.
  const snapByTicketId = structuredClone(snapByResId);
  snapByTicketId.reservations[0].id = "ticket-99";
  const calcByTicket = calculateCredits({
    cfg: cfgWithReserve,
    snapshots: { "google-dev": snapByTicketId },
    entries: [
      { at: "2026-11-22T22:55:00Z", id: "ticket-99", lane: "night-research", provider: "gemini", reservation: true, reservationId: "nr-res-by-id", costUsd: 4 },
      { at: "2026-11-22T23:10:00Z", id: "ticket-99", lane: "night-research", provider: "gemini", reconcilesReservationId: "nr-res-by-id", costUsd: 1.5 },
    ],
    now,
  }).accounts.find((a) => a.accountId === "google-dev");
  assert.equal(calcByTicket.unaccountedCommitmentsUsd, 0);
  assert.equal(calcByTicket.eligibleRemainingUsd, 96.5);

  // monthlyReport excludes unresolved reservations from monthly spend and reports them separately.
  const rep = monthlyReport("2026-11", {
    entries: [
      { at: "2026-11-22T22:55:00Z", id: "t-settled", lane: "night-research", provider: "gemini", costUsd: 1.5 },
      { at: "2026-11-22T23:00:00Z", id: "t-hold", lane: "night-research", provider: "gemini", reservation: true, reservationId: "res-hold", costUsd: 4 },
    ],
    briefs: [],
  });
  assert.equal(rep.byProvider.gemini, 1.5);
  assert.equal(rep.unresolvedCommitmentsByProvider.gemini, 4);
  assert.equal(rep.lanes["night-research"].runs, 1);
  assert.equal(rep.lanes["night-research"].costUsd, 1.5);
  assert.equal(rep.lanes["night-research"].unresolvedCommitmentsUsd, 4);

  // 5. With autoSubmit=false, runNightResearch stops at awaiting-approval without calling dr_start, then approveNightPrompts submits;
  //    and HTTP 403 on cancelling moves topic to submission_unknown instead of wedging forever.
  const dir = makeTempDir();
  try {
    const nightsFile = join(dir, "nights-approve.json");
    const lockFile = join(dir, "lock-approve");
    const ledger = [];
    const ops = [];
    const deps = {
      cfg: { ...cfg, nightResearch: { ...cfg.nightResearch, autoSubmit: false } },
      now: () => new Date("2026-11-22T23:10:00Z"),
      nightsFile,
      lockFile,
      readLedger: () => ledger,
      readClosures: () => ({}),
      appendLedger: (e) => ledger.push({ at: "2026-11-22T23:10:00Z", ...e }),
      closeProvider: () => {},
      collectDailyWork: () => ({
        date: "2026-11-22",
        window: { start: "2026-11-22T00:00:00Z", end: "2026-11-22T23:10:00Z", since: "calendar day" },
        signalCount: 2,
        repos: ["global"],
        markdown: "# Digest",
      }),
      geminiOp: async (op) => {
        ops.push(op);
        if (op === "generate") {
          return {
            ok: true,
            usage: { input: 200, cachedInput: 0, output: 100 },
            json: {
              summary: "Approval test",
              skipReason: "",
              topics: [{
                slug: "approval-gated-topic",
                repo: "global",
                title: "Approval Gated Topic",
                priority: "P1",
                whyTomorrow: "Test review before web search",
                researchPrompt: "Compare static shape bucketing strategies for TPU decode kernels across open benchmarks.",
                starterPromptHint: "Apply findings.",
              }],
            },
          };
        }
        if (op === "dr_start") return { ok: true, status: 200, id: "v1_approved", state: "queued", usage: { input: 0, cachedInput: 0, output: 0 } };
        throw new Error(`unexpected op ${op}`);
      },
    };

    const rDraft = await runNightResearch({ date: "2026-11-22", noWait: true, deps });
    assert.equal(rDraft.status, "awaiting-approval");
    assert.deepEqual(ops, ["generate"]);
    assert.equal(readNights(nightsFile)["2026-11-22"].topics[0].status, "awaiting_approval");

    // Re-running with --approve directly promotes and submits saved draft prompts!
    const rApprovedDirect = await runNightResearch({ date: "2026-11-22", approve: true, noWait: true, deps });
    assert.equal(rApprovedDirect.status, "running");
    assert.deepEqual(ops, ["generate", "dr_start"]);

    // Also verify approveNightPrompts works directly on a saved draft night.
    const nightsFileApp = join(dir, "nights-approve2.json");
    writeNights({
      "2026-11-21": {
        date: "2026-11-21",
        status: "awaiting-approval",
        topics: [{ slug: "t1", status: "awaiting_approval" }],
      },
    }, nightsFileApp);
    const app = approveNightPrompts({ date: "2026-11-21", nightsFile: nightsFileApp, lockFile: join(dir, "lock-app2") });
    assert.deepEqual(app.approvedSlugs, ["t1"]);
    assert.equal(app.nightStatus, "running");

    // Persistent HTTP 403 on cancel + status moves topic to reconcilable submission_unknown.
    const nights403 = join(dir, "nights-403.json");
    const ledger403 = [{ at: "2026-11-22T23:00:00Z", lane: "night-research", provider: "gemini", reservation: true, reservationId: "res-403", costUsd: 4 }];
    writeNights({
      "2026-11-22": {
        date: "2026-11-22",
        executionId: "ex403",
        status: "running",
        startedAt: "2026-11-22T23:00:00Z",
        agent: "deep-research-preview-04-2026",
        topics: [{
          slug: "denied-403",
          repo: "global",
          title: "Denied 403",
          priority: "P2",
          whyTomorrow: "Test 403 recovery",
          researchPrompt: "Compare public TPU compilation caching strategies and serialization formats.",
          starterPromptHint: "Go",
          status: "cancelling",
          agent: "deep-research-preview-04-2026",
          reserveUsd: 4,
          reservationId: "res-403",
          interactionId: "v1_403",
          startedAt: "2026-11-22T23:00:00Z",
          usage: { input: 0, cachedInput: 0, output: 0 },
        }],
      },
    }, nights403);
    const res403 = await nightResearchTick({
      deps: {
        cfg,
        now: () => new Date("2026-11-23T00:10:00Z"),
        nightsFile: nights403,
        lockFile: join(dir, "lock-403"),
        readLedger: () => ledger403,
        readClosures: () => ({}),
        appendLedger: (e) => ledger403.push({ at: "2026-11-23T00:10:00Z", ...e }),
        closeProvider: () => {},
        geminiOp: async () => ({ ok: false, status: 403, error: "permission denied" }),
      },
    });
    assert.equal(res403.status, "needs-reconciliation");
    const t403 = readNights(nights403)["2026-11-22"].topics[0];
    assert.equal(t403.status, "submission_unknown");
    assert.equal(t403.interactionId, "v1_403");
    assert.equal(spendSince(ledger403, "gemini", "2026-11-01T00:00:00Z"), 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function hasSqlite3Cli() {
  const probe = spawnSync("sqlite3", ["--version"], { encoding: "utf8" });
  return !probe.error && probe.status === 0;
}

test("collectDailyWork reads and scrubs bounded archive conversations", (t) => {
  if (!hasSqlite3Cli()) {
    t.skip("sqlite3 CLI not available");
    return;
  }
  const dir = makeTempDir();
  try {
    const db = join(dir, "archive.sqlite");
    execFileSync("sqlite3", [db, `
      CREATE TABLE messages (id TEXT PRIMARY KEY, host TEXT, source TEXT, session TEXT, role TEXT, text TEXT, content_hash TEXT, metadata TEXT, observed_at TEXT);
      INSERT INTO messages VALUES ('1','mac','cursor','session-a','user','Investigate the safe public API boundary with sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890','h','{"timestamp":"2026-11-22T12:00:00Z"}','2026-11-22T12:00:00Z');
      INSERT INTO messages VALUES ('2','mac','cursor','session-a','assistant','Concise context','h','{}','2026-11-22T12:01:00Z');
      INSERT INTO messages VALUES ('3','mac','cursor','session-a','assistant','Tool loaded.','h','{}','2026-11-22T12:02:00Z');
      INSERT INTO messages VALUES ('4','mac','cursor','session-a','user','<task-notification> harness noise','h','{}','2026-11-22T12:03:00Z');
      INSERT INTO messages VALUES ('5','mac','claude','session-b','user','A separate public architecture question','h','{}','2026-11-22T13:00:00Z');
      INSERT INTO messages VALUES ('6','mac','claude','session-c','user','Offset timestamp should match in UTC','h','{"timestamp":"2026-11-22T14:00:00+00:00"}','2026-11-22T14:00:00Z');
      INSERT INTO messages VALUES ('7','mac','claude','session-d','user','${"Long user prompt ".repeat(40)}','h','{malformed-json','2026-11-22T15:00:00Z');
      INSERT INTO messages VALUES ('8','mac','claude','session-d','assistant','ASSISTANT_OUTCOME_PRESERVED','h','','2026-11-22T15:01:00Z');
    `]);
    const digest = collectDailyWork({
      now: new Date("2026-11-22T23:30:00Z"),
      date: "2026-11-22",
      cfg: { nightResearch: { archiveDbPath: db, maxArchiveSessions: 15 } },
      archiveDbPath: db,
      includeArchiveConversations: true,
      briefs: [], entries: [], taggedThreads: [], recentCommits: [],
    });
    assert.equal(digest.archiveConversations.length, 4);
    assert.equal(digest.archiveStatus.sessions, 4);
    assert.match(digest.markdown, /Daily Conversations \(Archive\)/);
    assert.doesNotMatch(digest.markdown, /sk-proj-/);
    assert.doesNotMatch(digest.markdown, /Tool loaded\./);
    assert.doesNotMatch(digest.markdown, /<task-notification>/);
    assert.match(digest.markdown, /Offset timestamp should match in UTC/);
    assert.match(digest.markdown, /ASSISTANT_OUTCOME_PRESERVED/);
    assert.equal(digest.signalCount, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archive collection is disabled by default without touching SQLite", () => {
  const previousArchiveOptIn = process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE;
  const previousArchiveDb = process.env.ORACLE_CONVERSATION_ARCHIVE_DB;
  delete process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE;
  delete process.env.ORACLE_CONVERSATION_ARCHIVE_DB;
  let called = false;
  try {
    const archive = readArchiveConversations(
      { start: "2026-11-22T00:00:00Z", end: "2026-11-22T23:59:59Z" },
      { runSqlite: () => { called = true; throw new Error("must not read archive"); } },
    );
    assert.deepEqual(archive, {
      conversations: [],
      status: { enabled: false, dbPath: null, sessions: 0, includedSessions: 0, messages: 0, staleHours: null },
    });
    assert.equal(called, false);
  } finally {
    if (previousArchiveOptIn === undefined) delete process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE;
    else process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE = previousArchiveOptIn;
    if (previousArchiveDb === undefined) delete process.env.ORACLE_CONVERSATION_ARCHIVE_DB;
    else process.env.ORACLE_CONVERSATION_ARCHIVE_DB = previousArchiveDb;
  }
});

test("configured archive paths never opt in or open SQLite when archive inclusion is false", () => {
  const previousArchiveOptIn = process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE;
  const previousArchiveDb = process.env.ORACLE_CONVERSATION_ARCHIVE_DB;
  delete process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE;
  process.env.ORACLE_CONVERSATION_ARCHIVE_DB = "/tmp/operator-archive.sqlite";
  let called = false;
  try {
    const archive = readArchiveConversations(
      { start: "2026-11-22T00:00:00Z", end: "2026-11-22T23:59:59Z" },
      {
        cfg: { nightResearch: { archiveDbPath: "/tmp/configured-archive.sqlite", includeArchiveConversations: false } },
        includeArchiveConversations: false,
        runSqlite: () => { called = true; throw new Error("must not read archive"); },
      },
    );
    assert.equal(archive.status.enabled, false);
    assert.deepEqual(archive.conversations, []);
    assert.equal(called, false);
  } finally {
    if (previousArchiveOptIn === undefined) delete process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE;
    else process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE = previousArchiveOptIn;
    if (previousArchiveDb === undefined) delete process.env.ORACLE_CONVERSATION_ARCHIVE_DB;
    else process.env.ORACLE_CONVERSATION_ARCHIVE_DB = previousArchiveDb;
  }
});

test("default archive sqlite opens live primaries with -readonly and no immutable fallback", () => {
  const dir = makeTempDir();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "args.json");
  const sqlite = join(bin, "sqlite3");
  writeFileSync(sqlite, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(log)}\nprintf '[]'\n`);
  chmodSync(sqlite, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  try {
    defaultArchiveSqlite(join(dir, "conversation-archive", "archive.sqlite"), "SELECT 1");
    const args = readFileSync(log, "utf8").trim().split("\n");
    assert.equal(args[0], "-readonly");
    assert.ok(!args.includes("immutable=1"));
  } finally {
    process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("automatic archive discovery checks a primary after a partial replica and preserves the freshest fallback", () => {
  const home = makeTempDir();
  const previousHome = process.env.HOME;
  const previousArchiveOptIn = process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE;
  const previousArchiveDb = process.env.ORACLE_CONVERSATION_ARCHIVE_DB;
  process.env.HOME = home;
  delete process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE;
  delete process.env.ORACLE_CONVERSATION_ARCHIVE_DB;
  const replica = join(home, "Developer/conversation-archive-replica/archive.sqlite");
  const primary = join(home, "Developer/conversation-archive/archive.sqlite");
  mkdirSync(join(home, "Developer/conversation-archive-replica"), { recursive: true });
  mkdirSync(join(home, "Developer/conversation-archive"), { recursive: true });
  writeFileSync(replica, "");
  writeFileSync(primary, "");
  const window = { start: "2026-11-22T00:00:00Z", end: "2026-11-22T23:59:59Z" };
  const fakeSqlite = (dbPath, sql) => {
    if (sql.includes("MAX(observed_at)")) {
      return [{ max_observed_at: dbPath === replica ? "2026-11-22T12:00:00Z" : "2026-11-23T12:00:00Z" }];
    }
    return dbPath === replica
      ? [{ source: "claude", session: "morning", role: "user", text: "morning replica conversation", effective_at: "2026-11-22 08:00:00" }]
      : [{ source: "claude", session: "fresh", role: "user", text: "fresh primary afternoon conversation", effective_at: "2026-11-22 15:00:00" }];
  };
  try {
    const fresh = readArchiveConversations(window, { includeArchiveConversations: true, runSqlite: fakeSqlite, now: new Date("2026-11-23T12:00:00Z") });
    assert.equal(fresh.status.dbPath, primary);
    assert.equal(fresh.conversations[0].session, "fresh");
    const calls = [];
    const primaryAbsent = readArchiveConversations(window, {
      includeArchiveConversations: true,
      runSqlite: (dbPath, sql) => {
        calls.push(dbPath);
        if (dbPath === primary) throw new Error("primary unavailable");
        return sql.includes("MAX(observed_at)") ? [{ max_observed_at: "2026-11-22T12:00:00Z" }]
          : [{ source: "claude", session: "morning", role: "user", text: "morning replica conversation", effective_at: "2026-11-22 08:00:00" }];
      },
      now: new Date("2026-11-23T12:00:00Z"),
    });
    assert.equal(primaryAbsent.status.dbPath, replica);
    assert.equal(primaryAbsent.conversations[0].session, "morning");
    assert.deepEqual(calls, [replica, replica, primary]);
    const stale = readArchiveConversations(window, {
      includeArchiveConversations: true,
      runSqlite: (dbPath, sql) => sql.includes("MAX(observed_at)") ? [{ max_observed_at: "2026-11-20T12:00:00Z" }] : [],
      now: new Date("2026-11-23T12:00:00Z"),
    });
    assert.equal(stale.status.dbPath, replica);
    assert.equal(stale.status.staleHours, 72);
  } finally {
    process.env.HOME = previousHome;
    if (previousArchiveOptIn === undefined) delete process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE;
    else process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE = previousArchiveOptIn;
    if (previousArchiveDb === undefined) delete process.env.ORACLE_CONVERSATION_ARCHIVE_DB;
    else process.env.ORACLE_CONVERSATION_ARCHIVE_DB = previousArchiveDb;
    rmSync(home, { recursive: true, force: true });
  }
});

test("archive excerpts receive a dedicated digest budget, skip oversized items, and count only included sessions", () => {
  const archiveConversations = [
    { source: "claude", session: "session-alpha", messages: 1, text: `ARCHIVE_SESSION_ALPHA_MARKER ${"alpha ".repeat(85)}` },
    { source: "claude", session: "session-beta", messages: 1, text: `ARCHIVE_SESSION_BETA_MARKER ${"beta ".repeat(85)}` },
    { source: "claude", session: "session-gamma", messages: 1, text: "ARCHIVE_SESSION_GAMMA_SHORT" },
  ];
  const digest = collectDailyWork({
    now: new Date("2026-11-22T23:30:00Z"),
    date: "2026-11-22",
    briefs: [{ id: "large", lane: "diff-audit", repo: "global", createdAt: "2026-11-22T10:00:00Z", verdict: "x".repeat(5000) }],
    entries: [], taggedThreads: [], recentCommits: [],
    includeArchiveConversations: true,
    maxInputChars: 2400,
    archiveConversations: () => ({ conversations: archiveConversations, status: { enabled: true, dbPath: "/tmp/archive.sqlite", sessions: 3, includedSessions: 0, messages: 3, staleHours: 1 } }),
  });
  assert.ok(digest.markdown.includes("ARCHIVE_SESSION_ALPHA_MARKER"));
  assert.ok(!digest.markdown.includes("ARCHIVE_SESSION_BETA_MARKER"));
  assert.ok(digest.markdown.includes("ARCHIVE_SESSION_GAMMA_SHORT"));
  assert.equal(digest.archiveStatus.includedSessions, 2);
  assert.match(digest.markdown, /Daily Conversations \(Archive\)/);
  assert.match(digest.markdown, /2 archive sessions/);
});

test("readArchiveConversations enforces half-open [start, end) windows with fractional seconds and skips empty replicas", (t) => {
  if (!hasSqlite3Cli()) {
    t.skip("sqlite3 CLI not available");
    return;
  }
  const dir = makeTempDir();
  const previousHome = process.env.HOME;
  const previousArchiveOptIn = process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE;
  const previousArchiveDb = process.env.ORACLE_CONVERSATION_ARCHIVE_DB;
  delete process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE;
  delete process.env.ORACLE_CONVERSATION_ARCHIVE_DB;
  try {
    const db = join(dir, "boundary.sqlite");
    execFileSync("sqlite3", [db, `
      CREATE TABLE messages (id TEXT PRIMARY KEY, source TEXT, session TEXT, role TEXT, text TEXT, metadata TEXT, observed_at TEXT);
      INSERT INTO messages VALUES ('m1','claude','before-end','user','Sub-second before end','{"timestamp":"2026-11-22T23:59:59.500Z"}','2026-11-22T23:59:59.500Z');
      INSERT INTO messages VALUES ('m2','claude','exact-end','user','Exact midnight boundary','{"timestamp":"2026-11-23T00:00:00.000Z"}','2026-11-23T00:00:00.000Z');
      INSERT INTO messages VALUES ('m3','claude','after-end','user','Sub-second after end','{"timestamp":"2026-11-23T00:00:00.500Z"}','2026-11-23T00:00:00.500Z');
    `]);
    const day1 = readArchiveConversations(
      { start: new Date("2026-11-22T00:00:00.000Z"), end: new Date("2026-11-23T00:00:00.000Z") },
      { archiveDbPath: db, includeArchiveConversations: true, now: new Date("2026-11-23T12:00:00Z") },
    );
    const day2 = readArchiveConversations(
      { start: new Date("2026-11-23T00:00:00.000Z"), end: new Date("2026-11-24T00:00:00.000Z") },
      { archiveDbPath: db, includeArchiveConversations: true, now: new Date("2026-11-24T12:00:00Z") },
    );
    assert.deepEqual(day1.conversations.map((c) => c.session), ["before-end"]);
    assert.deepEqual(day2.conversations.map((c) => c.session).sort(), ["after-end", "exact-end"]);

    // Newly initialized empty replica must not short-circuit before primary due to fresh file mtime
    const home = join(dir, "home");
    const replicaDir = join(home, "Developer/conversation-archive-replica");
    const primaryDir = join(home, "Developer/conversation-archive");
    mkdirSync(replicaDir, { recursive: true });
    mkdirSync(primaryDir, { recursive: true });
    const emptyReplica = join(replicaDir, "archive.sqlite");
    const primary = join(primaryDir, "archive.sqlite");
    execFileSync("sqlite3", [emptyReplica, "CREATE TABLE messages (id TEXT PRIMARY KEY, source TEXT, session TEXT, role TEXT, text TEXT, metadata TEXT, observed_at TEXT);"]);
    execFileSync("sqlite3", [primary, `
      CREATE TABLE messages (id TEXT PRIMARY KEY, source TEXT, session TEXT, role TEXT, text TEXT, metadata TEXT, observed_at TEXT);
      INSERT INTO messages VALUES ('p1','claude','primary-hit','user','From primary after empty replica','{"timestamp":"2026-11-22T12:00:00Z"}','2026-11-22T12:00:00Z');
    `]);
    process.env.HOME = home;
    const discovered = readArchiveConversations(
      { start: new Date("2026-11-22T00:00:00.000Z"), end: new Date("2026-11-23T00:00:00.000Z") },
      { includeArchiveConversations: true, now: new Date("2026-11-23T12:00:00Z") },
    );
    assert.equal(discovered.status.dbPath, primary);
    assert.deepEqual(discovered.conversations.map((c) => c.session), ["primary-hit"]);
  } finally {
    process.env.HOME = previousHome;
    if (previousArchiveOptIn === undefined) delete process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE;
    else process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE = previousArchiveOptIn;
    if (previousArchiveDb === undefined) delete process.env.ORACLE_CONVERSATION_ARCHIVE_DB;
    else process.env.ORACLE_CONVERSATION_ARCHIVE_DB = previousArchiveDb;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readArchiveConversations reports replica staleness even when the window is empty", (t) => {
  if (!hasSqlite3Cli()) {
    t.skip("sqlite3 CLI not available");
    return;
  }
  const dir = makeTempDir();
  try {
    const db = join(dir, "archive.sqlite");
    execFileSync("sqlite3", [db, `
      CREATE TABLE messages (id TEXT PRIMARY KEY, source TEXT, session TEXT, role TEXT, text TEXT, metadata TEXT, observed_at TEXT);
      INSERT INTO messages VALUES ('old','mac','old-session','user','Outside the requested window','{}','2026-11-20T12:00:00Z');
    `]);
    const archive = readArchiveConversations(
      { start: "2026-11-22T00:00:00Z", end: "2026-11-22T23:59:59Z" },
      { archiveDbPath: db, includeArchiveConversations: true, now: new Date("2026-11-23T12:00:00Z") },
    );
    assert.equal(archive.conversations.length, 0);
    assert.equal(archive.status.messages, 0);
    assert.equal(archive.status.staleHours, 72);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("public research prompts preserve 1800 characters and global briefs use runs/global", () => {
  const prompt = `Compare public systems and benchmarks ${"with reproducible tradeoffs ".repeat(70)}`.slice(0, 1800);
  assert.equal(sanitizePublicResearchPrompt(prompt).length, 1800);
  const dir = makeTempDir();
  try {
    const result = writeBrief({
      runsDir: join(dir, "runs"),
      ticket: { id: "global-test", lane: "night-research", repo: null, ghRepo: null },
      decision: { provider: "gemini", reasons: [] },
      model: "deep-research-preview-04-2026",
      usage: {}, costUsd: 0, text: "VERDICT: global",
    });
    assert.equal(result.dir, join(dir, "runs", "global", "global-test"));
    assert.ok(existsSync(join(result.dir, "brief.md")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
