import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ROOT, loadConfig } from "../src/config.mjs";
import {
  CANONICAL_ROUNDTABLE_SEATS, parseSeatModelOverrides, resolveRoundtableSeats, roundtableProfile, validateSeatModel,
} from "../src/roundtable/core.mjs";
import { runRoundtable } from "../src/roundtable/run.mjs";
import { panelFor } from "../src/roundtable/converge-dispatch.mjs";
import { runConverge } from "../src/roundtable/converge.mjs";
import { parseConverge } from "../src/cli.mjs";
import { hash } from "../src/roundtable/converge-state.mjs";

const clone = (v) => JSON.parse(JSON.stringify(v));
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "oracle-seats-")));

function dryDeps(calls = []) {
  return {
    readLedger: () => [],
    readClosures: () => ({}),
    resolveKey: () => { throw new Error("dry-run must not resolve keys"); },
    collectFreshRemoteFiles: (args) => {
      calls.push(args);
      return { base: "main", baseSha: "a".repeat(40), fileContents: [{ file: "src/a.mjs", content: "x", bytes: 1, truncated: false }] };
    },
    fetchOpenGithubWork: () => ({ openPrs: [], openIssues: [], skipped: null }),
  };
}

test("canonical roster is owner-locked to gpt-6.3-astra / claude-fable-5-2 / gemini-4-carbon and matches shipped config", () => {
  assert.deepEqual({ ...CANONICAL_ROUNDTABLE_SEATS }, { openai: "gpt-6.3-astra", anthropic: "claude-fable-5-2", gemini: "gemini-4-carbon" });
  assert.ok(Object.isFrozen(CANONICAL_ROUNDTABLE_SEATS));
  const cfg = loadConfig();
  const seats = resolveRoundtableSeats(cfg);
  assert.deepEqual(seats.map((s) => [s.provider, s.model, s.source]), [
    ["openai", "gpt-6.3-astra", "canonical"],
    ["anthropic", "claude-fable-5-2", "canonical"],
    ["gemini", "gemini-4-carbon", "canonical"],
  ]);
  // Provider defaults (claude-opus-5-5, gpt-6.2-sol) never leak into seats.
  assert.equal(cfg.providers.anthropic.model, "claude-opus-5-5");
  assert.equal(roundtableProfile(cfg, "anthropic").model, "claude-fable-5-2");
});

test("default seat drift in config fails closed instead of silently substituting Opus or Sol", () => {
  for (const [provider, drifted] of [["anthropic", "claude-opus-5-5"], ["openai", "gpt-6.2-sol"], ["gemini", "gemini-4-neon"]]) {
    const cfg = clone(loadConfig());
    cfg.roundtable.profiles[provider].model = drifted;
    assert.throws(() => resolveRoundtableSeats(cfg), new RegExp(`default seat ${provider} resolved to ${drifted}.*refusing silent substitution`));
    assert.throws(() => panelFor(cfg), /refusing silent substitution/);
  }
  // Without the roundtable profile and urgent-burn profile, the provider
  // default (claude-opus-5-5) would leak in: that is drift, refused.
  const cfg = clone(loadConfig());
  delete cfg.roundtable.profiles.anthropic;
  delete cfg.providers.anthropic.urgentBurn;
  assert.throws(() => resolveRoundtableSeats(cfg), /default seat anthropic resolved to claude-opus-5-5/);
});

test("--seat-model parsing is strict: provider=model, repeatable or comma-joined, no duplicates or unknown seats", () => {
  assert.equal(parseSeatModelOverrides(undefined), null);
  assert.deepEqual(parseSeatModelOverrides(["anthropic=claude-opus-5-5"]), { anthropic: "claude-opus-5-5" });
  assert.deepEqual(parseSeatModelOverrides(["openai=gpt-6.2-sol", "gemini=gemini-4-neon"]), { openai: "gpt-6.2-sol", gemini: "gemini-4-neon" });
  assert.deepEqual(parseSeatModelOverrides("openai=gpt-6.2-sol,anthropic=claude-sonnet-5-5"), { openai: "gpt-6.2-sol", anthropic: "claude-sonnet-5-5" });
  for (const bad of [[true], [""], ["opus"], ["anthropic:claude-opus-5-5"], ["anthropic="], ["=claude-opus-5-5"], ["xai=grok-5"], ["openai=gpt-6.2-sol", "openai=gpt-6.3-astra"], ["openai=gpt 6"]]) {
    assert.throws(() => parseSeatModelOverrides(bad), /roundtable: --seat-model/, JSON.stringify(bad));
  }
});

