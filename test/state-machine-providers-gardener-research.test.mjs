// Lifecycle regressions for provider pause_turn accounting, gardener checkpoint
// reads, deep-research settlement recovery, and the machine-health sampler lock.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBrief } from "../src/brief.mjs";
import { call as anthropicCall } from "../src/providers/anthropic.mjs";
import { deepsecStatus } from "../src/gardener/deepsec.mjs";
import { sampleHealth } from "../src/machine-health/index.mjs";
import { advanceDeepResearchItem, reconcileDeepResearchItem } from "../src/night-research/engine.mjs";
import { readNights, reconcileTopic, topicTicket, writeNights } from "../src/night-research/run.mjs";
import { readOnDemandJob, reconcileOnDemandJob, writeOnDemandJob } from "../src/night-research/ondemand.mjs";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "oracle-state-machine-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function replay(responses) {
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    const r = responses[sent.length - 1];
    if (!r) throw new Error(`unexpected request #${sent.length}`);
    return { ok: r.status === 200, status: r.status, text: async () => (typeof r.body === "string" ? r.body : JSON.stringify(r.body)) };
  };
  return sent;
}

const turn = (stop_reason, input, output) => ({
  status: 200,
  body: { stop_reason, content: [{ type: "text", text: `t-${input}` }], usage: { input_tokens: input, output_tokens: output } },
});

function researchCtx(item, { ledger, gemini, append, brief, persisted, writeTerminalErrorBrief = false, runsDir, ticket, writeBriefFn }) {
  return {
    lane: "night-research",
    ticket: ticket ?? { id: "t1" },
    runsDir: runsDir ?? join(tmpdir(), "oracle-state-machine-empty-briefs"),
    cfg: { providers: { gemini: {} } },
    settings: {
      deepResearchAgent: "deep-research-pro-preview-12-2025",
      maxAgent: "deep-research-max",
      maxWaitMinutes: 45,
      standardReserveUsd: 4,
      maxReserveUsd: 8,
    },
    tickNow: new Date("2026-11-28T01:00:00.000Z"),
    readLedgerFn: () => ledger,
    readClosuresFn: () => [],
    appendLedgerFn: (entry) => append.push(entry),
    closeProviderFn: () => {},
    writeBriefFn: writeBriefFn ?? (() => { brief.push(item.status); return { dir: "/tmp/brief" }; }),
    geminiFn: async (op) => { gemini.push(op); return { ok: false, status: 404, error: "gone" }; },
    persistFn: () => { persisted.push(item.status); },
    formatBriefFn: () => "brief",
    briefReason: "test",
    writeTerminalErrorBrief,
  };
}

test("invalid JSON after a billed pause_turn keeps that request's usage", async () => {
  const sent = replay([turn("pause_turn", 5000, 500), { status: 200, body: "not-json" }]);
  const r = await anthropicCall({ model: "claude-sonnet-5-5", system: "s", user: "u", apiKey: "k" });
  assert.equal(sent.length, 2);
  assert.equal(r.ok, false);
  assert.equal(r.status, 502);
  assert.match(r.error, /not valid JSON/);
  assert.deepEqual([r.usage.input, r.usage.output], [5000, 500]);
  assert.equal(r.meta.iterations.length, 1);
});

test("a truncated DeepSec checkpoint is preserved, not treated as missing", (t) => {
  const dir = sandbox(t);
  const stateFile = join(dir, "deepsec-last.json");
  const findingsFile = join(dir, "deepsec-findings.json");
  const corrupt = '{"findings":[';
  writeFileSync(findingsFile, corrupt);
  assert.throws(() => deepsecStatus({ stateFile, findingsFile }), { code: "EBADJSON" });
  assert.equal(readFileSync(findingsFile, "utf8"), corrupt);
  assert.equal(existsSync(stateFile), false);
});

