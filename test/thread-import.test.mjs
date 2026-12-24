// Synthetic receipts only. No native histories, providers or production state.
import { test } from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectThreads, FIREBED_EXPORT_SCHEMA, importFirebedExport, readImportedFirebedThreads } from "../src/threads/collect.mjs";
import { threadsMain, threadsStatus } from "../src/threads/index.mjs";
import { tagThreads } from "../src/threads/tag.mjs";
import { ROOT, loadConfig } from "../src/config.mjs";

const now = new Date("2026-11-08T19:30:00Z");
const end = "2026-11-08T18:00:00Z";
function eligible(overrides = {}) {
  return { session_id: "synthetic-completed", status: "idle", active_turn_id: null,
    execution_host: "DECLARED-XPS", head_event_sha256: "abcdef0123456789",
    updated_at: "2026-11-08T19:00:00Z", repo_root: "/synthetic/approved-repo",
    repos: ["example-org/api-oracle"], turns: [{ turn_id: "t1", status: "completed", ended_at: end, objective: "private fixture summary" }], ...overrides };
}
function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), "oracle-import-"));
  const file = join(dir, "export.json"), importsDir = join(dir, "imports");
  const put = (threads, extra = {}) => writeFileSync(file, JSON.stringify({ schema: FIREBED_EXPORT_SCHEMA, exported_at: "2026-11-08T19:10:00Z", threads, ...extra }));
  const run = (opts = {}) => importFirebedExport(file, { importsDir, now, resolveRepo: () => null, ...opts });
  return Promise.resolve().then(() => fn({ dir, file, importsDir, put, run })).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("import independently refuses active, unknown, empty and undated receipts without reading summaries or writing a preview", () => fixture(({ importsDir, put, run }) => {
  const cases = [
    [eligible({ status: "running" }), "inactive_status_required"],
    [eligible({ status: "handed_off" }), "inactive_status_required"],
    [eligible({ status: undefined }), "inactive_status_required"],
    [eligible({ active_turn_id: "t-active" }), "active_turn"],
    [eligible({ activeTurnId: "t-active" }), "active_turn"],
    [eligible({ turns: [] }), "terminal_turn_required"],
    [eligible({ turns: [{ status: "running" }] }), "nonterminal_turn"],
    [eligible({ turns: [{ status: "completed" }, { status: "running" }] }), "nonterminal_turn"],
    [eligible({ turns: [{ ended_at: end }] }), "nonterminal_turn"],
    [eligible({ turns: [{ status: "completed" }] }), "invalid_terminal_time"],
    [eligible({ execution_host: "/not-a-host" }), "invalid_declared_host"],
    [eligible({ session_id: "../private" }), "invalid_session_id"],
    [eligible({ head_event_sha256: "opaque secret string" }), "invalid_event_head"],
  ];
  for (const [raw, reason] of cases) {
    put([raw]);
    const r = run({ dryRun: true });
    assert.equal(r.count, 0, reason);
    assert.deepEqual(r.report.reasons, { [reason]: 1 });
    assert.equal(r.dest, null);
    assert.deepEqual(r.threads, []);
    assert.equal(existsSync(importsDir), false);
  }
}));

test("native completion is latest terminal END, never update/export/import time; invalid and future dates fail closed", () => fixture(({ put, run }) => {
  for (const stamp of [null, "no date", "2026-11-08", "2026-11-08T18:00:00", "2026-02-30T12:00:00Z", "2026-11-07T24:00:00Z", "2026-11-09T00:00:00Z"]) {
    put([eligible({ turns: [{ status: "completed", ended_at: stamp }] })]);
    assert.deepEqual(run({ dryRun: true }).report.reasons, { invalid_terminal_time: 1 }, String(stamp));
  }
  put([eligible({ turns: [
    { status: "interrupted", ended_at: end },
    { status: "failed", completed_at: "2026-11-08T19:00:00+01:00" },
    { status: "completed", completedAt: "2026-11-08T17:00:00Z" },
  ] })]);
  const r = run({ dryRun: true });
  assert.equal(r.count, 1);
  assert.equal(r.threads[0].completedAt, "2026-11-08T18:00:00.000Z");
  assert.equal(r.threads[0].turnCount, 3);
  assert.equal(r.threads[0].id, "firebed:synthetic-completed:abcdef012345");
  assert.equal(r.threads[0].provenance.exportedAt, "2026-11-08T19:10:00.000Z");
  assert.equal(r.threads[0].provenance.importedAt, now.toISOString());
  assert.equal(r.threads[0].provenance.verification, "declared_unverified");
}));

