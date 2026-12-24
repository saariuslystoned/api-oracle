// Flint per-session watermark chunking and durable 422 refusal markers.
// Fully offline: providers are in-memory stubs and transcripts are fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { lessonsTick } from "../src/lessons/run.mjs";
import { collectThreads } from "../src/threads/collect.mjs";
import { tagThreads } from "../src/threads/tag.mjs";

const SESSION = "pinned-thread";

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oracle-threads-watermark-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const opts = {
    cfg: { threads: { idleMinutes: 30 } },
    firebedPaths: [], importsDir: null, stopsFile: null,
    taggedFile: join(dir, "tagged.json"), collectedFile: join(dir, "collected.json"),
    antigravityDir: join(dir, "brain"), claudeDir: null, codexDir: null,
    resolveRepo: () => "example-org/api-oracle", gitInfo: () => ({ branch: "fixture", recentCommits: [] }),
  };
  const file = join(opts.antigravityDir, SESSION, ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(file), { recursive: true });
  // Append user turns `from..to` (1-based labels), each followed by agent output.
  const append = (from, to, at) => {
    for (let i = from; i <= to; i++) {
      appendFileSync(file, `${JSON.stringify({ type: "USER_INPUT", content: `turn-${i}.`, created_at: at })}\n${JSON.stringify({ type: "PLANNER_RESPONSE", content: `agent output ${i}` })}\n`);
    }
    utimesSync(file, new Date(at), new Date(at));
  };
  const calls = { openai: [], jev: [] };
  let openai = () => ({ ok: true, answers: {}, usage: {} });
  let jev = () => assert.fail("unexpected Jev fallback");
  const tag = (at, extra = {}) => tagThreads({ cfg: loadConfig(), now: new Date(at), ...extra, deps: {
    ...opts, readClosures: () => ({}), readLedger: () => [], appendLedger: () => {},
    openaiOp: async (_op, payload) => { calls.openai.push(payload.state); return openai(payload); },
    jevCall: async (args) => { calls.jev.push(args.state); return jev(args); },
  } });
  const store = () => JSON.parse(readFileSync(opts.taggedFile, "utf8"));
  const turnsIn = (state) => [...state.matchAll(/turn-(\d+)\./g)].map((m) => Number(m[1]));
  return { opts, file, append, tag, store, calls, turnsIn, setOpenai: (fn) => { openai = fn; }, setJev: (fn) => { jev = fn; } };
}

const REFUSAL = { ok: false, status: 422, refusal: true, error: "OpenAI decision refused on outcome", usage: { input: 900, cachedInput: 0, output: 0 } };

test("pinned thread advances across weeks in bounded chunks; no turn is re-tagged or dropped", async (t) => {
  const f = fixture(t);
  f.append(1, 3, "2026-11-24T10:00:00Z");
  const week1 = await f.tag("2026-11-24T12:00:00Z");
  assert.equal(week1.tagged.length, 1);
  assert.deepEqual(f.turnsIn(f.calls.openai[0]), [1, 2, 3]);
  assert.deepEqual(f.store().watermarks[`antigravity:${SESSION}`].turns, 3);

  // Idle with nothing new: no provider call.
  const idle = await f.tag("2026-11-25T12:00:00Z");
  assert.deepEqual([idle.tagged.length, idle.candidates, idle.skippedAlreadyTagged, f.calls.openai.length], [0, 0, 1, 1]);

  // Week 2: 40 new turns arrive in the same pinned session.
  f.append(4, 43, "2026-12-01T10:00:00Z");
  const week2 = await f.tag("2026-12-01T12:00:00Z");
  assert.deepEqual(week2.tagged.map((r) => [r.chunk.from, r.chunk.to]), [[3, 19], [19, 35], [35, 43]]);
  assert.equal(new Set([week1.tagged[0].id, ...week2.tagged.map((r) => r.id)]).size, 4);
  const sent = f.calls.openai.slice(1).map(f.turnsIn);
  // Each chunk carries the prior turn once as context, then only new turns.
  assert.deepEqual(sent.map((s) => s[0]), [3, 19, 35]);
  assert.deepEqual(sent.flatMap((s) => s.slice(1)), Array.from({ length: 40 }, (_, i) => i + 4));
  assert.match(f.calls.openai[1], /chunk_turns: 4-19\n[^]*prior_turn_context_redacted:\n- turn-3\.\nuser_turns_redacted:\n- turn-4\./);
  assert.doesNotMatch(f.calls.openai.join("\n"), /agent output/);

  // Week 3: a backlog larger than one pass drains over two passes, in order.
  f.append(44, 123, "2026-12-08T10:00:00Z");
  const first = await f.tag("2026-12-08T12:00:00Z");
  assert.deepEqual(first.tagged.map((r) => r.chunk.to), [59, 75, 91, 107]);
  const second = await f.tag("2026-12-08T13:00:00Z");
  assert.deepEqual(second.tagged.map((r) => [r.chunk.from, r.chunk.to]), [[107, 123]]);
  const all = f.calls.openai.flatMap((s, i) => (i === 0 ? f.turnsIn(s) : f.turnsIn(s).slice(1)));
  assert.deepEqual(all, Array.from({ length: 123 }, (_, i) => i + 1));
  assert.equal(f.store().watermarks[`antigravity:${SESSION}`].offset, readFileSync(f.file).length);
  assert.equal((await f.tag("2026-12-09T12:00:00Z")).tagged.length, 0);
  assert.equal(f.calls.openai.length, 9);
});