test("sample.lock preserves live and legacy pid locks without takeover", async (t) => {
  const dir = sandbox(t);
  const time = Date.parse("2026-11-01T12:00:00.000Z");
  const identity = createHash("sha256").update("helper").digest("hex");
  const collect = () => ({
    observedAt: new Date(time).toISOString(),
    platform: "darwin",
    processes: [{ pid: 1, ppid: 0, cpu: 0, rssMiB: 1, ageSeconds: 1, class: "computer-use", identity }],
    logicalCpus: 18, totalMiB: 131072, freeMiB: 50000, pressure: "normal", swapMiB: 0, durationMs: 20,
  });
  const dead = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => { if (dead.exitCode === null && dead.signalCode === null) dead.kill("SIGKILL"); });
  await new Promise((resolve, reject) => {
    dead.once("spawn", resolve);
    dead.once("error", reject);
  });
  const deadPid = dead.pid;
  dead.kill("SIGKILL");
  await new Promise((resolve) => dead.once("exit", resolve));
  const legacyLock = join(dir, "sample.lock");
  const legacyBody = `${deadPid}\n`;
  writeFileSync(legacyLock, legacyBody);
  let legacyCollects = 0;
  const legacy = sampleHealth({}, {
    stateDir: dir,
    now: () => time,
    collect: () => { legacyCollects += 1; return collect(); },
    pending: () => false,
    enqueue: () => {},
  });
  assert.equal(legacy.status, "busy");
  assert.equal(legacy.reason, "collector lock exists; no second collector started");
  assert.equal(legacyCollects, 0);
  assert.equal(readFileSync(legacyLock, "utf8"), legacyBody);

  const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => { if (live.exitCode === null && live.signalCode === null) live.kill("SIGKILL"); });
  await new Promise((resolve, reject) => {
    live.once("spawn", resolve);
    live.once("error", reject);
  });
  const liveDir = join(dir, "live");
  mkdirSync(liveDir);
  const liveLock = join(liveDir, "sample.lock");
  const liveBody = `${live.pid}\n`;
  writeFileSync(liveLock, liveBody);
  let liveCollects = 0;
  const busy = sampleHealth({}, {
    stateDir: liveDir,
    now: () => time,
    collect: () => { liveCollects += 1; return collect(); },
    pending: () => false,
    enqueue: () => {},
  });
  assert.equal(busy.status, "busy");
  assert.equal(busy.reason, "collector lock exists; no second collector started");
  assert.equal(liveCollects, 0);
  assert.equal(readFileSync(liveLock, "utf8"), liveBody);
  live.kill("SIGKILL");
});

test("a settled running deep-research item is not regressed by a later 404", async () => {
  const ledger = [
    { reservation: true, reservationId: "nr-res-t1", costUsd: 4 },
    { reconcilesReservationId: "nr-res-t1", costUsd: 1.5 },
  ];
  const item = {
    status: "running",
    interactionId: "int-settled",
    reservationId: "nr-res-t1",
    ledgerSettled: false,
    startedAt: "2026-11-28T00:00:00.000Z",
    slug: "alpha",
  };
  const gemini = [];
  const append = [];
  const brief = [];
  const persisted = [];
  await advanceDeepResearchItem(item, researchCtx(item, { ledger, gemini, append, brief, persisted }));
  assert.equal(item.status, "completed");
  assert.equal(item.ledgerSettled, true);
  assert.equal(item.costUsd, 1.5);
  assert.deepEqual(gemini, []);
  assert.deepEqual(append, []);
  assert.deepEqual(persisted, ["completed"]);
  assert.equal(brief.length, 0);
});

test("an unsettled running 404 stays submission_unknown and keeps the reservation", async () => {
  const item = {
    status: "running",
    interactionId: "int-open",
    reservationId: "nr-res-t1",
    ledgerSettled: false,
    startedAt: "2026-11-28T00:30:00.000Z",
    slug: "beta",
  };
  const gemini = [];
  const append = [];
  const brief = [];
  const persisted = [];
  await advanceDeepResearchItem(item, researchCtx(item, { ledger: [{ reservation: true, reservationId: "nr-res-t1", costUsd: 4 }], gemini, append, brief, persisted }));
  assert.equal(item.status, "submission_unknown");
  assert.equal(item.ledgerSettled, false);
  assert.deepEqual(append, []);
  assert.deepEqual(gemini, ["dr_status"]);
  assert.equal(item.costUsd ?? 0, 0);
});