test("multiple declared hosts and unknown provenance survive disk/collect without physical-host or owner claims; repeats dedupe", () => fixture(({ dir, importsDir, put, run }) => {
  put([eligible(), eligible({ session_id: "mac", execution_host: "DECLARED-MAC" }), eligible({ session_id: "unknown", execution_host: undefined, head_event_sha256: undefined })]);
  const first = run();
  assert.equal(first.count, 3);
  assert.deepEqual({ ...first.report.declaredHosts }, { "DECLARED-XPS": 1, "DECLARED-MAC": 1 });
  assert.equal(first.report.unknownHost, 1);
  const before = readFileSync(first.dest, "utf8");
  const again = run({ now: new Date("2026-11-08T19:31:00Z") });
  assert.equal(again.count, 0);
  assert.equal(again.report.duplicates, 3);
  assert.equal(again.dest, null);
  assert.equal(readdirSync(importsDir).filter((f) => f.endsWith(".json")).length, 1);
  assert.equal(readFileSync(first.dest, "utf8"), before);
  assert.equal(readImportedFirebedThreads(importsDir, { now }).length, 3);
  const taggedFile = join(dir, "tagged.json");
  writeFileSync(taggedFile, JSON.stringify({ threads: Object.fromEntries(first.threads.map((t) => [t.id, {}])) }));
  const r = collectThreads({ now, cfg: { threads: {} }, firebedPaths: [], importsDir,
    stopsFile: null, taggedFile, collectedFile: join(dir, "collected.json") });
  assert.equal(r.untaggedCount, 0);
  assert.equal(r.skippedAlreadyTagged, 3);
  assert.equal(threadsStatus({ taggedFile, collectedFile: join(dir, "collected.json") }).importCoverage.qualified, 3);
}));

test("conflicting same-ID host, full event-head, repo or content is explicit and cannot replace the first receipt", () => fixture(({ importsDir, put, run }) => {
  put([eligible()]);
  const original = run();
  for (const changed of [
    eligible({ execution_host: "DIFFERENT-HOST" }),
    eligible({ head_event_sha256: "abcdef012345ffff" }), // same legacy shortened ID
    eligible({ repo_root: "/synthetic/other-repo" }),
    eligible({ turns: [{ status: "completed", ended_at: end, objective: "different content" }] }),
  ]) {
    put([changed]);
    const r = run();
    assert.equal(r.count, 0);
    assert.deepEqual(r.report.reasons, { provenance_or_content_conflict: 1 });
  }
  assert.equal(readImportedFirebedThreads(importsDir, { now })[0].provenance.executionHost, "DECLARED-XPS");
  assert.equal(readdirSync(importsDir).filter((f) => f.endsWith(".json")).length, 1);
  // Independent on-disk conflict also fails closed, rather than first-file-wins.
  const rec = JSON.parse(readFileSync(original.dest, "utf8"));
  rec.threads[0].provenance.executionHost = "CONFLICT";
  writeFileSync(join(importsDir, "conflict.json"), JSON.stringify(rec));
  const report = {};
  assert.equal(readImportedFirebedThreads(importsDir, { now, report }).length, 0);
  assert.equal(report.conflictingIds, 1);
}));

test("intra-receipt conflicts quarantine both declarations and duplicate-only previews create no directory", () => fixture(({ importsDir, put, run }) => {
  put([eligible(), eligible({ execution_host: "OTHER" })]);
  const r = run({ dryRun: true });
  assert.equal(r.count, 0);
  assert.equal(r.report.rejected, 2);
  assert.equal(existsSync(importsDir), false);
  put([eligible(), eligible()]);
  const duplicates = run();
  assert.equal(duplicates.count, 1);
  assert.equal(duplicates.report.duplicates, 1);
}));

test("declared provenance survives actual collect/tag persistence, while stub model input remains summary-only", () => fixture(async ({ dir, importsDir, put, run }) => {
  put([eligible()]);
  const imported = run();
  const collected = collectThreads({ now, cfg: { threads: {} }, firebedPaths: [], importsDir,
    stopsFile: null, taggedFile: join(dir, "missing-tags.json"), collectedFile: join(dir, "collected.json") });
  let calls = 0;
  const taggedFile = join(dir, "tagged.json");
  const result = await tagThreads({ cfg: loadConfig(), now, deps: {
    collected, taggedFile, readClosures: () => ({}), readLedger: () => [], appendLedger: () => {}, closeProvider: () => {},
    openaiOp: async (_op, payload) => {
      calls++;
      assert.doesNotMatch(payload.state, /DECLARED-XPS|declared_unverified|importedAt|exportedAt/);
      return { ok: true, model: "gpt-6-luna", usage: { input: 0, output: 0 }, answers: {
        outcome: { choice: "verifier_failed", confidence: 0.9 }, friction_kind: { choice: "validator_gap", confidence: 0.9 },
        remediation_layer: { choice: "2-ci", confidence: 0.9 }, worth_mining: { answer: true, probabilityTrue: 0.9 },
      } };
    }, jevCall: () => assert.fail("no fallback"),
  } });
  assert.equal(calls, 1);
  assert.equal(result.tagged.length, 1);
  assert.ok(result.tagged[0].provenance, "source declaration must not be lost at tagging");
  assert.deepEqual(result.tagged[0].provenance, imported.threads[0].provenance);
  assert.deepEqual(JSON.parse(readFileSync(taggedFile)).threads[result.tagged[0].id].provenance, imported.threads[0].provenance);
}));