test("a transient failure holds the watermark: later chunks wait and nothing is skipped", async (t) => {
  const f = fixture(t);
  f.append(1, 40, "2026-12-01T10:00:00Z");
  f.setOpenai(() => ({ ok: false, status: 503, error: "upstream unavailable" }));
  f.setJev(() => ({ ok: false, status: 0, error: "key unavailable" }));
  const failed = await f.tag("2026-12-01T12:00:00Z");
  assert.deepEqual([failed.tagged.length, failed.errors.length, f.calls.openai.length], [0, 1, 1]);
  assert.deepEqual(f.store().watermarks, {});
  assert.deepEqual(f.store().refusals, {});
  f.setOpenai(() => ({ ok: true, answers: {}, usage: {} }));
  const retried = await f.tag("2026-12-02T12:00:00Z");
  assert.deepEqual(retried.tagged.map((r) => [r.chunk.from, r.chunk.to]), [[0, 16], [16, 32], [32, 40]]);
});

test("OpenAI 422 refusal falls back to Jev; a refusal Jev cannot answer is persisted and never re-billed", async (t) => {
  const f = fixture(t);
  f.append(1, 20, "2026-12-01T10:00:00Z");
  f.setOpenai((payload) => (payload.state.includes("turn-1.\n") ? REFUSAL : { ok: true, answers: {}, usage: {} }));

  // Jev answers the refused chunk: tagged normally, no marker.
  f.setJev(() => ({ ok: true, model: "jev-1.13.0", answers: {}, usage: { input: 10, cachedInput: 0, output: 0 } }));
  const salvaged = await f.tag("2026-12-01T12:00:00Z");
  assert.deepEqual(salvaged.tagged.map((r) => [r.chunk.to, r.decisionProvider, r.fallbackReason]), [
    [16, "jev", "openai content refusal (422)"], [20, "openai", null],
  ]);
  assert.deepEqual([f.calls.jev.length, salvaged.errors.length, Object.keys(f.store().refusals).length], [1, 0, 0]);

  // Jev also declines the next refused chunk: one bill, a durable marker, and the watermark moves on.
  f.append(21, 30, "2026-12-02T10:00:00Z");
  f.setOpenai((payload) => (payload.state.includes("turn-21.") && !payload.state.includes("turn-37.") ? REFUSAL : { ok: true, answers: {}, usage: {} }));
  f.setJev(() => ({ ok: false, status: 400, error: "declined" }));
  const refused = await f.tag("2026-12-02T12:00:00Z");
  assert.equal(refused.tagged.length, 0);
  assert.match(refused.errors[0].error, /openai content refusal \(422\); jev fallback failed/);
  const [[markerId, marker]] = Object.entries(f.store().refusals);
  assert.equal(markerId, refused.errors[0].id);
  assert.deepEqual(marker, {
    source: "antigravity", sessionId: SESSION, chunk: { from: 20, to: 30 }, at: "2026-12-02T12:00:00.000Z",
    reason: "openai_refusal_jev_failed", openaiStatus: 422, jevStatus: 400,
  });
  assert.equal(f.store().watermarks[`antigravity:${SESSION}`].turns, 30);
  assert.doesNotMatch(readFileSync(f.opts.taggedFile, "utf8").split('"refusals"')[1].split('"updatedAt"')[0], /turn-|declined/);

  // Following nights: the refused chunk is never sent to either provider again.
  const before = [f.calls.openai.length, f.calls.jev.length];
  for (const night of ["2026-12-03T04:00:00Z", "2026-12-04T04:00:00Z"]) {
    const r = await f.tag(night);
    assert.deepEqual([r.tagged.length, r.errors.length, r.candidates], [0, 0, 0]);
  }
  assert.deepEqual([f.calls.openai.length, f.calls.jev.length], before);

  // New turns past the refused chunk are processed normally.
  f.append(31, 34, "2026-12-05T10:00:00Z");
  const later = await f.tag("2026-12-05T12:00:00Z");
  assert.deepEqual(later.tagged.map((r) => [r.chunk.from, r.chunk.to, r.decisionProvider]), [[30, 34, "openai"]]);
  assert.deepEqual(f.turnsIn(f.calls.openai.at(-1)), [30, 31, 32, 33, 34]);

  // --strict never calls Jev, and still records the refusal instead of re-billing.
  f.append(35, 36, "2026-12-06T10:00:00Z");
  f.setOpenai(() => REFUSAL);
  f.setJev(() => assert.fail("strict must not call Jev"));
  const strict = await f.tag("2026-12-06T12:00:00Z", { strict: true });
  assert.equal(strict.errors.length, 1);
  assert.equal(f.store().refusals[strict.errors[0].id].reason, "openai_refusal_strict");
  const calls = f.calls.openai.length;
  assert.equal((await f.tag("2026-12-07T12:00:00Z")).candidates, 0);
  assert.equal(f.calls.openai.length, calls);
});