test("a settled cancelling item adopts timeout or terminal ledger outcome before another cancel", async () => {
  const timeoutItem = {
    status: "cancelling",
    interactionId: "int-timeout",
    reservationId: "nr-res-t1",
    ledgerSettled: false,
    startedAt: "2026-11-28T00:00:00.000Z",
  };
  const timeoutLedger = [{ reconcilesReservationId: "nr-res-t1", costUsd: 2.25, error: "timeout" }];
  const gemini = [];
  const append = [];
  const brief = [];
  const persisted = [];
  await advanceDeepResearchItem(timeoutItem, researchCtx(timeoutItem, {
    ledger: timeoutLedger, gemini, append, brief, persisted, writeTerminalErrorBrief: true,
  }));
  assert.equal(timeoutItem.status, "timed_out");
  assert.equal(timeoutItem.ledgerSettled, true);
  assert.equal(timeoutItem.costUsd, 2.25);
  assert.deepEqual(gemini, []);
  assert.equal(brief.length, 1);

  const incomplete = {
    status: "running",
    interactionId: "int-incomplete",
    reservationId: "nr-res-t1",
    ledgerSettled: false,
    startedAt: "2026-11-28T00:40:00.000Z",
  };
  const incompleteGemini = [];
  const incompleteBrief = [];
  const incompletePersisted = [];
  await advanceDeepResearchItem(incomplete, researchCtx(incomplete, {
    ledger: [{ reconcilesReservationId: "nr-res-t1", costUsd: 3, error: "incomplete" }],
    gemini: incompleteGemini,
    append: [],
    brief: incompleteBrief,
    persisted: incompletePersisted,
    writeTerminalErrorBrief: true,
  }));
  assert.equal(incomplete.status, "incomplete");
  assert.equal(incomplete.costUsd, 3);
  assert.deepEqual(incompleteGemini, []);
  assert.equal(incompleteBrief.length, 0);
  assert.deepEqual(incompletePersisted, ["incomplete"]);
});

