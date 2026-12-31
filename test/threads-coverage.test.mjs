// Offline tests for D13 generic 4-source thread coverage reconciliation.
// Synthetic temp fixtures only; never reads host HOME or external state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ROOT } from "../src/config.mjs";
import { INTERACTIVE_SOURCE_FAMILIES, collectThreads } from "../src/threads/collect.mjs";
import { threadsMain, threadsStatus } from "../src/threads/index.mjs";

const NOW = new Date("2026-12-20T12:00:00Z");
const IDLE_AT = "2026-12-20T10:00:00Z";
const ACTIVE_AT = "2026-12-20T11:50:00Z";

function writeTranscript(file, lines, mtime = IDLE_AT) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Array.isArray(lines) ? `${lines.join("\n")}\n` : `${lines}\n`);
  const d = new Date(mtime);
  utimesSync(file, d, d);
}

function makeFixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oracle-threads-coverage-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const claudeDir = join(dir, ".claude", "projects");
  const codexDir = join(dir, ".codex", "sessions");
  const codexArchivedDir = join(dir, ".codex", "archived_sessions");
  const antigravityDir = join(dir, ".gemini", "antigravity", "brain");
  const stateDir = join(dir, "state");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(codexArchivedDir, { recursive: true });
  mkdirSync(antigravityDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const opts = {
    now: NOW,
    cfg: { threads: { idleMinutes: 30, maxInputChars: 4000 } },
    firebedPaths: [],
    importsDir: join(stateDir, "imports"),
    stopsFile: join(stateDir, "stops.jsonl"),
    taggedFile: join(stateDir, "tagged.json"),
    collectedFile: join(stateDir, "collected.json"),
    claudeDir,
    codexDir,
    codexArchivedDir,
    antigravityDir,
    resolveRepo: () => "example-org/api-oracle",
    gitInfo: () => ({ branch: "fixture", recentCommits: [] }),
  };

  return {
    dir,
    stateDir,
    opts,
    claudeFile: (id, project = "proj-alpha") => join(claudeDir, project, `${id}.jsonl`),
    claudeNestedFile: (rel) => join(claudeDir, "proj-alpha", rel),
    codexSessionFile: (id) => join(codexDir, "2026", "12", "20", `${id}.jsonl`),
    codexArchivedFile: (id) => join(codexArchivedDir, `${id}.jsonl`),
    agyFile: (id) => join(antigravityDir, id, ".system_generated", "logs", "transcript.jsonl"),
  };
}

function assertCoverageInvariants(coverage) {
  assert.deepEqual(Object.keys(coverage).sort(), [...INTERACTIVE_SOURCE_FAMILIES].sort());
  for (const [family, info] of Object.entries(coverage)) {
    assert.equal(typeof info.rootPresent, "boolean", `${family}.rootPresent`);
    assert.equal(typeof info.truncated, "boolean", `${family}.truncated`);
    assert.equal(typeof info.complete, "boolean", `${family}.complete`);
    assert.equal(info.discovered, info.ingested + info.excluded, `${family}: discovered === ingested + excluded`);
    assert.ok(info.ingested <= info.eligible, `${family}: ingested <= eligible`);
    assert.ok(info.eligible <= info.discovered, `${family}: eligible <= discovered`);
    const reasonSum = Object.values(info.excludedReasons).reduce((sum, n) => sum + n, 0);
    assert.equal(reasonSum, info.excluded, `${family}: sum(excludedReasons) === excluded`);
  }
}