test("a refused non-chunk thread (Firebed import) is skipped on later runs and reported as refused", async (t) => {
  const f = fixture(t);
  const thread = { id: "firebed:s1:abcdefabcdef", source: "firebed", sessionId: "s1", completedAt: "2026-12-01T10:00:00Z", summaryText: "source: firebed" };
  f.setOpenai(() => REFUSAL);
  f.setJev(() => ({ ok: false, status: 0, error: "key unavailable" }));
  const collected = { threads: [thread], skippedAlreadyTagged: 0, countsBySource: { firebed: 1 } };
  const r = await tagThreads({ cfg: loadConfig(), now: new Date("2026-12-01T12:00:00Z"), deps: {
    taggedFile: f.opts.taggedFile, collected, readClosures: () => ({}), readLedger: () => [], appendLedger: () => {},
    openaiOp: async () => REFUSAL, jevCall: async () => ({ ok: false, status: 0, error: "key unavailable" }),
  } });
  assert.equal(r.errors.length, 1);
  assert.equal(f.store().refusals[thread.id].reason, "openai_refusal_jev_failed");
  // collectThreads drops a marked ID before it can reach the tagger.
  writeFileSync(f.opts.taggedFile, JSON.stringify({ threads: {}, refusals: { [`stop:antigravity:${SESSION}:x`]: {} } }));
  f.append(1, 1, "2026-12-01T10:00:00Z");
  const next = collectThreads({ ...f.opts, now: new Date("2026-12-01T12:00:00Z"), dryRun: true });
  assert.deepEqual([next.skippedRefused, next.untaggedCount], [0, 1]);
  const store = { threads: {}, refusals: { [next.threads[0].id]: { reason: "openai_refusal_jev_failed" } } };
  writeFileSync(f.opts.taggedFile, JSON.stringify(store));
  const marked = collectThreads({ ...f.opts, now: new Date("2026-12-01T12:00:00Z"), dryRun: true });
  assert.deepEqual([marked.skippedRefused, marked.untaggedCount], [1, 0]);
  assert.equal(collectThreads({ ...f.opts, now: new Date("2026-12-01T12:00:00Z"), dryRun: true, retag: true }).untaggedCount, 1);
});