test("reconciliation adopts the settled outcome and cost instead of the caller's", (t) => {
  const dir = sandbox(t);
  const runsDir = join(dir, "empty-runs");
  const reservationId = "nr-res-20261128-night-alpha";
  const ledger = [
    { reservation: true, reservationId, costUsd: 4 },
    { reconcilesReservationId: reservationId, costUsd: 1.5 },
  ];
  const appended = [];
  const briefs = [];
  const item = {
    slug: "alpha",
    status: "submission_unknown",
    reservationId,
    ledgerSettled: false,
    agent: "deep-research-pro-preview-12-2025",
  };
  const resolved = reconcileDeepResearchItem(item, {
    lane: "night-research",
    ticket: { id: "topic-ticket", repo: null, ghRepo: null },
    defaultAgent: item.agent,
    outcome: "failed",
    costUsd: 9,
    appendLedgerFn: (entry) => appended.push(entry),
    readLedgerFn: () => ledger,
    writeBriefFn: (args) => { briefs.push(args); return { dir: join(dir, "direct-brief") }; },
    writeTerminalErrorBrief: true,
    runsDir,
    now: new Date("2026-11-29T00:00:00.000Z"),
  });
  assert.equal(appended.length, 0);
  assert.equal(resolved, "completed");
  assert.equal(item.status, "completed");
  assert.equal(item.ledgerSettled, true);
  assert.equal(item.costUsd, 1.5);
  assert.equal(briefs.length, 1);
  assert.equal(briefs[0].costUsd, 1.5);
  assert.equal(briefs[0].extra.status, "completed");
  assert.match(briefs[0].text, /settled \$1\.5000/);

  const conflicted = {
    slug: "beta",
    status: "submission_unknown",
    reservationId: "nr-res-beta",
    ledgerSettled: false,
    costUsd: 0,
  };
  const conflictLedger = [{
    reconcilesReservationId: "nr-res-beta",
    costUsd: 1.5,
    error: "reconciled_failed",
    reconciled: true,
  }];
  reconcileDeepResearchItem(conflicted, {
    lane: "night-research",
    ticket: { id: "topic-beta", repo: null, ghRepo: null },
    defaultAgent: item.agent,
    outcome: "completed",
    costUsd: 9,
    appendLedgerFn: (entry) => appended.push(entry),
    readLedgerFn: () => conflictLedger,
    writeBriefFn: (args) => { briefs.push(args); return { dir: join(dir, "conflict-brief") }; },
    writeTerminalErrorBrief: true,
    runsDir,
    now: new Date("2026-11-29T00:00:00.000Z"),
  });
  assert.equal(appended.length, 0);
  assert.equal(conflicted.status, "failed");
  assert.equal(conflicted.costUsd, 1.5);
  assert.equal(briefs.at(-1).costUsd, 1.5);
  assert.equal(briefs.at(-1).extra.status, "failed");

  const nightsFile = join(dir, "nights.json");
  writeFileSync(nightsFile, JSON.stringify({
    "2026-11-28": {
      status: "needs-reconciliation",
      topics: [{ ...item, status: "submission_unknown", ledgerSettled: false, costUsd: 0, briefDir: null }],
    },
  }));
  const topicAppended = [];
  const topic = reconcileTopic({
    date: "2026-11-28",
    slug: "alpha",
    outcome: "failed",
    costUsd: 9,
    cfg: {},
    nightsFile,
    lockFile: join(dir, "lock"),
    appendLedgerFn: (entry) => topicAppended.push(entry),
    readLedgerFn: () => ledger,
    runsDir,
    now: new Date("2026-11-29T00:00:00.000Z"),
  });
  assert.equal(topicAppended.length, 0);
  assert.equal(topic.status, "completed");
  assert.equal(topic.costUsd, 1.5);
  assert.equal(topic.nightStatus, "completed");
  const savedTopic = readNights(nightsFile)["2026-11-28"].topics[0];
  assert.equal(savedTopic.status, "completed");
  assert.equal(savedTopic.costUsd, 1.5);

  const jobsDir = join(dir, "jobs");
  writeOnDemandJob({
    id: "job1",
    status: "submission_unknown",
    reservationId,
    ledgerSettled: false,
    costUsd: 0,
    researchPrompt: "public research question about api retry behavior today",
  }, jobsDir);
  const jobAppended = [];
  const job = reconcileOnDemandJob({
    id: "job1",
    outcome: "cancelled",
    costUsd: 9,
    cfg: {},
    jobsDir,
    lockFile: join(dir, "job.lock"),
    appendLedgerFn: (entry) => jobAppended.push(entry),
    readLedgerFn: () => ledger,
    runsDir,
    writeBriefFn: (args) => {
      const briefDir = join(dir, "job-brief");
      mkdirSync(briefDir, { recursive: true });
      writeFileSync(join(briefDir, "brief.md"), args.text ?? "");
      writeFileSync(join(briefDir, "meta.json"), JSON.stringify({ costUsd: args.costUsd, status: args.extra?.status }));
      return { dir: briefDir };
    },
    now: new Date("2026-11-29T00:00:00.000Z"),
  });
  assert.equal(jobAppended.length, 0);
  assert.equal(job.status, "completed");
  assert.equal(job.costUsd, 1.5);
  assert.match(readFileSync(join(job.briefDir, "brief.md"), "utf8"), /settled \$1\.5000/);
  assert.deepEqual(JSON.parse(readFileSync(join(job.briefDir, "meta.json"), "utf8")), { costUsd: 1.5, status: "completed" });
  const savedJob = readOnDemandJob("job1", jobsDir);
  assert.equal(savedJob.status, "completed");
  assert.equal(savedJob.costUsd, 1.5);
  assert.equal(savedJob.briefDir, job.briefDir);
});

function settledReport(runsDir, ticket, { text, interactionId, remoteStatus }) {
  return writeBrief({
    ticket,
    decision: { provider: "gemini", reasons: [`settled report (${remoteStatus})`] },
    model: "deep-research-pro-preview-12-2025",
    usage: { input: 20, cachedInput: 0, output: 5 },
    costUsd: 1.5,
    text,
    keySource: "worker",
    extra: { interactionId, citedUrlCount: 2, discoveredUrlCount: 4, remoteStatus },
    runsDir,
  });
}

