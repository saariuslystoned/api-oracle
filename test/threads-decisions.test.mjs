// Flint completed-thread decision tagging and overnight draft PR admission (#38).
// Fully offline: OpenAI /v1/decisions, TypeSafe Jev /v1/systemone, SQLite, git
// and GitHub are exercised via deterministic in-memory/loopback fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ROOT, loadConfig } from "../src/config.mjs";
import { encodeDecisionsRequest, decodeDecisionsResponse, evaluateDecisions } from "../src/providers/openai.mjs";
import { redactThreadText, containsUnredactedSecret } from "../src/threads/redact.mjs";
import { FIREBED_EXPORT_SCHEMA, collectStopThreads, collectThreads, importFirebedExport, readFirebedSqliteThreads } from "../src/threads/collect.mjs";
import { THREAD_QUESTIONS, decodeJevResponse, encodeJevRequest, evaluateJevFallback, readTaggedThreads, tagThreads } from "../src/threads/tag.mjs";
import { threadsMain, threadsRefusal } from "../src/threads/index.mjs";
import { hookMain, recordThreadStop } from "../src/hooks.mjs";
import { collectNight, dayWindow, ledgerDigest, nightWindow, threadsDigest } from "../src/lessons/collect.mjs";
import { renderDigest } from "../src/lessons/distill.mjs";
import { PROPOSALS_FILE, parseProposals, renderProposals } from "../src/lessons/proposals.mjs";
import { landNight } from "../src/lessons/land.mjs";
import { lessonsTick } from "../src/lessons/run.mjs";
import { approvalState, approveGuardIfNone, listGuards, readApprovals, revokeGuard } from "../src/guards/approvals.mjs";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "oracle-threads-38-"));
}

// Match transcript activity to the fixture clock, not the CI machine's clock.
function writeTranscript(path, text, time = "2026-11-07T09:00:00Z") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, new Date(time), new Date(time));
}

function makeOpenAiAnswers() {
  return [
    {
      name: "outcome",
      type: "choice",
      choice: "steered_pass",
      confidence: 0.91,
      probabilities: [
        { value: "clean_pass", probability: 0.03 },
        { value: "steered_pass", probability: 0.91 },
        { value: "stalled", probability: 0.02 },
        { value: "verifier_failed", probability: 0.02 },
        { value: "blocked_gate", probability: 0.02 },
      ],
    },
    {
      name: "friction_kind",
      type: "choice",
      choice: "steer_correction",
      confidence: 0.88,
      probabilities: [
        { value: "none", probability: 0.02 },
        { value: "steer_correction", probability: 0.88 },
        { value: "missing_skill", probability: 0.04 },
        { value: "contract_drift", probability: 0.02 },
        { value: "validator_gap", probability: 0.02 },
        { value: "tool_friction", probability: 0.02 },
      ],
    },
    {
      name: "remediation_layer",
      type: "choice",
      choice: "3-skill",
      confidence: 0.84,
      probabilities: [
        { value: "none", probability: 0.02 },
        { value: "1-architecture", probability: 0.04 },
        { value: "2-ci", probability: 0.06 },
        { value: "3-skill", probability: 0.84 },
        { value: "4-process", probability: 0.04 },
      ],
    },
    {
      name: "worth_mining",
      type: "predicate",
      probability: 0.93,
    },
  ];
}