test("legacy one-shot records migrate without re-billing: history is covered, only later turns are chunked", async (t) => {
  const f = fixture(t);
  f.append(1, 30, "2026-11-24T10:00:00Z");
  // Pre-watermark store: one record for the session, tagged in week 1.
  const legacy = { id: "stop:antigravity:legacy-key", source: "antigravity", sessionId: SESSION, completedAt: "2026-11-24T10:00:00.000Z", turnCount: 4, tags: {} };
  writeFileSync(f.opts.taggedFile, JSON.stringify({ threads: { [legacy.id]: legacy } }));

  // Unchanged since it was tagged: skipped without any provider call.
  const unchanged = await f.tag("2026-11-25T12:00:00Z");
  assert.deepEqual([unchanged.tagged.length, unchanged.skippedAlreadyTagged, f.calls.openai.length], [0, 1, 0]);

  // Agent output after the tag but no new user turn: still nothing to bill; the seed is persisted.
  appendFileSync(f.file, `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "late agent output", created_at: "2026-11-26T10:00:00Z" })}\n`);
  utimesSync(f.file, new Date("2026-11-26T10:00:00Z"), new Date("2026-11-26T10:00:00Z"));
  assert.equal((await f.tag("2026-11-26T12:00:00Z")).tagged.length, 0);
  assert.equal(f.store().watermarks[`antigravity:${SESSION}`].turns, 30);

  // Weeks 2+: only turns after the legacy record are sent.
  f.append(31, 35, "2026-12-01T10:00:00Z");
  const week2 = await f.tag("2026-12-01T12:00:00Z");
  assert.deepEqual(week2.tagged.map((r) => [r.chunk.from, r.chunk.to]), [[30, 35]]);
  assert.deepEqual(f.turnsIn(f.calls.openai[0]), [30, 31, 32, 33, 34, 35]);
  assert.equal(f.calls.openai.length, 1);
  assert.deepEqual(f.store().threads[legacy.id], legacy);
  assert.notEqual(week2.tagged[0].id, legacy.id);
});

test("legacy record seeded mid-file by native turn time; undated legacy records cover the session as it stands", async (t) => {
  const f = fixture(t);
  f.append(1, 5, "2026-11-24T10:00:00Z");
  f.append(6, 9, "2026-12-01T10:00:00Z");
  writeFileSync(f.opts.taggedFile, JSON.stringify({ threads: { old: { id: "old", source: "antigravity", sessionId: SESSION, completedAt: "2026-11-24T10:00:00.000Z" } } }));
  const r = await f.tag("2026-12-01T12:00:00Z");
  assert.deepEqual(r.tagged.map((x) => [x.chunk.from, x.chunk.to]), [[5, 9]]);
  assert.deepEqual(f.turnsIn(f.calls.openai[0]), [5, 6, 7, 8, 9]);

  // Undated: nothing present at the first pass is sent, but the seed is stored and later turns are.
  const g = fixture(t);
  g.append(1, 5, "2026-11-24T10:00:00Z");
  writeFileSync(g.opts.taggedFile, JSON.stringify({ threads: { old: { source: "antigravity", sessionId: SESSION } } }));
  g.append(6, 9, "2026-12-01T10:00:00Z");
  assert.equal((await g.tag("2026-12-01T12:00:00Z")).tagged.length, 0);
  assert.equal(g.calls.openai.length, 0);
  assert.equal(g.store().watermarks[`antigravity:${SESSION}`].turns, 9);
  g.append(10, 12, "2026-12-02T10:00:00Z");
  assert.deepEqual((await g.tag("2026-12-02T12:00:00Z")).tagged.map((x) => [x.chunk.from, x.chunk.to]), [[9, 12]]);
  assert.deepEqual(g.turnsIn(g.calls.openai[0]), [9, 10, 11, 12]);
});