test("all 4 interactive families reconcile discovery, ingestion, deduplication, and nested claude files", (t) => {
  const fx = makeFixture(t);
  const archivedUuid = "019a5f40-1111-7000-8000-111111111111";
  const sharedUuid = "019a5f40-2222-7000-8000-222222222222";

  // Claude: 1 ingested, 1 active, 2 nested subagent files (depth 2 & 3) that must not be ingested.
  writeTranscript(fx.claudeFile("claude-idle"), JSON.stringify({ type: "user", message: { content: "fix parser edge case" } }));
  writeTranscript(fx.claudeFile("claude-active"), JSON.stringify({ type: "user", message: { content: "still typing" } }), ACTIVE_AT);
  writeTranscript(fx.claudeNestedFile("claude-idle/subagents/agent-1.jsonl"), JSON.stringify({ type: "user", message: { content: "nested subagent 1" } }));
  writeTranscript(fx.claudeNestedFile("subagents/agent-2.jsonl"), JSON.stringify({ type: "user", message: { content: "nested subagent 2" } }));

  // Codex sessions: 1 dated session, 1 metadata-only (no usable turns), 1 shared session (older mtime).
  writeTranscript(fx.codexSessionFile("codex-dated"), JSON.stringify({ role: "user", content: "verify build matrix" }));
  writeTranscript(fx.codexSessionFile("codex-empty"), JSON.stringify({ type: "session_meta" }));
  writeTranscript(
    fx.codexSessionFile(`rollout-2026-12-20T09-00-00-${sharedUuid}`),
    JSON.stringify({ role: "user", content: "older copy in sessions" }),
    "2026-12-20T09:00:00Z",
  );

  // Codex archived: 1 flat rollout UUID session, 1 plain flat session, 1 shared session (newer mtime wins).
  writeTranscript(
    fx.codexArchivedFile(`rollout-2026-12-20T10-00-00-${archivedUuid}`),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "archived rollout prompt" } }),
  );
  writeTranscript(fx.codexArchivedFile("archived-flat"), JSON.stringify({ role: "user", content: "archived flat prompt" }));
  writeTranscript(
    fx.codexArchivedFile(`rollout-2026-12-20T10-30-00-${sharedUuid}`),
    JSON.stringify({ role: "user", content: "newer copy in archived" }),
    "2026-12-20T10:30:00Z",
  );

  // Antigravity: 1 ingested session.
  writeTranscript(fx.agyFile("agy-idle"), JSON.stringify({ type: "USER_INPUT", content: "check coverage report" }));

  const res = collectThreads(fx.opts);
  assert.equal(res.coverageComplete, true);
  assertCoverageInvariants(res.sourceCoverage);

  // Existing downstream source tag stays "codex" for both codex-sessions and codex-archived.
  const codexThreads = res.threads.filter((th) => th.source === "codex");
  assert.deepEqual(
    codexThreads.map((th) => th.sessionId).sort(),
    [archivedUuid, sharedUuid, "archived-flat", "codex-dated"].sort(),
  );
  const sharedThread = codexThreads.find((th) => th.sessionId === sharedUuid);
  assert.match(sharedThread.summaryText, /newer copy in archived/);
  assert.doesNotMatch(sharedThread.summaryText, /older copy in sessions/);
  assert.equal(res.countsBySource.codex, 4);
  assert.equal(res.countsBySource.claude, 1);
  assert.equal(res.countsBySource.antigravity, 1);
  assert.equal(res.untaggedCount, 6);

  // Nested subagent files are reconciled on claude without polluting discovered/ingested.
  assert.equal(res.sourceCoverage.claude.discovered, 2);
  assert.equal(res.sourceCoverage.claude.eligible, 1);
  assert.equal(res.sourceCoverage.claude.ingested, 1);
  assert.equal(res.sourceCoverage.claude.excluded, 1);
  assert.deepEqual(res.sourceCoverage.claude.excludedReasons, { active_within_idle: 1 });
  assert.equal(res.sourceCoverage.claude.nestedExcludedFiles, 2);
  assert.equal(res.sourceCoverage.claude.complete, true);

  // Codex sessions lost sharedUuid to newer archived copy and excluded metadata-only session.
  assert.equal(res.sourceCoverage["codex-sessions"].discovered, 3);
  assert.equal(res.sourceCoverage["codex-sessions"].ingested, 1);
  assert.equal(res.sourceCoverage["codex-sessions"].excluded, 2);
  assert.deepEqual(res.sourceCoverage["codex-sessions"].excludedReasons, {
    duplicate_session: 1,
    no_usable_turns: 1,
  });
  assert.equal(res.sourceCoverage["codex-sessions"].complete, true);

  // Codex archived ingested all 3 (archivedUuid, archived-flat, sharedUuid).
  assert.equal(res.sourceCoverage["codex-archived"].discovered, 3);
  assert.equal(res.sourceCoverage["codex-archived"].eligible, 3);
  assert.equal(res.sourceCoverage["codex-archived"].ingested, 3);
  assert.equal(res.sourceCoverage["codex-archived"].excluded, 0);
  assert.deepEqual(res.sourceCoverage["codex-archived"].excludedReasons, {});
  assert.equal(res.sourceCoverage["codex-archived"].complete, true);

  assert.equal(res.sourceCoverage.antigravity.discovered, 1);
  assert.equal(res.sourceCoverage.antigravity.ingested, 1);
  assert.equal(res.sourceCoverage.antigravity.complete, true);
});