test("crash recovery reattaches the existing brief and leaves the report untouched", async (t) => {
  const dir = sandbox(t);
  const runsDir = join(dir, "runs");
  const cases = [
    { id: "crash-completed", ledgerError: undefined, expected: "completed" },
    { id: "crash-incomplete", ledgerError: "incomplete", expected: "incomplete" },
  ];
  for (const spec of cases) {
    const ticket = { id: spec.id, lane: "night-research", repo: null, ghRepo: null, question: spec.id };
    const text = `VERDICT: original ${spec.expected} report\n\nFINDINGS:\n- [medium] global — keep ${spec.id}\n\nSKIPPED: nothing\n`;
    const written = settledReport(runsDir, ticket, {
      text,
      interactionId: `int-${spec.id}`,
      remoteStatus: spec.expected,
    });
    const reportPath = join(written.dir, "brief.md");
    const metaPath = join(written.dir, "meta.json");
    const reportBefore = readFileSync(reportPath);
    const metaBefore = readFileSync(metaPath);
    const reservationId = `nr-res-${spec.id}`;
    const item = {
      status: "running",
      interactionId: `int-${spec.id}`,
      reservationId,
      ledgerSettled: false,
      briefDir: null,
      costUsd: 0,
      startedAt: "2026-11-28T00:00:00.000Z",
      slug: spec.id,
    };
    const gemini = [];
    const briefs = [];
    await advanceDeepResearchItem(item, researchCtx(item, {
      ledger: [
        { reservation: true, reservationId, costUsd: 4 },
        { reconcilesReservationId: reservationId, costUsd: 1.5, ...(spec.ledgerError ? { error: spec.ledgerError } : {}) },
      ],
      gemini,
      append: [],
      brief: [],
      persisted: [],
      runsDir,
      ticket,
      writeTerminalErrorBrief: true,
      writeBriefFn: () => { briefs.push(spec.id); return { dir: "/tmp/must-not-rewrite" }; },
    }));
    assert.equal(item.status, spec.expected);
    assert.equal(item.briefDir, written.dir);
    assert.equal(item.costUsd, 1.5);
    assert.equal(item.citedUrlCount, 2);
    assert.equal(item.discoveredUrlCount, 4);
    assert.equal(item.ledgerSettled, true);
    assert.deepEqual(gemini, []);
    assert.deepEqual(briefs, []);
    assert.deepEqual(readFileSync(reportPath), reportBefore);
    assert.deepEqual(readFileSync(metaPath), metaBefore);
  }
});