test("a stored watermark never moves back: partial --retag and a stale pre-lock snapshot leave later turns reachable", async (t) => {
  const f = fixture(t);
  f.append(1, 100, "2026-12-01T10:00:00Z");
  await f.tag("2026-12-01T12:00:00Z");
  await f.tag("2026-12-01T13:00:00Z");
  assert.equal(f.store().watermarks[`antigravity:${SESSION}`].turns, 100);
  // --retag re-sends only the first four chunks; the cursor must stay at 100.
  const retag = await f.tag("2026-12-02T12:00:00Z", { retag: true });
  assert.deepEqual(retag.tagged.map((r) => r.chunk.to), [16, 32, 48, 64]);
  assert.equal(f.store().watermarks[`antigravity:${SESSION}`].turns, 100);
  f.append(101, 103, "2026-12-03T10:00:00Z");
  const next = await f.tag("2026-12-03T12:00:00Z");
  assert.deepEqual(next.tagged.map((r) => [r.chunk.from, r.chunk.to]), [[100, 103]]);

  // A snapshot collected before another run advanced the session carries an old seed.
  const stale = { threads: [], skippedAlreadyTagged: 0, countsBySource: {}, seededWatermarks: { [`antigravity:${SESSION}`]: { offset: 10, turns: 5, overlap: null } } };
  await tagThreads({ cfg: loadConfig(), now: new Date("2026-12-03T13:00:00Z"), deps: { taggedFile: f.opts.taggedFile, collected: stale } });
  assert.equal(f.store().watermarks[`antigravity:${SESSION}`].turns, 103);
});

test("corrupt or inconsistent tagged state fails closed: no provider call and the store is left untouched", async (t) => {
  const f = fixture(t);
  f.append(1, 3, "2026-12-01T10:00:00Z");
  for (const corrupt of ["{\"threads\": {", "[]", JSON.stringify({ threads: [] }), JSON.stringify({ threads: {}, refusals: "x" }),
    JSON.stringify({ threads: {}, watermarks: { [`antigravity:${SESSION}`]: { offset: -1, turns: 0, overlap: null } } }),
    JSON.stringify({ threads: {}, watermarks: { [`antigravity:${SESSION}`]: { offset: 10, turns: "3", overlap: null } } })]) {
    writeFileSync(f.opts.taggedFile, corrupt);
    await assert.rejects(f.tag("2026-12-01T12:00:00Z"), /corrupt thread tag store/);
    assert.throws(() => collectThreads({ ...f.opts, now: new Date("2026-12-01T12:00:00Z"), dryRun: true }), /corrupt thread tag store/);
    assert.equal(readFileSync(f.opts.taggedFile, "utf8"), corrupt);
  }
  // A watermark past the end of the transcript is not the file that was tagged: skip, never re-bill.
  writeFileSync(f.opts.taggedFile, JSON.stringify({ threads: {}, watermarks: { [`antigravity:${SESSION}`]: { offset: 10_000_000, turns: 900, overlap: null } } }));
  const conflict = collectThreads({ ...f.opts, now: new Date("2026-12-01T12:00:00Z"), dryRun: true });
  assert.deepEqual([conflict.cursorConflicts, conflict.untaggedCount], [1, 0]);
  assert.equal((await f.tag("2026-12-01T12:00:00Z")).tagged.length, 0);
  assert.equal(f.calls.openai.length, 0);
});