test("reconciles already_tagged, refused, cursor_conflict, and oversized exclusions accurately", (t) => {
  const fx = makeFixture(t);

  writeTranscript(fx.claudeFile("tagged-s"), JSON.stringify({ type: "user", message: { content: "done" } }));
  writeTranscript(fx.claudeFile("refused-s"), JSON.stringify({ type: "user", message: { content: "refused" } }));
  writeTranscript(fx.codexArchivedFile("cursor-s"), JSON.stringify({ role: "user", content: "shrank" }));
  writeTranscript(fx.agyFile("oversized-s"), JSON.stringify({ type: "USER_INPUT", content: "x".repeat(240) }));

  // First pass without tagged/refused state to grab exact generated IDs.
  const probe = collectThreads({ ...fx.opts, cfg: { threads: { idleMinutes: 30, maxInputChars: 4000 } }, save: false, dryRun: true });
  const taggedId = probe.threads.find((th) => th.sessionId === "tagged-s").id;
  const refusedId = probe.threads.find((th) => th.sessionId === "refused-s").id;

  writeFileSync(fx.opts.taggedFile, JSON.stringify({
    threads: { [taggedId]: { id: taggedId, source: "claude", sessionId: "tagged-s", completedAt: IDLE_AT } },
    watermarks: { "codex:cursor-s": { offset: 99_999, turns: 10, overlap: null } },
    refusals: { [refusedId]: { source: "claude", reason: "openai_refusal_strict" } },
  }));

  const res = collectThreads({
    ...fx.opts,
    cfg: { threads: { idleMinutes: 30, maxInputChars: 240 } },
  });
  assertCoverageInvariants(res.sourceCoverage);
  assert.equal(res.untaggedCount, 0);
  assert.equal(res.coverageComplete, true);

  assert.equal(res.sourceCoverage.claude.discovered, 2);
  assert.equal(res.sourceCoverage.claude.ingested, 0);
  assert.equal(res.sourceCoverage.claude.eligible, 1); // refused-s was eligible before refusal gate
  assert.equal(res.sourceCoverage.claude.excluded, 2);
  assert.deepEqual(res.sourceCoverage.claude.excludedReasons, {
    already_tagged: 1,
    refused: 1,
  });

  assert.deepEqual(res.sourceCoverage["codex-archived"].excludedReasons, { cursor_conflict: 1 });
  assert.deepEqual(res.sourceCoverage.antigravity.excludedReasons, { oversized: 1 });
});