test("legacy normalized imports remain unchanged and unqualified, never silently promoted or retagged", () => fixture(({ importsDir, put, run }) => {
  put([eligible()]);
  const first = run();
  const rec = JSON.parse(readFileSync(first.dest, "utf8"));
  delete rec.threads[0].eligibility;
  writeFileSync(first.dest, JSON.stringify(rec));
  const before = readFileSync(first.dest, "utf8");
  const report = {};
  assert.deepEqual(readImportedFirebedThreads(importsDir, { now, report }), []);
  assert.equal(report.unqualified, 1);
  assert.deepEqual(run().report.reasons, { legacy_unqualified_id: 1 });
  assert.equal(readFileSync(first.dest, "utf8"), before);
}));

test("shipped bin/oracle preview creates no state/runs/import lock; actual import/restart dedupes and persists declared provenance", () => {
  // Nest the disposable source fixture under ROOT solely to reuse installed
  // dependencies via normal ESM ancestor resolution, never a source symlink.
  const shelf = join(ROOT, "runs", "import-test-runs");
  mkdirSync(shelf, { recursive: true });
  const dir = mkdtempSync(join(shelf, "cli-"));
  try {
    const source = join(dir, "source");
    mkdirSync(join(source, "bin"), { recursive: true });
    for (const path of ["src", "config"]) cpSync(join(ROOT, path), join(source, path), { recursive: true });
    cpSync(join(ROOT, "bin", "oracle"), join(source, "bin", "oracle"));
    const file = join(dir, "export.json");
    writeFileSync(file, JSON.stringify({ schema: FIREBED_EXPORT_SCHEMA, threads: [eligible(), eligible({ session_id: "active", status: "running" })] }));
    const invoke = (args) => spawnSync(process.execPath, [join(source, "bin", "oracle"), "threads", "import", "--file", file, "--json", ...args], {
      encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH, HOME: dir, ORACLE_NO_PROMPT: "1" },
    });
    const preview = invoke(["--dry-run"]);
    assert.equal(preview.status, 1, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).accepted, 1);
    assert.doesNotMatch(preview.stdout, /private fixture summary|approved-repo|summaryText/);
    assert.equal(existsSync(join(source, "state")), false);
    assert.equal(existsSync(join(source, "runs")), false);
    writeFileSync(file, JSON.stringify({ schema: FIREBED_EXPORT_SCHEMA, threads: [eligible()] }));
    assert.equal(invoke([]).status, 0);
    const restarted = invoke([]);
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.equal(JSON.parse(restarted.stdout).duplicates, 1);
    const importsDir = join(source, "state", "threads", "imports");
    const receipts = readdirSync(importsDir).filter((p) => p.endsWith(".json"));
    assert.equal(receipts.length, 1);
    assert.equal(JSON.parse(readFileSync(join(importsDir, receipts[0]))).threads[0].provenance.executionHost, "DECLARED-XPS");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("headless imports preserve the actual prior fallback ID while correcting native completion time", () => fixture(({ put, run }) => {
  for (const [index, updated] of [[1, "2026-11-08T19:00:00Z"], [2, undefined]]) {
    const raw = eligible({ session_id: `headless-${index}`, head_event_sha256: undefined, updated_at: updated });
    const legacyTime = updated ?? end; // exact old raw value, not canonical .000Z
    const sig = createHash("sha256").update(`${raw.session_id}:${legacyTime}`).digest("hex").slice(0, 12);
    put([raw]);
    const first = run();
    assert.equal(first.threads[0].id, `firebed:${raw.session_id}:${sig}`, "upgrade must not invent another paid-tagging identity");
    assert.equal(first.threads[0].completedAt, "2026-11-08T18:00:00.000Z", "legacy update time is identity ONLY, never completion");
    assert.equal(first.threads[0].provenance.eventHead, null);
    assert.equal(run().report.duplicates, 1);
  }
}));

test("metadata-only CLI handler excludes summary/path/error text; rejected previews return nonzero and write nothing", () => fixture(async ({ file, importsDir, put }) => {
  put([eligible(), eligible({ session_id: "active", status: "running" })]);
  const out = [];
  const code = await threadsMain("import", { file, json: true, "dry-run": true }, (o, k) => o[k], { importsDir, out: (s) => out.push(s) });
  assert.equal(code, 1);
  const r = JSON.parse(out[0]);
  assert.equal(r.accepted, 1);
  assert.equal(r.rejected, 1);
  assert.doesNotMatch(out[0], /private fixture summary|approved-repo|summaryText|prompt|verifierFailures/);
  assert.equal(existsSync(importsDir), false);
}));