test("chunks fit within configured threads.maxInputChars so cursors never skip truncated turns", async (t) => {
  const f = fixture(t);
  const at = "2026-12-01T10:00:00Z";
  // 16 turns of ~235 chars each (~3,800 chars total), far larger than maxInputChars=1000.
  for (let i = 1; i <= 16; i++) {
    const pad = "x".repeat(220);
    appendFileSync(f.file, `${JSON.stringify({ type: "USER_INPUT", content: `turn-${i}. ${pad}`, created_at: at })}\n`);
  }
  utimesSync(f.file, new Date(at), new Date(at));

  const baseCfg = loadConfig();
  const smallCfg = { ...baseCfg, threads: { ...(baseCfg.threads ?? {}), idleMinutes: 30, maxInputChars: 1000 } };
  const delivered = [];
  for (let pass = 0; pass < 6; pass++) {
    const res = await tagThreads({
      cfg: smallCfg,
      now: new Date(`2026-12-01T1${2 + pass}:00:00Z`),
      deps: {
        ...f.opts,
        readClosures: () => ({}),
        readLedger: () => [],
        appendLedger: () => {},
        openaiOp: async (_op, payload) => {
          f.calls.openai.push(payload.state);
          return { ok: true, answers: {}, usage: {} };
        },
        jevCall: async () => assert.fail("unexpected Jev fallback"),
      },
    });
    if (!res.tagged.length) break;
    for (const r of res.tagged) {
      assert.ok(r.summaryText.length <= 1000, `summary exceeded maxInputChars=1000: ${r.summaryText.length}`);
      assert.ok(!r.summaryText.includes("…[truncated]"), `chunk summary truncated turns: ${r.summaryText}`);
      const seen = f.turnsIn(r.summaryText);
      const expectedNew = Array.from({ length: r.chunk.to - r.chunk.from }, (_, k) => r.chunk.from + k + 1);
      // Every turn covered by [chunk.from, chunk.to) must actually appear in the provider payload.
      for (const n of expectedNew) assert.ok(seen.includes(n), `turn ${n} missing from chunk ${r.chunk.from}-${r.chunk.to}`);
      delivered.push(...expectedNew);
    }
  }
  assert.ok(f.calls.openai.length > 1, "16 x 235-char turns must split across multiple chunks at maxInputChars=1000");
  assert.deepEqual(delivered, Array.from({ length: 16 }, (_, i) => i + 1));
  assert.equal(f.store().watermarks[`antigravity:${SESSION}`].turns, 16);
  assert.equal(f.store().watermarks[`antigravity:${SESSION}`].offset, readFileSync(f.file).length);
});

test("nightly lessonsTick persists seed-only legacy migration across restart without paid candidates", async (t) => {
  const f = fixture(t);
  const workDir = dirname(f.opts.taggedFile);
  // Pre-upgrade legacy store: `threads` only (no `watermarks`, no `refusals`), undated record.
  const legacyRecord = { id: "stop:antigravity:legacy-undated", source: "antigravity", sessionId: SESSION, tags: { outcome: "clean_pass" } };
  f.append(1, 5, "2026-12-01T10:00:00Z");
  writeFileSync(f.opts.taggedFile, JSON.stringify({ threads: { [legacyRecord.id]: legacyRecord } }));

  const cfg = loadConfig();
  const nights = {};
  const makeDeps = (extra = {}) => ({
    cfg,
    nights,
    saveNights: () => {},
    saveCursor: () => {},
    lock: { acquire: () => ({ ok: true }), renew: () => true, owns: () => true, release() {} },
    worktree: join(workDir, "wt"),
    maintenanceFile: join(workDir, "maint.json"),
    collect: { briefs: [], ledger: [], seen: {}, previouslySeen: [], verdicts: [], threads: [] },
    threadCollect: {
      ...f.opts,
      readClosures: () => ({}),
      readLedger: () => [],
      appendLedger: () => {},
      openaiOp: async (_op, payload) => {
        f.calls.openai.push(payload.state);
        return { ok: true, answers: {}, usage: {} };
      },
      jevCall: async () => assert.fail("unexpected Jev fallback"),
    },
    ...extra,
  });

  // Night 1: no new candidates and empty digest -> still persists seeded watermark with 0 provider/GitHub calls.
  const night1 = await lessonsTick({
    now: new Date("2026-12-01T23:00:00Z"),
    deps: makeDeps({
      git: () => assert.fail("empty seed-only night must not touch git"),
      client: { findPr: async () => assert.fail("empty seed-only night must not touch GitHub") },
    }),
  });
  assert.equal(night1.status, "empty");
  assert.equal(f.calls.openai.length, 0);
  // Reload upgraded store from disk ("restart"): legacy record preserved, watermark persisted at turn 5.
  const afterNight1 = f.store();
  assert.deepEqual(afterNight1.threads[legacyRecord.id], legacyRecord);
  assert.equal(afterNight1.watermarks[`antigravity:${SESSION}`].turns, 5);
  assert.deepEqual(afterNight1.refusals, {});

  // Night 2: new turns arrive in the migrated session; lessonsTick prepass tags only turns 6..8.
  f.append(6, 8, "2026-12-02T10:00:00Z");
  let taggedInNight2 = 0;
  const night2 = await lessonsTick({
    now: new Date("2026-12-02T23:00:00Z"),
    deps: makeDeps({
      git: (args) => (args[0] === "rev-parse" ? "a".repeat(40) : ""),
      client: {
        as: "api-oracle[bot]",
        findPr: async () => null,
      },
      tagThreads: async (args) => {
        const res = await tagThreads(args);
        taggedInNight2 += res.tagged.length;
        return res;
      },
      op: async () => ({ ok: true, id: "batch_night2", status: "in_progress" }),
    }),
  });
  assert.equal(taggedInNight2, 1);
  assert.equal(f.calls.openai.length, 1);
  assert.deepEqual(f.turnsIn(f.calls.openai[0]), [5, 6, 7, 8]);
  assert.equal(f.store().watermarks[`antigravity:${SESSION}`].turns, 8);
  assert.deepEqual(f.store().threads[legacyRecord.id], legacyRecord);
  assert.ok(["submitted", "empty", "held", "failed"].includes(night2.status));
});