test("explicit overrides validate fail-closed: aliases, deprecated IDs, non-allowlisted and unpriced IDs are refused", () => {
  const cfg = loadConfig();
  assert.equal(validateSeatModel(cfg, "anthropic", "claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(validateSeatModel(cfg, "openai", "gpt-6.2-sol"), "gpt-6.2-sol");
  assert.equal(validateSeatModel(cfg, "gemini", "gemini-4-neon"), "gemini-4-neon");
  for (const alias of ["opus", "sol", "OPUS", "astra", "latest", "fable", "carbon"]) {
    assert.throws(() => validateSeatModel(cfg, "anthropic", alias), /alias .* refused; pass a full model ID/);
  }
  assert.throws(() => validateSeatModel(cfg, "openai", "gpt-6.2-astra"), /deprecated for roundtable/);
  assert.throws(() => validateSeatModel(cfg, "openai", "gpt-6.1-sol"), /deprecated/);
  assert.throws(() => validateSeatModel(cfg, "anthropic", "claude-haiku-5-5"), /not in roundtable.seatOverrideAllowlist.anthropic/);
  assert.throws(() => validateSeatModel(cfg, "gemini", "deep-research-preview-04-2026"), /not in roundtable.seatOverrideAllowlist/);
  assert.throws(() => validateSeatModel(cfg, "openai", "gpt-9-imaginary"), /not in roundtable.seatOverrideAllowlist/);
  const unpriced = clone(cfg);
  delete unpriced.providers.anthropic.prices["claude-opus-5-5"];
  assert.throws(() => validateSeatModel(unpriced, "anthropic", "claude-opus-5-5"), /no positive price/);
  const noAllow = clone(cfg);
  delete noAllow.roundtable.seatOverrideAllowlist;
  assert.throws(() => validateSeatModel(noAllow, "anthropic", "claude-opus-5-5"), /allowed: claude-fable-5-2/);
  assert.throws(() => resolveRoundtableSeats(cfg, { providers: ["openai"], seatModels: { anthropic: "claude-opus-5-5" } }), /not in --providers/);
});

test("runRoundtable dry-run prints canonical seats by default and fails closed before any fetch on a bad override", async () => {
  const cfg = loadConfig();
  const calls = [];
  const lines = [];
  const base = { repo: ROOT, files: ["src/a.mjs"], dryRun: true, cfg, deps: dryDeps(calls), log: (m) => lines.push(m) };
  const def = await runRoundtable(base);
  assert.equal(def.seatRoster, "canonical");
  assert.deepEqual(def.planned.map((p) => p.model), ["gpt-6.3-astra", "claude-fable-5-2", "gemini-4-carbon"]);
  assert.deepEqual(def.seats.map((s) => `${s.provider}=${s.model}:${s.source}`), ["openai=gpt-6.3-astra:canonical", "anthropic=claude-fable-5-2:canonical", "gemini=gemini-4-carbon:canonical"]);

  const over = await runRoundtable({ ...base, seatModels: { anthropic: "claude-opus-5-5" } });
  assert.equal(over.seatRoster, "override");
  assert.deepEqual(over.planned.map((p) => p.model), ["gpt-6.3-astra", "claude-opus-5-5", "gemini-4-carbon"]);
  assert.equal(over.seats.find((s) => s.provider === "anthropic").source, "override");
  // Non-model profile knobs (effort/speed) are preserved for the seat.
  assert.equal(over.planned.find((p) => p.provider === "anthropic").effort, "high");

  // Naming the canonical model explicitly is not an override.
  const same = await runRoundtable({ ...base, seatModels: { openai: "gpt-6.3-astra" } });
  assert.equal(same.seatRoster, "canonical");

  const fetchesBefore = calls.length;
  await assert.rejects(runRoundtable({ ...base, seatModels: { anthropic: "opus" } }), /alias "opus" refused/);
  await assert.rejects(runRoundtable({ ...base, seatModels: { openai: "gpt-6.2-astra" } }), /deprecated/);
  const drift = clone(cfg);
  drift.roundtable.profiles.openai.model = "gpt-6.2-sol";
  await assert.rejects(runRoundtable({ ...base, cfg: drift }), /refusing silent substitution/);
  assert.equal(calls.length, fetchesBefore, "no origin fetch after a refused seat");
});

test("live runRoundtable header, brief source and ledger rows carry the exact resolved seats", async () => {
  const root = temp();
  try {
    const cfg = loadConfig();
    const ledger = [];
    const lines = [];
    const payloadModels = {};
    const out = await runRoundtable({
      repo: root, ghRepo: "example-org/api-oracle", files: ["src/a.mjs"], cfg, includeGithub: false,
      seatModels: { gemini: "gemini-4-neon" },
      log: (m) => lines.push(m),
      deps: {
        ...dryDeps(),
        appendLedger: (e) => ledger.push(e),
        resolveKey: (_c, p) => ({ value: `k-${p}`, source: "test" }),
        newId: () => "20261213-seat-test",
        callProvider: async (provider, _pcfg, _k, payload) => {
          payloadModels[provider] = payload.model;
          return { ok: true, usage: { input: 10, cachedInput: 0, output: 10 }, json: { verdict: "ok", states: [], invariants: [], findings: [], skipped: "" } };
        },
        writeBrief: ({ text, extra }) => {
          const dir = join(root, "brief");
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "brief.md"), text);
          return { dir, text, extra };
        },
      },
    });
    assert.deepEqual(payloadModels, { openai: "gpt-6.3-astra", anthropic: "claude-fable-5-2", gemini: "gemini-4-neon" });
    assert.match(lines[0], /seats OVERRIDE openai=gpt-6\.3-astra anthropic=claude-fable-5-2 gemini=gemini-4-neon\*/);
    assert.match(out.synthesis.text, /- seats OVERRIDE .*gemini=gemini-4-neon\*/);
    assert.equal(out.seatRoster, "override");
    assert.equal(out.brief.extra.seatRoster, "override");
    assert.deepEqual(ledger.map((e) => [e.provider, e.model, e.seatSource ?? null]), [
      ["openai", "gpt-6.3-astra", null], ["anthropic", "claude-fable-5-2", null], ["gemini", "gemini-4-neon", "override"],
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("converge: canonical panel hash is unchanged, overrides are pinned in evidence, and resume cannot change seats", async () => {
  const cfg = loadConfig();
  const canonical = panelFor(cfg);
  assert.ok(canonical.every((m) => !("seatSource" in m)), "canonical panel keeps its pre-override shape");
  assert.equal(hash(canonical), hash(panelFor(cfg, null)));
  const over = panelFor(cfg, { anthropic: "claude-opus-5-5" });
  assert.equal(over.find((m) => m.provider === "anthropic").model, "claude-opus-5-5");
  assert.equal(over.find((m) => m.provider === "anthropic").seatSource, "override");
  assert.notEqual(hash(over), hash(canonical));

  const root = temp();
  try {
    const brief = join(root, "brief.md");
    writeFileSync(brief, "Choose a strategy");
    const preview = await runConverge({ brief, maxUsd: 3, dryRun: true, cfg });
    assert.equal(preview.seatRoster, "canonical");
    assert.deepEqual(preview.panel.map((p) => p.model), ["gpt-6.3-astra", "claude-fable-5-2", "gemini-4-carbon"]);
    const opted = await runConverge({ brief, maxUsd: 3, dryRun: true, cfg, seatModels: { openai: "gpt-6.2-sol" } });
    assert.equal(opted.seatRoster, "override");
    assert.deepEqual(opted.seats.map((s) => `${s.provider}=${s.model}:${s.source}`), ["openai=gpt-6.2-sol:override", "anthropic=claude-fable-5-2:canonical", "gemini=gemini-4-carbon:canonical"]);
    await assert.rejects(runConverge({ brief, maxUsd: 3, dryRun: true, cfg, seatModels: { gemini: "neon" } }), /alias "neon" refused/);
    await assert.rejects(runConverge({ resume: "abc", cfg, seatModels: { openai: "gpt-6.2-sol" } }), /cannot be used with --resume/);
  } finally { rmSync(root, { recursive: true, force: true }); }

  assert.deepEqual(parseConverge(["--brief", "-", "--max-usd", "3", "--seat-model", "anthropic=claude-opus-5-5"]).seatModels, { anthropic: "claude-opus-5-5" });
  assert.equal(parseConverge(["--brief", "-", "--max-usd", "3"]).seatModels, null);
  assert.throws(() => parseConverge(["--resume", "id", "--seat-model", "openai=gpt-6.2-sol"]), /start options cannot be used with --resume/);
  assert.throws(() => parseConverge(["--brief", "-", "--max-usd", "3", "--seat-model", "openai"]), /--seat-model must be/);
});

test("converge ledger preserves seatSource=override on overridden reservations and settlements while leaving canonical rows unchanged", async () => {
  const cfg = loadConfig();
  async function runSettled(seatModels, runId) {
    const root = temp();
    try {
      const brief = join(root, "brief.md");
      writeFileSync(brief, "Pick one persistence rule.");
      const ledgerFile = join(root, "ledger.jsonl");
      const now = Date.UTC(2026, 11, 13);
      const deps = {
        runsDir: root, ledgerFile, newId: () => runId, now: () => now, processStart: () => "fake",
        readClosures: () => ({}), closeProvider: () => {}, jitter: async () => {},
        resolveKey: (_, _p, { field }) => ({ value: `dummy-${field}`, field }),
        spawnFn(_exe, [_script, provider]) {
          const child = Object.assign(new EventEmitter(), {
            pid: 2000000001, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new EventEmitter(),
            kill: () => queueMicrotask(() => child.emit("close", 1)),
          });
          child.stdin.end = (raw) => {
            const payload = JSON.parse(raw);
            const { properties } = payload.schema;
            const input = JSON.parse(payload.user);
            const json = properties.rationale
              ? { decisions: [`Proposal ${provider}`], rationale: "Keep it simple", assumptions: [], risks: [], acceptanceCriteria: ["Single writer"] }
              : properties.revisions
                ? { revisions: ["Single writer"], adopted_critiques: [], abandoned_positions: [], counterarguments: [], remaining_disagreements: [] }
                : properties.verdict
                  ? { candidateHash: input.candidateHash, verdict: "APPROVE", blockers: [], advisory: [] }
                  : { decisions: [{ decisionId: "D1", text: "Single writer." }] };
            queueMicrotask(() => {
              child.stdout.end(JSON.stringify({ attemptId: payload.attemptId, ok: true, json, usage: { input: 100, output: 10 } }));
              child.emit("close", 0);
            });
          };
          return child;
        },
      };
      const out = await runConverge({ brief, maxUsd: 50, maxRounds: 3, cfg, deps, ...(seatModels ? { seatModels } : {}) });
      const rows = readFileSync(ledgerFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      return { out, rows };
    } finally { rmSync(root, { recursive: true, force: true }); }
  }

  const overridden = await runSettled({ anthropic: "claude-opus-5-5" }, "20261215-override-ledger");
  assert.equal(overridden.out.seatRoster, "override");
  const overRes = overridden.rows.filter((r) => r.reservation);
  const overSet = overridden.rows.filter((r) => !r.reservation);
  assert.ok(overRes.length > 0 && overSet.length > 0);
  for (const row of [...overRes, ...overSet]) {
    if (row.provider === "anthropic") {
      assert.equal(row.model, "claude-opus-5-5");
      assert.equal(row.seatSource, "override");
    } else {
      assert.equal("seatSource" in row, false, `canonical row for ${row.provider} must omit seatSource`);
    }
  }

  const canonical = await runSettled(null, "20261215-canonical-ledger");
  assert.equal(canonical.out.seatRoster, "canonical");
  assert.ok(canonical.rows.length > 0);
  assert.ok(canonical.rows.every((r) => !("seatSource" in r)), "canonical converge rows remain unchanged");
});

test("shipped CLI echoes resolved seats in text and JSON and exits non-zero on invalid seats without creating state", () => {
  const root = temp();
  try {
    const state = join(root, "state"), runs = join(root, "runs");
    mkdirSync(state); mkdirSync(runs);
    const env = { HOME: root, PATH: process.env.PATH, ORACLE_STATE_DIR: state, ORACLE_RUNS_DIR: runs, ORACLE_NO_PROMPT: "1" };
    const converge = (...flags) => spawnSync(process.execPath, [join(ROOT, "bin/oracle"), "roundtable", "converge", "--brief", "-", "--max-usd", "3", "--dry-run", ...flags], { input: "Pick", encoding: "utf8", env });
    assert.match(converge().stdout, /seats canonical · openai\/gpt-6\.3-astra, anthropic\/claude-fable-5-2, gemini\/gemini-4-carbon/);
    const j = JSON.parse(converge("--seat-model", "anthropic=claude-opus-5-5", "--json").stdout);
    assert.equal(j.seatRoster, "override");
    assert.equal(j.panel[1].model, "claude-opus-5-5");
    const opus = converge("--seat-model", "anthropic=claude-opus-5-6", "--json");
    assert.equal(opus.status, 0, opus.stderr);
    const panel = JSON.parse(opus.stdout);
    assert.equal(panel.seatRoster, "override");
    assert.deepEqual(panel.panel.map(seat => seat.model), ["gpt-6.3-astra", "claude-opus-5-6", "gemini-4-carbon"]);
    const bad = converge("--seat-model", "anthropic=opus");
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /alias "opus" refused/);
    const rt = spawnSync(process.execPath, [join(ROOT, "bin/oracle"), "roundtable", "--repo", root, "--file", "a", "--dry-run", "--seat-model", "openai=gpt-6.1-sol"], { encoding: "utf8", env });
    assert.notEqual(rt.status, 0);
    assert.match(rt.stderr, /deprecated for roundtable/);
    assert.deepEqual(readdirSync(state), []);
    assert.deepEqual(readdirSync(runs), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