test("OpenAI /v1/decisions codec encodes choice+boolean questions, decodes probabilities/usage, and surfaces refusals", async () => {
  const wire = encodeDecisionsRequest({
    model: "gpt-6-luna",
    state: "repo: example-org/workspace\nsteer: send {state, questions} wire schema",
    questions: THREAD_QUESTIONS,
  });
  assert.equal(wire.model, "gpt-6-luna");
  assert.equal(wire.questions.length, 4);
  assert.equal(wire.questions.find((q) => q.name === "worth_mining").type, "predicate");
  assert.equal(wire.questions.find((q) => q.name === "outcome").choices.length, 5);

  const decoded = decodeDecisionsResponse(
    {
      model: "gpt-6-luna-2026-10",
      answers: makeOpenAiAnswers(),
      usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 200 }, output_tokens: 80 },
    },
    THREAD_QUESTIONS,
  );
  assert.equal(decoded.ok, true);
  assert.equal(decoded.answers.outcome.choice, "steered_pass");
  assert.equal(decoded.answers.worth_mining.answer, true);
  assert.deepEqual(decoded.usage, { input: 800, cachedInput: 200, output: 80 });

  const refused = decodeDecisionsResponse(
    {
      model: "gpt-6-luna-2026-10",
      answers: [
        ...makeOpenAiAnswers().slice(0, 3),
        { name: "worth_mining", type: "refusal" },
      ],
      usage: { input_tokens: 400, input_tokens_details: { cached_tokens: 100 }, output_tokens: 25 },
    },
    THREAD_QUESTIONS,
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.refusal, true);
  assert.equal(refused.model, "gpt-6-luna-2026-10");
  assert.deepEqual(refused.usage, { input: 300, cachedInput: 100, output: 25 });

  const invalidBilled = decodeDecisionsResponse(
    {
      model: "gpt-6-luna-2026-10",
      answers: [
        ...makeOpenAiAnswers().slice(0, 3),
        { name: "worth_mining", type: "predicate", probability: "not-a-number" },
      ],
      usage: { input_tokens: 250, output_tokens: 15 },
    },
    THREAD_QUESTIONS,
  );
  assert.equal(invalidBilled.ok, false);
  assert.equal(invalidBilled.model, "gpt-6-luna-2026-10");
  assert.deepEqual(invalidBilled.usage, { input: 250, cachedInput: 0, output: 15 });

  // Live HTTP loopback verification of evaluateDecisions (ok, billed refusal, and billed malformed answer) against 127.0.0.1.
  let seenAuth = null;
  let seenPath = null;
  let mode = "ok";
  const srv = createServer((req, res) => {
    seenAuth = req.headers.authorization;
    seenPath = req.url;
    res.writeHead(200, { "content-type": "application/json" });
    if (mode === "refusal") {
      res.end(JSON.stringify({
        model: "gpt-6-luna-2026-10",
        answers: [...makeOpenAiAnswers().slice(0, 3), { name: "worth_mining", type: "refusal" }],
        usage: { input_tokens: 400, input_tokens_details: { cached_tokens: 100 }, output_tokens: 25 },
      }));
      return;
    }
    if (mode === "invalid") {
      res.end(JSON.stringify({
        model: "gpt-6-luna-2026-10",
        answers: [...makeOpenAiAnswers().slice(0, 3)],
        usage: { input_tokens: 250, output_tokens: 15 },
      }));
      return;
    }
    res.end(JSON.stringify({
      model: "gpt-6-luna",
      answers: makeOpenAiAnswers(),
      usage: { input_tokens: 400, output_tokens: 40 },
    }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const { port } = srv.address();
    const apiBaseUrl = `http://127.0.0.1:${port}`;
    const res = await evaluateDecisions({
      model: "gpt-6-luna",
      state: "thread summary",
      questions: THREAD_QUESTIONS,
      apiKey: "test-key",
      apiBaseUrl,
    });
    assert.equal(res.ok, true);
    assert.equal(seenPath, "/v1/decisions");
    assert.equal(seenAuth, "Bearer test-key");
    assert.equal(res.answers.remediation_layer.choice, "3-skill");

    mode = "refusal";
    const refHttp = await evaluateDecisions({
      model: "gpt-6-luna",
      state: "thread summary",
      questions: THREAD_QUESTIONS,
      apiKey: "test-key",
      apiBaseUrl,
    });
    assert.equal(refHttp.ok, false);
    assert.equal(refHttp.status, 422);
    assert.equal(refHttp.refusal, true);
    assert.equal(refHttp.model, "gpt-6-luna-2026-10");
    assert.deepEqual(refHttp.usage, { input: 300, cachedInput: 100, output: 25 });

    mode = "invalid";
    const invHttp = await evaluateDecisions({
      model: "gpt-6-luna",
      state: "thread summary",
      questions: THREAD_QUESTIONS,
      apiKey: "test-key",
      apiBaseUrl,
    });
    assert.equal(invHttp.ok, false);
    assert.equal(invHttp.status, 502);
    assert.equal(invHttp.model, "gpt-6-luna-2026-10");
    assert.deepEqual(invHttp.usage, { input: 250, cachedInput: 0, output: 15 });

    // Billed OpenAI refusal records non-zero OpenAI usage + costUsd in the ledger before Jev fallback!
    const dir = tempDir();
    try {
      mode = "refusal";
      const ledgerEntries = [];
      const taggedFile = join(dir, "tagged.json");
      const tagRes = await tagThreads({
        cfg: loadConfig(),
        now: new Date("2026-11-07T12:10:00.000Z"),
        deps: {
          collected: {
            threads: [{
              id: "codex:refusal-billed-1",
              source: "codex",
              sessionId: "refusal-billed-1",
              repo: ROOT,
              ghRepo: "example-org/api-oracle",
              completedAt: "2026-11-07T12:00:00.000Z",
              summaryText: "clean thread summary",
              verifierFailures: [],
              dpoPairs: [],
            }],
          },
          taggedFile,
          readClosures: () => ({}),
          readLedger: () => ledgerEntries,
          appendLedger: (entry) => ledgerEntries.push({ at: "2026-11-07T12:10:00.000Z", ...entry }),
          closeProvider: () => {},
          openaiOp: (_op, payload) => evaluateDecisions({ ...payload, apiKey: "test-key", apiBaseUrl }),
          jevCall: async () => ({
            ok: true,
            model: "jev-1.13.0",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
            usage: { input: 500, cachedInput: 0, output: 20 },
          }),
        },
      });
      assert.equal(tagRes.tagged.length, 1);
      assert.equal(tagRes.tagged[0].decisionProvider, "jev");
      assert.equal(ledgerEntries.length, 2);
      assert.equal(ledgerEntries[0].provider, "openai");
      assert.equal(ledgerEntries[0].error, 422);
      assert.deepEqual(ledgerEntries[0].usage, { input: 300, cachedInput: 100, output: 25 });
      assert.ok(ledgerEntries[0].costUsd > 0, `expected non-zero billed refusal costUsd, got ${ledgerEntries[0].costUsd}`);
      assert.equal(ledgerEntries[1].provider, "jev");
      assert.equal(tagRes.costUsd, +(ledgerEntries[0].costUsd + ledgerEntries[1].costUsd).toFixed(9));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

function passiveFixture(t) {
  const dir = realpathSync(tempDir());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const opts = {
    now: new Date("2026-12-12T12:00:00Z"), cfg: { threads: { idleMinutes: 30 } },
    firebedPaths: [], importsDir: null, stopsFile: join(dir, "stops.jsonl"),
    taggedFile: join(dir, "tagged.json"), collectedFile: join(dir, "collected.json"),
    antigravityDir: join(dir, ".gemini", "antigravity", "brain"),
    claudeDir: join(dir, ".claude", "projects"), codexDir: join(dir, ".codex", "sessions"),
    resolveRepo: () => "example-org/api-oracle", gitInfo: () => ({ branch: "fixture", recentCommits: [] }),
  };
  const agy = (id) => join(opts.antigravityDir, id, ".system_generated", "logs", "transcript.jsonl");
  const claude = (id, project = "project") => join(opts.claudeDir, project, `${id}.jsonl`);
  const codex = (id) => join(opts.codexDir, "2026", "12", "12", `${id}.jsonl`);
  return { dir, opts, agy, claude, codex };
}

test("passive intake without stops: all harnesses, exact idle boundary, newest first and no tool or secret text", async (t) => {
  const { opts, agy, claude, codex } = passiveFixture(t);
  const uuid = "019a5f40-aaaa-7000-8000-111111111111";
  writeTranscript(agy("shared"), JSON.stringify({ type: "USER_INPUT", content: "fix ghp_1234567890abcdef123456" }), "2026-12-12T11:00:00Z");
  writeTranscript(claude("shared"), JSON.stringify({ type: "user", message: { content: [
    { type: "text", text: "ask customer@example.com" }, { type: "tool_result", text: "PRIVATE_TOOL" },
  ] } }), "2026-12-12T11:30:00Z");
  writeTranscript(codex(`rollout-2026-12-12T11-10-00-${uuid}`), JSON.stringify({
    type: "response_item", payload: { role: "user", content: [{ type: "input_text", text: "test sk-proj-1234567890abcdefGHIJKL" }] },
  }), "2026-12-12T11:10:00Z");
  writeTranscript(codex("active"), JSON.stringify({ role: "user", content: "active" }), "2026-12-12T11:30:01Z");
  const preview = collectThreads({ ...opts, dryRun: true });
  assert.equal(existsSync(opts.collectedFile), false);
  assert.deepEqual(preview.threads.map((r) => [r.source, r.sessionId]), [
    ["claude", "shared"], ["codex", uuid], ["antigravity", "shared"],
  ]);
  assert.equal(new Set(preview.threads.map((r) => r.id)).size, 3);
  assert.deepEqual(collectThreads(opts), preview);
  assert.doesNotMatch(readFileSync(opts.collectedFile, "utf8"), /PRIVATE_TOOL|customer@|ghp_|sk-proj-/);
  for (const r of preview.threads) {
    assert.match(r.summaryText, /REDACTED/);
    assert.equal(containsUnredactedSecret(r.summaryText), false);
  }
  const active = collectThreads({ ...opts, includeActive: true, dryRun: true });
  assert.equal(active.threads[0].sessionId, "active");
  const tagged = await tagThreads({ cfg: loadConfig(), now: opts.now, limit: 1, deps: {
    ...opts, importsDir: join(dirname(opts.stopsFile), "imports"),
    readClosures: () => ({}), readLedger: () => [], appendLedger: () => {},
    openaiOp: async () => ({ ok: true, answers: {}, usage: {} }), jevCall: () => assert.fail("no fallback"),
  } });
  assert.deepEqual(tagged.tagged.map((r) => r.id), [preview.threads[0].id]);
  assert.equal(collectThreads(opts).threads[0].sessionId, uuid);
});

test("metadata-only files cannot crowd out earlier Codex turns; event and response copies count once", (t) => {
  const { opts, codex } = passiveFixture(t);
  for (let i = 0; i < 200; i++) {
    writeTranscript(codex(`meta-${i}`), '{"type":"session_meta"}', "2026-12-12T11:00:00Z");
  }
  const event = JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "fix tests" } });
  writeTranscript(codex("event-only"), event);
  writeTranscript(join(opts.codexDir, "flat.jsonl"), event);
  writeTranscript(join(opts.codexDir, "auth.jsonl"), event);
  writeTranscript(codex("both"), `${event}\n${JSON.stringify({ role: "user", content: "fix tests" })}`);
  const rows = collectStopThreads(opts);
  assert.deepEqual(rows.map((r) => [r.sessionId, r.turnCount]), [["both", 1], ["event-only", 1], ["flat", 1]]);
  assert.ok(rows.every((r) => r.summaryText.includes("fix tests")));
});

test("merge frozen and current Stops before idle gating; prefer newer cues and dedupe stable and legacy paid IDs", (t) => {
  const { dir, opts, claude } = passiveFixture(t);
  const prompt = (content) => JSON.stringify({ type: "user", message: { content } });
  const frozen = "2026-11-24T14:41:51Z";
  const stop = (sessionId, at = frozen) => JSON.stringify({ source: "claude", sessionId, at, cwd: dir });
  writeFileSync(opts.stopsFile, [stop("merged"), stop("merged"), stop("busy"), stop("late", "2026-12-12T11:50:00Z"), stop("old")].join("\n"));
  writeTranscript(claude("merged", "older"), prompt("obsolete"), frozen);
  writeTranscript(claude("merged"), prompt("latest cue"), "2026-12-12T11:05:00Z");
  writeTranscript(claude("busy"), prompt("active transcript"), "2026-12-12T11:45:00Z");
  writeTranscript(claude("late"), prompt("old transcript"), frozen);
  const result = collectThreads(opts);
  assert.deepEqual(result.threads.map((r) => r.sessionId), ["merged", "old"]);
  const [merged] = result.threads;
  assert.equal(merged.completedAt, "2026-12-12T11:05:00.000Z");
  assert.equal(merged.turnCount, 2);
  assert.equal(merged.repo, dir);
  assert.match(merged.summaryText, /latest cue/);
  assert.doesNotMatch(merged.summaryText, /obsolete/);
  assert.equal(collectThreads({ ...opts, stopsFile: null }).threads.find((r) => r.sessionId === "merged").id, merged.id);
  const sig = createHash("sha256").update(`claude:merged:${frozen}:2`).digest("hex").slice(0, 12);
  writeFileSync(opts.taggedFile, JSON.stringify({ threads: {
    [`stop:claude:merged:${sig}`]: {}, "legacy-record": { source: "claude", sessionId: "old" },
  } }));
  const skipped = collectThreads(opts);
  assert.equal(skipped.skippedAlreadyTagged, 2);
  assert.equal(skipped.untaggedCount, 0);
  assert.deepEqual(collectThreads({ ...opts, retag: true }).threads, result.threads);
});

test("only discard known Stop fixture directories under temp roots, not real projects or arbitrary temp cwds", (t) => {
  const { opts, dir } = passiveFixture(t);
  const paths = [
    "/var/folders/xy/hash/T/oracle-codex-stop-123/work", "/private/var/folders/ab/cd/T/oracle-agy-stop-q",
    "/tmp/oracle-claude-stop-abc", "/private/tmp/oracle-codex-stop-x/repo",
    dir, "/work/oracle-codex-stop-project", "/tmp/project",
  ];
  writeFileSync(opts.stopsFile, paths.map((cwd, i) => JSON.stringify({
    source: "codex", cwd, sessionId: `fixture-${i}`, at: "2026-11-23T01:00:00Z",
  })).join("\n"));
  assert.deepEqual(collectStopThreads(opts).map((r) => r.repo), paths.slice(4));
});

test("passive walks refuse linked roots, intermediate links, linked files, sensitive names and unexpected layouts", (t) => {
  const { opts, dir, claude, codex, agy } = passiveFixture(t);
  const outside = join(dir, "outside");
  const marker = JSON.stringify({ type: "user", role: "user", content: "outside", message: { content: "outside" } });
  writeTranscript(join(outside, "other.jsonl"), marker);
  writeTranscript(join(outside, "logs", "transcript.jsonl"), JSON.stringify({ type: "USER_INPUT", content: "outside" }));
  for (const name of ["auth", "tokens", "credentials", ".env", "ghp_1234567890abcdef123456"]) {
    writeTranscript(claude(name), marker);
    writeTranscript(codex(name), marker);
  }
  writeTranscript(claude("subagents/nested"), marker);
  writeTranscript(join(opts.codexDir, "wrong", "12", "12", "session.jsonl"), marker);
  writeTranscript(codex("invalid"), "not json\n{}\n");
  symlinkSync(outside, join(opts.claudeDir, "linked"));
  symlinkSync(join(outside, "other.jsonl"), claude("linked"));
  symlinkSync(join(outside, "other.jsonl"), codex("linked"));
  mkdirSync(join(opts.antigravityDir, "session"), { recursive: true });
  symlinkSync(outside, dirname(dirname(agy("session"))));
  assert.deepEqual(collectStopThreads(opts), []);
  writeTranscript(claude("regular"), marker);
  writeTranscript(claude("sess-proj-01", "-work-auth-service"), marker);
  writeTranscript(claude("auth-tokens", "-work-auth-service"), marker);
  assert.deepEqual(
    collectStopThreads(opts).map((r) => r.sessionId).sort(),
    ["regular", "sess-proj-01"],
    "valid Claude projects with auth/token in directory name must traverse while sensitive transcript filenames stay excluded",
  );
  const linkedRoot = join(dir, "root");
  symlinkSync(opts.claudeDir, linkedRoot);
  assert.deepEqual(collectStopThreads({ ...opts, claudeDir: linkedRoot }), []);
  writeFileSync(opts.stopsFile, JSON.stringify({ at: "2026-11-24T00:00:00Z", source: "antigravity", sessionId: "session" }));
  const [stub] = collectStopThreads({ ...opts, claudeDir: null });
  assert.doesNotMatch(stub.summaryText, /outside/);
});

test("oversized passive transcripts keep every complete user cue, including the middle", (t) => {
  const { opts, agy } = passiveFixture(t);
  const user = (content) => JSON.stringify({ type: "USER_INPUT", content });
  const large = JSON.stringify({ type: "tool", output: "x".repeat(2 * 1024 * 1024) });
  writeTranscript(agy("large"), [user("first cue"), large, user("middle cue"), large, user("last cue"), '{"type":"USER_INPUT","content":"partial'].join("\n"));
  const [r] = collectStopThreads(opts);
  assert.equal(r.turnCount, 3);
  assert.match(r.summaryText, /first cue[^]*middle cue[^]*last cue/);
  assert.doesNotMatch(r.summaryText, /partial/);
});

test("default discovery works outside the test runner; null or custom inputs never fill omitted roots from HOME", (t) => {
  const { dir, claude, opts } = passiveFixture(t);
  writeTranscript(claude("home"), JSON.stringify({ type: "user", message: { content: "synthetic" } }));
  const runs = join(dir, "runs"), state = join(dir, "state");
  mkdirSync(runs);
  mkdirSync(state);
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { collectStopThreads } from "./src/threads/collect.mjs";
    import { tagThreads } from "./src/threads/tag.mjs";
    const count = opts => collectStopThreads({ now: new Date("2026-12-12T12:00:00Z"), ...opts }).length;
    const tag = await tagThreads({ dryRun: true, now: new Date("2026-12-12T12:00:00Z"), deps: { stopsFile: null, firebedPaths: [] } });
    console.log(JSON.stringify([count({}), count({antigravityDir:null}), count({codexDir:"missing"}),
      count({stopsFile:null}), count({stopsFile:"missing"}), count({stopsFile:null,claudeDir:process.argv[1]}), tag.candidates]));
  `, opts.claudeDir], {
    cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, ORACLE_STATE_DIR: state, ORACLE_RUNS_DIR: runs },
  });
  assert.deepEqual(JSON.parse(output), [1, 0, 0, 0, 0, 1, 0]);
});

test("Antigravity cue scan finds early user input in a multi-megabyte transcript", () => {
  const dir = mkdtempSync(join(tmpdir(), "oracle-thread-cues-"));
  try {
    const session = "antigravity-big";
    const transcript = join(dir, session, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(join(dir, session, ".system_generated", "logs"), { recursive: true });
    const earlyPrompt = "Please preserve this user prompt even when the transcript tail is tool output.";
    const tail = Array.from({ length: 9000 }, (_, i) => JSON.stringify({
      type: "tool", status: i % 11 === 0 ? "ERROR" : "OK", output: "tool output ".repeat(18),
    })).join("\n");
    writeTranscript(transcript, `${JSON.stringify({ type: "USER_INPUT", content: earlyPrompt })}\n${tail}\n`);
    const stopsFile = join(dir, "stops.jsonl");
    writeFileSync(stopsFile, `${JSON.stringify({
      at: "2026-11-23T00:00:00Z", source: "antigravity", cwd: dir, sessionId: session,
    })}\n`);
    const [thread] = collectStopThreads({
      stopsFile,
      now: new Date("2026-11-23T01:00:00Z"),
      idleMinutes: 30,
      antigravityDir: dir,
      claudeDir: null,
      codexDir: null,
      resolveRepo: () => null,
      gitInfo: () => ({ branch: null, recentCommits: [] }),
    });
    assert.ok(readFileSync(transcript, "utf8").length > 100_000);
    assert.match(thread.summaryText, /preserve this user prompt/);
    assert.ok(thread.summaryText.includes("error_steps_observed:"));
    assert.doesNotMatch(thread.summaryText, /sk-proj-|ghp_/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity cue scan reads the complete bounded file when the user input is in its second half", () => {
  const dir = mkdtempSync(join(tmpdir(), "oracle-thread-cues-mid-"));
  try {
    const session = "antigravity-mid";
    const logsDir = join(dir, session, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const transcript = join(logsDir, "transcript.jsonl");
    const filler = "x".repeat(1_400_000);
    const laterPrompt = "This user input is in the second half of a file smaller than the cue scan bound.";
    writeTranscript(transcript, `${JSON.stringify({ type: "tool", output: filler })}\n${JSON.stringify({ type: "USER_INPUT", content: laterPrompt })}\n`);
    const stopsFile = join(dir, "stops.jsonl");
    writeFileSync(stopsFile, `${JSON.stringify({
      at: "2026-11-23T00:00:00Z", source: "antigravity", cwd: dir, sessionId: session,
    })}\n`);
    const [thread] = collectStopThreads({
      stopsFile,
      now: new Date("2026-11-23T01:00:00Z"),
      idleMinutes: 30,
      antigravityDir: dir,
      claudeDir: null,
      codexDir: null,
      resolveRepo: () => null,
      gitInfo: () => ({ branch: null, recentCommits: [] }),
    });
    assert.ok(readFileSync(transcript, "utf8").length > 1_000_000);
    assert.match(thread.summaryText, /second half of a file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redactThreadText strips tokens, PEM blocks, op:// refs, env assignments and external emails while keeping agent@example.com", () => {
  const dirty = [
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345",
    "OPENAI_API_KEY=sk-proj-1234567890abcdefGHIJKL",
    "ghp_1234567890abcdef123456 and op://Example Ops/api-oracle/OPENAI_API_KEY",
    "contact customer@example.com vs agent@example.com and api-oracle-fix@users.noreply.github.com",
    "-----BEGIN RSA PRIVATE KEY-----\nabcdef\n-----END RSA PRIVATE KEY-----",
  ].join("\n");
  assert.equal(containsUnredactedSecret(dirty), true);
  const clean = redactThreadText(dirty);
  assert.equal(containsUnredactedSecret(clean), false, clean);
  assert.doesNotMatch(clean, /sk-proj-|ghp_|eyJhbG|BEGIN RSA|customer@example\.com|Example Ops/);
  assert.match(clean, /agent@example\.com/);
  assert.match(clean, /api-oracle-fix@users\.noreply\.github\.com/);
});

test("Firebed SQLite, Firebed export-threads import, and idle Stop stubs collect into sanitized untagged records", () => {
  const dir = tempDir();
  try {
    const dbFile = join(dir, "firebed.sqlite");
    writeFileSync(dbFile, "");
    const sqliteThreads = readFirebedSqliteThreads(dbFile, {
      resolveRepo: () => "example-org/workspace",
      runSqlite: (_db, sql) => {
        if (sql.includes("FROM sessions")) {
          return [{
            session_id: "sess-1",
            title: "Fix decision-switch wire schema sk-proj-secretsecretsecret",
            repo_root: "/tmp/x-api",
            cwd: "/tmp/x-api",
            branch_name: "ridge/flint",
            head_event_sha256: "abcdef0123456789",
            status: "idle",
            created_at: "2026-11-07T14:00:00Z",
            updated_at: "2026-11-07T14:15:00Z",
          }];
        }
        if (sql.includes("FROM turns")) {
          return [{
            session_id: "sess-1",
            turn_id: "turn-1",
            status: "completed",
            prompt_preview: "Wire Firebed mid-run steering",
            steer_count: 1,
            started_at: "2026-11-07T14:00:00Z",
            completed_at: "2026-11-07T14:15:00Z",
            last_error: null,
          }];
        }
        if (sql.includes("FROM verifier_attempts")) {
          return [{
            session_id: "sess-1",
            turn_id: "turn-1",
            attempt_index: 1,
            passed: 0,
            exit_code: 2,
            command_json: "[\"bin/verify-x-api\",\"quick\"]",
            output_excerpt: "KeyError: questions missing on tools/call",
          }];
        }
        if (sql.includes("FROM dpo_pairs")) {
          return [{
            session_id: "sess-1",
            turn_id: "turn-1",
            steer_message: "Send {state, questions} instead of legacy candidate_mode",
            loser_excerpt: "arguments: {session_id, candidate_mode}",
            winner_excerpt: "arguments: {state, questions: {route: ...}}",
            created_at: "2026-11-07T14:10:00Z",
          }];
        }
        return [];
      },
    });
    assert.equal(sqliteThreads.length, 1);
    assert.doesNotMatch(sqliteThreads[0].summaryText, /sk-proj-/);
    assert.equal(sqliteThreads[0].dpoPairs.length, 1);
    assert.equal(sqliteThreads[0].verifierFailures.length, 1);

    // Export receipt import.
    const exportFile = join(dir, "export.json");
    writeFileSync(exportFile, JSON.stringify({
      schema: FIREBED_EXPORT_SCHEMA,
      threads: [{
        session_id: "sess-2",
        status: "idle",
        repo_root: "/tmp/api-oracle",
        branch_name: "ridge/oracle",
        head_event_sha256: "9988776655443322",
        updated_at: "2026-11-07T14:20:00Z",
        turns: [{ turn_id: "t1", status: "completed", ended_at: "2026-11-07T14:20:00Z", prompt_preview: "Bearer supersecrettoken123456" }],
        dpo_pairs: [],
        verifier_attempts: [],
      }],
    }));
    const imported = importFirebedExport(exportFile, {
      importsDir: join(dir, "imports"),
      resolveRepo: () => "example-org/api-oracle",
      now: new Date("2026-11-07T15:00:00Z"),
    });
    assert.equal(imported.count, 1);
    assert.doesNotMatch(imported.threads[0].summaryText, /supersecrettoken123456/);

    // Idle vs active Stop stubs.
    const stateDir = join(dir, "state");
    recordThreadStop({ source: "codex", cwd: "/tmp/api-oracle", sessionId: "codex-idle", turnId: "1", stateDir, now: new Date("2026-11-07T14:00:00Z") });
    recordThreadStop({ source: "claude", cwd: "/tmp/api-oracle", sessionId: "claude-active", turnId: "1", stateDir, now: new Date("2026-11-07T14:50:00Z") });
    const stopsFile = join(stateDir, "threads", "stops.jsonl");
    const stopIdle = collectStopThreads({
      stopsFile,
      idleMinutes: 30,
      now: new Date("2026-11-07T15:00:00Z"),
      resolveRepo: () => "example-org/api-oracle",
      gitInfo: () => ({ branch: "ridge/flint", recentCommits: ["abc1234 feat: add thread tagger"] }),
      antigravityDir: null,
      claudeDir: null,
      codexDir: null,
    });
    assert.equal(stopIdle.length, 1);
    assert.equal(stopIdle[0].sessionId, "codex-idle");

    const all = collectThreads({
      now: new Date("2026-11-07T15:00:00Z"),
      firebedPaths: [dbFile],
      runSqlite: (_db, sql) => (sql.includes("FROM sessions") ? [] : []),
      importsDir: join(dir, "imports"),
      stopsFile,
      taggedFile: join(dir, "tagged.json"),
      collectedFile: join(dir, "collected.json"),
      resolveRepo: () => "example-org/api-oracle",
      gitInfo: () => ({ branch: "ridge/flint", recentCommits: [] }),
      antigravityDir: null,
      claudeDir: null,
      codexDir: null,
    });
    assert.equal(all.untaggedCount, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tagThreads calls OpenAI /v1/decisions primary, closes OpenAI on quota refusal, falls back to TypeSafe Jev /v1/systemone, and honors --strict", async () => {
  const dir = tempDir();
  try {
    const cfg = loadConfig();
    const taggedFile = join(dir, "tagged.json");
    const collected = {
      skippedAlreadyTagged: 0,
      countsBySource: { firebed: 2 },
      threads: [
        {
          id: "firebed:sess-1:aaaa11112222",
          source: "firebed",
          sessionId: "sess-1",
          repo: "/tmp/x-api",
          ghRepo: "example-org/workspace",
          branch: "ridge/flint",
          completedAt: "2026-11-07T14:15:00Z",
          turnCount: 1,
          steerCount: 1,
          verifierFailures: [],
          dpoPairs: [{ turnId: "t1", steerMessage: "fix schema", loserExcerpt: "old", winnerExcerpt: "new" }],
          summaryText: "source: firebed\nsteer: fix schema",
        },
        {
          id: "firebed:sess-2:bbbb33334444",
          source: "firebed",
          sessionId: "sess-2",
          repo: "/tmp/api-oracle",
          ghRepo: "example-org/api-oracle",
          branch: "ridge/flint",
          completedAt: "2026-11-07T14:20:00Z",
          turnCount: 1,
          steerCount: 0,
          verifierFailures: [{ turnId: "t2", attemptIndex: 1, passed: false, exitCode: 1, command: "verify-oracle", excerpt: "missing lane row" }],
          dpoPairs: [],
          summaryText: "source: firebed\nverifier fail: missing lane row",
        },
      ],
    };

    const ledger = [];
    const closures = {};
    let openaiCalls = 0;

    // Loopback Jev /v1/systemone server verifying boolean -> noul wire codec.
    const jevWire = encodeJevRequest({ model: "jev-1.13.0", state: "s", questions: THREAD_QUESTIONS });
    assert.equal(jevWire.questions.worth_mining.type, "noul");
    const jevSrv = createServer((req, res) => {
      assert.equal(req.url, "/v1/systemone");
      assert.equal(req.headers.authorization, "Bearer jev-test-key");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        model: "jev-1.13.0",
        answers: {
          outcome: { type: "choice", choice: "verifier_failed", confidence: 0.95, probabilities: { verifier_failed: 0.95 } },
          friction_kind: { type: "choice", choice: "validator_gap", confidence: 0.9, probabilities: { validator_gap: 0.9 } },
          remediation_layer: { type: "choice", choice: "2-ci", confidence: 0.92, probabilities: { "2-ci": 0.92 } },
          worth_mining: { type: "noul", noul: 0.89 },
        },
        usage: { input_tokens: 1000, output_tokens: 5 },
      }));
    });
    await new Promise((r) => jevSrv.listen(0, "127.0.0.1", r));
    const { port } = jevSrv.address();
    try {
      const decodeCheck = decodeJevResponse({
        model: "jev-1.13.0",
        answers: {
          outcome: { type: "choice", choice: "clean_pass", confidence: 0.9 },
          friction_kind: { type: "choice", choice: "none", confidence: 0.9 },
          remediation_layer: { type: "choice", choice: "none", confidence: 0.9 },
          worth_mining: { type: "noul", noul: 0.1 },
        },
        usage: { input_tokens: 10, output_tokens: 2 },
      }, THREAD_QUESTIONS);
      assert.equal(decodeCheck.ok, true);
      assert.equal(decodeCheck.answers.worth_mining.answer, false);
      assert.deepEqual(decodeCheck.usage, { input: 10, cachedInput: 0, output: 2 });

      // Thread 1 succeeds on OpenAI; Thread 2 hits 429 insufficient_quota -> closes OpenAI -> succeeds on Jev!
      const res = await tagThreads({
        cfg,
        now: new Date("2026-11-07T15:00:00Z"),
        deps: {
          collected,
          taggedFile,
          readClosures: () => closures,
          readLedger: () => ledger,
          appendLedger: (e) => ledger.push(e),
          closeProvider: (p, reason, until) => { closures[p] = { reason, until }; },
          openaiOp: async (op, payload) => {
            assert.equal(op, "decisions");
            assert.equal(payload.model, "gpt-6-luna");
            openaiCalls++;
            if (openaiCalls === 1) {
              return {
                ok: true,
                model: "gpt-6-luna",
                answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers(), usage: { input_tokens: 1000, output_tokens: 100 } }, THREAD_QUESTIONS).answers,
                usage: { input: 1000, cachedInput: 0, output: 100 },
              };
            }
            return { ok: false, status: 429, error: "{\"error\":{\"type\":\"insufficient_quota\"}}" };
          },
          jevCall: (args) => evaluateJevFallback({
            ...args,
            baseUrl: `http://127.0.0.1:${port}`,
            resolve: () => ({ value: "jev-test-key", source: "test" }),
          }),
        },
      });

      assert.equal(res.tagged.length, 2);
      assert.equal(res.errors.length, 0);
      assert.equal(res.tagged[0].decisionProvider, "openai");
      assert.equal(res.tagged[0].tags.outcome, "steered_pass");
      assert.equal(res.tagged[1].decisionProvider, "jev");
      assert.equal(res.tagged[1].tags.outcome, "verifier_failed");
      assert.equal(res.tagged[1].costUsd, 0.000042, "1000 input tokens at $0.042/1M = $0.000042");
      const jevLedgerEntry = ledger.find((e) => e.provider === "jev");
      assert.deepEqual(jevLedgerEntry.usage, { input: 1000, cachedInput: 0, output: 5 });
      assert.equal(jevLedgerEntry.costUsd, 0.000042);
      assert.equal(res.costUsd, +(res.tagged[0].costUsd + 0.000042).toFixed(9));
      const digest = ledgerDigest(
        ledger.map((e) => ({ at: "2026-11-07T15:00:00.000Z", ...e })),
        dayWindow(new Date("2026-11-07T15:00:00.000Z")),
      );
      assert.equal(digest.byProvider.jev, 0.000042);
      assert.ok(closures.openai, "quota refusal closed OpenAI");
      assert.equal(ledger.filter((e) => e.lane === "thread-tag").length, 3, "1 openai ok + 1 openai refusal + 1 jev fallback");
      assert.equal(readTaggedThreads(taggedFile).length, 2);

      // Strict mode refuses Jev fallback when OpenAI is closed.
      const strictRes = await tagThreads({
        cfg,
        strict: true,
        now: new Date("2026-11-07T15:05:00Z"),
        deps: {
          collected: { ...collected, threads: [{ ...collected.threads[0], id: "firebed:sess-3:cccc55556666" }] },
          taggedFile,
          readClosures: () => closures,
          readLedger: () => ledger,
          appendLedger: (e) => ledger.push(e),
          closeProvider: () => {},
          jevCall: () => { throw new Error("must not call Jev in strict mode"); },
        },
      });
      assert.equal(strictRes.tagged.length, 0);
      assert.equal(strictRes.errors.length, 1);
      assert.match(strictRes.errors[0].error, /openai closed/);
    } finally {
      await new Promise((r) => jevSrv.close(r));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("oracle ask thread-tag is refused on the CLI boundary; threadsMain status/collect report cleanly", async () => {
  assert.match(threadsRefusal({ lane: "thread-tag" }), /oracle threads tag/);
  assert.equal(threadsRefusal({ lane: "diff-audit" }), null);
  const run = spawnSync(process.execPath, [join(ROOT, "bin", "oracle"), "ask", "thread-tag"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ORACLE_NO_PROMPT: "1" },
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /thread-tag never runs from oracle ask or the generic ticket queue/);

  const dir = tempDir();
  try {
    const out = [];
    const code = await threadsMain("status", { json: true }, (o, k) => o[k], {
      taggedFile: join(dir, "tagged.json"),
      collectedFile: join(dir, "collected.json"),
      stopsFile: join(dir, "stops.jsonl"),
      out: (m) => out.push(m),
    });
    assert.equal(code, 0);
    assert.equal(JSON.parse(out[0]).taggedCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("overnight Flint loop: lessons ingests worth_mining/non-clean threads, auto-approves <= 3 single-repo SKILL/contract/verify candidates, and listGuards materializes them from snapshots", async () => {
  const dir = tempDir();
  try {
    const now = new Date(2026, 10, 7, 23, 5, 0);
    const window = dayWindow(now);
    const taggedRecords = [
      {
        id: "firebed:clean:1111",
        source: "firebed",
        ghRepo: "example-org/workspace",
        taggedAt: new Date(2026, 10, 7, 15, 0, 0).toISOString(),
        tags: { outcome: "clean_pass", frictionKind: "none", remediationLayer: "none", worthMining: false },
        summaryText: "clean run",
      },
      {
        id: "firebed:steered:2222",
        source: "firebed",
        ghRepo: "example-org/workspace",
        taggedAt: new Date(2026, 10, 7, 16, 0, 0).toISOString(),
        tags: {
          outcome: "steered_pass",
          frictionKind: "steer_correction",
          remediationLayer: "3-skill",
          worthMining: true,
          confidences: { outcome: 0.91, frictionKind: 0.88, remediationLayer: 0.84, worthMining: 0.93 },
        },
        dpoPairs: [{ steerMessage: "Send {state, questions} wire schema", loserExcerpt: "candidate_mode", winnerExcerpt: "{state, questions}" }],
        verifierFailures: [],
        summaryText: "steered Firebed session",
      },
    ];
    const th = threadsDigest(taggedRecords, window);
    assert.equal(th.length, 1, "clean_pass with worthMining=false is excluded from nightly distillation");
    assert.equal(th[0].id, "firebed:steered:2222");

    const nightDigest = collectNight(window, { briefs: [], ledger: [], seen: {}, previouslySeen: [], verdicts: [], threads: taggedRecords });
    assert.equal(nightDigest.empty, false);
    assert.equal(nightDigest.counts.threads, 1);
    const rendered = renderDigest(nightDigest);
    assert.match(rendered, /tagged threads 1/);
    assert.match(rendered, /## Tagged threads[\s\S]*firebed:steered:2222[\s\S]*Send \{state, questions\} wire schema/);

    // Land 5 behavior-changing proposals: 4 eligible single-repo + 1 multi-repo/revoked.
    // Confirm <= 3 are auto-approved into approvalsFile, and revoked ones stay revoked!
    const approvalsFile = join(dir, "approvals.json");
    const candsDir = join(dir, "candidates");
    const wt = join(dir, "wt");
    revokeGuard(
      "lesson-revoked-rule",
      { note: "owner rejected", by: "maintainer", guard: { id: "lesson-revoked-rule", category: "revoked-rule", guard: "x", where: "AGENTS.md", repos: ["example-org/workspace"] } },
      approvalsFile,
    );

    const candidateItems = [
      { type: "proposal", key: "revoked-rule", title: "Revoked rule", body: "b", evidence: ["firebed:steered:2222"], confidence: "high", changes_agent_behavior: true, repo: "example-org/workspace", guard: "do not reapprove", where: "AGENTS.md", guard_type: "process", layer: "4-process" },
      { type: "proposal", key: "firebed-wire-skill", title: "Document decision-switch wire contract", body: "b", evidence: ["firebed:steered:2222"], confidence: "high", changes_agent_behavior: true, repo: "example-org/workspace", guard: "Document {state, questions} in SKILL.md", where: "skills/acp-delegation/SKILL.md", guard_type: "skill-rule", layer: "3-skill" },
      { type: "proposal", key: "oracle-feature-map-check", title: "Require lane row on thread-tag", body: "b", evidence: ["firebed:steered:2222"], confidence: "high", changes_agent_behavior: true, repo: "example-org/api-oracle", guard: "Assert thread-tag in locked-rules", where: "test/locked-rules.test.mjs", guard_type: "test", layer: "2-ci" },
      { type: "proposal", key: "agents-contract-pointer", title: "Update AGENTS pointer", body: "b", evidence: ["firebed:steered:2222"], confidence: "high", changes_agent_behavior: true, repo: "example-org/api-oracle", guard: "Keep thread-tag refusal documented", where: "AGENTS.md", guard_type: "process", layer: "3-skill" },
      { type: "proposal", key: "fourth-valid-candidate", title: "Fourth candidate over nightly cap", body: "b", evidence: ["firebed:steered:2222"], confidence: "high", changes_agent_behavior: true, repo: "example-org/api-oracle", guard: "Fourth check", where: "test/extra.test.mjs", guard_type: "test", layer: "2-ci" },
    ];

    const fakeGit = (args) => {
      if (args[0] === "status") return "M  lessons/2026-11-07.md";
      if (args[0] === "rev-parse" && args.includes("--verify")) throw new Error("no remote branch");
      if (args[0] === "rev-parse") return "a".repeat(40);
      return "";
    };
    const fakeClient = {
      as: "api-oracle[bot]",
      async findPr() { return null; },
      async createDraftPr() { return { number: 99, state: "open", draft: true, createdAt: now.toISOString(), url: "https://github.com/example-org/api-oracle/pull/99", headSha: "a".repeat(40) }; },
      async updatePrBody() { throw new Error("unexpected"); },
    };

    const baseCfg = loadConfig();
    assert.equal(baseCfg.lessons.autoApprove, false, "default config disables lessons.autoApprove (2026-12-01b pruning)");
    const defaultApprovalsFile = join(dir, "default-approvals.json");
    const defaultLanded = await landNight({
      cfg: baseCfg,
      date: "2026-11-07",
      items: candidateItems,
      threads: th,
      summary: "Default read-only distillation night",
      counts: nightDigest.counts,
      cost: 0.01,
      batchId: "msgbatch_flint_default",
      model: "claude-sonnet-5-5",
      now,
      worktree: join(dir, "wt-default"),
      git: fakeGit,
      client: fakeClient,
      candidatesDir: join(dir, "candidates-default"),
      approvalsFile: defaultApprovalsFile,
    });
    assert.equal(defaultLanded.status, "landed");
    assert.equal(defaultLanded.routed.length, 5, "behavior-changing proposals still land as candidate files");
    assert.deepEqual(defaultLanded.routed.filter((r) => r.autoApproved), [], "default lessons.autoApprove=false auto-approves nothing");
    assert.deepEqual(readApprovals(defaultApprovalsFile), {}, "default lessons.autoApprove=false writes zero approvals");

    const cfg = { ...baseCfg, lessons: { ...baseCfg.lessons, autoApprove: true } };
    const landed = await landNight({
      cfg,
      date: "2026-11-07",
      items: candidateItems,
      threads: th,
      summary: "Flint thread mining night",
      counts: nightDigest.counts,
      cost: 0.01,
      batchId: "msgbatch_flint",
      model: "claude-sonnet-5-5",
      now,
      worktree: wt,
      git: fakeGit,
      client: fakeClient,
      candidatesDir: candsDir,
      approvalsFile,
    });

    assert.equal(landed.status, "landed");
    assert.equal(landed.routed.length, 5);
    const autoIds = landed.routed.filter((r) => r.autoApproved).map((r) => r.id);
    assert.deepEqual(autoIds, [
      "lesson-firebed-wire-skill",
      "lesson-oracle-feature-map-check",
      "lesson-agents-contract-pointer",
    ], "capped at 3 auto-approved candidates per night, skipping the revoked guard and the 4th candidate");

    const approvals = readApprovals(approvalsFile);
    assert.ok(!approvals["lesson-revoked-rule"].approvedAt, "revoked guard was NOT re-approved");
    assert.ok(!approvals["lesson-fourth-valid-candidate"], "4th candidate stayed unapproved for manual review");

    // listGuards materializes the 3 snapshot-approved lesson candidates without
    // ledger.json (the fix lane that once ran them was tombstoned 2026-12-17).
    const listedApproved = listGuards({ ledger: { guards: [] }, approvals }).filter((g) => g.approved).map((g) => g.id).sort();
    assert.deepEqual(listedApproved, ["lesson-agents-contract-pointer", "lesson-firebed-wire-skill", "lesson-oracle-feature-map-check"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real WAL-mode Firebed SQLite schema and oracle.firebed.thread-export.v1 produce identical thread IDs and sanitized digests", (t) => {
  const probe = spawnSync("sqlite3", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    t.skip("sqlite3 CLI not available");
    return;
  }
  const dir = tempDir();
  try {
    const dbFile = join(dir, "firebed.sqlite");
    const initSql = `
      PRAGMA journal_mode=WAL;
      CREATE TABLE sessions (session_id TEXT PRIMARY KEY, task_slug TEXT NOT NULL, profile_id TEXT NOT NULL, harness TEXT NOT NULL, execution_host TEXT NOT NULL, status TEXT NOT NULL, channel TEXT NOT NULL, ridge_workspace TEXT, ridge_branch TEXT, active_turn_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, event_type TEXT NOT NULL, payload_json TEXT NOT NULL, event_sha256 TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE turns (turn_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, status TEXT NOT NULL, objective TEXT NOT NULL, summary TEXT, output_excerpt TEXT, exit_code INTEGER, steered_from_turn_id TEXT, interrupt_reason TEXT, started_at TEXT NOT NULL, ended_at TEXT);
      CREATE TABLE verifier_attempts (attempt_seq INTEGER PRIMARY KEY AUTOINCREMENT, attempt_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, verifier_card TEXT NOT NULL, passed INTEGER NOT NULL, failure_code TEXT, created_at TEXT NOT NULL);
      CREATE TABLE dpo_pairs (pair_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, loser_turn_id TEXT NOT NULL, winner_turn_id TEXT NOT NULL, steer_message TEXT NOT NULL, loser_objective TEXT NOT NULL, loser_partial_summary TEXT NOT NULL, winner_objective TEXT NOT NULL, winner_outcome_summary TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO sessions VALUES ('fb_demo_1234', 'flint-wal-test', 'blaze', 'codex', 'worker-1', 'idle', 'discord', '/tmp/ws', 'ridge/flint', NULL, '2026-11-07T14:00:00Z', '2026-11-07T14:05:00Z');
      INSERT INTO events (event_id, session_id, event_type, payload_json, event_sha256, created_at) VALUES ('ev1', 'fb_demo_1234', 'session_started', '{"repos":["example-org/workspace"]}', '692700096dae111122223333', '2026-11-07T14:00:00Z');
      INSERT INTO turns VALUES ('t1', 'fb_demo_1234', 1, 'interrupted', 'draft migration', NULL, NULL, NULL, NULL, 'steered', '2026-11-07T14:00:00Z', '2026-11-07T14:02:00Z');
      INSERT INTO turns VALUES ('t2', 'fb_demo_1234', 2, 'completed', 'check VERIFICATION_MAP.md', 'updated map', 'Bearer sk-proj-1234567890abcdefGHIJKL', 0, 't1', NULL, '2026-11-07T14:02:00Z', '2026-11-07T14:05:00Z');
      INSERT INTO verifier_attempts (attempt_id, session_id, turn_id, verifier_card, passed, failure_code, created_at) VALUES ('a1', 'fb_demo_1234', 't1', 'check_verification_map', 0, 'missing_route', '2026-11-07T14:01:30Z');
      INSERT INTO dpo_pairs VALUES ('p1', 'fb_demo_1234', 't1', 't2', 'check VERIFICATION_MAP.md first', 'draft migration', 'skipped map', 'check VERIFICATION_MAP.md', 'updated map', 'resolved', '2026-11-07T14:02:00Z');
    `;
    const r = spawnSync("sqlite3", [dbFile, initSql], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);

    const sq = readFirebedSqliteThreads(dbFile);
    assert.equal(sq.length, 1);
    assert.equal(sq[0].id, "firebed:fb_demo_1234:692700096dae");
    assert.equal(sq[0].ghRepo, "example-org/workspace");
    assert.equal(sq[0].steerCount, 1);
    assert.equal(sq[0].verifierFailures.length, 1);

    const expFile = join(dir, "export.json");
    writeFileSync(expFile, JSON.stringify({
      schema: FIREBED_EXPORT_SCHEMA,
      threads: [{
        session_id: "fb_demo_1234",
        execution_host: "worker-1",
        task_slug: "flint-wal-test",
        status: "idle",
        ridge_branch: "ridge/flint",
        repos: ["example-org/workspace"],
        head_event_sha256: "692700096dae111122223333",
        updated_at: "2026-11-07T14:05:00Z",
        turns: [
          { turn_id: "t1", status: "interrupted", objective: "draft migration", interrupt_reason: "steered", ended_at: "2026-11-07T14:02:00Z" },
          { turn_id: "t2", status: "completed", objective: "check VERIFICATION_MAP.md", summary: "updated map", ended_at: "2026-11-07T14:05:00Z" },
        ],
        verifier_attempts: [{ attempt_id: "a1", turn_id: "t1", verifier_card: "check_verification_map", passed: false, failure_code: "missing_route" }],
        dpo_pairs: [{ pair_id: "p1", loser_turn_id: "t1", winner_turn_id: "t2", steer_message: "check VERIFICATION_MAP.md first", loser_partial_summary: "skipped map", winner_outcome_summary: "updated map" }],
      }],
    }));
    const imp = importFirebedExport(expFile, { importsDir: join(dir, "imports") });
    assert.equal(imp.threads[0].id, sq[0].id);
    assert.equal(imp.threads[0].ghRepo, "example-org/workspace");
    const bothSources = () => collectThreads({
      cfg: { threads: {} }, save: false, firebedPaths: [dbFile],
      importsDir: join(dir, "imports"), stopsFile: null, taggedFile: join(dir, "no-tags.json"),
    });
    const both = bothSources();
    assert.equal(both.threads.length, 1);
    assert.equal(both.threads[0].provenance.executionHost, "worker-1", "SQLite must not shadow imported source/checkpoint provenance");
    assert.equal(both.threads[0].provenance.importedAt, imp.importedAt);
    assert.equal(both.threads[0].summaryText, sq[0].summaryText, "retain local native evidence, not imported summary precedence");
    assert.equal(both.threads[0].turnCount, 2);
    execFileSync("sqlite3", [dbFile, "UPDATE sessions SET execution_host='different-host';"]);
    const conflict = bothSources();
    assert.equal(conflict.threads.length, 0);
    assert.equal(conflict.importCoverage.sourceConflicts, 1);
    execFileSync("sqlite3", [dbFile, "UPDATE sessions SET execution_host='worker-1'; UPDATE events SET event_sha256='692700096daeffff';"]);
    const headConflict = bothSources();
    assert.equal(headConflict.threads.length, 0, "shared short ID is not full event-head identity");
    assert.equal(headConflict.importCoverage.sourceConflicts, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redactThreadText and containsUnredactedSecret scrub quoted JSON/YAML password, api_key, client_secret, and *_KEY payloads without re-flagging redacted values", () => {
  const raw = JSON.stringify({
    password: "hunter22_super_secret",
    api_key: "my_custom_vendor_secret_key",
    client_secret: "oauth_client_secret_value",
    OPENAI_API_KEY: "unprefixed_secret_fixture_val",
    accessToken: "short_bearer_tok_12345",
    harmlessBool: true,
    harmlessNull: null,
  }) + "\nYAML_FORM:\n  password: hunter22_yaml_secret\n  client_secret: yaml_client_val_99\n";

  assert.equal(containsUnredactedSecret(raw), true);
  const scrubbed = redactThreadText(raw);
  assert.ok(!scrubbed.includes("hunter22_super_secret"));
  assert.ok(!scrubbed.includes("my_custom_vendor_secret_key"));
  assert.ok(!scrubbed.includes("oauth_client_secret_value"));
  assert.ok(!scrubbed.includes("unprefixed_secret_fixture_val"));
  assert.ok(!scrubbed.includes("short_bearer_tok_12345"));
  assert.ok(!scrubbed.includes("hunter22_yaml_secret"));
  assert.ok(!scrubbed.includes("yaml_client_val_99"));
  assert.match(scrubbed, /"password":\s*"\[REDACTED\]"/);
  assert.match(scrubbed, /password:\[REDACTED\]/);
  assert.equal(containsUnredactedSecret(scrubbed), false, "scrubbed output passes containsUnredactedSecret cleanly");

  // Escaped quotes inside JSON/YAML secret values redact the entire secret and partial [REDACTED]suffix is still caught!
  const escapedJson = '{"password":"first\\"remaining-sensitive-text","client_secret":"pre\\\\\\"post_secret","next":"keep_me"}\napi_key=\'it\'\'s_escaped_secret\'\n';
  assert.equal(containsUnredactedSecret(escapedJson), true);
  const scrubbedEscaped = redactThreadText(escapedJson);
  assert.doesNotMatch(scrubbedEscaped, /remaining-sensitive-text|post_secret|escaped_secret/);
  assert.match(scrubbedEscaped, /"keep_me"/);
  assert.equal(containsUnredactedSecret(scrubbedEscaped), false, scrubbedEscaped);
  assert.equal(containsUnredactedSecret('{"password":"[REDACTED]remaining-sensitive-text"}'), true, "partial redaction must still trip containsUnredactedSecret");
});

test("approveGuardIfNone preserves concurrent revocations and enforces durable per-lessonDate cap across landing retries after revocation", () => {
  const dir = tempDir();
  try {
    const approvalsFile = join(dir, "approvals.json");
    // 1. Pre-revoked or concurrently revoked guard is never overwritten by approveGuardIfNone.
    revokeGuard("lesson-r1", { note: "owner revoked", by: "maintainer" }, approvalsFile);
    const revAttempt = approveGuardIfNone(
      "lesson-r1",
      {
        by: "flint-lessons",
        note: "auto",
        guard: { id: "lesson-r1", category: "r1", guard: "g", where: "AGENTS.md", repos: ["example-org/api-oracle"] },
        lessonDate: "2026-11-07",
        maxForLessonDate: 3,
      },
      approvalsFile,
    );
    assert.equal(revAttempt.approved, false);
    assert.equal(revAttempt.reason, "revoked");
    assert.equal(approvalState(readApprovals(approvalsFile)["lesson-r1"]), "revoked");

    // 2. Admit 3 guards for 2026-11-07; then revoke 1 of them and simulate a landing retry with a 4th candidate.
    for (const id of ["lesson-a1", "lesson-a2", "lesson-a3"]) {
      const r = approveGuardIfNone(
        id,
        {
          by: "flint-lessons",
          note: "auto",
          guard: { id, category: id, guard: "g", where: "AGENTS.md", repos: ["example-org/api-oracle"] },
          lessonDate: "2026-11-07",
          maxForLessonDate: 3,
          decisionConfidence: 0.9,
          backingThreadIds: ["firebed:t:1"],
        },
        approvalsFile,
      );
      assert.equal(r.approved, true);
    }
    const beforeRevoke = readApprovals(approvalsFile);
    assert.equal(beforeRevoke["lesson-a2"].lessonDate, "2026-11-07");
    revokeGuard("lesson-a2", { note: "owner rejected on PR", by: "maintainer" }, approvalsFile);
    const fourth = approveGuardIfNone(
      "lesson-a4",
      {
        by: "flint-lessons",
        note: "auto retry",
        guard: { id: "lesson-a4", category: "a4", guard: "g", where: "AGENTS.md", repos: ["example-org/api-oracle"] },
        lessonDate: "2026-11-07",
        maxForLessonDate: 3,
        decisionConfidence: 0.9,
        backingThreadIds: ["firebed:t:1"],
      },
      approvalsFile,
    );
    assert.equal(fourth.approved, false, "4th candidate for the same lessonDate must NOT be admitted on retry after revocation");
    assert.equal(fourth.reason, "night_cap_reached");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("landNight auto-approval requires high-confidence (>= 0.7) worth_mining thread provenance and rejects low-confidence, non-thread, and prefix-colliding evidence", async () => {
  const dir = tempDir();
  try {
    const now = new Date(2026, 10, 7, 23, 5, 0);
    const window = dayWindow(now);
    const taggedRecords = [
      {
        id: "firebed:fb-10",
        source: "firebed",
        ghRepo: "example-org/api-oracle",
        taggedAt: new Date(2026, 10, 7, 16, 0, 0).toISOString(),
        tags: {
          outcome: "steered_pass",
          frictionKind: "steer_correction",
          remediationLayer: "3-skill",
          worthMining: true,
          confidences: { outcome: 0.92, frictionKind: 0.89, remediationLayer: 0.85, worthMining: 0.94 },
        },
        summaryText: "high confidence thread fb-10",
      },
      {
        id: "firebed:low-conf:3333",
        source: "firebed",
        ghRepo: "example-org/api-oracle",
        taggedAt: new Date(2026, 10, 7, 16, 30, 0).toISOString(),
        tags: {
          outcome: "stalled",
          frictionKind: "tool_friction",
          remediationLayer: "3-skill",
          worthMining: true,
          confidences: { outcome: 0.52, frictionKind: 0.51, remediationLayer: 0.55, worthMining: 0.51 },
        },
        summaryText: "marginal 0.51 thread",
      },
    ];
    const th = threadsDigest(taggedRecords, window);
    assert.equal(th.find((x) => x.id === "firebed:fb-10").decisionConfidence, 0.85);
    assert.equal(th.find((x) => x.id === "firebed:low-conf:3333").decisionConfidence, 0.51);

    const items = [
      // 1. Low-confidence thread (< 0.7) -> NOT auto-approved
      { type: "proposal", key: "from-low-conf-thread", title: "Low conf rule", body: "b", evidence: ["firebed:low-conf:3333"], confidence: "high", changes_agent_behavior: true, repo: "example-org/api-oracle", guard: "g1", where: "AGENTS.md", guard_type: "process", layer: "3-skill" },
      // 2. Non-thread brief evidence only -> NOT auto-approved
      { type: "proposal", key: "from-brief-only", title: "Brief only rule", body: "b", evidence: ["brief 20261107-120000-aaaa"], confidence: "high", changes_agent_behavior: true, repo: "example-org/api-oracle", guard: "g2", where: "AGENTS.md", guard_type: "process", layer: "3-skill" },
      // 3. Prefix collision: cites firebed:fb-1 (not in highConfThreads), must NOT match firebed:fb-10 -> NOT auto-approved
      { type: "proposal", key: "prefix-collision-rule", title: "Prefix collision", body: "b", evidence: ["firebed:fb-1"], confidence: "high", changes_agent_behavior: true, repo: "example-org/api-oracle", guard: "g3", where: "AGENTS.md", guard_type: "process", layer: "3-skill" },
      // 4. Medium distiller confidence despite high-confidence thread -> NOT auto-approved
      { type: "proposal", key: "medium-distiller-conf", title: "Medium distiller conf", body: "b", evidence: ["firebed:fb-10"], confidence: "medium", changes_agent_behavior: true, repo: "example-org/api-oracle", guard: "g4", where: "AGENTS.md", guard_type: "process", layer: "3-skill" },
      // 5. Missing/null distiller confidence despite high-confidence thread -> NOT auto-approved
      { type: "proposal", key: "null-distiller-conf", title: "Null distiller conf", body: "b", evidence: ["firebed:fb-10"], confidence: null, changes_agent_behavior: true, repo: "example-org/api-oracle", guard: "g4b", where: "AGENTS.md", guard_type: "process", layer: "3-skill" },
      // 6. High-confidence thread (>= 0.7) + high distiller confidence -> AUTO-APPROVED!
      { type: "proposal", key: "valid-high-conf-rule", title: "Valid high conf rule", body: "b", evidence: ["thread firebed:fb-10 (steered_pass)"], confidence: "high", changes_agent_behavior: true, repo: "example-org/api-oracle", guard: "g5", where: "AGENTS.md", guard_type: "process", layer: "3-skill" },
    ];

    const approvalsFile = join(dir, "approvals.json");
    const candsDir = join(dir, "cands");
    const wt = join(dir, "wt");
    const baseCfg = loadConfig();
    const landed = await landNight({
      cfg: { ...baseCfg, lessons: { ...baseCfg.lessons, autoApprove: true } },
      date: "2026-11-07",
      items,
      threads: th,
      now,
      worktree: wt,
      git: (args) => {
        if (args[0] === "status") return "M lessons/2026-11-07.md";
        if (args[0] === "rev-parse" && args.includes("--verify")) throw new Error("no remote");
        if (args[0] === "rev-parse") return "b".repeat(40);
        return "";
      },
      client: {
        as: "api-oracle[bot]",
        async findPr() { return null; },
        async createDraftPr() { return { number: 101, state: "open", draft: true, createdAt: now.toISOString(), url: "https://github.com/example-org/api-oracle/pull/101", headSha: "b".repeat(40) }; },
        async updatePrBody() { throw new Error("unexpected"); },
      },
      candidatesDir: candsDir,
      approvalsFile,
    });

    assert.equal(landed.routed.length, 6, "all 6 behavior-changing proposals still land as candidate files");
    assert.deepEqual(landed.routed.filter((r) => r.autoApproved).map((r) => r.id), ["lesson-valid-high-conf-rule"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lessonsTick prepass skips tagThreads at $0 on held rolling PRs and empty nights, and includes prepass-tagged threads in the same night's batch without next-night duplication", async () => {
  const dir = tempDir();
  try {
    const now = new Date("2026-11-07T23:05:00.000Z");
    const cfg = { ...loadConfig(), lessons: { ...loadConfig().lessons, hour: 0, maxDays: 7 } };

    // 1. Held rolling PR (open 8 days) with untagged threads waiting -> tagThreads is NEVER called ($0 spend)!
    let tagCallsOnHeld = 0;
    const heldNights = {};
    const heldStateDir = join(dir, "state-held");
    recordThreadStop({ source: "codex", cwd: ROOT, sessionId: "held-pending-1", turnId: "1", stateDir: heldStateDir, now: new Date("2026-11-07T18:00:00Z") });
    const heldRes = await lessonsTick({
      now,
      deps: {
        cfg,
        nights: heldNights,
        saveNights: () => {},
        saveCursor: () => {},
        lock: { acquire: () => ({ ok: true }), release() {} },
        worktree: join(dir, "wt-held"),
        maintenanceFile: join(dir, "maint.json"),
        collect: { briefs: [], ledger: [], seen: {}, previouslySeen: [], verdicts: [], threads: [] },
        threadCollect: { firebedPaths: [], importsDir: join(dir, "no-imp"), stopsFile: join(heldStateDir, "threads", "stops.jsonl"), taggedFile: join(dir, "tagged-held.json") },
        tagThreads: async () => { tagCallsOnHeld++; return { tagged: [] }; },
        git: (args) => {
          if (args[0] === "rev-parse") return "c".repeat(40);
          return "";
        },
        client: {
          as: "api-oracle[bot]",
          async findPr() {
            return { number: 12, state: "open", draft: true, createdAt: "2026-10-29T00:00:00.000Z", url: "https://github.com/example-org/api-oracle/pull/12", headSha: "c".repeat(40) };
          },
          async updatePrBody(n, body) { return { number: n, body, url: "https://github.com/example-org/api-oracle/pull/12" }; },
        },
        op: () => assert.fail("held night must never call Anthropic batch op"),
      },
    });
    assert.equal(heldRes.status, "held");
    assert.equal(tagCallsOnHeld, 0, "held rolling PR must never invoke paid tagThreads prepass");

    // 2. Unheld night where tagThreads stamps taggedAt === now.toISOString():
    //    must appear in TONIGHT's batch request AND not re-trigger tomorrow!
    const taggedStore = [];
    let batchRequest = null;
    const activeNights = {};
    const subRes = await lessonsTick({
      now,
      deps: {
        cfg,
        nights: activeNights,
        saveNights: (n) => Object.assign(activeNights, n),
        saveCursor: () => {},
        lock: { acquire: () => ({ ok: true }), renew: () => true, owns: () => true, release() {} },
        worktree: join(dir, "wt-active"),
        maintenanceFile: join(dir, "maint-active.json"),
        collect: { briefs: [], ledger: [], seen: {}, previouslySeen: [], verdicts: [], get threads() { return taggedStore; } },
        tagThreads: async ({ now: tagNow }) => {
          const rec = {
            id: "firebed:tonight:9999",
            source: "firebed",
            ghRepo: "example-org/api-oracle",
            taggedAt: tagNow.toISOString(),
            tags: {
              outcome: "verifier_failed",
              frictionKind: "validator_gap",
              remediationLayer: "2-ci",
              worthMining: true,
              confidences: { outcome: 0.9, frictionKind: 0.88, remediationLayer: 0.86, worthMining: 0.92 },
            },
            summaryText: "prepass tagged right at now",
          };
          taggedStore.push(rec);
          return { tagged: [rec], costUsd: 0.0004 };
        },
        git: (args) => {
          if (args[0] === "rev-parse" && args.includes("--verify")) throw new Error("no remote");
          if (args[0] === "rev-parse") return "d".repeat(40);
          return "";
        },
        client: {
          as: "api-oracle[bot]",
          async findPr() { return null; },
          async createDraftPr() { throw new Error("not on submit"); },
          async updatePrBody() { throw new Error("not on submit"); },
        },
        op: async (name, payload) => {
          assert.equal(name, "batch_submit");
          batchRequest = payload;
          return { ok: true, batch: { id: "msgbatch_prepass_1", processing_status: "in_progress" } };
        },
      },
    });
    assert.equal(subRes.status, "submitted");
    assert.ok(batchRequest, "Anthropic batch submitted on same night");
    const promptText = JSON.stringify(batchRequest);
    assert.match(promptText, /firebed:tonight:9999/, "thread tagged at exact `now` is included in tonight's digest");
    assert.equal(activeNights["2026-11-07"].threads.length, 1);
    assert.equal(activeNights["2026-11-07"].threads[0].decisionConfidence, 0.86);
    assert.ok(Date.parse(activeNights["2026-11-07"].coveredUntil) > now.getTime(), "coveredUntil advances past prepass taggedAt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent tagThreads invocations serialize behind taggedFile lock without lost updates or duplicate provider calls", async () => {
  const dir = tempDir();
  try {
    const taggedFile = join(dir, "tagged.json");
    const stateA = join(dir, "state-a");
    const stateB = join(dir, "state-b");
    const now = new Date("2026-11-07T18:00:00Z");
    recordThreadStop({ source: "codex", sessionId: "conc-shared", turnId: "1", cwd: ROOT, stateDir: stateA, now: new Date("2026-11-07T16:00:00Z") });
    recordThreadStop({ source: "codex", sessionId: "conc-only-a", turnId: "1", cwd: ROOT, stateDir: stateA, now: new Date("2026-11-07T16:05:00Z") });
    recordThreadStop({ source: "codex", sessionId: "conc-shared", turnId: "1", cwd: ROOT, stateDir: stateB, now: new Date("2026-11-07T16:00:00Z") });
    recordThreadStop({ source: "codex", sessionId: "conc-only-b", turnId: "1", cwd: ROOT, stateDir: stateB, now: new Date("2026-11-07T16:10:00Z") });

    const cfg = loadConfig();
    const colA = collectThreads({ cfg, now, save: false, firebedPaths: [], importsDir: join(dir, "no-imp"), stopsFile: join(stateA, "threads", "stops.jsonl"), taggedFile });
    const colB = collectThreads({ cfg, now, save: false, firebedPaths: [], importsDir: join(dir, "no-imp"), stopsFile: join(stateB, "threads", "stops.jsonl"), taggedFile });

    let providerCalls = 0;
    const mockOpenAi = async () => {
      providerCalls++;
      await new Promise((r) => setTimeout(r, 25));
      return {
        ok: true,
        model: "gpt-6-luna",
        answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers(), usage: { input_tokens: 100, output_tokens: 20 } }, THREAD_QUESTIONS).answers,
        usage: { input: 100, cachedInput: 0, output: 20 },
      };
    };

    const [rA, rB] = await Promise.all([
      tagThreads({ cfg, now, deps: { collected: colA, taggedFile, readClosures: () => ({}), readLedger: () => [], appendLedger: () => {}, closeProvider: () => {}, openaiOp: mockOpenAi } }),
      tagThreads({ cfg, now, deps: { collected: colB, taggedFile, readClosures: () => ({}), readLedger: () => [], appendLedger: () => {}, closeProvider: () => {}, openaiOp: mockOpenAi } }),
    ]);

    const saved = readTaggedThreads(taggedFile);
    assert.equal(saved.length, 3, "all 3 distinct threads persisted without clobbering");
    assert.equal(providerCalls, 3, "conc-shared was evaluated only once across concurrent callers");
    assert.equal(rA.tagged.length + rB.tagged.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("existing-data upgrade compatibility: pre-upgrade approvals, threadless distilled nights and PROPOSALS.md land cleanly", async () => {
  const dir = tempDir();
  try {
    // Part A: Pre-upgrade state compatibility (approvals.json, nights.json without threads, lessons/PROPOSALS.md)
    const approvalsFile = join(dir, "approvals.json");
    writeFileSync(approvalsFile, JSON.stringify({
      "legacy-guard-001": { approvedAt: "2026-10-30T10:00:00.000Z", by: "maintainer", note: "pre-upgrade approval" },
    }, null, 2) + "\n");
    const preProposalsPath = join(ROOT, PROPOSALS_FILE);
    const preProposals = existsSync(preProposalsPath) ? readFileSync(preProposalsPath, "utf8") : renderProposals([]);
    const parsedPre = parseProposals(preProposals);
    assert.ok(Array.isArray(parsedPre));

    const wtLessons = join(dir, "wt-lessons");
    mkdirSync(join(wtLessons, "lessons"), { recursive: true });
    writeFileSync(join(wtLessons, PROPOSALS_FILE), preProposals);

    // Simulate resuming a pre-upgrade `distilled` night record lacking `threads`
    const legacyNights = {
      "2026-11-06": {
        status: "distilled",
        items: [
          { type: "proposal", key: "legacy-preupgrade-prop", title: "Legacy preupgrade candidate", body: "from pre-upgrade night", evidence: ["brief 1"], changes_agent_behavior: true, repo: "example-org/api-oracle", guard: "check legacy", where: "test/legacy.test.mjs", guard_type: "test", layer: "2-ci" },
        ],
        summary: "Pre-upgrade distilled night",
        counts: { briefs: 1 },
        costUsd: 0.005,
        batchId: "msgbatch_legacy",
        model: "claude-sonnet-5-5",
      },
    };
    const resumed = await lessonsTick({
      now: new Date("2026-11-07T01:00:00.000Z"),
      scheduled: true,
      deps: {
        cfg: loadConfig(),
        nights: legacyNights,
        saveNights: (n) => Object.assign(legacyNights, n),
        saveCursor: () => {},
        lock: { acquire: () => ({ ok: true }), renew: () => true, owns: () => true, release() {} },
        worktree: wtLessons,
        candidatesDir: join(dir, "cands"),
        approvalsFile,
        maintenanceFile: join(dir, "maint.json"),
        git: (args) => {
          if (args[0] === "status") return "M lessons/2026-11-06.md";
          if (args[0] === "rev-parse" && args.includes("--verify")) throw new Error("no remote");
          if (args[0] === "rev-parse") return "e".repeat(40);
          return "";
        },
        client: {
          as: "api-oracle[bot]",
          async findPr() { return null; },
          async createDraftPr() { return { number: 55, state: "open", draft: true, createdAt: "2026-11-07T01:00:00.000Z", url: "https://github.com/example-org/api-oracle/pull/55", headSha: "e".repeat(40) }; },
          async updatePrBody() { throw new Error("unexpected"); },
        },
      },
    });
    assert.equal(resumed.status, "landed");
    assert.equal(readApprovals(approvalsFile)["legacy-guard-001"].by, "maintainer", "existing approval preserved intact");
    assert.equal(readApprovals(approvalsFile)["lesson-legacy-preupgrade-prop"], undefined, "pre-upgrade threadless candidate conservatively left unapproved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFirebedSqliteThreads scopes child turns, verifier_attempts, and dpo_pairs queries to the LIMIT 100 selected session IDs", () => {
  const dir = tempDir();
  try {
    const dbFile = join(dir, "firebed.sqlite");
    writeFileSync(dbFile, "");
    const seenChildSql = [];
    const threads = readFirebedSqliteThreads(dbFile, {
      resolveRepo: () => "example-org/workspace",
      runSqlite: (_db, sql) => {
        if (sql.includes("FROM sessions")) {
          return [
            { session_id: "recent-1", status: "idle", updated_at: "2026-11-07T15:00:00Z" },
            { session_id: "recent-2", status: "idle", updated_at: "2026-11-07T14:59:00Z" },
          ];
        }
        seenChildSql.push(sql);
        if (sql.includes("FROM turns")) {
          return [{ session_id: "recent-1", turn_id: "t1", status: "completed", prompt_preview: "ok", completed_at: "2026-11-07T15:00:00Z" }];
        }
        return [];
      },
    });
    assert.equal(threads.length, 1);
    assert.equal(seenChildSql.length, 3);
    for (const q of seenChildSql) {
      assert.match(q, /session_id IN \('recent-1', 'recent-2'\)/);
      assert.doesNotMatch(q, /JOIN sessions/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redactThreadText and containsUnredactedSecret scrub JSON, escaped-JSON, JS, tuple, and scheme-independent HTTP Authorization headers (including DPoP, custom schemes, Signature, and raw values) without false-flagging prose", () => {
  const dirty = [
    '{"Authorization":"Basic dXNlcjpwYXNz"}',
    '{"Proxy-Authorization": "Token tok_999", "X-Authorization": "Basic YWRtaW46czNjcjN0"}',
    '{"logged_headers":"{\\"Authorization\\":\\"Basic ZXNjcDpzZWNyZXQ=\\"}"}',
    '{Authorization: "Basic dW5xdW90ZWQ6cHc="}',
    'headers.set("Authorization", "Basic dHVwbGU6cHc="); ["Proxy-Authorization", "Token tup_secret"]',
    '["Authorization", "DPoP dpop_tuple_val_01"]',
    'curl -H "Authorization: Basic Y3VybDpwdw==" https://api.example.test',
    'Authorization: Digest username="Mufasa", realm="test", response="6629fae49393a05397450978507c4ef1"',
    'Authorization: Digest username = "alice", response = "digest_ws_val_12", qop = auth',
    'Authorization: Signature keyId = "k1" , algorithm = "hs2019" , signature = "sig_ws_val_13=="',
    'Authorization: Newauth pos_tok_14==, realm = "apps", signature = "hybrid_ws_val_15"',
    'Authorization: response = "schemeless_param_16"',
    `Authorization: AWS4-HMAC-SHA256 Credential=${["AKIA", "1111222233334444"].join("")}/20261107/us-east-1/s3/aws4_request,\n  SignedHeaders = host;x-amz-date,\n  Signature = aws_fold_val_17`,
    String.raw`curl -H Authorization:\ Bearer\ esc_hdr_val_18 https://api.example.test`,
    'Authorization: Signature keyId="k1",algorithm="hs2019",headers="(request-target) host",signature="sig_b64_val_02=="',
    `Authorization: AWS4-HMAC-SHA256 Credential=${["AKIA", "1111222233334444"].join("")}/20261107/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=aws_sig_val_03`,
    "Authorization: DPoP opaque-access-value-123456",
    "A collected user message containing the raw header Authorization: DPoP dpop_inline_val_04 retains its credential",
    "authorization: dpop dpop_lower_val_05",
    "AUTHORIZATION: CustomScheme custom_scheme_val_06",
    "HTTP_AUTHORIZATION=DPoP env_dpop_val_07",
    "Authorization: Mutual mutual_user_08 mutual_sig_09",
    "Authorization: opaque-raw-auth-val-10",
    '"Authorization: DPoP standalone_dpop_val_11"',
    '"Authorization": Basic eWFtbF9iYXNpYzpwdw==',
  ];
  for (const sample of dirty) {
    assert.equal(containsUnredactedSecret(sample), true, `expected containsUnredactedSecret=true for: ${sample}`);
  }

  const combined = dirty.join("\n");
  const scrubbed = redactThreadText(combined, { maxChars: 6000 });
  assert.doesNotMatch(
    scrubbed,
    /dXNlcjpwYXNz|tok_999|YWRtaW46czNjcjN0|ZXNjcDpzZWNyZXQ|dW5xdW90ZWQ6cHc|dHVwbGU6cHc|tup_secret|dpop_tuple_val_01|Y3VybDpwdw|6629fae49393a05397450978507c4ef1|digest_ws_val_12|sig_ws_val_13|pos_tok_14|hybrid_ws_val_15|schemeless_param_16|aws_fold_val_17|esc_hdr_val_18|sig_b64_val_02|aws_sig_val_03|opaque-access-value-123456|dpop_inline_val_04|dpop_lower_val_05|custom_scheme_val_06|env_dpop_val_07|mutual_user_08|mutual_sig_09|opaque-raw-auth-val-10|standalone_dpop_val_11|eWFtbF9iYXNpYzpwdw/,
  );
  assert.equal(containsUnredactedSecret(scrubbed), false, scrubbed);

  // Partial redactions still trip containsUnredactedSecret
  assert.equal(containsUnredactedSecret('{"Authorization":"[REDACTED]leaked_tail"}'), true);
  assert.equal(containsUnredactedSecret('{"logged":"{\\"Authorization\\":\\"[REDACTED]leaked_tail\\"}"}'), true);
  assert.equal(containsUnredactedSecret("Authorization: DPoP [REDACTED] leaked_dpop_tail"), true);
  assert.equal(containsUnredactedSecret("Authorization: [REDACTED] leaked_dpop_tail"), true);
  assert.equal(containsUnredactedSecret('Authorization: [REDACTED] = "alice", response = "0123456789abcdef"'), true);
  assert.equal(containsUnredactedSecret('Authorization: [REDACTED], response = "0123456789abcdef"'), true);

  // Benign English prose and header-name allowlists are NOT flagged or mangled
  for (const benign of [
    'Basic configuration note — authorization: owner gate required; allowHeaders: ["Authorization", "Content-Type"]',
    "Authorization: owner gate required",
    "Authorization: required before merge",
    "Authorization: human-gated",
    "owner authorization: granted by maintainer",
    "Authorization: DPoP [REDACTED]",
  ]) {
    assert.equal(containsUnredactedSecret(benign), false, `false positive on: ${benign}`);
    assert.equal(redactThreadText(benign), benign);
  }

  // Truncating right across a redacted Authorization field never trips containsUnredactedSecret
  const padded = `${"x".repeat(80)} {"Authorization":"Basic dXNlcjpwYXNz"} trailing text`;
  for (let limit = 85; limit <= 115; limit++) {
    const sliced = redactThreadText(padded, { maxChars: limit });
    assert.equal(containsUnredactedSecret(sliced), false, `limit=${limit} produced: ${sliced}`);
  }
});

test("historical lessonsTick (--date) preserves calendar-day boundaries, ignores future untagged threads, and mines same-day untagged threads without double-mining tonight", async () => {
  const dir = tempDir();
  try {
    const now = new Date("2026-11-07T18:00:00.000Z");
    const cfg = loadConfig();

    const dayNov1 = dayWindow(now, "2026-11-01");
    const dayNov2 = dayWindow(now, "2026-11-02");
    const nov1Mid = new Date(dayNov1.start.getTime() + 12 * 3_600_000).toISOString();
    const nov2Mid = new Date(dayNov2.start.getTime() + 12 * 3_600_000).toISOString();
    const nov5Mid = new Date(dayWindow(now, "2026-11-05").start.getTime() + 12 * 3_600_000).toISOString();

    const stateDir = join(dir, "state");
    const taggedFile = join(dir, "tagged.json");
    // Seed one historical untagged Stop thread on 2026-11-02 and one current-day untagged Stop thread on 2026-11-07
    recordThreadStop({ source: "codex", sessionId: "hist-nov2", turnId: "1", cwd: ROOT, stateDir, now: new Date(nov2Mid) });
    recordThreadStop({ source: "codex", sessionId: "live-nov7", turnId: "1", cwd: ROOT, stateDir, now: new Date("2026-11-07T15:00:00.000Z") });

    const sharedLedger = [
      { at: nov1Mid, id: "run-nov1", lane: "audit", provider: "openai", costUsd: 0.01 },
      { at: nov5Mid, id: "run-nov5", lane: "audit", provider: "openai", costUsd: 0.99 },
    ];
    const sharedVerdicts = [
      { repo: "example-org/api-oracle", pr: 11, title: "Nov 1 PR", verdict: { updatedAt: nov1Mid, readiness: "ready", rating: "4/6", findings: [], beforeMerge: [] } },
      { repo: "example-org/api-oracle", pr: 55, title: "Nov 5 PR", verdict: { updatedAt: nov5Mid, readiness: "blocked", rating: "2/6", findings: [{ severity: "P1", text: "Nov 5 bug" }], beforeMerge: [] } },
    ];

    // Part A: `--date 2026-11-01` has NO untagged threads on 2026-11-01 -> $0 tag spend and NO Nov 5 leakage!
    let nov1TagCalls = 0;
    let nov1Batch = null;
    const nights = {};
    const resNov1 = await lessonsTick({
      now,
      date: "2026-11-01",
      deps: {
        cfg,
        nights,
        saveNights: (n) => Object.assign(nights, n),
        saveCursor: () => {},
        lock: { acquire: () => ({ ok: true }), renew: () => true, owns: () => true, release() {} },
        worktree: join(dir, "wt-nov1"),
        maintenanceFile: join(dir, "maint.json"),
        collect: {
          briefs: [],
          ledger: sharedLedger,
          seen: {},
          previouslySeen: [],
          verdicts: sharedVerdicts,
          get threads() { return readTaggedThreads(taggedFile); },
        },
        threadCollect: {
          firebedPaths: [],
          importsDir: join(dir, "no-imp"),
          stopsFile: join(stateDir, "threads", "stops.jsonl"),
          taggedFile,
        },
        tagThreads: async () => { nov1TagCalls++; return { tagged: [] }; },
        git: (args) => (args[0] === "rev-parse" && args.includes("--verify") ? (() => { throw new Error("no remote"); })() : "a".repeat(40)),
        client: { as: "api-oracle[bot]", async findPr() { return null; } },
        op: async (_name, payload) => {
          nov1Batch = payload;
          return { ok: true, batch: { id: "msgbatch_nov1", processing_status: "in_progress" } };
        },
      },
    });
    assert.equal(resNov1.status, "submitted");
    assert.equal(nov1TagCalls, 0, "historical 2026-11-01 run must not tag 2026-11-02 or 2026-11-07 threads");
    assert.equal(nights["2026-11-01"].coveredUntil, dayNov1.end.toISOString(), "coveredUntil stays strictly at 2026-11-02 local midnight");
    const nov1Payload = JSON.stringify(nov1Batch);
    assert.match(nov1Payload, /Nov 1 PR/);
    assert.doesNotMatch(nov1Payload, /Nov 5 PR|0\.99|live-nov7|hist-nov2/);

    // Part B: `--date 2026-11-02` tags ONLY `hist-nov2` (leaving `live-nov7` untagged), includes `hist-nov2` in 2026-11-02 without ingesting Nov 5, and marks `forDate: "2026-11-02"` so tonight won't double-mine it!
    let nov2Batch = null;
    let taggedSessionIds = [];
    const resNov2 = await lessonsTick({
      now,
      date: "2026-11-02",
      deps: {
        cfg,
        nights,
        saveNights: (n) => Object.assign(nights, n),
        saveCursor: () => {},
        lock: { acquire: () => ({ ok: true }), renew: () => true, owns: () => true, release() {} },
        worktree: join(dir, "wt-nov2"),
        maintenanceFile: join(dir, "maint.json"),
        collect: {
          briefs: [],
          ledger: sharedLedger,
          seen: {},
          previouslySeen: [],
          verdicts: sharedVerdicts,
          get threads() { return readTaggedThreads(taggedFile); },
        },
        threadCollect: {
          firebedPaths: [],
          importsDir: join(dir, "no-imp"),
          stopsFile: join(stateDir, "threads", "stops.jsonl"),
          taggedFile,
        },
        tagThreads: async (args) => {
          return tagThreads({
            ...args,
            deps: {
              ...(args.deps ?? {}),
              readClosures: () => ({}),
              readLedger: () => [],
              appendLedger: () => {},
              closeProvider: () => {},
              openaiOp: async () => {
                taggedSessionIds = (args.deps?.collected?.threads ?? []).map((t) => t.sessionId);
                return {
                  ok: true,
                  model: "gpt-6-luna",
                  answers: decodeDecisionsResponse({
                    model: "gpt-6-luna",
                    answers: makeOpenAiAnswers(),
                  }, THREAD_QUESTIONS).answers,
                  usage: { input: 80, cachedInput: 0, output: 10 },
                };
              },
            },
          });
        },
        git: (args) => (args[0] === "rev-parse" && args.includes("--verify") ? (() => { throw new Error("no remote"); })() : "b".repeat(40)),
        client: { as: "api-oracle[bot]", async findPr() { return null; } },
        op: async (_name, payload) => {
          nov2Batch = payload;
          return { ok: true, batch: { id: "msgbatch_nov2", processing_status: "in_progress" } };
        },
      },
    });
    assert.equal(resNov2.status, "submitted");
    assert.deepEqual(taggedSessionIds, ["hist-nov2"], "only 2026-11-02's untagged thread was tagged during --date 2026-11-02");
    assert.equal(nights["2026-11-02"].coveredUntil, dayNov2.end.toISOString(), "coveredUntil stays strictly at 2026-11-03 local midnight");
    const nov2Payload = JSON.stringify(nov2Batch);
    assert.match(nov2Payload, /hist-nov2/, "newly tagged 2026-11-02 thread is included in 2026-11-02 batch");
    assert.doesNotMatch(nov2Payload, /Nov 5 PR|0\.99|live-nov7/, "intervening Nov 5 data and Nov 7 thread are excluded");

    const savedTagged = readTaggedThreads(taggedFile);
    assert.equal(savedTagged.length, 1);
    assert.equal(savedTagged[0].forDate, "2026-11-02");
    const tonightWindow = nightWindow({ now: new Date("2026-11-07T23:00:00.000Z"), nights: {} });
    assert.deepEqual(threadsDigest(savedTagged, tonightWindow), [], "forDate prevents double-mining on tonight's live run");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-cookie Cookie/Set-Cookie headers and escaped-JSON structured credential fields are scrubbed across collection, disk state, and outbound OpenAI/Jev state boundaries", async () => {
  const secretMarkers = [
    "cookie_sec_alpha",
    "cookie_sec_beta",
    "setcookie_sec_gamma",
    "cookie_sec_bracket",
    "cookie_sec_curl_h",
    "cookie_sec_curl_b",
    "cookie_sec_curl_flag",
    "cookie_sec_tuple",
    "cookie_sec_js",
    "cookie_sec_arr",
    "cookie_sec_yaml",
    "esc_pw_val_1",
    "esc_cs_val_1",
    "esc_ak_val_1",
    "esc_oak_val_1",
    "esc_dbpw_val_1",
    "esc_ght_val_1",
    "true-horse-battery-sec",
    "esc2_at_val_1",
    "esc_sq_pw_val_1",
    "nested3_sec_val",
    "unicode_cs_val",
  ];
  const markerRe = new RegExp(secretMarkers.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));

  const nested3 = JSON.stringify({
    outer: JSON.stringify({
      inner: JSON.stringify({
        password: 'nested3_sec_val_with_"quote"',
        Cookie: "theme=dark; sessionid=cookie_sec_alpha",
      }),
    }),
  });

  const dirtySamples = [
    "Cookie: theme=dark; sessionid=cookie_sec_alpha; csrftoken=cookie_sec_beta",
    "Set-Cookie: sid=setcookie_sec_gamma; Path=/; HttpOnly; Secure; SameSite=Lax",
    'Cookie: cart={"items":[1,2]}; state=[1,2]; prefs="lang=en;tz=utc"; sessionid=cookie_sec_bracket',
    'curl -H "Cookie: theme=dark; sessionid=cookie_sec_curl_h" https://api.example.test',
    'curl -b "theme=dark; sessionid=cookie_sec_curl_b" --cookie theme=dark;sessionid=cookie_sec_curl_flag https://api.example.test',
    'headers.set("Cookie", "theme=dark; sessionid=cookie_sec_tuple")',
    '{Cookie: "theme=dark; sessionid=cookie_sec_js"}',
    '{"set-cookie": ["theme=dark; Path=/", "sessionid=cookie_sec_arr; HttpOnly"]}',
    '  "Cookie": theme=dark; sessionid=cookie_sec_yaml',
    String.raw`raw_escaped_fragment: {\"password\":\"esc_pw_val_1\",\"client_secret\":\"esc_cs_val_1\",\"api_key\":\"esc_ak_val_1\",\"OPENAI_API_KEY\":\"esc_oak_val_1\",\"dbPassword\":\"esc_dbpw_val_1\",\"githubToken\":\"esc_ght_val_1\",\"secret\":\"true-horse-battery-sec\"}`,
    String.raw`double_escaped_fragment: {\\\"access_token\\\":\\\"esc2_at_val_1\\\"} and {\'passwd\':\'esc_sq_pw_val_1\'}`,
    nested3,
    String.raw`{"wrapped":"{\u0022client_secret\u0022:\u0022unicode_cs_val\u0022}"}`,
  ];

  for (const sample of dirtySamples) {
    assert.equal(containsUnredactedSecret(sample), true, `expected dirty detection for: ${sample}`);
    const scrubbed = redactThreadText(sample, { maxChars: 4000 });
    assert.doesNotMatch(scrubbed, markerRe, `leaked marker in: ${scrubbed}`);
    assert.equal(containsUnredactedSecret(scrubbed), false, `residual secret pattern after scrub: ${scrubbed}`);
  }

  // Partial multi-cookie redactions still trip containsUnredactedSecret
  assert.equal(containsUnredactedSecret("Cookie: [REDACTED]; sessionid=leaked"), true);
  assert.equal(containsUnredactedSecret("Cookie: [REDACTED]]; sessionid=leaked"), true);
  assert.equal(containsUnredactedSecret('{"Cookie":"[REDACTED]; sessionid=leaked"}'), true);
  assert.equal(containsUnredactedSecret(String.raw`{\"password\":\"[REDACTED]leaked\"}`), true);

  // Benign prose, cookie-jar filenames, header allowlists, and null/empty escaped literals stay untouched
  const benignSamples = [
    "Note on cookie: check session handling before deploy",
    "Cookie: verify header forwarding before deploy",
    "curl -b cookiejar.txt https://api.example.test",
    'allowHeaders: ["Authorization", "Cookie", "Set-Cookie"]',
    String.raw`{\"password\":null,\"client_secret\":\"\",\"maxTokens\":4096,\"session_id\":\"fb_keep_123\"}`,
  ];
  for (const benign of benignSamples) {
    assert.equal(containsUnredactedSecret(benign), false, `false positive on: ${benign}`);
    assert.equal(redactThreadText(benign, { maxChars: 4000 }), benign);
  }

  // End-to-end pipeline: Firebed import + interactive Stop transcript -> collectThreads (collected.json) -> tagThreads (OpenAI + Jev fallback outbound `state` + tagged.json)
  const dir = tempDir();
  try {
    const now = new Date("2026-11-07T19:00:00.000Z");
    const importsDir = join(dir, "imports");
    const collectedFile = join(dir, "collected.json");
    const taggedFile = join(dir, "tagged.json");
    const stateDir = join(dir, "state");
    const claudeDir = join(dir, "claude");
    mkdirSync(join(claudeDir, "proj"), { recursive: true });

    const expFile = join(dir, "firebed-export.json");
    writeFileSync(expFile, JSON.stringify({
      schema: FIREBED_EXPORT_SCHEMA,
      threads: [{
        session_id: "fb_cookie_esc_e2e",
        status: "idle",
        repos: ["example-org/api-oracle"],
        ridge_branch: "ridge/flint",
        head_event_sha256: "abcdef0123456789abcdef01",
        updated_at: "2026-11-07T18:00:00.000Z",
        turns: [{
          turn_id: "t1",
          status: "completed",
          objective: String.raw`Replay request with Cookie: theme=dark; sessionid=cookie_sec_alpha; csrftoken=cookie_sec_beta and body {\"password\":\"esc_pw_val_1\",\"client_secret\":\"esc_cs_val_1\"}`,
          summary: nested3,
          ended_at: "2026-11-07T18:00:00.000Z",
        }],
        verifier_attempts: [{
          attempt_id: "a1",
          turn_id: "t1",
          passed: false,
          command: 'curl -H "Cookie: theme=dark; sessionid=cookie_sec_curl_h"',
          output_excerpt: 'Set-Cookie: sid=setcookie_sec_gamma; Path=/; HttpOnly\n{"set-cookie":["theme=dark","sessionid=cookie_sec_arr"]}',
        }],
        dpo_pairs: [{
          pair_id: "p1",
          turn_id: "t1",
          steer_message: String.raw`Redact {\"OPENAI_API_KEY\":\"esc_oak_val_1\",\"secret\":\"true-horse-battery-sec\"}`,
          loser_partial_summary: 'Cookie: cart={"items":[1,2]}; state=[1,2]; sessionid=cookie_sec_bracket',
          winner_outcome_summary: "scrubbed before outbound state",
        }],
      }],
    }));
    const imp = importFirebedExport(expFile, { importsDir, now });
    const rawImportDisk = readFileSync(imp.dest, "utf8");
    assert.doesNotMatch(rawImportDisk, markerRe, "persisted imports/*.json must not contain unredacted secrets");

    const stopSessId = "claude-cookie-esc-1";
    writeTranscript(
      join(claudeDir, "proj", `${stopSessId}.jsonl`),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: String.raw`Debug {\\\"access_token\\\":\\\"esc2_at_val_1\\\"} and Cookie: theme=dark; sessionid=cookie_sec_yaml`,
        },
      }) + "\n",
    );
    recordThreadStop({
      source: "claude",
      sessionId: stopSessId,
      turnId: "1",
      cwd: ROOT,
      stateDir,
      now: new Date("2026-11-07T17:30:00.000Z"),
    });

    const cfg = loadConfig();
    const collected = collectThreads({
      cfg,
      now,
      firebedPaths: [],
      importsDir,
      stopsFile: join(stateDir, "threads", "stops.jsonl"),
      taggedFile,
      collectedFile,
      claudeDir,
    });
    assert.equal(collected.threads.length, 2);
    const rawCollectedDisk = readFileSync(collectedFile, "utf8");
    assert.doesNotMatch(rawCollectedDisk, markerRe, "persisted collected.json must not contain unredacted secrets");
    for (const t of collected.threads) {
      assert.equal(containsUnredactedSecret(t.summaryText), false, t.summaryText);
    }

    // Outbound OpenAI `/v1/decisions` + fallback Jev `/v1/systemone` state boundary verification
    const outboundStates = [];
    let callCount = 0;
    const tagRes = await tagThreads({
      cfg,
      now,
      deps: {
        collected,
        taggedFile,
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: () => {},
        closeProvider: () => {},
        openaiOp: async (_op, payload) => {
          callCount++;
          outboundStates.push({ provider: "openai", state: payload.state });
          if (callCount === 2) {
            return { ok: false, status: 503, error: "simulate fallback to jev" };
          }
          return {
            ok: true,
            model: "gpt-6-luna",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
            usage: { input: 120, cachedInput: 0, output: 16 },
          };
        },
        jevCall: async ({ state }) => {
          outboundStates.push({ provider: "jev", state });
          return {
            ok: true,
            model: "jev-1.13.0",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
          };
        },
      },
    });
    assert.equal(tagRes.errors.length, 0, JSON.stringify(tagRes.errors));
    assert.equal(tagRes.tagged.length, 2);
    assert.equal(outboundStates.length, 3, "exercised both primary OpenAI and fallback Jev outbound state boundaries");
    for (const ob of outboundStates) {
      assert.doesNotMatch(ob.state, markerRe, `${ob.provider} outbound state leaked secret: ${ob.state}`);
      assert.equal(containsUnredactedSecret(ob.state), false, `${ob.provider} outbound state failed containsUnredactedSecret`);
    }
    const rawTaggedDisk = readFileSync(taggedFile, "utf8");
    assert.doesNotMatch(rawTaggedDisk, markerRe, "persisted tagged.json must not contain unredacted secrets");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("literal-prefixed unquoted secrets, standalone token fields, and legacy Codex notify thread-id preserve privacy and distinct session identity across collection and outbound tagging", async () => {
  const secretMarkers = [
    "true-horse-battery",
    "null-oauth-secret",
    "none/vault-secret",
    "false.dot.secret",
    "undefined:colon:sec",
    "esc-true-bare-sec",
    "opaque_session_value_123",
    "escaped_plain_tok_456",
    "bare_plain_tok_789",
    "env_plain_tok_012",
    "short3",
  ];
  const markerRe = new RegExp(secretMarkers.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));

  const dirtySamples = [
    "password: true-horse-battery",
    "client_secret=null-oauth-secret",
    "api_key: none/vault-secret",
    "passwd=false.dot.secret",
    "secret: undefined:colon:sec",
    String.raw`{\"password\": true-horse-battery, \"token\": \"escaped_plain_tok_456\"}`,
    String.raw`{\\\"client_secret\\\": esc-true-bare-sec}`,
    '{"token":"opaque_session_value_123"}',
    "token: bare_plain_tok_789\ntoken=env_plain_tok_012\nTOKEN=short3",
  ];

  for (const sample of dirtySamples) {
    assert.equal(containsUnredactedSecret(sample), true, `expected dirty detection for: ${sample}`);
    const scrubbed = redactThreadText(sample, { maxChars: 4000 });
    assert.doesNotMatch(scrubbed, markerRe, `leaked marker in: ${scrubbed}`);
    assert.equal(containsUnredactedSecret(scrubbed), false, `residual secret pattern after scrub: ${scrubbed}`);
  }

  // Complete-value-boundary exempt literals (`null`, `true`, `false`, `undefined`, `none`) still pass cleanly
  const exemptSamples = [
    "password: null, client_secret: false; token: undefined",
    '{"token": null, "password": false, "api_key": ""}',
    String.raw`{\"token\":null,\"password\":true,\"client_secret\":false}`,
  ];
  for (const exempt of exemptSamples) {
    assert.equal(containsUnredactedSecret(exempt), false, `false positive on exempt literal: ${exempt}`);
    assert.equal(redactThreadText(exempt, { maxChars: 4000 }), exempt);
  }

  const dir = tempDir();
  try {
    const stateDir = join(dir, "state");
    const codexDir = join(dir, "codex", "sessions", "2026", "11", "07");
    const importsDir = join(dir, "imports");
    const collectedFile = join(dir, "collected.json");
    const taggedFile = join(dir, "tagged.json");
    mkdirSync(codexDir, { recursive: true });

    // Legacy `hook codex` notify and `hook codex-stop` legacy notify payloads carry `"thread-id"` and `"turn-id"` in the SAME `cwd`
    const threadA = "019a5f40-aaaa-7000-8000-111111111111";
    const threadB = "019a5f40-bbbb-7000-8000-222222222222";
    writeTranscript(
      join(codexDir, `rollout-2026-11-07T16-00-00-${threadA}.jsonl`),
      JSON.stringify({
        role: "user",
        content: 'Investigate login response {"token":"opaque_session_value_123"} and password: true-horse-battery in thread A',
      }) + "\n",
    );
    writeTranscript(
      join(codexDir, `rollout-2026-11-07T16-05-00-${threadB}.jsonl`),
      JSON.stringify({
        role: "user",
        content: String.raw`Check verifier failure client_secret=null-oauth-secret and {\"token\":\"escaped_plain_tok_456\"} in thread B`,
      }) + "\n",
    );

    hookMain("codex", {
      payload: { type: "agent-turn-complete", cwd: ROOT, "thread-id": threadA, "turn-id": "turn-a1" },
      stateDir,
      onTurnEnd: () => ({ enqueued: false, why: "test" }),
      writeStdout: () => {},
    });
    let stopOut = "";
    hookMain("codex-stop", {
      payload: { type: "turn-ended", cwd: ROOT, "thread-id": threadB, "turn-id": "turn-b1" },
      stateDir,
      onTurnEnd: () => ({ enqueued: false, why: "test" }),
      writeStdout: (s) => { stopOut += s; },
    });
    assert.equal(stopOut, '{"continue":true}');

    // Backdate stops.jsonl timestamps >= 45 min before `now` so idle harvesting collects both distinct Codex threads
    const stopsPath = join(stateDir, "threads", "stops.jsonl");
    const stopRows = readFileSync(stopsPath, "utf8")
      .trim()
      .split("\n")
      .map((line, i) => ({ ...JSON.parse(line), at: new Date(Date.parse("2026-11-07T17:00:00.000Z") + i * 60_000).toISOString() }));
    assert.equal(stopRows.length, 2);
    assert.equal(stopRows[0].sessionId, threadA);
    assert.equal(stopRows[0].turnId, "turn-a1");
    assert.equal(stopRows[1].sessionId, threadB);
    assert.equal(stopRows[1].turnId, "turn-b1");
    writeFileSync(stopsPath, stopRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    // Also import a Firebed thread with literal-prefixed unquoted secrets and standalone `token`
    const expFile = join(dir, "firebed-export.json");
    writeFileSync(expFile, JSON.stringify({
      schema: FIREBED_EXPORT_SCHEMA,
      threads: [{
        session_id: "fb_lit_token_e2e",
        status: "idle",
        repos: ["example-org/api-oracle"],
        ridge_branch: "ridge/flint",
        head_event_sha256: "fedcba9876543210fedcba98",
        updated_at: "2026-11-07T17:15:00.000Z",
        turns: [{
          turn_id: "t1",
          status: "completed",
          objective: 'Config had password: true-horse-battery and {"token":"opaque_session_value_123"}',
          ended_at: "2026-11-07T17:15:00.000Z",
        }],
        verifier_attempts: [{
          attempt_id: "a1",
          turn_id: "t1",
          passed: false,
          output_excerpt: "client_secret=null-oauth-secret\ntoken: bare_plain_tok_789\nTOKEN=short3",
        }],
        dpo_pairs: [],
      }],
    }));
    const now = new Date("2026-11-07T19:00:00.000Z");
    const imp = importFirebedExport(expFile, { importsDir, now });
    assert.doesNotMatch(readFileSync(imp.dest, "utf8"), markerRe);

    const cfg = loadConfig();
    const collected = collectThreads({
      cfg,
      now,
      firebedPaths: [],
      importsDir,
      stopsFile: stopsPath,
      taggedFile,
      collectedFile,
      codexDir: join(dir, "codex", "sessions"),
    });
    assert.equal(collected.threads.length, 3, "two legacy Codex threads in the same cwd stayed distinct alongside the Firebed thread");
    const codexCollected = collected.threads.filter((t) => t.source === "codex");
    assert.equal(codexCollected.length, 2);
    assert.ok(codexCollected.some((t) => t.sessionId === threadA && t.summaryText.includes("in thread A")));
    assert.ok(codexCollected.some((t) => t.sessionId === threadB && t.summaryText.includes("in thread B")));
    assert.doesNotMatch(readFileSync(collectedFile, "utf8"), markerRe);

    const outboundStates = [];
    let idx = 0;
    const tagRes = await tagThreads({
      cfg,
      now,
      deps: {
        collected,
        taggedFile,
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: () => {},
        closeProvider: () => {},
        openaiOp: async (_op, payload) => {
          idx++;
          outboundStates.push({ provider: "openai", state: payload.state });
          if (idx === 2) return { ok: false, status: 503, error: "fallback to jev" };
          return {
            ok: true,
            model: "gpt-6-luna",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
            usage: { input: 100, cachedInput: 0, output: 14 },
          };
        },
        jevCall: async ({ state }) => {
          outboundStates.push({ provider: "jev", state });
          return {
            ok: true,
            model: "jev-1.13.0",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
          };
        },
      },
    });
    assert.equal(tagRes.errors.length, 0, JSON.stringify(tagRes.errors));
    assert.equal(tagRes.tagged.length, 3);
    assert.equal(outboundStates.length, 4);
    for (const ob of outboundStates) {
      assert.doesNotMatch(ob.state, markerRe, `${ob.provider} outbound state leaked secret: ${ob.state}`);
      assert.equal(containsUnredactedSecret(ob.state), false);
    }
    assert.doesNotMatch(readFileSync(taggedFile, "utf8"), markerRe);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("database/service connection URLs, YAML block/multiline scalars, and multiword YAML scalars are scrubbed across collection, disk state, and outbound OpenAI/Jev tagging", async () => {
  const connUri = (scheme, userinfo, hostPath) => [scheme, "://", userinfo, "@", hostPath].join("");
  const escConnUri = (scheme, userinfo, host, path) => [scheme, ":\\/\\/", userinfo, "@", host, "\\/", path].join("");
  const odbcDsn = ["Server=db.example.test;Database=prod;Uid=sa;", "Pwd", "=", "odbc_sec_6;"].join("");
  const curlBasic = ["curl -u ", "admin", ":", "curl_sec_7", " https://api.example.test/health"].join("");

  const secretMarkers = [
    "pg_sec_1",
    "redis_sec_2",
    "mongo_at_sec_3",
    "mysql_sec_4",
    "esc_pg_sec_5",
    "qp3",
    "qk3",
    "odbc_sec_6",
    "curl_sec_7",
    "yaml_block_sec_1",
    "yaml_folded_sec_2a",
    "yaml_folded_sec_2b",
    "yaml_seq_sec_3",
    "yaml_quoted_key_sec_4",
    "yaml_json_sec_5",
    "yaml_plain_multiline_sec_6",
    "toml_triple_sec_7",
    "after_empty_str_sec_8",
    "horse_battery_staple_9",
    "shall_pass_10",
    "quoted_key_multiword_11",
    "env_multiword_staple_12",
  ];
  const markerRe = new RegExp(secretMarkers.join("|"));

  const dirtySamples = [
    `DATABASE_URL=${connUri("postgresql", "user:pg_sec_1", "db.example.test:5432/db")}`,
    `REDIS_URL=${connUri("redis", ":redis_sec_2", "cache.example.test:6379/0")}`,
    `MONGO_URI=${connUri("mongodb+srv", "admin:p@mongo_at_sec_3", "cluster0.example.test/app")}`,
    `JDBC_URL=${connUri("jdbc:mysql", "root:mysql_sec_4", "db.example.test:3306/app")}`,
    `{"dsn":"${escConnUri("postgresql", "app:esc_pg_sec_5", "db.example.test", "prod")}"}`,
    `${connUri("postgres", "user", "db.example.test/db")}?${["pass", "word=qp3"].join("")}&sslmode=require`,
    `https://api.example.test/v1/items?${["api", "_key=qk3"].join("")}&limit=10`,
    odbcDsn,
    curlBasic,
    "auth:\n  password: |\n    yaml_block_sec_1\n  username: alice",
    "oauth:\n  client_secret: >-\n    yaml_folded_sec_2a\n\n    yaml_folded_sec_2b\n  grant_type: client_credentials",
    "items:\n  - api_key: |2+\n      yaml_seq_sec_3\n    name: primary",
    '"token": |\n  yaml_quoted_key_sec_4\nnext_key: ok',
    JSON.stringify({ raw_yaml: "password: |\n  yaml_json_sec_5\nuser: bob" }),
    JSON.stringify({ empty: "", nested: JSON.stringify({ raw_yaml: "password: |\n  after_empty_str_sec_8" }) }),
    "credentials:\n  passphrase:\n    yaml_plain_multiline_sec_6\n  owner: ops",
    'password = """toml_triple_sec_7\nline2"""',
    "passphrase: correct horse_battery_staple_9 # inline comment",
    "password: none shall_pass_10",
    '"passphrase": multi word quoted_key_multiword_11',
    "PASSPHRASE=correct horse env_multiword_staple_12",
    "password:\n  none shall_pass_10 multiline",
  ];

  for (const sample of dirtySamples) {
    assert.equal(containsUnredactedSecret(sample), true, `expected dirty detection for: ${sample}`);
    const scrubbed = redactThreadText(sample, { maxChars: 4000 });
    assert.doesNotMatch(scrubbed, markerRe, `leaked marker in: ${scrubbed}`);
    assert.equal(containsUnredactedSecret(scrubbed), false, `residual secret pattern after scrub: ${scrubbed}`);
  }

  // Port-only / credential-free URLs and non-secret nested YAML metadata mappings stay untouched
  const benignSamples = [
    "DATABASE_URL=postgresql://db.example.test:5432/dev",
    "http://api.example.test:8080/users/@me",
    "volumeMount:\n  secret:\n    secretName: my-app-tls\n    optional: true",
  ];
  for (const benign of benignSamples) {
    assert.equal(containsUnredactedSecret(benign), false, `false positive on: ${benign}`);
    assert.equal(redactThreadText(benign, { maxChars: 4000 }), benign);
  }

  // Partial block-scalar and partial multiword redactions still trip containsUnredactedSecret
  assert.equal(containsUnredactedSecret("password: |\n  [REDACTED]\n  yaml_block_sec_1"), true);
  assert.equal(containsUnredactedSecret("passphrase:[REDACTED] horse_battery_staple_9"), true);
  assert.equal(containsUnredactedSecret("PASSPHRASE=[REDACTED] env_multiword_staple_12"), true);

  const dir = tempDir();
  try {
    const now = new Date("2026-11-07T12:00:00.000Z");
    const stateDir = join(dir, "state");
    const importsDir = join(dir, "imports");
    const collectedFile = join(dir, "collected.json");
    const taggedFile = join(dir, "tagged.json");
    const claudeDir = join(dir, "claude");
    mkdirSync(join(claudeDir, "proj"), { recursive: true });

    const exportFile = join(dir, "firebed-export-dsn-yaml.json");
    writeFileSync(
      exportFile,
      JSON.stringify({
        schema: FIREBED_EXPORT_SCHEMA,
        threads: [
          {
            session_id: "fb_dsn_yaml_1",
            status: "idle",
            repos: ["example-org/api-oracle"],
            ridge_branch: "ridge/flint-decisions-38-20261107",
            head_event_sha256: "deadbeef1234567890abcdef",
            updated_at: "2026-11-07T10:15:00.000Z",
            turns: [
              {
                turn_id: "t1",
                status: "completed",
                objective: [
                  `MONGO_URI=${connUri("mongodb+srv", "admin:p@mongo_at_sec_3", "cluster0.example.test/app")}`,
                  `${connUri("postgres", "user", "db.example.test/db")}?${["pass", "word=qp3"].join("")}&sslmode=require`,
                  'password = """toml_triple_sec_7"""',
                ].join("\n"),
                summary: JSON.stringify({ raw_yaml: "password: |\n  yaml_json_sec_5\npassphrase: correct horse_battery_staple_9\ndb_password: none shall_pass_10" }),
                ended_at: "2026-11-07T10:15:00.000Z",
              },
            ],
            verifier_attempts: [
              {
                attempt_id: "a1",
                turn_id: "t1",
                passed: false,
                command: `JDBC_URL=${connUri("jdbc:mysql", "root:mysql_sec_4", "db.example.test:3306/app")}`,
                output_excerpt: `conn failed for DATABASE_URL=${connUri("postgresql", "user:pg_sec_1", "db.example.test:5432/db")} and REDIS_URL=${connUri("redis", ":redis_sec_2", "cache.example.test:6379/0")}`,
              },
            ],
            dpo_pairs: [
              {
                pair_id: "p1",
                turn_id: "t1",
                steer_message: "password: |\n  yaml_block_sec_1\nclient_secret: >-\n  yaml_folded_sec_2a\n  yaml_folded_sec_2b",
                loser_partial_summary: `{"dsn":"${escConnUri("postgresql", "app:esc_pg_sec_5", "db.example.test", "prod")}"}`,
                winner_outcome_summary: '"token": |\n  yaml_quoted_key_sec_4\n"passphrase": multi word quoted_key_multiword_11',
              },
            ],
          },
        ],
      }),
    );
    const imp = importFirebedExport(exportFile, { importsDir, now });
    assert.doesNotMatch(readFileSync(imp.dest, "utf8"), markerRe);

    writeTranscript(
      join(claudeDir, "proj", "sess-dsn-yaml.jsonl"),
      `${JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            "items:\n  - api_key: |2+\n      yaml_seq_sec_3\n    name: primary",
            "credentials:\n  passphrase:\n    yaml_plain_multiline_sec_6",
            "PASSPHRASE=correct horse env_multiword_staple_12",
            odbcDsn,
            `${curlBasic}?${["api", "_key=qk3"].join("")}`,
          ].join("\n"),
        },
      })}\n`,
    );
    recordThreadStop({
      source: "claude",
      sessionId: "sess-dsn-yaml",
      turnId: "1",
      cwd: ROOT,
      stateDir,
      now: new Date("2026-11-07T10:30:00.000Z"),
    });

    const collected = collectThreads({
      cfg: loadConfig(),
      now,
      firebedPaths: [],
      importsDir,
      stopsFile: join(stateDir, "threads", "stops.jsonl"),
      taggedFile,
      collectedFile,
      claudeDir,
      codexDir: join(dir, "empty-codex"),
    });
    assert.equal(collected.threads.length, 2);
    assert.doesNotMatch(readFileSync(collectedFile, "utf8"), markerRe);

    const outboundStates = [];
    let calls = 0;
    const tagRes = await tagThreads({
      cfg: loadConfig(),
      now: new Date("2026-11-07T12:05:00.000Z"),
      deps: {
        collected,
        taggedFile,
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: () => {},
        closeProvider: () => {},
        openaiOp: async (_op, payload) => {
          calls += 1;
          outboundStates.push({ provider: "openai", state: payload.state });
          if (calls === 1) {
            return { ok: false, error: "insufficient_quota: monthly grant exhausted", status: 429 };
          }
          return {
            ok: true,
            model: "gpt-6-luna",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
            usage: { input: 95, cachedInput: 0, output: 12 },
          };
        },
        jevCall: async ({ state }) => {
          outboundStates.push({ provider: "jev", state });
          return {
            ok: true,
            model: "jev-1.13.0",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
          };
        },
      },
    });
    assert.equal(tagRes.errors.length, 0, JSON.stringify(tagRes.errors));
    assert.equal(tagRes.tagged.length, 2);
    assert.equal(outboundStates.length, 3);
    for (const ob of outboundStates) {
      assert.doesNotMatch(ob.state, markerRe, `${ob.provider} outbound state leaked secret: ${ob.state}`);
      assert.equal(containsUnredactedSecret(ob.state), false);
    }
    assert.doesNotMatch(readFileSync(taggedFile, "utf8"), markerRe);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redactThreadText & outbound payloads scrub block YAML commas, key-line YAML continuations, and multiline quoted secrets", async () => {
  const markerRe =
    /private_comma_suffix_13|spaced_comma_suffix_14|hash_15|flow_sec_16|battery_cont_staple_17|seq_cont_staple_18|none_cont_staple_19|dq_multiline_20|sq_multiline|qkey_multiline_22|nextline_dq_23|env_dq_24|quote_sec_25|flow_cont_26|comma_sec_27|comment_cont_staple_28|sync_json_sec_29|unclosed_json_sec_30/;

  const dirtySamples = [
    "password: prefix,private_comma_suffix_13",
    "password: prefix, spaced_comma_suffix_14\nuser: demo",
    "api-key: p@ss;semi}brace]bkt#hash_15 # trailing comment",
    "{password: flow_sec_16, user: bob}",
    "password: correct horse\n  battery_cont_staple_17\nuser: demo",
    'items:\n  - password: correct horse\n      seq_cont_staple_18\n    "user name": demo',
    "password: none\n  none_cont_staple_19\nuser: demo",
    'password: "correct horse\n  dq_multiline_20"\nuser: demo',
    "password: 'correct horse\n  sq_multiline''s_21'\nuser: demo",
    '"password": "correct horse\n  qkey_multiline_22"\n"user": "demo"',
    'password:\n  "nextline_dq_23a\n  nextline_dq_23b"\nuser: demo',
    'PASSWORD="env_dq_line1\nenv_dq_24"\nUSER=demo',
    'password: mid"quote_sec_25\nuser: demo',
    "{password: correct horse\n  flow_cont_26, user: bob}",
    "Investigate password: mid,comma_sec_27 in logs",
    "password: correct horse # part 1\n  comment_cont_staple_28\nuser: demo",
    `note: "line1\n  line2" ${JSON.stringify({ raw_yaml: "password: |\n  sync_json_sec_29" })}`,
    `echo "unclosed\n${JSON.stringify({ raw_yaml: "password: |\n  unclosed_json_sec_30" })}`,
  ];

  for (const sample of dirtySamples) {
    assert.equal(containsUnredactedSecret(sample), true, `expected dirty detection for: ${sample}`);
    const scrubbed = redactThreadText(sample, { maxChars: 4000 });
    assert.doesNotMatch(scrubbed, markerRe, `leaked marker in: ${scrubbed}`);
    assert.equal(containsUnredactedSecret(scrubbed), false, `residual secret pattern after scrub: ${scrubbed}`);
  }

  // Flow YAML delimiter and sibling YAML keys stay intact after scrubbing
  assert.equal(redactThreadText("{password: flow_sec_16, user: bob}"), "{password:[REDACTED], user: bob}");
  assert.equal(
    redactThreadText('items:\n  - password: correct horse\n      seq_cont_staple_18\n    "user name": demo'),
    'items:\n  - password:[REDACTED]\n    "user name": demo',
  );
  assert.equal(
    redactThreadText("password: correct horse\n  battery_cont_staple_17\nuser: demo"),
    "password:[REDACTED]\nuser: demo",
  );

  // Partial comma and partial continuation redactions still trip containsUnredactedSecret
  assert.equal(containsUnredactedSecret("password:[REDACTED],private_comma_suffix_13"), true);
  assert.equal(containsUnredactedSecret("password: [REDACTED], spaced_comma_suffix_14"), true);
  assert.equal(containsUnredactedSecret("password: [REDACTED]\n  battery_cont_staple_17\nuser: demo"), true);
  assert.equal(containsUnredactedSecret("{password:[REDACTED]\n  flow_cont_26, user: bob}"), true);
  assert.equal(containsUnredactedSecret('password: [REDACTED]"quote_sec_25'), true);

  // Already-redacted JS/Flow objects and benign non-secret hyphenated keys do not false-positive
  assert.equal(containsUnredactedSecret('const cfg = {\n  password: [REDACTED],\n  user: "bob"\n};'), false);
  assert.equal(containsUnredactedSecret('non-secret: "benign\n  multiline"'), false);

  const dir = tempDir();
  try {
    const now = new Date("2026-11-07T12:00:00.000Z");
    const stateDir = join(dir, "state");
    const importsDir = join(dir, "imports");
    const collectedFile = join(dir, "collected.json");
    const taggedFile = join(dir, "tagged.json");
    const claudeDir = join(dir, "claude");
    const codexDir = join(dir, "codex", "2026", "11", "07");
    mkdirSync(join(claudeDir, "proj"), { recursive: true });
    mkdirSync(codexDir, { recursive: true });

    const exportFile = join(dir, "firebed-export-yaml-cont.json");
    writeFileSync(
      exportFile,
      JSON.stringify({
        schema: FIREBED_EXPORT_SCHEMA,
        threads: [
          {
            session_id: "fb_yaml_cont_1",
            status: "idle",
            repos: ["example-org/api-oracle"],
            ridge_branch: "ridge/flint-decisions-38-20261107",
            head_event_sha256: "feedface1234567890abcdef",
            updated_at: "2026-11-07T10:15:00.000Z",
            turns: [
              {
                turn_id: "t1",
                status: "completed",
                objective: "password: prefix,private_comma_suffix_13\npassword: correct horse\n  battery_cont_staple_17\nuser: demo",
                summary: 'password: "correct horse\n  dq_multiline_20"\n"password": "correct horse\n  qkey_multiline_22"',
                ended_at: "2026-11-07T10:15:00.000Z",
              },
            ],
            dpo_pairs: [
              {
                pair_id: "p1",
                turn_id: "t1",
                steer_message: "password: 'correct horse\n  sq_multiline''s_21'\nPASSWORD=\"env_dq_line1\nenv_dq_24\"",
                winner_outcome_summary: 'items:\n  - password: correct horse\n      seq_cont_staple_18\n    "user name": demo',
              },
            ],
          },
        ],
      }),
    );
    const imp = importFirebedExport(exportFile, { importsDir, now });
    assert.doesNotMatch(readFileSync(imp.dest, "utf8"), markerRe);

    // Multi-block Claude user turn preserving newline boundaries across blocks
    writeTranscript(
      join(claudeDir, "proj", "sess-yaml-cont.jsonl"),
      `${JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "text", text: "Fix config block:" },
            { type: "text", text: "password: correct horse\n  battery_cont_staple_17\napi-key: p@ss;semi}brace]bkt#hash_15" },
          ],
        },
      })}\n`,
    );
    recordThreadStop({
      source: "claude",
      sessionId: "sess-yaml-cont",
      turnId: "1",
      cwd: ROOT,
      stateDir,
      now: new Date("2026-11-07T10:30:00.000Z"),
    });

    // Multi-block Codex user turn preserving newline boundaries across blocks
    writeTranscript(
      join(codexDir, "rollout-sess-codex-cont.jsonl"),
      `${JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "Inspect YAML:" },
            { type: "input_text", text: 'password:\n  "nextline_dq_23a\n  nextline_dq_23b"\npassword: prefix, spaced_comma_suffix_14' },
          ],
        },
      })}\n`,
    );
    recordThreadStop({
      source: "codex",
      sessionId: "sess-codex-cont",
      turnId: "1",
      cwd: ROOT,
      stateDir,
      now: new Date("2026-11-07T10:31:00.000Z"),
    });

    const collected = collectThreads({
      cfg: loadConfig(),
      now,
      firebedPaths: [],
      importsDir,
      stopsFile: join(stateDir, "threads", "stops.jsonl"),
      taggedFile,
      collectedFile,
      claudeDir,
      codexDir: join(dir, "codex"),
    });
    assert.equal(collected.threads.length, 3);
    assert.doesNotMatch(readFileSync(collectedFile, "utf8"), markerRe);

    const outboundStates = [];
    let calls = 0;
    const tagRes = await tagThreads({
      cfg: loadConfig(),
      now: new Date("2026-11-07T12:05:00.000Z"),
      deps: {
        collected,
        taggedFile,
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: () => {},
        closeProvider: () => {},
        openaiOp: async (_op, payload) => {
          calls += 1;
          outboundStates.push({ provider: "openai", state: payload.state });
          if (calls === 1) {
            return { ok: false, error: "insufficient_quota: monthly grant exhausted", status: 429 };
          }
          return {
            ok: true,
            model: "gpt-6-luna",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
            usage: { input: 95, cachedInput: 0, output: 12 },
          };
        },
        jevCall: async ({ state }) => {
          outboundStates.push({ provider: "jev", state });
          return {
            ok: true,
            model: "jev-1.13.0",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
          };
        },
      },
    });
    assert.equal(tagRes.errors.length, 0, JSON.stringify(tagRes.errors));
    assert.equal(tagRes.tagged.length, 3);
    assert.equal(outboundStates.length, 4);
    for (const ob of outboundStates) {
      assert.doesNotMatch(ob.state, markerRe, `${ob.provider} outbound state leaked secret: ${ob.state}`);
      assert.equal(containsUnredactedSecret(ob.state), false);
    }
    assert.doesNotMatch(readFileSync(taggedFile, "utf8"), markerRe);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redactThreadText & outbound payloads scrub inline hyphenated API-key headers, commented/spread 2D header arrays, env/quoted curl -u spaces, JS template-literal backticks, truncated PEM blocks, and CLI secret flags", async () => {
  const curlQuotedSpace = ["curl -u 'alice", ":", "two word_sec_66' https://api.example.test"].join("");
  const curlLongUserEq = ['curl --user="alice smith', ":", 'two word:col_sec_67" https://api.example.test'].join("");
  const curlQuotedFlagEq = ['curl "--proxy-user=proxy', ":", 'two word_proxy_68" https://api.example.test'].join("");
  const argvShortU = ['["-u", "alice', ":", 'argv two word_sec_69"]'].join("");
  const curlPosixSq = ["curl -u 'alice", ":", "bob''s_sec_70' -u ':empty_usr_sec_71' https://api.example.test"].join("");
  const curlEscSpaceAndPat = ["curl -u alice", ":", String.raw`esc\ space_sec_72`, ' -u "pat_tok_sec_73:" https://api.example.test'].join("");
  const envCurlQuotedSpace = ["env curl -u 'alice", ":", "two word_env_sec_75' https://api.example.test"].join("");
  const envArgvCurlShortU = ['["env", "curl", "-u", "alice', ":", 'argv_env_sec_76"]'].join("");
  const gitThenCurlShortU = ["git rev-parse HEAD && curl -u 'alice", ":", "after_git_sec_77' https://api.example.test"].join("");
  const truncatedOpensshPem = ["-----BEGIN ", "OPENSSH PRIVATE KEY-----\n", "b3BlbnNzaC1rZXktdjE_trunc_pem_sec_79\nclipped_before_footer"].join("");
  const truncatedRsaPemJson = JSON.stringify({
    excerpt: ["-----BEGIN ", "RSA PRIVATE KEY-----\n", "MIIEpAIBAAKCAQEA_trunc_rsa_sec_80"].join(""),
    status: "failed",
  });
  const truncatedSsh2Pem = ["---- BEGIN ", "SSH2 ENCRYPTED PRIVATE KEY ----\n", "AAAAB3NzaC1yc2E_trunc_ssh2_sec_88"].join("");
  const stripeSkLive = ["sk", "live", "stripe_sk_sec_96_1234567890"].join("_");
  const stripeSkTest = ["sk", "test", "stripe_sk_sec_97_1234567890"].join("_");
  const stripeRkLive = ["rk", "live", "stripe_rk_sec_98_1234567890"].join("_");
  const stripeWhsec = ["whsec", "stripe_wh_sec_99_1234567890"].join("_");
  const curlAttachedLowerU = ["curl -ualice", ":", "orchidExample100 https://api.example.test"].join("");
  const curlAttachedUpperU = ["curl -Uproxyuser", ":", "orchidProxy101 https://api.example.test"].join("");
  const curlAttachedEmptyUser = ["curl -u", ":", "orchidEmpty102 -ualice", ":", "'two word_att_103' https://api.example.test"].join("");
  const curlAttachedArgvAndBundled = [
    'execFileSync("curl", ["-ualice', ":", 'argvAtt104", "-Uproxy', ":", 'argvProxy105", "-upat_att_106:"]) && curl -fsSLualice', ":", "bundledAtt107 -upat_cli_108: https://api.example.test",
  ].join("");
  const markerRe =
    /opaque-vendor-value-31|vendor_key_32|raw_opaque_auth_33|sub_key_34|unquoted_hdr_35|httpie_hdr_36|cf_sec_37|arr_priv_tok_38|standalone_hdr_39|method_hdr_40|sig_hdr_41|curl_verbose_hdr_42|cli_flag_sec_43|cli_quoted_sec_44|malformed_esc_hdr_45|middle_sec_46|cli_eq_sec_47|cli_arr_sec_48|tuple_hdr_sec_49|esc_standalone_hdr_50|alpha_value_51|beta_value_52|gamma_value_53|delta_value_54|eps_value_55|esc_alpha_56|esc_beta_57|private_suffix_58|battery_semi_59|amp_suffix_60|inline_semi_61|lit_semi_62|cmt_alpha_63|cmt_beta_64|spread_gamma_65|word_sec_66|col_sec_67|word_proxy_68|word_sec_69|s_sec_70|empty_usr_sec_71|space_sec_72|pat_tok_sec_73|posix_hdr_sec_74|env_sec_75|env_sec_76|after_git_sec_77|opaque_bt_sec_78|trunc_pem_sec_79|trunc_rsa_sec_80|multi_bt_sec_81|obj_bt_sec_82|quoted_bt_sec_83|hdr_bt_sec_84|cookie_bt_sec_85|nested_bt_sec_86|trunc_bt_sec_87|trunc_ssh2_sec_88|nodemailer_pass_sec_89|smtp_env_pass_sec_90|json_pass_sec_91|esc_pass_sec_92|yaml_pass_sec_93|cli_pass_sec_94|camel_pass_sec_95|stripe_sk_sec_96|stripe_sk_sec_97|stripe_rk_sec_98|stripe_wh_sec_99|9182|7364|8475|6253|5142|4931|orchidExample100|orchidProxy101|orchidEmpty102|word_att_103|argvAtt104|argvProxy105|pat_att_106|bundledAtt107|pat_cli_108|opaque-access-value-123456|dpop_custom_sec_109|digest_ws_out_110|pos_tok_111|hybrid_ws_out_112/;

  const dirtySamples = [
    'curl -H "X-API-Key: opaque-vendor-value-31" https://api.example.test',
    "curl -H 'X-Goog-Api-Key: multi word vendor_key_32; v=1' https://api.example.test",
    "curl -H 'X-API-Key: bob''s posix_hdr_sec_74' https://api.example.test",
    'curl --header="Authorization: raw_opaque_auth_33" https://api.example.test',
    'curl "--header=Ocp-Apim-Subscription-Key: sub_key_34" https://api.example.test',
    "curl -H X-Shopify-Access-Token:unquoted_hdr_35 https://api.example.test",
    "http GET https://api.example.test X-API-Key:httpie_hdr_36 Cf-Access-Client-Secret:cf_sec_37",
    '["-H", "Private-Token: arr_priv_tok_38"]',
    'const hdr = "X-Amz-Security-Token: standalone_hdr_39";',
    'headers.set("X-API-Key", "method_hdr_40")',
    "headers.set('X-API-Key', `hdr_bt_sec_84`)",
    'res.setHeader("Stripe-Signature", "t=123,v1=sig_hdr_41")',
    "> X-API-Key: curl_verbose_hdr_42\n> User-Agent: curl/8.0",
    'my-cli --api-key cli_flag_sec_43 --client-secret "cli_quoted_sec_44" --webhook-secret=cli_eq_sec_47',
    'execFileSync("cli", ["--api-key", "cli_arr_sec_48"])',
    'new Headers([["Content-Type", "application/json"], ["X-API-Key", "tuple_hdr_sec_49"]])',
    'new Headers([["X-API-Key","alpha_value_51"],["X-Auth-Token","beta_value_52"],["Private-Token","gamma_value_53"],["X-Goog-Api-Key","delta_value_54"]])',
    'new Headers([["X-API-Key","cmt_alpha_63"], /* staging */ ["X-Auth-Token","cmt_beta_64"]])',
    'new Headers([\n  // base\n  ["Content-Type", "application/json"],\n  /* primary */ ["X-API-Key" /* k */, "cmt_alpha_63"],\n  ...extraHeaders,\n  ["X-Shopify-Access-Token", "spread_gamma_65"], // fallback\n])',
    'const init = [["X-API-Key", "alpha_value_51"], ["X-Shopify-Access-Token", "eps_value_55"]];',
    'headers = [("X-API-Key", "alpha_value_51"), # py comment\n ("X-Auth-Token", "beta_value_52")]',
    String.raw`{"code":"new Headers([[\"X-API-Key\",\"esc_alpha_56\"], /* staging */ [\"X-Auth-Token\",\"esc_beta_57\"]`,
    curlQuotedSpace,
    curlLongUserEq,
    curlQuotedFlagEq,
    argvShortU,
    curlPosixSq,
    curlEscSpaceAndPat,
    envCurlQuotedSpace,
    envArgvCurlShortU,
    gitThenCurlShortU,
    "const apiKey = `opaque_bt_sec_78`;",
    "const privateKey = `line1\n  multi_bt_sec_81`;",
    "const cfg = { apiKey: `obj_bt_sec_82`, `client_secret`: `quoted_bt_sec_83` };",
    "const cookie = `sid=cookie_bt_sec_85`;",
    String.raw`const outer = ` + "`const apiKey = \\`nested_bt_sec_86\\`;`;",
    "const authToken = `trunc_bt_sec_87",
    truncatedOpensshPem,
    truncatedRsaPemJson,
    truncatedSsh2Pem,
    '{auth: {user: "alice", pass: "nodemailer_pass_sec_89"}}',
    "SMTP login uses pass: 9182",
    "Use the pass: 7364 to authenticate",
    '{"auth":{"user":"alice","pass": 8475}}',
    'payload had "pass": 6253 inline',
    "auth:\n  user: alice\n  pass: 5142",
    '{user: "alice", pass: 4931}',
    "SMTP_PASS=smtp_env_pass_sec_90\nPASS=smtp_env_pass_sec_90",
    '{"auth":{"user":"alice","pass":"json_pass_sec_91"}}',
    String.raw`{\"user\":\"alice\",\"pass\":\"esc_pass_sec_92\",\"smtp_pass\":\"esc_pass_sec_92\"}`,
    "auth:\n  user: alice\n  pass: yaml_pass_sec_93\n  redisPass: camel_pass_sec_95",
    "mailer --pass cli_pass_sec_94 --smtp-pass=cli_pass_sec_94",
    `StripeClient("${stripeSkLive}")`,
    `new Stripe("${stripeSkTest}") && Stripe("${stripeRkLive}")`,
    `stripe.webhooks.constructEvent(body, sig, "${stripeWhsec}")`,
    curlAttachedLowerU,
    curlAttachedUpperU,
    curlAttachedEmptyUser,
    curlAttachedArgvAndBundled,
    "Authorization: DPoP opaque-access-value-123456",
    'Authorization: Digest username = "alice", response = "digest_ws_out_110"',
    'Authorization: Newauth pos_tok_111==, realm = "apps", signature = "hybrid_ws_out_112"',
    "Sent raw header Authorization: CustomScheme dpop_custom_sec_109 to upstream",
    "PASSWORD=alpha;private_suffix_58",
    "PASSPHRASE=correct horse; battery_semi_59",
    "API_KEY=alpha&amp_suffix_60",
    "Run command with PASSWORD=alpha;inline_semi_61 against staging",
    "PASSWORD=true;lit_semi_62",
    String.raw`{"cmd":"curl -H \"X-API-Key: malformed_esc_hdr_45\"`,
    String.raw`{"hdrs":"[\"X-API-Key: esc_standalone_hdr_50\"`,
    '"prefix" X-API-Key: middle_sec_46 "suffix"',
  ];

  for (const sample of dirtySamples) {
    assert.equal(containsUnredactedSecret(sample), true, `expected dirty detection for: ${sample}`);
    const scrubbed = redactThreadText(sample, { maxChars: 4000 });
    assert.doesNotMatch(scrubbed, markerRe, `leaked marker in: ${scrubbed}`);
    assert.equal(containsUnredactedSecret(scrubbed), false, `residual secret pattern after scrub: ${scrubbed}`);
  }

  assert.equal(
    redactThreadText('curl -H "X-API-Key: opaque-vendor-value-31" https://api.example.test'),
    'curl -H "X-API-Key: [REDACTED]" https://api.example.test',
  );
  assert.equal(
    redactThreadText(
      'new Headers([["X-API-Key","cmt_alpha_63"], /* staging */ ["Content-Type","application/json"], ["X-Auth-Token","cmt_beta_64"]])',
    ),
    'new Headers([["X-API-Key","[REDACTED]"], /* staging */ ["Content-Type","application/json"], ["X-Auth-Token","[REDACTED]"]])',
  );
  assert.equal(
    redactThreadText(curlQuotedSpace),
    "curl -u 'alice:[REDACTED]' https://api.example.test",
  );
  assert.equal(
    redactThreadText(envCurlQuotedSpace),
    "env curl -u 'alice:[REDACTED]' https://api.example.test",
  );
  assert.equal(
    redactThreadText("const apiKey = `opaque_bt_sec_78`;"),
    "const apiKey = `[REDACTED]`;",
  );
  assert.equal(
    redactThreadText(`Key dump:\n${truncatedOpensshPem}`),
    "Key dump:\n[REDACTED_PEM]",
  );
  assert.equal(
    redactThreadText(truncatedRsaPemJson),
    '{"excerpt":"[REDACTED_PEM]","status":"failed"}',
  );
  assert.equal(redactThreadText("PASSWORD=alpha;private_suffix_58"), "PASSWORD=[REDACTED]");
  assert.equal(
    redactThreadText("Run command with PASSWORD=alpha;inline_semi_61 against staging"),
    "Run command with PASSWORD=[REDACTED] against staging",
  );
  assert.equal(
    redactThreadText('"prefix" X-API-Key: middle_sec_46 "suffix"'),
    '"prefix" X-API-Key:[REDACTED] "suffix"',
  );

  // Partial header, commented-tuple, curl -u, backtick, & dotenv redactions still trip containsUnredactedSecret
  assert.equal(containsUnredactedSecret('curl -H "X-API-Key: [REDACTED] opaque-vendor-value-31"'), true);
  assert.equal(containsUnredactedSecret('headers.set("X-API-Key", "[REDACTED]method_hdr_40")'), true);
  assert.equal(containsUnredactedSecret("const apiKey = `[REDACTED]opaque_bt_sec_78`;"), true);
  assert.equal(
    containsUnredactedSecret('new Headers([["X-API-Key","[REDACTED]"], /* staging */ ["X-Auth-Token","cmt_beta_64"]])'),
    true,
  );
  assert.equal(
    containsUnredactedSecret(["env curl -u 'alice", ":", "[REDACTED] two word_env_sec_75' https://api.example.test"].join("")),
    true,
  );
  assert.equal(containsUnredactedSecret("PASSWORD=[REDACTED];private_suffix_58"), true);
  assert.equal(containsUnredactedSecret("Run with PASSWORD=[REDACTED];inline_semi_61 here"), true);
  assert.equal(containsUnredactedSecret("API_KEY=[REDACTED]&amp_suffix_60"), true);

  // Benign header allowlists, markdown inline-code labels, non-secret *pass identifiers, and non-auth -u flags do not false-positive
  for (const benign of [
    'allowHeaders: ["X-API-Key", "X-Auth-Token", "Content-Type"]',
    '[{"allowHeaders": ["X-API-Key", "Content-Type"]}]',
    'slice [0..10): allowHeaders: ["X-API-Key", "Content-Type"]',
    "Use `password:` and `username:` in YAML",
    "const label = `password:`;",
    '{"clean_pass": "Completed cleanly on the first pass", "maxPerPass": 25, "autoMaxPerPass": 5}',
    "the scheduled pass: approved guards with no open fix PR",
    "daily cap in the pass: with $21 spent today nothing runs",
    "Multi-job pass: lock precedes initial selection",
    "review pass: 1/2",
    "const pass = await runAutoPass({ cfg });",
    "oracle --token --verbose",
    'date -u "+%Y-%m-%dT%H:%M:%SZ"',
    'sed -u "s:foo:bar:"',
    'env -u "FOO:BAR" printenv',
    'wget -U "Mozilla/5.0 (X11: Linux)"',
    "Authorization: Bearer [REDACTED]",
  ]) {
    assert.equal(containsUnredactedSecret(benign), false, `false positive on: ${benign}`);
    assert.equal(redactThreadText(benign, { maxChars: 4000 }), benign);
  }
  assert.equal(containsUnredactedSecret("[" + '["Content-Type","application/json"], /* comment */ '.repeat(800)), false);

  const dir = tempDir();
  try {
    const now = new Date("2026-11-07T12:00:00.000Z");
    const stateDir = join(dir, "state");
    const importsDir = join(dir, "imports");
    const collectedFile = join(dir, "collected.json");
    const taggedFile = join(dir, "tagged.json");
    const claudeDir = join(dir, "claude");
    mkdirSync(join(claudeDir, "proj"), { recursive: true });

    const exportFile = join(dir, "firebed-export-inline-hdr.json");
    writeFileSync(
      exportFile,
      JSON.stringify({
        schema: FIREBED_EXPORT_SCHEMA,
        threads: [
          {
            session_id: "fb_inline_hdr_1",
            status: "idle",
            repos: ["example-org/api-oracle"],
            ridge_branch: "ridge/flint-decisions-38-20261107",
            head_event_sha256: "cafebabe1234567890abcdef",
            updated_at: "2026-11-07T10:15:00.000Z",
            turns: [
              {
                turn_id: "t1",
                status: "completed",
                objective: [
                  'curl -H "X-API-Key: opaque-vendor-value-31" https://api.example.test',
                  'new Headers([["X-API-Key","cmt_alpha_63"], /* staging */ ["X-Auth-Token","cmt_beta_64"], ...extra, ["Private-Token","gamma_value_53"]])',
                  envCurlQuotedSpace,
                  "const apiKey = `opaque_bt_sec_78`;",
                  '{auth: {user: "alice", pass: "nodemailer_pass_sec_89"}}',
                  "SMTP login uses pass: 9182",
                  "Authorization: DPoP opaque-access-value-123456",
                  'Authorization: Digest username = "alice", response = "digest_ws_out_110"',
                  curlAttachedLowerU,
                  curlAttachedUpperU,
                  `StripeClient("${stripeSkLive}") && Stripe("${stripeRkLive}")`,
                  "SMTP_PASS=smtp_env_pass_sec_90",
                ].join("\n"),
                summary:
                  `curl --header="Authorization: raw_opaque_auth_33"\nheaders.set("X-API-Key", \`hdr_bt_sec_84\`)\nPASSWORD=alpha;private_suffix_58\n${truncatedOpensshPem}`,
                ended_at: "2026-11-07T10:15:00.000Z",
              },
            ],
            verifier_attempts: [
              {
                attempt_id: "a1",
                turn_id: "t1",
                passed: false,
                command: `${curlLongUserEq} && my-cli --api-key cli_flag_sec_43 --client-secret "cli_quoted_sec_44" --webhook-secret=cli_eq_sec_47`,
                output_excerpt:
                  `> X-API-Key: curl_verbose_hdr_42\nhttp GET https://api.example.test X-API-Key:httpie_hdr_36 Cf-Access-Client-Secret:cf_sec_37\nRun command with PASSWORD=alpha;inline_semi_61 and API_KEY=alpha&amp_suffix_60\n${truncatedRsaPemJson}`,
              },
            ],
          },
        ],
      }),
    );
    const imp = importFirebedExport(exportFile, { importsDir, now });
    assert.doesNotMatch(readFileSync(imp.dest, "utf8"), markerRe);

    writeTranscript(
      join(claudeDir, "proj", "sess-inline-hdr.jsonl"),
      `${JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            "curl -H 'X-Goog-Api-Key: multi word vendor_key_32; v=1' https://api.example.test",
            'curl "--header=Ocp-Apim-Subscription-Key: sub_key_34" -H X-Shopify-Access-Token:unquoted_hdr_35',
            '["-H", "Private-Token: arr_priv_tok_38"]',
            'new Headers([["X-API-Key","cmt_alpha_63"], /* staging */ ["X-Auth-Token","cmt_beta_64"],["X-Goog-Api-Key","delta_value_54"]])',
            envCurlQuotedSpace,
            envArgvCurlShortU,
            "const cfg = { apiKey: `obj_bt_sec_82`, `client_secret`: `quoted_bt_sec_83` };",
            "SMTP login uses pass: 9182 and Use the pass: 7364",
            "User message with raw header Authorization: DPoP opaque-access-value-123456 and Authorization: CustomScheme dpop_custom_sec_109",
            'Authorization: Digest username = "alice", response = "digest_ws_out_110" and Authorization: Newauth pos_tok_111==, signature = "hybrid_ws_out_112"',
            `${curlAttachedLowerU} && ${curlAttachedUpperU} && ${curlAttachedArgvAndBundled}`,
            `new Stripe("${stripeSkTest}") && constructEvent(body, sig, "${stripeWhsec}")`,
            truncatedOpensshPem,
            "PASSWORD=alpha;private_suffix_58\nPASSWORD=true;lit_semi_62",
          ].join("\n"),
        },
      })}\n`,
    );
    recordThreadStop({
      source: "claude",
      sessionId: "sess-inline-hdr",
      turnId: "1",
      cwd: ROOT,
      stateDir,
      now: new Date("2026-11-07T10:30:00.000Z"),
    });

    const collected = collectThreads({
      cfg: loadConfig(),
      now,
      firebedPaths: [],
      importsDir,
      stopsFile: join(stateDir, "threads", "stops.jsonl"),
      taggedFile,
      collectedFile,
      claudeDir,
      codexDir: join(dir, "empty-codex"),
    });
    assert.equal(collected.threads.length, 2);
    assert.doesNotMatch(readFileSync(collectedFile, "utf8"), markerRe);

    const outboundStates = [];
    let calls = 0;
    const tagRes = await tagThreads({
      cfg: loadConfig(),
      now: new Date("2026-11-07T12:05:00.000Z"),
      deps: {
        collected,
        taggedFile,
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: () => {},
        closeProvider: () => {},
        openaiOp: async (_op, payload) => {
          calls += 1;
          outboundStates.push({ provider: "openai", state: payload.state });
          if (calls === 1) {
            return { ok: false, error: "insufficient_quota: monthly grant exhausted", status: 429 };
          }
          return {
            ok: true,
            model: "gpt-6-luna",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
            usage: { input: 95, cachedInput: 0, output: 12 },
          };
        },
        jevCall: async ({ state }) => {
          outboundStates.push({ provider: "jev", state });
          return {
            ok: true,
            model: "jev-1.13.0",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
          };
        },
      },
    });
    assert.equal(tagRes.errors.length, 0, JSON.stringify(tagRes.errors));
    assert.equal(tagRes.tagged.length, 2);
    assert.equal(outboundStates.length, 3);
    for (const ob of outboundStates) {
      assert.doesNotMatch(ob.state, markerRe, `${ob.provider} outbound state leaked secret: ${ob.state}`);
      assert.equal(containsUnredactedSecret(ob.state), false);
    }
    assert.doesNotMatch(readFileSync(taggedFile, "utf8"), markerRe);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capability and incoming-webhook URL paths (Slack, Discord, Teams/Office365, Telegram) and webhook_url configs are scrubbed across collection, disk state, and outbound OpenAI/Jev tagging without mangling docs", async () => {
  const slackHost = ["hooks", "slack", "com"].join(".");
  const slackGovHost = ["hooks", "slack-gov", "com"].join(".");
  const discordHost = ["discord", "com"].join(".");
  const discordAppHost = ["ptb", "discordapp", "com"].join(".");
  const teamsHost = ["contoso", "webhook", "office", "com"].join(".");
  const outlookHost = ["outlook", "office", "com"].join(".");
  const tgHost = ["api", "telegram", "org"].join(".");

  const slackServicesUrl = [`https://${slackHost}`, "services", "T00000000", "B00000000", "slack_svc_sec_201"].join("/");
  const slackGovPortUrl = [`https://${slackGovHost}:443`, "services", "T11111111", "B11111111", "slack_gov_sec_202"].join("/");
  const slackWorkflowUrl = [`https://${slackHost}`, "workflows", "T22222222", "A22222222", "202", "slack_wf_sec_203"].join("/");
  const slackTriggerUrl = [`https://${slackHost}`, "triggers", "T33333333", "303", "slack_trig_sec_204"].join("/");
  const slackBareUrl = [slackHost, "services", "T44444444", "B44444444", "slack_bare_sec_205"].join("/");
  const slackEscUrl = [`https:\\/\\/${slackHost}`, "services", "T55555555", "B55555555", "slack_esc_sec_206"].join("\\/");
  const discordUrl = [`https://${discordHost}`, "api", "webhooks", "123456789012345678", "discord_hook_sec_207"].join("/");
  const discordV10Url = [`https://${discordAppHost}`, "api", "v10", "webhooks", "987654321098765432", "discord_v10_sec_208", "slack"].join("/");
  const teamsUrl = [`https://${teamsHost}`, "webhookb2", "00000000@11111111", "IncomingWebhook", "teams_hook_sec_209", "22222222"].join("/");
  const outlookUrl = [`https://${outlookHost}`, "webhook", "33333333@44444444", "IncomingWebhook", "outlook_hook_sec_210", "55555555"].join("/");
  const tgBotUrl = [`https://${tgHost}`, `bot${["123456789", "tg_bot_sec_211_abcdefgh"].join(":")}`, "sendMessage"].join("/");
  const tgFileUrl = [`https://${tgHost}`, "file", `bot${["987654321", "tg_file_sec_212_zyxwvuts"].join(":")}`, "photos", "file_1.jpg"].join("/");
  const slackXoxeP = ["xoxe.xoxp", "1", "slack_xoxep_sec_213"].join("-");
  const slackXapp = ["xapp", "1", "A0000", "slack_xapp_sec_214"].join("-");
  const customHookUrl = ["https://chat.internal.example.test", "hooks", "custom_hook_sec_215"].join("/");

  const secretMarkers = [
    "slack_svc_sec_201",
    "slack_gov_sec_202",
    "slack_wf_sec_203",
    "slack_trig_sec_204",
    "slack_bare_sec_205",
    "slack_esc_sec_206",
    "discord_hook_sec_207",
    "discord_v10_sec_208",
    "teams_hook_sec_209",
    "outlook_hook_sec_210",
    "tg_bot_sec_211_abcdefgh",
    "tg_file_sec_212_zyxwvuts",
    "slack_xoxep_sec_213",
    "slack_xapp_sec_214",
    "custom_hook_sec_215",
  ];
  const markerRe = new RegExp(secretMarkers.join("|"));

  const dirtySamples = [
    `curl -X POST -H 'Content-type: application/json' --data '{"text":"hi"}' ${slackServicesUrl}`,
    `Post alert to ${slackServicesUrl}.`,
    `Did alert fire on <${slackGovPortUrl}|gov-alerts>?`,
    `Workflow step: [notify](${slackWorkflowUrl}) and trigger ${slackTriggerUrl}`,
    `Endpoint configured as ${slackBareUrl}|jq .`,
    JSON.stringify({ nested_cmd: `curl -s ${slackServicesUrl}` }),
    `{"broken_json":"${slackEscUrl}`,
    `curl -X POST ${discordUrl} && curl -X POST ${discordV10Url}?wait=true`,
    `POST ${teamsUrl} and legacy ${outlookUrl}`,
    `curl -s ${tgBotUrl} && curl -O ${tgFileUrl}`,
    `Tokens: ${slackXoxeP} and ${slackXapp}`,
    `SLACK_WEBHOOK_URL=${slackServicesUrl}`,
    `Run SLACK_WEBHOOK_URL=${slackServicesUrl} node notify.mjs`,
    `{"webhook_url":"${customHookUrl}","webhookUrl":"${slackServicesUrl}"}`,
    `notify:\n  webhook_url: ${customHookUrl}\n  channel: ops`,
    `my-notifier --webhook-url ${customHookUrl} --slack-webhook-url=${slackServicesUrl}`,
  ];

  for (const sample of dirtySamples) {
    assert.equal(containsUnredactedSecret(sample), true, `expected dirty detection for: ${sample}`);
    const scrubbed = redactThreadText(sample, { maxChars: 4000 });
    assert.doesNotMatch(scrubbed, markerRe, `leaked marker in: ${scrubbed}`);
    assert.equal(containsUnredactedSecret(scrubbed), false, `residual secret pattern after scrub: ${scrubbed}`);
  }

  assert.equal(
    redactThreadText(`Post alert to ${slackServicesUrl}.`),
    `Post alert to https://${slackHost}/services/[REDACTED_WEBHOOK].`,
  );
  assert.equal(
    redactThreadText(`Did alert fire on <${slackGovPortUrl}|gov-alerts>?`),
    `Did alert fire on <https://${slackGovHost}:443/services/[REDACTED_WEBHOOK]|gov-alerts>?`,
  );
  assert.equal(
    redactThreadText(`curl -s ${tgBotUrl}`),
    `curl -s https://${tgHost}/bot[REDACTED_TOKEN]/sendMessage`,
  );
  assert.equal(
    redactThreadText(`Run SLACK_WEBHOOK_URL=${slackServicesUrl} node notify.mjs`),
    "Run SLACK_WEBHOOK_URL=[REDACTED] node notify.mjs",
  );

  // Partial webhook/bot path redactions still trip containsUnredactedSecret
  assert.equal(containsUnredactedSecret(`https://${slackHost}/services/[REDACTED_WEBHOOK]/leaked_tail`), true);
  assert.equal(containsUnredactedSecret(`https://${slackHost}/services/[REDACTED_WEBHOOK].leaked_tail`), true);
  assert.equal(containsUnredactedSecret(`https://${discordHost}/api/webhooks/[REDACTED_WEBHOOK]/leaked_tail`), true);
  assert.equal(containsUnredactedSecret(`https://${tgHost}/bot[REDACTED_TOKEN]leaked_tail/sendMessage`), true);

  // Benign documentation URLs, template placeholders, git hook paths, and already-redacted sentences stay untouched
  for (const benign of [
    "See https://api.slack.com/messaging/webhooks for incoming webhook setup.",
    `Host root https://${slackHost} without path credentials.`,
    `Template: https://${slackHost}/services/{team_id}/{bot_id}/{secret}`,
    `Template: https://${discordHost}/api/webhooks/{webhook.id}/{webhook.token}`,
    "Check .git/hooks/pre-commit and scripts/hooks/stop.mjs",
    '{"webhook_url": null, "webhookUrl": ""}',
    `Post alert to https://${slackHost}/services/[REDACTED_WEBHOOK].`,
  ]) {
    assert.equal(containsUnredactedSecret(benign), false, `false positive on: ${benign}`);
    assert.equal(redactThreadText(benign, { maxChars: 4000 }), benign);
  }

  // Truncating across a redacted webhook URL never produces a dirty candidate
  const paddedHook = `${"a".repeat(70)} ${slackServicesUrl} trailing words`;
  for (let limit = 75; limit <= 135; limit++) {
    const sliced = redactThreadText(paddedHook, { maxChars: limit });
    assert.equal(containsUnredactedSecret(sliced), false, `limit=${limit} produced: ${sliced}`);
  }

  // End-to-end collection -> persisted receipts -> outbound OpenAI & Jev `state`
  const dir = tempDir();
  try {
    const now = new Date("2026-11-07T12:00:00.000Z");
    const stateDir = join(dir, "state");
    const importsDir = join(dir, "imports");
    const collectedFile = join(dir, "collected.json");
    const taggedFile = join(dir, "tagged.json");
    const claudeDir = join(dir, "claude");
    mkdirSync(join(claudeDir, "proj"), { recursive: true });

    const exportFile = join(dir, "firebed-export-webhooks.json");
    writeFileSync(
      exportFile,
      JSON.stringify({
        schema: FIREBED_EXPORT_SCHEMA,
        threads: [
          {
            session_id: "fb_webhook_path_1",
            status: "idle",
            repos: ["example-org/api-oracle"],
            ridge_branch: "ridge/flint-decisions-38-20261107",
            head_event_sha256: "feedface1234567890abcdef",
            updated_at: "2026-11-07T10:20:00.000Z",
            turns: [
              {
                turn_id: "t1",
                status: "completed",
                objective: `curl -X POST ${slackServicesUrl} && curl -X POST ${discordUrl}\nSLACK_WEBHOOK_URL=${slackGovPortUrl}`,
                summary: `POST ${teamsUrl} and ${tgBotUrl} with ${slackXoxeP}`,
                ended_at: "2026-11-07T10:20:00.000Z",
              },
            ],
            verifier_attempts: [
              {
                attempt_id: "a1",
                turn_id: "t1",
                passed: false,
                command: `my-notifier --webhook-url ${customHookUrl}`,
                output_excerpt: `{"broken_json":"${slackEscUrl}`,
              },
            ],
          },
        ],
      }),
    );
    const imp = importFirebedExport(exportFile, { importsDir, now });
    assert.doesNotMatch(readFileSync(imp.dest, "utf8"), markerRe);

    writeTranscript(
      join(claudeDir, "proj", "sess-webhook-path.jsonl"),
      `${JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: `Debug ${slackBareUrl}, ${discordV10Url}, ${outlookUrl}, ${tgFileUrl}, and ${slackXapp}`,
        },
      })}\n`,
    );
    recordThreadStop({
      source: "claude",
      sessionId: "sess-webhook-path",
      turnId: "1",
      cwd: ROOT,
      stateDir,
      now: new Date("2026-11-07T10:35:00.000Z"),
    });

    const collected = collectThreads({
      cfg: loadConfig(),
      now,
      firebedPaths: [],
      importsDir,
      stopsFile: join(stateDir, "threads", "stops.jsonl"),
      taggedFile,
      collectedFile,
      claudeDir,
      codexDir: join(dir, "empty-codex"),
    });
    assert.equal(collected.threads.length, 2);
    assert.doesNotMatch(readFileSync(collectedFile, "utf8"), markerRe);

    const outboundStates = [];
    let calls = 0;
    const tagRes = await tagThreads({
      cfg: loadConfig(),
      now: new Date("2026-11-07T12:10:00.000Z"),
      deps: {
        collected,
        taggedFile,
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: () => {},
        closeProvider: () => {},
        openaiOp: async (_op, payload) => {
          calls += 1;
          outboundStates.push({ provider: "openai", state: payload.state });
          if (calls === 1) {
            return { ok: false, error: "insufficient_quota: monthly grant exhausted", status: 429, usage: { input: 64, cachedInput: 0, output: 0 } };
          }
          return {
            ok: true,
            model: "gpt-6-luna",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
            usage: { input: 95, cachedInput: 0, output: 12 },
          };
        },
        jevCall: async ({ state }) => {
          outboundStates.push({ provider: "jev", state });
          return {
            ok: true,
            model: "jev-1.13.0",
            answers: decodeDecisionsResponse({ model: "gpt-6-luna", answers: makeOpenAiAnswers() }, THREAD_QUESTIONS).answers,
          };
        },
      },
    });
    assert.equal(tagRes.errors.length, 0, JSON.stringify(tagRes.errors));
    assert.equal(tagRes.tagged.length, 2);
    assert.equal(outboundStates.length, 3);
    for (const ob of outboundStates) {
      assert.doesNotMatch(ob.state, markerRe, `${ob.provider} outbound state leaked secret: ${ob.state}`);
      assert.equal(containsUnredactedSecret(ob.state), false);
    }
    assert.doesNotMatch(readFileSync(taggedFile, "utf8"), markerRe);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