test("missing or null roots set rootPresent=false, complete=false, coverageComplete=false; dryRun writes zero files", async (t) => {
  const fx = makeFixture(t);
  writeTranscript(fx.codexArchivedFile("s1"), JSON.stringify({ role: "user", content: "hello" }));

  // Fresh state directory for dry-run check.
  const dryState = join(fx.dir, "dry-state");
  const dryCollected = join(dryState, "nested", "collected.json");
  const dryTagged = join(dryState, "nested", "tagged.json");
  const dryRes = collectThreads({
    ...fx.opts,
    taggedFile: dryTagged,
    collectedFile: dryCollected,
    stopsFile: join(dryState, "nested", "stops.jsonl"),
    importsDir: join(dryState, "nested", "imports"),
    claudeDir: null,
    codexDir: join(fx.dir, "missing-codex"),
    save: false,
    dryRun: true,
  });
  assert.equal(existsSync(dryState), false, "dryRun+save=false must create zero files or directories");
  assert.equal(dryRes.untaggedCount, 1);
  assert.equal(dryRes.coverageComplete, false);
  assert.equal(dryRes.sourceCoverage.claude.rootPresent, false);
  assert.equal(dryRes.sourceCoverage.claude.complete, false);
  assert.equal(dryRes.sourceCoverage["codex-sessions"].rootPresent, false);
  assert.equal(dryRes.sourceCoverage["codex-sessions"].complete, false);
  assert.equal(dryRes.sourceCoverage["codex-archived"].rootPresent, true);
  assert.equal(dryRes.sourceCoverage["codex-archived"].complete, true);
  assert.equal(dryRes.sourceCoverage.antigravity.rootPresent, true);
  assert.equal(dryRes.sourceCoverage.antigravity.complete, true);

  // Uninitialized STATE_DIR status must warn instead of showing a clean zero audit.
  const uninitStatus = threadsStatus({
    taggedFile: dryTagged,
    collectedFile: dryCollected,
    stopsFile: join(dryState, "stops.jsonl"),
  });
  assert.equal(uninitStatus.lastCollectedAt, null);
  assert.equal(uninitStatus.sourceCoverage, null);
  assert.equal(uninitStatus.coverageComplete, null);

  const uninitLines = [];
  await threadsMain("status", {}, (o, k) => o[k], {
    taggedFile: dryTagged,
    collectedFile: dryCollected,
    stopsFile: join(dryState, "stops.jsonl"),
    out: (m) => uninitLines.push(m),
  });
  assert.match(uninitLines.join("\n"), /no collection has been recorded/i);
  assert.match(uninitLines.join("\n"), /uninitialized/i);

  // Persisted incomplete collection surfaces sourceCoverage and incomplete families in JSON & human output.
  collectThreads({
    ...fx.opts,
    claudeDir: null,
    codexDir: join(fx.dir, "missing-codex"),
  });
  const savedStatus = threadsStatus({
    taggedFile: fx.opts.taggedFile,
    collectedFile: fx.opts.collectedFile,
    stopsFile: fx.opts.stopsFile,
  });
  assert.equal(savedStatus.coverageComplete, false);
  assert.equal(savedStatus.sourceCoverage.claude.complete, false);

  const jsonOut = [];
  await threadsMain("status", { json: true }, (o, k) => o[k], {
    taggedFile: fx.opts.taggedFile,
    collectedFile: fx.opts.collectedFile,
    stopsFile: fx.opts.stopsFile,
    out: (m) => jsonOut.push(m),
  });
  const parsed = JSON.parse(jsonOut[0]);
  assert.equal(parsed.coverageComplete, false);
  assert.equal(parsed.sourceCoverage.claude.rootPresent, false);
  assert.equal(parsed.sourceCoverage["codex-archived"].ingested, 1);

  const humanOut = [];
  await threadsMain("status", {}, (o, k) => o[k], {
    taggedFile: fx.opts.taggedFile,
    collectedFile: fx.opts.collectedFile,
    stopsFile: fx.opts.stopsFile,
    out: (m) => humanOut.push(m),
  });
  const humanText = humanOut.join("\n");
  assert.match(humanText, /coverage incomplete/i);
  assert.match(humanText, /claude/);
  assert.match(humanText, /codex-sessions/);
  assert.doesNotMatch(humanText, /antigravity/);
  assert.doesNotMatch(humanText, /codex-archived/);
});

test("import coverage issues keep coverageComplete=false even when all 4 interactive roots are present", (t) => {
  const fx = makeFixture(t);
  mkdirSync(fx.opts.importsDir, { recursive: true });
  writeFileSync(join(fx.opts.importsDir, "legacy.json"), JSON.stringify({
    threads: [{ id: "firebed:legacy:abcdef123456", source: "firebed", sessionId: "legacy", summaryText: "legacy" }],
  }));

  const res = collectThreads(fx.opts);
  assert.equal(res.importCoverage.unqualified, 1);
  assert.equal(res.sourceCoverage.claude.complete, true);
  assert.equal(res.sourceCoverage["codex-sessions"].complete, true);
  assert.equal(res.sourceCoverage["codex-archived"].complete, true);
  assert.equal(res.sourceCoverage.antigravity.complete, true);
  assert.equal(res.coverageComplete, false);
});