test("oversized singleton exceeding threads.maxInputChars retains cursor instead of advancing past truncated content", async (t) => {
  const f = fixture(t);
  const at = "2026-12-01T10:00:00Z";
  const tailMarker = "END_OF_TURN_1";
  const body = `turn-1. ${"a".repeat(210)} ${tailMarker}`;
  appendFileSync(f.file, `${JSON.stringify({ type: "USER_INPUT", content: body, created_at: at })}\n`);
  utimesSync(f.file, new Date(at), new Date(at));

  const baseCfg = loadConfig();
  const tinyCfg = { ...baseCfg, threads: { ...(baseCfg.threads ?? {}), idleMinutes: 30, maxInputChars: 256 } };
  const tinyRes = await tagThreads({
    cfg: tinyCfg,
    now: new Date("2026-12-01T12:00:00Z"),
    deps: {
      ...f.opts,
      readClosures: () => ({}),
      readLedger: () => [],
      appendLedger: () => {},
      openaiOp: async () => assert.fail("oversized singleton must not be sent truncated"),
      jevCall: async () => assert.fail("unexpected Jev fallback"),
    },
  });
  assert.deepEqual([tinyRes.candidates, tinyRes.tagged.length, tinyRes.skippedAlreadyTagged], [0, 0, 0]);
  assert.deepEqual(f.store().watermarks, {});
  assert.deepEqual(f.store().threads, {});

  // Once maxInputChars is large enough for header + excerpt, the exact full excerpt is tagged and cursor advances.
  const normalCfg = { ...baseCfg, threads: { ...(baseCfg.threads ?? {}), idleMinutes: 30, maxInputChars: 1000 } };
  const recovered = await tagThreads({
    cfg: normalCfg,
    now: new Date("2026-12-01T13:00:00Z"),
    deps: {
      ...f.opts,
      readClosures: () => ({}),
      readLedger: () => [],
      appendLedger: () => {},
      openaiOp: async (_op, payload) => {
        f.calls.openai.push(payload.state);
        return { ok: true, answers: {}, usage: {} };
      },
      jevCall: async () => assert.fail("unexpected Jev fallback"),
    },
  });
  assert.equal(recovered.tagged.length, 1);
  assert.ok(f.calls.openai[0].includes(tailMarker), "recovered payload must retain full turn excerpt");
  assert.ok(!recovered.tagged[0].summaryText.includes("…[truncated]"));
  assert.equal(f.store().watermarks[`antigravity:${SESSION}`].turns, 1);
});