test("pre-upgrade checkpoints and settled ledger entries recover the report link and cost", async (t) => {
  const dir = sandbox(t);
  const runsDir = join(dir, "runs");
  const jobsDir = join(dir, "jobs");
  mkdirSync(jobsDir, { recursive: true });
  const jobId = "preupgradejob";
  const jobTicketShape = { id: jobId, lane: "deep-research", repo: null, ghRepo: null, question: "pre-upgrade public research question about retry behavior" };
  const jobReport = "VERDICT: pre-upgrade job report\n\nFINDINGS:\n- [low] global — unchanged job\n\nSKIPPED: nothing\n";
  const jobBrief = settledReport(runsDir, jobTicketShape, {
    text: jobReport,
    interactionId: "int-pre-job",
    remoteStatus: "completed",
  });
  const jobReportBefore = readFileSync(join(jobBrief.dir, "brief.md"));
  const legacyJob = {
    id: jobId,
    lane: "deep-research",
    createdAt: "2026-11-01T00:00:00.000Z",
    repo: null,
    ghRepo: null,
    title: "pre-upgrade public research question about retry behavior",
    question: "pre-upgrade public research question about retry behavior",
    researchPrompt: "pre-upgrade public research question about retry behavior",
    status: "running",
    agent: "deep-research-pro-preview-12-2025",
    reserveUsd: 4,
    interactionId: "int-pre-job",
    reservationId: `dr-res-${jobId}`,
    startedAt: "2026-11-01T00:00:00.000Z",
    finishedAt: null,
    usage: { input: 20, cachedInput: 0, output: 5 },
    costUsd: 0,
    briefDir: null,
    error: null,
  };
  writeFileSync(join(jobsDir, `${jobId}.json`), JSON.stringify(legacyJob) + "\n");
  const loadedJob = readOnDemandJob(jobId, jobsDir);
  assert.equal(loadedJob.briefDir, null);
  assert.equal(loadedJob.ledgerSettled, undefined);
  assert.equal(loadedJob.costUsd, 0);
  const jobGemini = [];
  await advanceDeepResearchItem(loadedJob, researchCtx(loadedJob, {
    ledger: [
      { reservation: true, reservationId: loadedJob.reservationId, costUsd: 4 },
      { reconcilesReservationId: loadedJob.reservationId, costUsd: 1.5 },
    ],
    gemini: jobGemini,
    append: [],
    brief: [],
    persisted: [],
    runsDir,
    ticket: jobTicketShape,
    writeBriefFn: () => { throw new Error("must not rewrite the pre-upgrade job report"); },
  }));
  writeOnDemandJob(loadedJob, jobsDir);
  const savedJob = readOnDemandJob(jobId, jobsDir);
  assert.equal(savedJob.status, "completed");
  assert.equal(savedJob.costUsd, 1.5);
  assert.equal(savedJob.ledgerSettled, true);
  assert.equal(savedJob.briefDir, jobBrief.dir);
  assert.equal(savedJob.citedUrlCount, 2);
  assert.deepEqual(jobGemini, []);
  assert.deepEqual(readFileSync(join(jobBrief.dir, "brief.md")), jobReportBefore);

  const nightsFile = join(dir, "nights.json");
  const date = "2026-11-20";
  const topic = {
    slug: "pre-upgrade-topic",
    repo: null,
    title: "Pre-upgrade topic",
    researchPrompt: "Long enough public prompt about retry behavior across providers today",
    status: "running",
    interactionId: "int-pre-topic",
    startedAt: "2026-11-20T23:10:00.000Z",
    costUsd: 0,
    briefDir: null,
    usage: { input: 11, cachedInput: 0, output: 3 },
  };
  const night = { status: "running", executionId: "abc12345", topics: [topic] };
  const nightTicket = topicTicket(date, topic, 0, night.executionId);
  topic.reservationId = `nr-res-${nightTicket.id}`;
  const topicReport = "VERDICT: pre-upgrade topic report\n\nFINDINGS:\n- [low] global — unchanged topic\n\nSKIPPED: nothing\n";
  const topicBrief = settledReport(runsDir, nightTicket, {
    text: topicReport,
    interactionId: "int-pre-topic",
    remoteStatus: "incomplete",
  });
  const topicReportBefore = readFileSync(join(topicBrief.dir, "brief.md"));
  writeNights({ [date]: night }, nightsFile);
  const loadedNight = readNights(nightsFile)[date];
  const loadedTopic = loadedNight.topics[0];
  assert.equal(loadedTopic.briefDir, null);
  assert.equal(loadedTopic.ledgerSettled, undefined);
  const topicGemini = [];
  await advanceDeepResearchItem(loadedTopic, researchCtx(loadedTopic, {
    ledger: [
      { reservation: true, reservationId: loadedTopic.reservationId, costUsd: 4 },
      { reconcilesReservationId: loadedTopic.reservationId, costUsd: 1.5, error: "incomplete" },
    ],
    gemini: topicGemini,
    append: [],
    brief: [],
    persisted: [],
    runsDir,
    ticket: nightTicket,
    writeBriefFn: () => { throw new Error("must not rewrite the pre-upgrade topic report"); },
  }));
  writeNights({ [date]: loadedNight }, nightsFile);
  const savedTopic = readNights(nightsFile)[date].topics[0];
  assert.equal(savedTopic.status, "incomplete");
  assert.equal(savedTopic.costUsd, 1.5);
  assert.equal(savedTopic.ledgerSettled, true);
  assert.equal(savedTopic.briefDir, topicBrief.dir);
  assert.equal(savedTopic.discoveredUrlCount, 4);
  assert.deepEqual(topicGemini, []);
  assert.deepEqual(readFileSync(join(topicBrief.dir, "brief.md")), topicReportBefore);
});