test("default HOME discovery outside NODE_TEST_CONTEXT includes codex-archived and respects explicit opts", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oracle-home-coverage-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runs = join(dir, "runs");
  const state = join(dir, "state");
  mkdirSync(runs, { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(join(dir, ".gemini", "antigravity", "brain"), { recursive: true });
  mkdirSync(join(dir, ".claude", "projects"), { recursive: true });
  mkdirSync(join(dir, ".codex", "sessions"), { recursive: true });
  writeTranscript(
    join(dir, ".codex", "archived_sessions", "archived-home.jsonl"),
    JSON.stringify({ role: "user", content: "home archived cue" }),
  );

  const env = { ...process.env, HOME: dir, ORACLE_STATE_DIR: state, ORACLE_RUNS_DIR: runs };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
      import { collectThreads } from "./src/threads/collect.mjs";
      const now = new Date("2026-12-20T12:00:00Z");
      const allHome = collectThreads({ now, firebedPaths: [], save: false, dryRun: true });
      const optOut = collectThreads({ now, firebedPaths: [], codexArchivedDir: null, save: false, dryRun: true });
      console.log(JSON.stringify({
        allCount: allHome.untaggedCount,
        allComplete: allHome.coverageComplete,
        archivedIngested: allHome.sourceCoverage["codex-archived"].ingested,
        optOutCount: optOut.untaggedCount,
        optOutComplete: optOut.coverageComplete,
        optOutClaudePresent: optOut.sourceCoverage.claude.rootPresent,
      }));
    `,
  ], { cwd: ROOT, encoding: "utf8", env });

  assert.deepEqual(JSON.parse(output), {
    allCount: 1,
    allComplete: true,
    archivedIngested: 1,
    optOutCount: 0,
    optOutComplete: false,
    optOutClaudePresent: false,
  });
  assert.equal(readdirSync(state).length, 0);
});

test("post-merge COLLECTION_LIMIT slice reconciles dropped and partially sliced interactive sessions", (t) => {
  const fx = makeFixture(t);
  const fakeDb = join(fx.dir, "firebed.sqlite");
  writeFileSync(fakeDb, "");

  // 199 newer Firebed sessions leave only 1 slot in the 200-item COLLECTION_LIMIT.
  const fbSessions = Array.from({ length: 199 }, (_, i) => ({
    session_id: `fb-${String(i).padStart(3, "0")}`,
    status: "completed",
    active_turn_id: null,
    head_event_sha256: `${String(i).padStart(12, "a")}`,
    updated_at: "2026-12-20T11:00:00Z",
    repo_root: "/synthetic/repo",
  }));
  const fbTurns = fbSessions.map((s) => ({
    session_id: s.session_id,
    turn_id: "t1",
    status: "completed",
    prompt_preview: "ok",
    completed_at: "2026-12-20T11:00:00Z",
  }));
  const runSqlite = (_db, sql) => {
    if (sql.includes("FROM sessions")) return fbSessions;
    if (sql.includes("FROM turns")) return fbTurns;
    return [];
  };

  // Multi-chunk claude session (20 turns -> 2 chunks): chunk 0 keeps slot 200, chunk 1 is sliced off.
  const claudeLines = Array.from({ length: 20 }, (_, i) =>
    JSON.stringify({ type: "user", message: { content: `claude turn ${i + 1}` } }),
  );
  writeTranscript(fx.claudeFile("claude-multi"), claudeLines, "2026-12-20T10:30:00Z");

  // Older codex-archived session is completely sliced off at index 201.
  writeTranscript(
    fx.codexArchivedFile("archived-sliced"),
    JSON.stringify({ role: "user", content: "older archived cue" }),
    "2026-12-20T09:00:00Z",
  );

  const res = collectThreads({
    ...fx.opts,
    firebedPaths: [fakeDb],
    runSqlite,
  });

  assert.equal(res.untaggedCount, 202);
  assert.equal(res.threads.length, 200);
  assert.equal(res.coverageComplete, false);
  assertCoverageInvariants(res.sourceCoverage);

  // Claude kept chunk 0 (ingested=1) but lost chunk 1 to post-merge slice (truncated=true).
  assert.equal(res.sourceCoverage.claude.discovered, 1);
  assert.equal(res.sourceCoverage.claude.eligible, 1);
  assert.equal(res.sourceCoverage.claude.ingested, 1);
  assert.equal(res.sourceCoverage.claude.excluded, 0);
  assert.equal(res.sourceCoverage.claude.truncated, true);
  assert.equal(res.sourceCoverage.claude.complete, false);

  // Codex archived lost its entire session to COLLECTION_LIMIT slice.
  assert.equal(res.sourceCoverage["codex-archived"].discovered, 1);
  assert.equal(res.sourceCoverage["codex-archived"].eligible, 0);
  assert.equal(res.sourceCoverage["codex-archived"].ingested, 0);
  assert.equal(res.sourceCoverage["codex-archived"].excluded, 1);
  assert.deepEqual(res.sourceCoverage["codex-archived"].excludedReasons, { collection_or_io_cap: 1 });
  assert.equal(res.sourceCoverage["codex-archived"].truncated, true);
  assert.equal(res.sourceCoverage["codex-archived"].complete, false);

  // Untouched roots remain complete.
  assert.equal(res.sourceCoverage["codex-sessions"].complete, true);
  assert.equal(res.sourceCoverage.antigravity.complete, true);
});

