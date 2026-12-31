import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { effectiveLedgerEntries } from "../src/ledger.mjs";
import { DEFAULT_ROUNDTABLE_MAX_TOKENS, MAX_ROUNDTABLE_MAX_TOKENS, analyzeRoundtableInputBudget, buildAdjudicationPrompt, buildRoundtablePrompt, classifyRoundtableFailure, collectFreshRemoteFiles, estimateTokens, resolveRoundtableMaxTokens, resolveRoundtableTimeoutMs, roundtableRefusal, runRoundtable, synthesizeRoundtable } from "../src/roundtable/run.mjs";
import { call as geminiCall } from "../src/providers/gemini.mjs";
import { ticketFrom } from "../src/cli.mjs";

test("roundtable is refused from oracle ask and queue", () => {
  assert.match(roundtableRefusal({ lane: "roundtable" }), /oracle roundtable/);
  assert.equal(roundtableRefusal({ lane: "diff-audit" }), null);
  assert.throws(() => ticketFrom("roundtable", { file: ["src/a.mjs"] }), /oracle roundtable/);
});

test("collectFreshRemoteFiles reads fresh origin/main SHA, ignores dirty working tree / unpushed commits, and blocks traversal", () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-roundtable-git-"));
  try {
    const bare = join(root, "remote.git");
    const cloneA = join(root, "clone-a");
    const cloneB = join(root, "clone-b");
    execFileSync("git", ["init", "--bare", "--initial-branch=main", bare], { stdio: "ignore" });
    execFileSync("git", ["clone", bare, cloneA], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneA, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneA, "config", "user.email", "t@e"], { stdio: "ignore" });
    mkdirSync(join(cloneA, "src"), { recursive: true });
    writeFileSync(join(cloneA, "src", "state.ts"), "export const v = 1;\n");
    execFileSync("git", ["-C", cloneA, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneA, "commit", "-m", "v1"], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneA, "push", "-u", "origin", "main"], { stdio: "ignore" });

    // Local checkout B stays on v1 with dirty working tree AND unpushed commit, while A pushes v2 to origin/main.
    execFileSync("git", ["clone", bare, cloneB], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneB, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneB, "config", "user.email", "t@e"], { stdio: "ignore" });
    writeFileSync(join(cloneB, "src", "state.ts"), "export const v = 999; // unpushed local\n");
    execFileSync("git", ["-C", cloneB, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneB, "commit", "-m", "unpushed"], { stdio: "ignore" });
    writeFileSync(join(cloneB, "src", "state.ts"), "export const v = -1; // dirty working tree\n");

    writeFileSync(join(cloneA, "src", "state.ts"), "export const v = 2;\n");
    execFileSync("git", ["-C", cloneA, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneA, "commit", "-m", "v2"], { stdio: "ignore" });
    execFileSync("git", ["-C", cloneA, "push", "origin", "main"], { stdio: "ignore" });
    const remoteSha = execFileSync("git", ["-C", cloneA, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    const snap = collectFreshRemoteFiles({ repo: cloneB, base: "main", files: ["./src/state.ts"] });
    assert.equal(snap.baseSha, remoteSha);
    assert.equal(snap.fileContents.length, 1);
    assert.equal(snap.fileContents[0].file, "src/state.ts");
    assert.equal(snap.fileContents[0].content, "export const v = 2;\n");

    assert.throws(() => collectFreshRemoteFiles({ repo: cloneB, files: ["../secret.txt"] }), /traversal/);
    assert.throws(() => collectFreshRemoteFiles({ repo: cloneB, files: ["/etc/passwd"] }), /repo-relative/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runRoundtable runs all 3 frontier profiles concurrently, prices multipliers accurately, excludes open GitHub work, and adjudicates consensus", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-roundtable-run-"));
  try {
    const ledger = [];
    const briefs = [];
    const cfg = loadConfig({ env: { ORACLE_IGNORE_USER_CONFIG: "1" } });
    const calls = [];

    const out = await runRoundtable({
      repo: root,
      ghRepo: "example-org/payments",
      base: "main",
      files: ["src/checkout.ts"],
      question: "Find async races",
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: (_c, p) => ({ value: `key-${p}`, source: "test" }),
        collectFreshRemoteFiles: () => ({
          base: "main",
          baseSha: "abc1234567890def",
          fileContents: [{ file: "src/checkout.ts", content: "async function lookup() {}", bytes: 26, truncated: false }],
        }),
        fetchOpenGithubWork: () => ({
          openPrs: [{ number: 132, title: "fix(authorize-net): guard lookup/payPage", headRefName: "fix/guards" }],
          openIssues: [{ number: 99, title: "tracked item" }],
          skipped: null,
        }),
        callProvider: async (provider, _pcfg, _keyVal, payload) => {
          calls.push({ provider, payload });
          if (payload.op === "roundtable-adjudicate") {
            return {
              ok: true,
              usage: { input: 5000, cachedInput: 0, output: 500 },
              json: {
                consensus_groups: [
                  {
                    finding_ids: ["F1", "F3"],
                    severity: "high",
                    location: "src/checkout.ts:42",
                    title: "Stale snapshot race",
                    interleaving: "paid arrives during async tries lookup before store write",
                    suggested_guard: "re-read store and check monotonic state",
                    rationale: "OpenAI F1 and Anthropic F3 describe the same mid-await stale snapshot race.",
                  },
                ],
                notes: "F2 is distinct",
              },
            };
          }
          if (provider === "openai") {
            return {
              ok: true,
              usage: { input: 10000, cachedInput: 0, output: 1000 },
              json: {
                verdict: "One high race",
                states: ["idle", "paid"],
                invariants: ["never expired when paid"],
                findings: [
                  { severity: "high", location: "src/checkout.ts:42", title: "Stale snapshot", interleaving: "await tries overwrites", suggested_guard: "re-read store" },
                  { severity: "low", location: "src/checkout.ts:120", title: "Minor counter", interleaving: "retry skew", suggested_guard: "assert monotonic" },
                ],
                skipped: "nothing",
              },
            };
          }
          if (provider === "anthropic") {
            return {
              ok: true,
              usage: { input: 10000, cachedInput: 0, output: 1000 },
              json: {
                verdict: "Same high race",
                states: ["idle", "paid"],
                invariants: ["never expired when paid"],
                findings: [
                  { severity: "high", location: "src/checkout.ts:45", title: "Stale snapshot race", interleaving: "paid arrives mid-await", suggested_guard: "InvNoExpired" },
                ],
                skipped: "nothing",
              },
            };
          }
          return {
            ok: true,
            usage: { input: 10000, cachedInput: 0, output: 1000 },
            json: {
              verdict: "Clean",
              states: ["idle"],
              invariants: ["safe"],
              findings: [],
              skipped: "nothing",
            },
          };
        },
        writeBrief: (b) => {
          const dir = join(root, "briefs", b.ticket.id);
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "brief.md"), b.text);
          briefs.push({ ...b, dir });
          return { dir };
        },
        newId: () => "20261125-100000-rt01",
      },
    });

    assert.equal(out.ok, true);
    assert.equal(out.results.length, 3);
    assert.equal(ledger.length, 4); // 3 audit rows + 1 adjudicate row
    const oai = calls.find((c) => c.provider === "openai" && c.payload.op !== "roundtable-adjudicate");
    const ant = calls.find((c) => c.provider === "anthropic");
    const gem = calls.find((c) => c.provider === "gemini");
    assert.equal(oai.payload.model, "gpt-6.3-astra");
    assert.equal(oai.payload.serviceTier, "fast");
    assert.equal(ant.payload.model, "claude-fable-5-2");
    assert.equal(ant.payload.speed, "fast");
    assert.equal(gem.payload.model, "gemini-4-carbon");
    assert.equal(gem.payload.thinkingLevel, "medium");
    assert.deepEqual(cfg.roundtable.profiles.gemini, { model: "gemini-4-carbon", thinkingLevel: "medium" });
    assert.deepEqual(cfg.providers.gemini.prices["gemini-4-carbon"], { input: 4, cachedInput: 0.2, output: 20, perSearch: 0.014 });
    assert.ok(oai.payload.user.includes("#132: fix(authorize-net): guard lookup/payPage"));

    // Verify 2x multiplier applied to gpt-6.3-astra (fast) and claude-fable-5-2 (fast), 1x on gemini-4-carbon, plus adjudicator cost
    const lOai = ledger.find((e) => e.provider === "openai" && e.phase !== "adjudicate");
    const lAdj = ledger.find((e) => e.phase === "adjudicate");
    const lAnt = ledger.find((e) => e.provider === "anthropic");
    const lGem = ledger.find((e) => e.provider === "gemini");
    const expectedOaiCost = ((10000 / 1e6) * 8 + (1000 / 1e6) * 40) * 2;
    const expectedAdjCost = ((5000 / 1e6) * 8 + (500 / 1e6) * 40) * 2;
    const expectedGemCost = (10000 / 1e6) * 4 + (1000 / 1e6) * 20;
    assert.ok(Math.abs(lOai.costUsd - expectedOaiCost) < 1e-7);
    assert.ok(Math.abs(lAdj.costUsd - expectedAdjCost) < 1e-7);
    assert.ok(Math.abs(lAnt.costUsd - expectedOaiCost) < 1e-7);
    assert.ok(Math.abs(lGem.costUsd - expectedGemCost) < 1e-7);

    assert.equal(out.synthesis.consensus.length, 1);
    assert.deepEqual(out.synthesis.consensus[0].providers, ["openai", "anthropic"]);
    assert.equal(out.synthesis.single.length, 1);
    const md = readFileSync(join(briefs[0].dir, "brief.md"), "utf8");
    assert.ok(md.includes("CONSENSUS (openai+anthropic)"));
    assert.ok(md.includes("await tries overwrites"));
    assert.ok(md.includes("paid arrives mid-await"));
    assert.ok(readFileSync(join(briefs[0].dir, "raw-openai.json"), "utf8").includes("Stale snapshot"));
    assert.ok(readFileSync(join(briefs[0].dir, "raw-adjudicate-openai.json"), "utf8").includes("consensus_groups"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runRoundtable honors closures, Gemini monthly cap + reserve, closes quota-refused providers without aborting healthy peers, and supports dryRun + 0076173 state", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-roundtable-cap-"));
  try {
    const cfg = loadConfig({ env: { ORACLE_IGNORE_USER_CONFIG: "1" } });
    const closedList = [];
    const ledger = [];
    const now = new Date("2026-11-25T12:00:00Z");

    const baseDeps = {
      readClosures: () => ({ anthropic: { reason: "quota", until: "2026-12-03T00:00:00Z" } }),
      readLedger: () => [{ at: "2026-11-20T00:00:00Z", provider: "gemini", costUsd: 496 }], // 496 + $5 reserve >= $500 cap!
      appendLedger: (e) => ledger.push(e),
      closeProvider: (p, r, u) => closedList.push({ p, r, u }),
      now: () => now,
      resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
      collectFreshRemoteFiles: () => ({ base: "main", baseSha: "deadbeef1234", fileContents: [{ file: "a.ts", content: "x", bytes: 1, truncated: false }] }),
      fetchOpenGithubWork: () => ({ openPrs: [], openIssues: [], skipped: null }),
      writeBrief: (b) => { const d = join(root, "briefs", b.ticket.id); mkdirSync(d, { recursive: true }); return { dir: d }; },
      newId: () => "20261125-100100-rt02",
    };

    const dry = await runRoundtable({ repo: root, files: ["a.ts"], providers: ["openai", "anthropic", "gemini", "gemini"], subFallback: false, dryRun: true, cfg, deps: baseDeps });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.planned.map((p) => p.provider), ["openai"]);
    assert.equal(dry.skippedProviders.length, 2); // anthropic + deduplicated gemini (counted once!)

    const live = await runRoundtable({
      repo: root,
      files: ["a.ts"],
      subFallback: false,
      cfg,
      deps: {
        ...baseDeps,
        callProvider: async () => ({ ok: false, status: 429, error: '{"error":{"type":"insufficient_quota"}}' }),
      },
    });
    assert.equal(live.ok, false);
    assert.equal(closedList.length, 1);
    assert.equal(closedList[0].p, "openai");
    assert.equal(ledger.at(-1).refusal, true);
    assert.equal(effectiveLedgerEntries([{ id: "1", at: "2026-11-24T00:00:00Z", lane: "roundtable", provider: "gemini", costUsd: 496 }]).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("roundtable deduplicates repeated providers and never merges unrelated nearby findings or same-provider findings (including on adjudicator failure)", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-roundtable-dedupe-"));
  try {
    const cfg = loadConfig({ env: { ORACLE_IGNORE_USER_CONFIG: "1" } });
    const ledger = [];
    const dispatches = [];
    const keyLookups = [];

    const runWithAdjudicator = async (adjResult) => {
      ledger.length = 0;
      dispatches.length = 0;
      keyLookups.length = 0;
      return runRoundtable({
        repo: root,
        ghRepo: "example-org/demo",
        providers: ["openai", "openai", "anthropic", "openai", "gemini", "gemini"],
        files: ["src/state.ts"],
        cfg,
        deps: {
          readLedger: () => ledger,
          appendLedger: (e) => ledger.push(e),
          readClosures: () => ({}),
          resolveKey: (_c, p) => { keyLookups.push(p); return { value: `k-${p}`, source: "test" }; },
          collectFreshRemoteFiles: () => ({ base: "main", baseSha: "cafebabe1234", fileContents: [{ file: "src/state.ts", content: "let x = 0;", bytes: 10, truncated: false }] }),
          fetchOpenGithubWork: () => ({ openPrs: [], openIssues: [], skipped: null }),
          callProvider: async (provider, _pcfg, _k, payload) => {
            dispatches.push({ provider, op: payload.op ?? "audit" });
            if (payload.op === "roundtable-adjudicate") return adjResult;
            if (provider === "openai") {
              return {
                ok: true,
                usage: { input: 1000, cachedInput: 0, output: 100 },
                json: {
                  verdict: "Two distinct openai bugs",
                  states: ["s1"],
                  invariants: ["i1"],
                  findings: [
                    { severity: "high", location: "src/state.ts:42", title: "Stale write race", interleaving: "worker A overwrites after await", suggested_guard: "CAS version" },
                    { severity: "medium", location: "src/state.ts:43", title: "Lost close wakeup", interleaving: "close runs before wait", suggested_guard: "notify before close" },
                  ],
                  skipped: "nothing",
                },
              };
            }
            if (provider === "anthropic") {
              return {
                ok: true,
                usage: { input: 1000, cachedInput: 0, output: 100 },
                json: {
                  verdict: "Distinct eviction bug",
                  states: ["s1"],
                  invariants: ["i2"],
                  findings: [
                    { severity: "high", location: "src/state.ts:45", title: "Unrelated cache eviction bug", interleaving: "FIFO evicts active key before commit", suggested_guard: "pin active key" },
                  ],
                  skipped: "nothing",
                },
              };
            }
            return {
              ok: true,
              usage: { input: 1000, cachedInput: 0, output: 100 },
              json: { verdict: "Clean", states: ["s1"], invariants: ["i1"], findings: [], skipped: "nothing" },
            };
          },
          writeBrief: (b) => {
            const d = join(root, "briefs", b.ticket.id);
            mkdirSync(d, { recursive: true });
            writeFileSync(join(d, "brief.md"), b.text);
            return { dir: d };
          },
          newId: () => "20261125-100200-rt03",
        },
      });
    };

    // Case 1: Adjudicator tries bogus same-provider group [F1,F2]; synthesizeRoundtable rejects it and keeps all 3 nearby findings separate.
    const out1 = await runWithAdjudicator({
      ok: true,
      usage: { input: 2000, cachedInput: 0, output: 200 },
      json: {
        consensus_groups: [
          {
            finding_ids: ["F1", "F2"],
            severity: "high",
            location: "src/state.ts:42",
            title: "Bogus same-provider merge",
            interleaving: "should be rejected",
            suggested_guard: "ignored",
            rationale: "bogus",
          },
        ],
        notes: "F1 (:42 stale-write) and F3 (:45 eviction) are distinct causes despite proximity.",
      },
    });
    assert.deepEqual(keyLookups, ["openai", "anthropic", "gemini"]);
    assert.deepEqual(dispatches.filter((d) => d.op === "audit").map((d) => d.provider), ["openai", "anthropic", "gemini"]);
    assert.equal(out1.synthesis.consensus.length, 0);
    assert.equal(out1.synthesis.single.length, 3);
    const md1 = readFileSync(join(out1.brief.dir, "brief.md"), "utf8");
    assert.ok(md1.includes("worker A overwrites after await"));
    assert.ok(md1.includes("close runs before wait"));
    assert.ok(md1.includes("FIFO evicts active key before commit"));
    assert.ok(!md1.includes("CONSENSUS"));
    assert.equal(ledger.filter((e) => e.phase !== "adjudicate").length, 3);

    // Case 2: Adjudicator error degrades gracefully without crashing or fabricating consensus.
    const out2 = await runWithAdjudicator({ ok: false, status: 500, error: "upstream error" });
    assert.equal(out2.ok, true);
    assert.equal(out2.synthesis.consensus.length, 0);
    assert.equal(out2.synthesis.single.length, 3);
    const md2 = readFileSync(join(out2.brief.dir, "brief.md"), "utf8");
    assert.ok(md2.includes("adjudication (upstream error)"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("roundtable rechecks fresh providerOpen before adjudication when audit spend crosses Gemini cap or a peer closes mid-audit", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-roundtable-adj-admit-"));
  try {
    const cfg = loadConfig({ env: { ORACLE_IGNORE_USER_CONFIG: "1" } });
    const now = new Date("2026-11-25T12:00:00Z");
    const dispatches = [];
    // Gemini starts at $494.90 (< $495 cap-after-reserve), so initial admission passes.
    // Audit uses 80,000 uncached input tokens @ $4/1M + 4,000 output @ $20/1M = $0.40 -> pushes Gemini to $495.30 (>= $495),
    // so fresh providerOpen("gemini") rejects Gemini for adjudication and routes adjudication to OpenAI instead.
    const ledger = [{ id: "prior-gem", at: "2026-11-20T00:00:00Z", provider: "gemini", costUsd: 494.9 }];
    let closures = {};

    const out = await runRoundtable({
      repo: root,
      ghRepo: "example-org/demo",
      providers: ["gemini", "openai"],
      files: ["src/state.ts"],
      cfg,
      deps: {
        now: () => now,
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => closures,
        resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
        collectFreshRemoteFiles: () => ({ base: "main", baseSha: "abc1234567890def", fileContents: [{ file: "src/state.ts", content: "let x = 0;", bytes: 10, truncated: false }] }),
        fetchOpenGithubWork: () => ({ openPrs: [], openIssues: [], skipped: null }),
        callProvider: async (provider, _pcfg, _k, payload) => {
          dispatches.push({ provider, op: payload.op ?? "audit" });
          if (payload.op === "roundtable-adjudicate") {
            return {
              ok: true,
              usage: { input: 1000, cachedInput: 0, output: 100 },
              json: {
                consensus_groups: [
                  {
                    finding_ids: ["F1", "F2"],
                    severity: "high",
                    location: "src/state.ts:42",
                    title: "Shared race",
                    interleaving: "concurrent mutation",
                    suggested_guard: "mutex",
                    rationale: "both describe the same race",
                  },
                ],
                notes: "confirmed",
              },
            };
          }
          if (provider === "gemini") {
            return {
              ok: true,
              usage: { input: 80_000, cachedInput: 0, output: 4_000 }, // $0.30 -> $95.20 total
              json: {
                verdict: "Race",
                states: ["s1"],
                invariants: ["i1"],
                findings: [{ severity: "high", location: "src/state.ts:42", title: "Race A", interleaving: "a then b", suggested_guard: "guard" }],
                skipped: "nothing",
              },
            };
          }
          return {
            ok: true,
            usage: { input: 1000, cachedInput: 0, output: 100 },
            json: {
              verdict: "Race",
              states: ["s1"],
              invariants: ["i1"],
              findings: [{ severity: "high", location: "src/state.ts:42", title: "Race B", interleaving: "a then b", suggested_guard: "guard" }],
              skipped: "nothing",
            },
          };
        },
        writeBrief: (b) => {
          const d = join(root, "briefs", b.ticket.id);
          mkdirSync(d, { recursive: true });
          writeFileSync(join(d, "brief.md"), b.text);
          return { dir: d };
        },
        newId: () => "20261125-100400-rt05",
      },
    });

    assert.equal(out.adjudication.provider, "openai", "Gemini ($495.30 >= $495 cap-after-reserve) must be skipped for adjudication in favor of OpenAI");
    assert.deepEqual(dispatches.find((d) => d.op === "roundtable-adjudicate"), { provider: "openai", op: "roundtable-adjudicate" });
    assert.equal(out.synthesis.consensus.length, 1);

    // Also prove: if OpenAI closes mid-audit while Gemini also crossed its cap, adjudication is skipped cleanly and all findings remain in `single`.
    dispatches.length = 0;
    ledger.length = 0;
    ledger.push({ id: "prior-gem", at: "2026-11-20T00:00:00Z", provider: "gemini", costUsd: 494.9 });
    closures = {};
    const outNone = await runRoundtable({
      repo: root,
      ghRepo: "example-org/demo",
      providers: ["gemini", "openai"],
      files: ["src/state.ts"],
      subFallback: false,
      cfg,
      deps: {
        now: () => now,
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => closures,
        resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
        collectFreshRemoteFiles: () => ({ base: "main", baseSha: "abc1234567890def", fileContents: [{ file: "src/state.ts", content: "let x = 0;", bytes: 10, truncated: false }] }),
        fetchOpenGithubWork: () => ({ openPrs: [], openIssues: [], skipped: null }),
        callProvider: async (provider, _pcfg, _k, payload) => {
          dispatches.push({ provider, op: payload.op ?? "audit" });
          if (provider === "openai") closures = { openai: { reason: "quota", until: "2026-12-01T00:00:00Z" } };
          return {
            ok: true,
            usage: { input: 80_000, cachedInput: 0, output: 4_000 },
            json: {
              verdict: "Race",
              states: ["s1"],
              invariants: ["i1"],
              findings: [{ severity: "high", location: "src/state.ts:42", title: `Race ${provider}`, interleaving: "interleaving", suggested_guard: "guard" }],
              skipped: "nothing",
            },
          };
        },
        writeBrief: (b) => {
          const d = join(root, "briefs", b.ticket.id);
          mkdirSync(d, { recursive: true });
          writeFileSync(join(d, "brief.md"), b.text);
          return { dir: d };
        },
        newId: () => "20261125-100500-rt06",
      },
    });
    assert.equal(dispatches.some((d) => d.op === "roundtable-adjudicate"), false);
    assert.match(outNone.adjudication.skipped, /^no provider open for adjudication/);
    assert.equal(outNone.synthesis.consensus.length, 0);
    assert.equal(outNone.synthesis.single.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real e2e worker.mjs subprocesses + real CLI dry-run + real loopback HTTP servers isolate credentials and adjudicate consensus", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-roundtable-worker-e2e-"));
  let server = null;
  try {
    const bare = join(root, "origin.git");
    const clone = join(root, "repo");
    execFileSync("git", ["init", "--bare", "--initial-branch=main", bare], { stdio: "ignore" });
    execFileSync("git", ["clone", bare, clone], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "config", "user.email", "t@e"], { stdio: "ignore" });
    mkdirSync(join(clone, "src"), { recursive: true });
    writeFileSync(join(clone, "src", "state.ts"), "export async function step(s) { return s; }\n");
    execFileSync("git", ["-C", clone, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "commit", "-m", "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "push", "-u", "origin", "main"], { stdio: "ignore" });

    const seenReqs = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : {};
        seenReqs.push({
          url: req.url,
          authorization: req.headers.authorization ?? null,
          xApiKey: req.headers["x-api-key"] ?? null,
          xGoogKey: req.headers["x-goog-api-key"] ?? null,
        });
        if (req.url === "/v1/responses") {
          const isAdj = String(parsed.instructions ?? "").includes("adjudicate independent state-machine");
          const jsonOut = isAdj
            ? {
                consensus_groups: [
                  {
                    finding_ids: ["F1", "F3"],
                    severity: "high",
                    location: "src/state.ts:42",
                    title: "Confirmed stale-write race",
                    interleaving: "concurrent step() clobbers update during await",
                    suggested_guard: "CAS guard on state version",
                    rationale: "OpenAI F1 and Anthropic F3 match the exact same stale-write interleaving.",
                  },
                ],
                notes: "F2 (eviction) and F4 (retry leak) are independent.",
              }
            : {
                verdict: "OpenAI found stale write and eviction bug",
                states: ["idle", "pending"],
                invariants: ["version monotonic"],
                findings: [
                  { severity: "high", location: "src/state.ts:42", title: "Stale write over await", interleaving: "T1 reads v1, awaits, overwrites v2", suggested_guard: "compare-and-swap version" },
                  { severity: "medium", location: "src/state.ts:44", title: "FIFO cache evicts active key", interleaving: "cache reaches cap while key active", suggested_guard: "exclude active keys from eviction" },
                ],
                skipped: "nothing",
              };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(jsonOut) }] }],
            usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 200 }, output_tokens: 150 },
          }));
          return;
        }
        if (req.url === "/v1/messages") {
          const jsonOut = {
            verdict: "Anthropic found matching stale write",
            states: ["idle", "pending"],
            invariants: ["version monotonic"],
            findings: [
              { severity: "high", location: "src/state.ts:43", title: "Concurrent update lost across await", interleaving: "Async gap allows stale snapshot overwrite", suggested_guard: "InvMonotonicVersion" },
            ],
            skipped: "nothing",
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            stop_reason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(jsonOut) }],
            usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 120 },
          }));
          return;
        }
        if (req.url.startsWith("/v1beta/models/") && req.url.endsWith(":generateContent")) {
          const jsonOut = {
            verdict: "Gemini found retry counter bug",
            states: ["idle"],
            invariants: ["bounded retries"],
            findings: [
              { severity: "low", location: "src/state.ts:46", title: "Retry count resets on transient error", interleaving: "retry resets counter after transient error", suggested_guard: "track total attempts" },
            ],
            skipped: "nothing",
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(jsonOut) }] } }],
            usageMetadata: { promptTokenCount: 800, cachedContentTokenCount: 0, candidatesTokenCount: 90, thoughtsTokenCount: 10 },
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
    const out = await runRoundtable({
      repo: clone,
      ghRepo: "example-org/demo",
      base: "main",
      files: ["src/state.ts"],
      providers: ["openai", "openai", "anthropic", "gemini"],
      includeGithub: false,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: (_c, p) => ({ value: `secret-${p}-token`, source: "test" }),
        writeBrief: (b) => {
          const d = join(root, "briefs", b.ticket.id);
          mkdirSync(d, { recursive: true });
          writeFileSync(join(d, "brief.md"), b.text);
          return { dir: d };
        },
        newId: () => "20261125-100300-rt04",
      },
    });

    assert.equal(out.ok, true);
    assert.equal(out.results.length, 3);
    assert.equal(seenReqs.length, 4); // 3 real worker.mjs audits + 1 real worker.mjs adjudication
    const oaiReqs = seenReqs.filter((r) => r.url === "/v1/responses");
    const antReqs = seenReqs.filter((r) => r.url === "/v1/messages");
    const gemReqs = seenReqs.filter((r) => r.url.startsWith("/v1beta/models/"));
    assert.equal(oaiReqs.length, 2);
    assert.equal(antReqs.length, 1);
    assert.equal(gemReqs.length, 1);
    for (const r of oaiReqs) {
      assert.equal(r.authorization, "Bearer secret-openai-token");
      assert.equal(r.xApiKey, null);
      assert.equal(r.xGoogKey, null);
    }
    assert.equal(antReqs[0].xApiKey, "secret-anthropic-token");
    assert.equal(antReqs[0].authorization, null);
    assert.equal(gemReqs[0].xGoogKey, "secret-gemini-token");
    assert.equal(gemReqs[0].authorization, null);

    // Nearby unrelated findings (:44 and :46) stayed separate; F1 + F3 formed consensus with BOTH explanations in brief.md
    assert.equal(out.synthesis.consensus.length, 1);
    assert.deepEqual(out.synthesis.consensus[0].providers, ["openai", "anthropic"]);
    assert.equal(out.synthesis.single.length, 2);
    const md = readFileSync(join(out.brief.dir, "brief.md"), "utf8");
    assert.ok(md.includes("CONSENSUS (openai+anthropic)"));
    assert.ok(md.includes("T1 reads v1, awaits, overwrites v2"));
    assert.ok(md.includes("Async gap allows stale snapshot overwrite"));
    assert.ok(md.includes("FIFO cache evicts active key"));
    assert.ok(md.includes("Retry count resets on transient error"));
    assert.ok(readFileSync(join(out.brief.dir, "raw-adjudicate-openai.json"), "utf8").includes("Confirmed stale-write race"));

    // Shipped bin/oracle CLI entrypoint in --dry-run --json mode with duplicate providers
    const cliOut = execFileSync(
      process.execPath,
      [join(process.cwd(), "bin", "oracle"), "roundtable", "--repo", clone, "--file", "src/state.ts", "--providers", "openai,openai,anthropic", "--no-github", "--dry-run", "--json"],
      { encoding: "utf8" },
    );
    const cliParsed = JSON.parse(cliOut);
    assert.equal(cliParsed.dryRun, true);
    assert.deepEqual(cliParsed.planned.map((p) => p.provider), ["openai", "anthropic"]);
  } finally {
    server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("roundtable uses 65536/16384 output token headroom, classifies thinking_budget_exhausted vs max_tokens_truncated, and keeps ordinary invalid JSON separate", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-roundtable-thinking-"));
  let server = null;
  try {
    const bare = join(root, "origin.git");
    const clone = join(root, "repo");
    execFileSync("git", ["init", "--bare", "--initial-branch=main", bare], { stdio: "ignore" });
    execFileSync("git", ["clone", bare, clone], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "config", "user.email", "t@e"], { stdio: "ignore" });
    mkdirSync(join(clone, "src"), { recursive: true });
    writeFileSync(join(clone, "src", "state.ts"), "export const s = 1;\n");
    execFileSync("git", ["-C", clone, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "commit", "-m", "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "push", "-u", "origin", "main"], { stdio: "ignore" });

    assert.equal(DEFAULT_ROUNDTABLE_MAX_TOKENS, 65_536);
    assert.equal(MAX_ROUNDTABLE_MAX_TOKENS, 128_000);
    assert.equal(buildRoundtablePrompt({}).maxTokens, 65_536);
    assert.equal(buildAdjudicationPrompt({}).maxTokens, 16_384);

    let mode = "freetpu-exhaustion";
    const seenMaxTokens = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : {};
        if (req.url === "/v1/responses") {
          seenMaxTokens.push({ provider: "openai", maxTokens: parsed.max_output_tokens });
          res.writeHead(200, { "content-type": "application/json" });
          if (mode === "freetpu-exhaustion") {
            const okOut = { verdict: "Found race", states: ["s0"], invariants: ["i0"], findings: [], skipped: "nothing" };
            res.end(JSON.stringify({
              status: "completed",
              output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(okOut) }] }],
              usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100 },
            }));
          } else if (mode === "empty-without-details") {
            res.end(JSON.stringify({
              status: "incomplete",
              incomplete_details: { reason: "max_output_tokens" },
              output: [],
              usage: { input_tokens: 1000, output_tokens: 65536 },
            }));
          } else {
            res.end(JSON.stringify({
              status: "incomplete",
              incomplete_details: { reason: "max_output_tokens" },
              output: [],
              usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 65536, output_tokens_details: { reasoning_tokens: 65536 } },
            }));
          }
          return;
        }
        if (req.url === "/v1/messages") {
          seenMaxTokens.push({ provider: "anthropic", maxTokens: parsed.max_tokens });
          res.writeHead(200, { "content-type": "application/json" });
          if (mode === "freetpu-exhaustion") {
            res.end(JSON.stringify({
              stop_reason: "max_tokens",
              content: [],
              usage: {
                input_tokens: 71423,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                output_tokens: 65536,
                output_tokens_details: { thinking_tokens: 65536 },
              },
            }));
          } else if (mode === "empty-without-details") {
            res.end(JSON.stringify({
              stop_reason: "max_tokens",
              content: [],
              usage: { input_tokens: 71423, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 65536 },
            }));
          } else {
            res.end(JSON.stringify({
              stop_reason: "end_turn",
              content: [{ type: "text", text: "{bad json" }],
              usage: { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 20 },
            }));
          }
          return;
        }
        if (req.url.startsWith("/v1beta/models/") && req.url.endsWith(":generateContent")) {
          seenMaxTokens.push({ provider: "gemini", maxTokens: parsed.generationConfig?.maxOutputTokens });
          res.writeHead(200, { "content-type": "application/json" });
          if (mode === "freetpu-exhaustion") {
            res.end(JSON.stringify({
              candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [] } }],
              usageMetadata: { promptTokenCount: 60128, cachedContentTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 65536 },
            }));
          } else {
            res.end(JSON.stringify({
              candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "{\"verdict\":\"partial" }] } }],
              usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 0, candidatesTokenCount: 50, thoughtsTokenCount: 100 },
            }));
          }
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
    const briefs = [];
    const ledger = [];
    const makeRun = (id) => runRoundtable({
      repo: clone,
      ghRepo: "example-org/demo",
      base: "main",
      files: ["src/state.ts"],
      includeGithub: false,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
        writeBrief: (b) => {
          const d = join(root, "briefs", b.ticket.id);
          mkdirSync(d, { recursive: true });
          writeFileSync(join(d, "brief.md"), b.text);
          briefs.push({ ...b, dir: d });
          return { dir: d };
        },
        newId: () => id,
      },
    });

    const r1 = await makeRun("20261125-190001-t01");
    assert.equal(r1.ok, true);
    assert.deepEqual(seenMaxTokens.sort((a, b) => a.provider.localeCompare(b.provider)), [
      { provider: "anthropic", maxTokens: 65536 },
      { provider: "gemini", maxTokens: 65536 },
      { provider: "openai", maxTokens: 65536 },
    ]);
    const ant1 = r1.results.find((r) => r.provider === "anthropic");
    const gem1 = r1.results.find((r) => r.provider === "gemini");
    assert.equal(ant1.errorCode, "thinking_budget_exhausted");
    assert.match(ant1.error, /thinking_budget_exhausted/);
    assert.equal(gem1.errorCode, "thinking_budget_exhausted");
    assert.match(gem1.error, /thinking_budget_exhausted/);
    assert.equal(ledger.find((e) => e.id === "20261125-190001-t01-anthropic").errorCode, "thinking_budget_exhausted");
    assert.equal(ledger.find((e) => e.id === "20261125-190001-t01-gemini").errorCode, "thinking_budget_exhausted");
    assert.equal(briefs[0].extra.providers.find((p) => p.provider === "anthropic").errorCode, "thinking_budget_exhausted");
    const md1 = readFileSync(join(r1.brief.dir, "brief.md"), "utf8");
    assert.match(md1, /\| anthropic \| claude-fable-5-2 \| thinking_budget_exhausted \|/);
    assert.match(md1, /\| gemini \| gemini-4-carbon \| thinking_budget_exhausted \|/);

    mode = "mixed-truncation-vs-json";
    const r2 = await makeRun("20261125-190002-t02");
    assert.equal(r2.ok, false);
    const oai2 = r2.results.find((r) => r.provider === "openai");
    const ant2 = r2.results.find((r) => r.provider === "anthropic");
    const gem2 = r2.results.find((r) => r.provider === "gemini");
    assert.equal(oai2.errorCode, "thinking_budget_exhausted");
    assert.equal(gem2.errorCode, "max_tokens_truncated");
    assert.equal(ant2.errorCode, null);
    assert.equal(ant2.error, "response was not valid JSON");

    // Empty response at max_tokens/max_output_tokens WITHOUT thinking/reasoning token details still classifies as thinking_budget_exhausted through real workers.
    mode = "empty-without-details";
    const r3 = await makeRun("20261125-190003-t02b");
    assert.equal(r3.ok, false);
    const oai3 = r3.results.find((r) => r.provider === "openai");
    const ant3 = r3.results.find((r) => r.provider === "anthropic");
    assert.equal(oai3.errorCode, "thinking_budget_exhausted");
    assert.equal(ant3.errorCode, "thinking_budget_exhausted");
    assert.match(ant3.error, /thinking_budget_exhausted/);
    assert.equal(ledger.find((e) => e.id === "20261125-190003-t02b-anthropic").errorCode, "thinking_budget_exhausted");
    assert.match(readFileSync(join(r3.brief.dir, "brief.md"), "utf8"), /\| anthropic \| claude-fable-5-2 \| thinking_budget_exhausted \|/);

    // Raw response with no explicit usage details and an overriding max_tokens_truncated errorCode still recovers thinking_budget_exhausted on empty cap.
    const rawCapOnly = classifyRoundtableFailure({ ok: true, text: "", errorCode: "max_tokens_truncated", usage: { output: 16_000 }, meta: { stopReason: "max_tokens" } }, 16_000);
    assert.equal(rawCapOnly.errorCode, "thinking_budget_exhausted");
  } finally {
    server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("roundtable emits pre-flight input token warning and per-file breakdown above threshold without false alarms below threshold", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-roundtable-budget-warn-"));
  try {
    const bare = join(root, "origin.git");
    const clone = join(root, "repo");
    execFileSync("git", ["init", "--bare", "--initial-branch=main", bare], { stdio: "ignore" });
    execFileSync("git", ["clone", bare, clone], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "config", "user.email", "t@e"], { stdio: "ignore" });
    mkdirSync(join(clone, "src"), { recursive: true });
    writeFileSync(join(clone, "src", "emitter.cpp"), "int table_entry() { return 1; }\n".repeat(1800)); // ~59.4k chars
    writeFileSync(join(clone, "src", "emitter2.cpp"), "int table_two() { return 2; }\n".repeat(1900)); // ~58.9k chars
    writeFileSync(join(clone, "src", "emitter3.cpp"), "int table_three() { return 3; }\n".repeat(1700)); // ~54.4k chars
    writeFileSync(join(clone, "src", "device.cpp"), "int state_step() { return 0; }\n".repeat(400)); // ~12.4k chars -> ~3.1k est tokens
    execFileSync("git", ["-C", clone, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "commit", "-m", "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "push", "-u", "origin", "main"], { stdio: "ignore" });

    assert.equal(estimateTokens("abcd".repeat(10)), 10);
    const smallBudget = analyzeRoundtableInputBudget([{ file: "src/device.cpp", content: "a".repeat(10_000), bytes: 10_000, truncated: false }], { warnTokens: 40_000 });
    assert.equal(smallBudget.exceedsWarning, false);
    assert.equal(smallBudget.warning, null);

    const baseCfg = loadConfig();
    const cfg = { ...baseCfg, roundtable: { ...baseCfg.roundtable, warnInputTokens: 40_000 } };
    const dryLarge = await runRoundtable({
      repo: clone,
      files: ["src/device.cpp", "src/emitter.cpp", "src/emitter2.cpp", "src/emitter3.cpp"],
      dryRun: true,
      includeGithub: false,
      cfg,
      deps: { readClosures: () => ({}), readLedger: () => [] },
    });
    assert.equal(dryLarge.inputBudget.exceedsWarning, true);
    assert.equal(dryLarge.inputBudget.files[0].file, "src/emitter.cpp");
    assert.match(dryLarge.inputBudget.warning, /WARNING:.*src\/emitter\.cpp:.*src\/device\.cpp:/);

    const logs = [];
    const briefs = [];
    const liveLarge = await runRoundtable({
      repo: clone,
      files: ["src/device.cpp", "src/emitter.cpp", "src/emitter2.cpp", "src/emitter3.cpp"],
      providers: ["openai"],
      includeGithub: false,
      cfg,
      log: (m) => logs.push(m),
      deps: {
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: () => {},
        resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
        callProvider: async () => ({ ok: true, usage: { input: 1000, cachedInput: 0, output: 100 }, json: { verdict: "ok", states: [], invariants: [], findings: [], skipped: "nothing" } }),
        writeBrief: (b) => {
          const d = join(root, "briefs", b.ticket.id);
          mkdirSync(d, { recursive: true });
          writeFileSync(join(d, "brief.md"), b.text);
          briefs.push({ ...b, dir: d });
          return { dir: d };
        },
        newId: () => "20261125-190003-t03",
      },
    });
    assert.ok(logs.some((m) => m.includes("WARNING:") && m.includes("src/emitter.cpp")));
    const md = readFileSync(join(liveLarge.brief.dir, "brief.md"), "utf8");
    assert.match(md, /estimated input: ~\d+ tokens/);
    assert.match(md, /budget warning: WARNING:/);
    assert.equal(briefs[0].extra.inputBudget.exceedsWarning, true);

    const smallDry = await runRoundtable({
      repo: clone,
      files: ["src/device.cpp"],
      dryRun: true,
      includeGithub: false,
      cfg,
      deps: { readClosures: () => ({}), readLedger: () => [] },
    });
    assert.equal(smallDry.inputBudget.exceedsWarning, false);
    assert.equal(smallDry.inputBudget.warning, null);

    // Shipped CLI prints the pre-flight warning cleanly in human dry-run mode.
    const cliText = execFileSync(
      process.execPath,
      [join(process.cwd(), "bin", "oracle"), "roundtable", "--repo", clone, "--file", "src/emitter.cpp", "--file", "src/emitter2.cpp", "--file", "src/emitter3.cpp", "--file", "src/device.cpp", "--no-github", "--dry-run"],
      { encoding: "utf8" },
    );
    assert.match(cliText, /est tok/);
    assert.match(cliText, /WARNING: roundtable input is ~/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("roundtable closes Anthropic on HTTP 400 API usage limit without aborting peers, and does not close on ordinary HTTP 400 validation errors", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-roundtable-anth400-"));
  try {
    const cfg = loadConfig({ env: { ORACLE_IGNORE_USER_CONFIG: "1" } });
    const closed = [];
    const ledger = [];
    const okFinding = {
      verdict: "Clean",
      states: ["s0"],
      invariants: ["i0"],
      findings: [{ severity: "high", location: "src/a.ts:10", title: "Race", interleaving: "a then b", suggested_guard: "lock" }],
      skipped: "nothing",
    };

    const runCase = async (anthError, id) => {
      closed.length = 0;
      ledger.length = 0;
      return runRoundtable({
        repo: root,
        ghRepo: "example-org/demo",
        files: ["src/a.ts"],
        providers: ["openai", "anthropic"],
        includeGithub: false,
        subFallback: false,
        cfg,
        deps: {
          now: () => new Date("2026-11-10T12:00:00Z"),
          readLedger: () => ledger,
          appendLedger: (e) => ledger.push(e),
          readClosures: () => ({}),
          closeProvider: (p, r, u) => closed.push({ p, r, u }),
          resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
          collectFreshRemoteFiles: () => ({ base: "main", baseSha: "abc1234567890def", fileContents: [{ file: "src/a.ts", content: "export const a = 1;", bytes: 19, truncated: false }] }),
          callProvider: async (provider) => {
            if (provider === "anthropic") return { ok: false, status: 400, error: anthError };
            return { ok: true, usage: { input: 1000, cachedInput: 0, output: 100 }, json: okFinding };
          },
          writeBrief: (b) => {
            const d = join(root, "briefs", b.ticket.id);
            mkdirSync(d, { recursive: true });
            writeFileSync(join(d, "brief.md"), b.text);
            return { dir: d };
          },
          newId: () => id,
        },
      });
    };

    const quotaOut = await runCase(
      '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC."}}',
      "20261201-010000-rtq1",
    );
    assert.equal(quotaOut.ok, true);
    assert.equal(closed.length, 1);
    assert.equal(closed[0].p, "anthropic");
    const antQ = quotaOut.results.find((r) => r.provider === "anthropic");
    assert.equal(antQ.quotaRefusal, true);
    assert.equal(ledger.find((e) => e.provider === "anthropic").refusal, true);

    const validOut = await runCase(
      '{"type":"error","error":{"type":"invalid_request_error","message":"messages: text content blocks must be non-empty"}}',
      "20261201-010001-rtq2",
    );
    assert.equal(validOut.ok, true);
    assert.equal(closed.length, 0, "ordinary 400 must not close Anthropic");
    const antV = validOut.results.find((r) => r.provider === "anthropic");
    assert.equal(antV.quotaRefusal, false);
    assert.equal(ledger.find((e) => e.provider === "anthropic").refusal, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("roundtable gives Gemini 600s default timeout, honors --timeout-ms, and completes partial synthesis cleanly when Gemini times out", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-roundtable-timeout-"));
  let server = null;
  const hangingResponses = [];
  try {
    const baseCfg = loadConfig();
    assert.equal(resolveRoundtableTimeoutMs({ rcfg: baseCfg.roundtable, provider: "openai" }), 300_000);
    assert.equal(resolveRoundtableTimeoutMs({ rcfg: baseCfg.roundtable, provider: "anthropic" }), 300_000);
    assert.equal(resolveRoundtableTimeoutMs({ rcfg: baseCfg.roundtable, provider: "gemini" }), 600_000);
    assert.equal(resolveRoundtableTimeoutMs({ rcfg: baseCfg.roundtable, provider: "gemini", timeoutMs: 45_000 }), 45_000);
    assert.equal(resolveRoundtableTimeoutMs({ rcfg: baseCfg.roundtable, provider: "gemini", profile: { timeoutMs: 420_000 } }), 420_000);

    const bare = join(root, "origin.git");
    const clone = join(root, "repo");
    execFileSync("git", ["init", "--bare", "--initial-branch=main", bare], { stdio: "ignore" });
    execFileSync("git", ["clone", bare, clone], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "config", "user.email", "t@e"], { stdio: "ignore" });
    mkdirSync(join(clone, "src"), { recursive: true });
    writeFileSync(join(clone, "src", "state.ts"), "export const s = 1;\n");
    execFileSync("git", ["-C", clone, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "commit", "-m", "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "push", "-u", "origin", "main"], { stdio: "ignore" });

    // Dry-run CLI surfaces per-provider timeouts and accepts --timeout-ms override; rejects non-positive values.
    const defaultDry = JSON.parse(execFileSync(
      process.execPath,
      [join(process.cwd(), "bin", "oracle"), "roundtable", "--repo", clone, "--file", "src/state.ts", "--no-github", "--dry-run", "--json"],
      { encoding: "utf8" },
    ));
    const plannedByProv = Object.fromEntries(defaultDry.planned.map((p) => [p.provider, p.timeoutMs]));
    if (plannedByProv.openai !== undefined) assert.equal(plannedByProv.openai, 300_000);
    if (plannedByProv.anthropic !== undefined) assert.equal(plannedByProv.anthropic, 300_000);
    if (plannedByProv.gemini !== undefined) assert.equal(plannedByProv.gemini, 600_000);

    const customDry = JSON.parse(execFileSync(
      process.execPath,
      [join(process.cwd(), "bin", "oracle"), "roundtable", "--repo", clone, "--file", "src/state.ts", "--timeout-ms", "450000", "--no-github", "--dry-run", "--json"],
      { encoding: "utf8" },
    ));
    for (const p of customDry.planned) assert.equal(p.timeoutMs, 450_000);
    await assert.rejects(runRoundtable({ repo: clone, files: ["src/state.ts"], timeoutMs: 0, dryRun: true, includeGithub: false }), /timeoutMs must be a positive integer/);

    // Real worker.mjs subprocesses against loopback HTTP: OpenAI + Anthropic succeed quickly, Gemini hangs beyond timeoutMs -> partial synthesis succeeds cleanly without closing Gemini.
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : {};
        if (req.url === "/v1/responses") {
          const isAdj = String(parsed.instructions ?? "").includes("adjudicate independent state-machine");
          const jsonOut = isAdj
            ? {
                consensus_groups: [
                  {
                    finding_ids: ["F1", "F2"],
                    severity: "high",
                    location: "src/state.ts:1",
                    title: "Shared invariant race",
                    interleaving: "concurrent mutation across await",
                    suggested_guard: "serialize state writes",
                    rationale: "Both OpenAI and Anthropic report the same race.",
                  },
                ],
                notes: "2-of-3 partial synthesis",
              }
            : {
                verdict: "OpenAI found race",
                states: ["s0"],
                invariants: ["i0"],
                findings: [{ severity: "high", location: "src/state.ts:1", title: "Race A", interleaving: "concurrent mutation across await", suggested_guard: "serialize" }],
                skipped: "nothing",
              };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(jsonOut) }] }],
            usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 80 },
          }));
          return;
        }
        if (req.url === "/v1/messages") {
          const jsonOut = {
            verdict: "Anthropic found race",
            states: ["s0"],
            invariants: ["i0"],
            findings: [{ severity: "high", location: "src/state.ts:1", title: "Race B", interleaving: "concurrent mutation across await", suggested_guard: "serialize" }],
            skipped: "nothing",
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            stop_reason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(jsonOut) }],
            usage: { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 80 },
          }));
          return;
        }
        if (req.url.startsWith("/v1beta/models/") && req.url.endsWith(":generateContent")) {
          // Hang intentionally past Gemini's worker timeout.
          hangingResponses.push(res);
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;
    const cfg = {
      ...baseCfg,
      providers: {
        openai: { ...baseCfg.providers.openai, apiBaseUrl },
        anthropic: { ...baseCfg.providers.anthropic, apiBaseUrl },
        gemini: { ...baseCfg.providers.gemini, apiBaseUrl },
      },
      roundtable: {
        ...baseCfg.roundtable,
        timeoutMs: 10_000,
        providerTimeoutMs: { gemini: 350 },
      },
    };
    const ledger = [];
    const closed = [];
    const out = await runRoundtable({
      repo: clone,
      ghRepo: "example-org/demo",
      base: "main",
      files: ["src/state.ts"],
      includeGithub: false,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        closeProvider: (p, r) => closed.push({ p, r }),
        resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
        writeBrief: (b) => {
          const d = join(root, "briefs", b.ticket.id);
          mkdirSync(d, { recursive: true });
          writeFileSync(join(d, "brief.md"), b.text);
          return { dir: d };
        },
        newId: () => "20261201-020000-rtto",
      },
    });
    assert.equal(out.ok, true, "partial synthesis succeeds when 2 peers complete and Gemini times out");
    assert.equal(closed.length, 0, "worker timeout must never close Gemini");
    const gem = out.results.find((r) => r.provider === "gemini");
    assert.equal(gem.ok, false);
    assert.equal(gem.quotaRefusal, false);
    assert.equal(gem.errorCode, "timeout");
    assert.equal(out.synthesis.consensus.length, 1);
    assert.deepEqual(out.synthesis.consensus[0].providers, ["openai", "anthropic"]);
    const md = readFileSync(join(out.brief.dir, "brief.md"), "utf8");
    assert.match(md, /SKIPPED: gemini \(timeout\)/);
    assert.match(md, /\| gemini \| gemini-4-carbon \| timeout \|/);
    assert.equal(ledger.find((e) => e.provider === "gemini").errorCode, "timeout");
  } finally {
    for (const r of hangingResponses) { try { r.destroy(); } catch {} }
    server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("roundtable resolves per-provider maxTokens overrides, enforces bounded --max-tokens CLI override, and follows Gemini CONTINUATION hops past 32k", async () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-roundtable-maxtokens-"));
  let server = null;
  try {
    const baseCfg = loadConfig();
    assert.equal(baseCfg.roundtable.maxTokens, 65_536);
    assert.equal(resolveRoundtableMaxTokens({ rcfg: baseCfg.roundtable, provider: "openai" }), 65_536);
    assert.equal(resolveRoundtableMaxTokens({ rcfg: baseCfg.roundtable, provider: "anthropic" }), 65_536);
    assert.equal(resolveRoundtableMaxTokens({ rcfg: baseCfg.roundtable, provider: "gemini" }), 65_536);
    assert.equal(resolveRoundtableMaxTokens({ rcfg: { ...baseCfg.roundtable, providerMaxTokens: { anthropic: 64_000 } }, provider: "anthropic" }), 64_000);
    assert.equal(resolveRoundtableMaxTokens({ rcfg: { ...baseCfg.roundtable, providerMaxTokens: { anthropic: 64_000 } }, provider: "anthropic", profile: { maxTokens: 48_000 } }), 48_000);
    assert.equal(resolveRoundtableMaxTokens({ rcfg: baseCfg.roundtable, provider: "anthropic", profile: { maxTokens: 48_000 }, maxTokens: 96_000 }), 96_000);
    assert.equal(resolveRoundtableMaxTokens({ rcfg: { maxTokens: 256_000 }, provider: "openai" }), MAX_ROUNDTABLE_MAX_TOKENS);

    const bare = join(root, "origin.git");
    const clone = join(root, "repo");
    execFileSync("git", ["init", "--bare", "--initial-branch=main", bare], { stdio: "ignore" });
    execFileSync("git", ["clone", bare, clone], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "config", "user.email", "t@e"], { stdio: "ignore" });
    mkdirSync(join(clone, "src"), { recursive: true });
    writeFileSync(join(clone, "src", "state.ts"), "export const s = 1;\n");
    execFileSync("git", ["-C", clone, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "commit", "-m", "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "push", "-u", "origin", "main"], { stdio: "ignore" });

    // CLI dry-run surfaces default 65536 and honors bounded --max-tokens override; rejects 0 / over-cap.
    const defaultDry = JSON.parse(execFileSync(
      process.execPath,
      [join(process.cwd(), "bin", "oracle"), "roundtable", "--repo", clone, "--file", "src/state.ts", "--no-github", "--dry-run", "--json"],
      { encoding: "utf8" },
    ));
    for (const p of defaultDry.planned) assert.equal(p.maxTokens, 65_536);

    const customDry = JSON.parse(execFileSync(
      process.execPath,
      [join(process.cwd(), "bin", "oracle"), "roundtable", "--repo", clone, "--file", "src/state.ts", "--max-tokens", "96000", "--no-github", "--dry-run", "--json"],
      { encoding: "utf8" },
    ));
    for (const p of customDry.planned) assert.equal(p.maxTokens, 96_000);

    await assert.rejects(runRoundtable({ repo: clone, files: ["src/state.ts"], maxTokens: 0, dryRun: true, includeGithub: false }), /maxTokens must be an integer between 1 and 128000/);
    await assert.rejects(runRoundtable({ repo: clone, files: ["src/state.ts"], maxTokens: 128_001, dryRun: true, includeGithub: false }), /maxTokens must be an integer between 1 and 128000/);
    assert.throws(
      () => execFileSync(process.execPath, [join(process.cwd(), "bin", "oracle"), "roundtable", "--repo", clone, "--file", "src/state.ts", "--max-tokens", "128001", "--no-github", "--dry-run"], { stdio: "pipe" }),
      /max-tokens must be an integer between 1 and 128000/,
    );

    // Real worker subprocesses: per-provider maxTokens override + Gemini multi-hop CONTINUATION past 32,768 tokens.
    const seenRequests = [];
    let geminiHopCount = 0;
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : {};
        if (req.url === "/v1/responses") {
          const isAdj = String(parsed.instructions ?? "").includes("adjudicate independent state-machine");
          if (!isAdj) seenRequests.push({ provider: "openai", maxTokens: parsed.max_output_tokens });
          const jsonOut = isAdj
            ? { consensus_groups: [], notes: "none" }
            : { verdict: "OpenAI clean", states: ["s0"], invariants: ["i0"], findings: [{ severity: "low", location: "src/state.ts:1", title: "O", interleaving: "a", suggested_guard: "g" }], skipped: "nothing" };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(jsonOut) }] }],
            usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 80 },
          }));
          return;
        }
        if (req.url === "/v1/messages") {
          seenRequests.push({ provider: "anthropic", maxTokens: parsed.max_tokens });
          const jsonOut = { verdict: "Anthropic clean", states: ["s0"], invariants: ["i0"], findings: [], skipped: "nothing" };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            stop_reason: "end_turn",
            content: [{ type: "text", text: JSON.stringify(jsonOut) }],
            usage: { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 80 },
          }));
          return;
        }
        if (req.url.startsWith("/v1beta/models/") && req.url.endsWith(":generateContent")) {
          geminiHopCount += 1;
          seenRequests.push({ provider: "gemini", hop: geminiHopCount, maxTokens: parsed.generationConfig?.maxOutputTokens, continuationToken: parsed.continuationToken ?? null });
          res.writeHead(200, { "content-type": "application/json" });
          if (geminiHopCount === 1) {
            // Simulate gemini-4-carbon 32,768-token non-streaming hop returning CONTINUATION.
            res.end(JSON.stringify({
              candidates: [{ finishReason: "CONTINUATION", continuationToken: "cont-hop-1", content: { parts: [] } }],
              usageMetadata: { promptTokenCount: 22785, cachedContentTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 32768 },
            }));
          } else {
            const jsonOut = { verdict: "Gemini completed across 2 hops", states: ["s0"], invariants: ["i0"], findings: [{ severity: "medium", location: "src/state.ts:1", title: "G", interleaving: "b", suggested_guard: "g2" }], skipped: "nothing" };
            res.end(JSON.stringify({
              candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(jsonOut) }] } }],
              usageMetadata: { promptTokenCount: 55553, cachedContentTokenCount: 55000, candidatesTokenCount: 900, thoughtsTokenCount: 6000 },
            }));
          }
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;
    const cfg = {
      ...baseCfg,
      providers: {
        openai: { ...baseCfg.providers.openai, apiBaseUrl },
        anthropic: { ...baseCfg.providers.anthropic, apiBaseUrl },
        gemini: { ...baseCfg.providers.gemini, apiBaseUrl },
      },
      roundtable: {
        ...baseCfg.roundtable,
        profiles: {
          ...baseCfg.roundtable.profiles,
          anthropic: { ...baseCfg.roundtable.profiles.anthropic, maxTokens: 64_000 },
        },
      },
    };
    const ledger = [];
    const out = await runRoundtable({
      repo: clone,
      ghRepo: "example-org/demo",
      base: "main",
      files: ["src/state.ts"],
      includeGithub: false,
      cfg,
      deps: {
        readLedger: () => ledger,
        appendLedger: (e) => ledger.push(e),
        readClosures: () => ({}),
        resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
        writeBrief: (b) => {
          const d = join(root, "briefs", b.ticket.id);
          mkdirSync(d, { recursive: true });
          writeFileSync(join(d, "brief.md"), b.text);
          return { dir: d };
        },
        newId: () => "20261210-220000-rtmt",
      },
    });
    assert.equal(out.ok, true);
    assert.equal(seenRequests.find((r) => r.provider === "openai").maxTokens, 65_536);
    assert.equal(seenRequests.find((r) => r.provider === "anthropic").maxTokens, 64_000);
    const gemReqs = seenRequests.filter((r) => r.provider === "gemini");
    assert.equal(gemReqs.length, 2);
    assert.equal(gemReqs[0].maxTokens, 65_536);
    assert.equal(gemReqs[0].continuationToken, null);
    assert.equal(gemReqs[1].maxTokens, 65_536);
    assert.equal(gemReqs[1].continuationToken, "cont-hop-1");
    const gemRes = out.results.find((r) => r.provider === "gemini");
    assert.equal(gemRes.ok, true);
    assert.equal(gemRes.parsed.verdict, "Gemini completed across 2 hops");
    assert.equal(gemRes.usage.input, 22785 + (55553 - 55000));
    assert.equal(gemRes.usage.cachedInput, 55000);
    assert.equal(gemRes.usage.output, 32768 + 6000 + 900);
    assert.equal(gemRes.raw.meta.hops, 2);

    // Direct Gemini adapter: multi-hop thinking exhaustion reports full 65,536 accumulated thoughts, and mid-continuation HTTP error preserves hop-1 billed usage.
    let exhaustedCall = 0;
    const exhausted = await geminiCall({
      model: "gemini-4-carbon",
      system: "s",
      user: "u",
      apiKey: "k",
      schema: { type: "object" },
      maxTokens: 65_536,
      thinkingLevel: "high",
      fetchImpl: async () => {
        exhaustedCall += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(
            exhaustedCall === 1
              ? { candidates: [{ finishReason: "CONTINUATION", continuationToken: "tok-1", content: { parts: [] } }], usageMetadata: { promptTokenCount: 1000, thoughtsTokenCount: 32768, candidatesTokenCount: 0 } }
              : { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [] } }], usageMetadata: { promptTokenCount: 33768, cachedContentTokenCount: 33000, thoughtsTokenCount: 32768, candidatesTokenCount: 0 } },
          ),
        };
      },
    });
    assert.equal(exhausted.errorCode, "thinking_budget_exhausted");
    assert.equal(exhausted.usage.output, 65_536);
    assert.equal(exhausted.meta.thoughtsTokens, 65_536);
    assert.match(exhausted.jsonError, /65536 tokens, 65536 thoughts/);
    const classified = classifyRoundtableFailure(exhausted, 65_536);
    assert.equal(classified.errorCode, "thinking_budget_exhausted");
    assert.match(classified.error, /65536 thoughts/);

    let errCall = 0;
    const midErr = await geminiCall({
      model: "gemini-4-carbon",
      system: "s",
      user: "u",
      apiKey: "k",
      maxTokens: 65_536,
      fetchImpl: async () => {
        errCall += 1;
        if (errCall === 1) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              candidates: [{ finishReason: "CONTINUATION", continuationToken: "tok-err", content: { parts: [] } }],
              usageMetadata: { promptTokenCount: 2000, thoughtsTokenCount: 32768, candidatesTokenCount: 0 },
            }),
          };
        }
        return { ok: false, status: 503, text: async () => "service unavailable" };
      },
    });
    assert.equal(midErr.ok, false);
    assert.equal(midErr.status, 503);
    assert.equal(midErr.usage.input, 2000);
    assert.equal(midErr.usage.output, 32_768);

    // Body-read disconnect after hop-2 headers preserves already-billed hop-1 usage.
    let bodyErrCall = 0;
    const bodyErr = await geminiCall({
      model: "gemini-4-carbon",
      system: "s",
      user: "u",
      apiKey: "k",
      maxTokens: 65_536,
      fetchImpl: async () => {
        bodyErrCall += 1;
        if (bodyErrCall === 1) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              candidates: [{ finishReason: "CONTINUATION", continuationToken: "tok-body-err", content: { parts: [] } }],
              usageMetadata: { promptTokenCount: 4100, cachedContentTokenCount: 100, thoughtsTokenCount: 32768, candidatesTokenCount: 0 },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => { throw new Error("socket hang up during body read"); },
        };
      },
    });
    assert.equal(bodyErr.ok, false);
    assert.equal(bodyErr.status, 0);
    assert.match(bodyErr.error, /socket hang up/);
    assert.equal(bodyErr.usage.input, 4000);
    assert.equal(bodyErr.usage.cachedInput, 100);
    assert.equal(bodyErr.usage.output, 32_768);

    // Real worker subprocess: Gemini hop 1 returns CONTINUATION with billed tokens, hop 2 hangs past providerTimeoutMs.gemini -> adapter settles hop-1 usage into ledger before parent hard-kill.
    const hangingHop2 = [];
    let timeoutServer = null;
    try {
      let hop2Count = 0;
      timeoutServer = createServer((req, res) => {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          if (req.url === "/v1/responses") {
            const jsonOut = { verdict: "OpenAI ok", states: ["s0"], invariants: ["i0"], findings: [], skipped: "nothing" };
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              status: "completed",
              output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(jsonOut) }] }],
              usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 80 },
            }));
            return;
          }
          if (req.url.startsWith("/v1beta/models/") && req.url.endsWith(":generateContent")) {
            hop2Count += 1;
            if (hop2Count === 1) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({
                candidates: [{ finishReason: "CONTINUATION", continuationToken: "tok-timeout-hop-1", content: { parts: [] } }],
                usageMetadata: { promptTokenCount: 22785, cachedContentTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 32768 },
              }));
              return;
            }
            // Hang hop 2 until adapter AbortSignal.timeout fires.
            hangingHop2.push(res);
            return;
          }
          res.writeHead(404).end();
        });
      });
      await new Promise((r) => timeoutServer.listen(0, "127.0.0.1", r));
      const timeoutApiBase = `http://127.0.0.1:${timeoutServer.address().port}`;
      const timeoutCfg = {
        ...baseCfg,
        providers: {
          ...baseCfg.providers,
          openai: { ...baseCfg.providers.openai, apiBaseUrl: timeoutApiBase },
          gemini: { ...baseCfg.providers.gemini, apiBaseUrl: timeoutApiBase },
        },
        roundtable: {
          ...baseCfg.roundtable,
          timeoutMs: 10_000,
          providerTimeoutMs: { gemini: 400 },
        },
      };
      const timeoutLedger = [];
      const timeoutClosed = [];
      const timeoutOut = await runRoundtable({
        repo: clone,
        ghRepo: "example-org/demo",
        base: "main",
        files: ["src/state.ts"],
        providers: ["openai", "gemini"],
        includeGithub: false,
        cfg: timeoutCfg,
        deps: {
          readLedger: () => timeoutLedger,
          appendLedger: (e) => timeoutLedger.push(e),
          readClosures: () => ({}),
          closeProvider: (p, r) => timeoutClosed.push({ p, r }),
          resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
          writeBrief: (b) => {
            const d = join(root, "briefs", b.ticket.id);
            mkdirSync(d, { recursive: true });
            writeFileSync(join(d, "brief.md"), b.text);
            return { dir: d };
          },
          newId: () => "20261210-221000-rtht",
        },
      });
      assert.equal(timeoutOut.ok, true);
      assert.equal(timeoutClosed.length, 0, "hop-2 timeout must not close Gemini");
      const gemTimeout = timeoutOut.results.find((r) => r.provider === "gemini");
      assert.equal(gemTimeout.ok, false);
      assert.equal(gemTimeout.errorCode, "timeout");
      assert.equal(gemTimeout.usage.input, 22_785);
      assert.equal(gemTimeout.usage.output, 32_768);
      assert.ok(gemTimeout.costUsd > 0, "hop-1 cost must settle into result");
      const gemLedger = timeoutLedger.find((e) => e.provider === "gemini");
      assert.equal(gemLedger.errorCode, "timeout");
      assert.equal(gemLedger.usage.input, 22_785);
      assert.equal(gemLedger.usage.output, 32_768);
      assert.equal(gemLedger.costUsd, gemTimeout.costUsd);
    } finally {
      for (const r of hangingHop2) { try { r.destroy(); } catch {} }
      timeoutServer?.close();
    }
  } finally {
    server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
