import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admit, isRailHealthRun, openPrs, watchOnce } from "../src/watch.mjs";
import { appJwt } from "../src/github-app.mjs";
import { ROOT, loadConfig } from "../src/config.mjs";
import { runDaemonCycle } from "../src/cli.mjs";

const trusted = ["example-maintainer", "api-oracle[bot]"];
const base = { defaultBranch: "main", trustedAuthors: trusted, admitLabel: "oracle:admitted" };

test("runs on the default branch are admitted without a PR", () => {
  assert.equal(admit({ ...base, run: { headBranch: "main" }, pr: null }).admitted, true);
  assert.equal(admit({ ...base, run: { headBranch: "feature/x" }, pr: null }).admitted, false);
});

test("PRs from trusted authors or with the admit label are admitted; others are not", () => {
  assert.equal(admit({ ...base, run: { headBranch: "b" }, pr: { number: 1, author: "example-maintainer", labels: [] } }).admitted, true);
  assert.equal(admit({ ...base, run: { headBranch: "b" }, pr: { number: 2, author: "other-user", labels: ["oracle:admitted"] } }).admitted, true);
  const d = admit({ ...base, run: { headBranch: "b" }, pr: { number: 3, author: "other-user", labels: [] } });
  assert.equal(d.admitted, false);
  assert.match(d.why, /unadmitted author other-user/);
});

test("App JWT is RS256-signed with iss = app id and a short expiry", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" });
  const now = 1_800_000_000;
  const jwt = appJwt(12345, pem, now);
  const [h, p, s] = jwt.split(".");
  const payload = JSON.parse(Buffer.from(p, "base64url").toString());
  assert.equal(payload.iss, "12345");
  assert.equal(payload.exp - payload.iat, 10 * 60);
  const v = createVerify("RSA-SHA256");
  v.update(`${h}.${p}`);
  assert.ok(v.verify(publicKey, Buffer.from(s, "base64url")));
});

test("a fork run with no PR of its own is never admitted, even on a branch named like the default branch", () => {
  const d = admit({ ...base, run: { headBranch: "main", fork: true }, pr: null });
  assert.equal(d.admitted, false);
  assert.match(d.why, /fork run with no PR/);
});

test("a fork PR by a trusted author, or carrying the admit label, is admitted once paired by identity", () => {
  assert.equal(admit({ ...base, run: { headBranch: "b", fork: true }, pr: { number: 14, author: "example-maintainer", labels: [] } }).admitted, true);
  assert.equal(admit({ ...base, run: { headBranch: "b", fork: true }, pr: { number: 15, author: "stranger", labels: ["oracle:admitted"] } }).admitted, true);
  assert.equal(admit({ ...base, run: { headBranch: "b", fork: true }, pr: { number: 16, author: "stranger", labels: [] } }).admitted, false);
});

test("PR candidates are filtered by head branch on GitHub's side, not fetched repository-wide and cut at a limit", () => {
  const calls = [];
  const client = (args) => { calls.push(args); return [{ number: 70, state: "OPEN", author: { login: "example-maintainer" }, labels: [], headRefOid: "f".repeat(7), headRefName: "fix/thing", headRepository: { name: "api-oracle" }, headRepositoryOwner: { login: "example-org" } }]; };
  const out = openPrs("example-org/api-oracle", "fix/thing", client);
  assert.equal(calls.length, 1);
  const a = calls[0];
  assert.equal(a[a.indexOf("--head") + 1], "fix/thing", "server-side branch filter");
  assert.equal(a[a.indexOf("--repo") + 1], "example-org/api-oracle");
  assert.ok(Number(a[a.indexOf("--limit") + 1]) >= 100, "limit bounds same-branch PRs, not the repository");
  assert.deepEqual(out.map((p) => [p.number, p.headRepo, p.headSha]), [[70, "example-org/api-oracle", "f".repeat(7)]]);
});

test("a failed candidate lookup yields null so the watcher retries instead of marking the run unadmitted", () => {
  assert.equal(openPrs("example-org/api-oracle", "b", () => { throw new Error("gh down"); }), null);
  assert.deepEqual(openPrs("example-org/api-oracle", "b", () => []), []);
});

test("isRailHealthRun still excludes infra-rail and ClawSweeper workflows from ci-triage", () => {
  assert.equal(isRailHealthRun({ ghRepo: "example-org/infra-rail", run: { name: "Tests" } }).railHealth, true);
  assert.equal(isRailHealthRun({ ghRepo: "example-org/commerce", run: { name: "ClawSweeper Ready PR" } }).railHealth, true);
  assert.equal(isRailHealthRun({ ghRepo: "example-org/api-oracle", run: { name: "Review Relay", workflowPath: ".github/workflows/clawsweeper-auto.yml" } }).railHealth, true);
  assert.equal(isRailHealthRun({ ghRepo: "example-org/api-oracle", run: { name: "Tests", workflowPath: ".github/workflows/tests.yml" } }).railHealth, false);
});

test("watchOnce skips infra-rail and ClawSweeper runs while enqueuing admitted product CI failures", () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-watch-"));
  try {
    const seenFile = join(tmp, "ci-seen.json");
    writeFileSync(seenFile, "{}\n");
    const now = Date.parse("2026-10-31T12:00:00Z");
    const createdAt = "2026-10-31T11:30:00Z";
    const enqueued = [];
    const cfg = {
      watch: {
        liveJourneysRepo: null,
        prRepos: ["example-org/infra-rail", "example-org/api-oracle"],
        trustedAuthors: trusted,
        admitLabel: "oracle:admitted",
      },
      gardener: { railRepos: ["example-org/infra-rail"] },
    };
    const client = (args) => {
      if (args[0] === "run" && args[1] === "list") {
        const repo = args[args.indexOf("--repo") + 1];
        assert.notEqual(repo, "example-org/infra-rail", "infra-rail skipped before run list");
        return [
          { databaseId: 101, name: "ClawSweeper Ready PR", headBranch: "main", createdAt, displayTitle: "PR #5" },
          { databaseId: 102, name: "Relay", headBranch: "main", createdAt, displayTitle: "PR #6" },
          { databaseId: 103, name: "Tests", headBranch: "main", createdAt, displayTitle: "main check" },
        ];
      }
      if (args[0] === "api" && args[1] === "repos/example-org/api-oracle/actions/runs/102") {
        return {
          name: "Relay",
          path: ".github/workflows/clawsweeper-comment-trigger.yml",
          repository: { id: 1 },
          head_repository: { id: 1, full_name: "example-org/api-oracle" },
          head_sha: "aaaa1111bbbb2222",
          head_branch: "main",
          pull_requests: [],
        };
      }
      if (args[0] === "api" && args[1] === "repos/example-org/api-oracle/actions/runs/103") {
        return {
          name: "Tests",
          path: ".github/workflows/tests.yml",
          repository: { id: 1 },
          head_repository: { id: 1, full_name: "example-org/api-oracle" },
          head_sha: "cccc3333dddd4444",
          head_branch: "main",
          pull_requests: [],
        };
      }
      if (args[0] === "pr" && args[1] === "list") return [];
      if (args[0] === "repo" && args[1] === "view") return { defaultBranchRef: { name: "main" } };
      throw new Error(`unexpected gh args: ${args.join(" ")}`);
    };

    const out = watchOnce({
      cfg,
      client,
      seenFile,
      now,
      enqueueFn: (ticket) => {
        const id = `t-${enqueued.length + 1}`;
        enqueued.push({ id, ...ticket });
        return { id };
      },
    });

    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].runId, 103);
    assert.equal(enqueued[0].lane, "ci-triage");
    const seen = JSON.parse(readFileSync(seenFile, "utf8"));
    assert.match(seen["example-org/api-oracle#101"], /^rail-health:/);
    assert.match(seen["example-org/api-oracle#102"], /^rail-health:/);
    assert.equal(seen["example-org/api-oracle#103"], "t-1");
    assert.ok(out.some((x) => x.ghRepo === "example-org/infra-rail" && String(x.skipped).startsWith("rail-health:")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("watchOnce returns [] without calling gh when watch.enabled is false (default 2026-12-01b), unless forced", () => {
  const cfg = loadConfig();
  assert.equal(cfg.watch.enabled, false);
  assert.ok(cfg.watch.prRepos.length >= 4, "watch.prRepos stays intact for night-research, guards, and lessons");
  assert.equal(cfg.watch.liveJourneysRepo, "example-org/live-journeys");

  let clientCalls = 0;
  const skipped = watchOnce({
    cfg,
    client: () => { clientCalls += 1; return []; },
    seenFile: join(tmpdir(), `oracle-watch-disabled-${Date.now()}.json`),
  });
  assert.deepEqual(skipped, []);
  assert.equal(clientCalls, 0);

  const tmp = mkdtempSync(join(tmpdir(), "oracle-watch-force-"));
  try {
    const seenFile = join(tmp, "ci-seen.json");
    const forced = watchOnce({
      cfg: { ...cfg, watch: { ...cfg.watch, enabled: false, liveJourneysRepo: null, prRepos: ["example-org/api-oracle"] } },
      force: true,
      seenFile,
      client: (args) => {
        clientCalls += 1;
        if (args[0] === "run" && args[1] === "list") return [];
        throw new Error(`unexpected gh args: ${args.join(" ")}`);
      },
    });
    assert.equal(clientCalls, 1);
    assert.deepEqual(forced, [{ seeded: 0 }]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runDaemonCycle skips watchOnce under default config, never schedules fix or Gardener, and preserves high-value lanes", async () => {
  const cfg = loadConfig();
  let watchCalls = 0;
  let fixWatchCalls = 0;
  let fixAutoCalls = 0;
  let drainCalls = 0;
  let lessonsCalls = 0;
  let nightResearchCalls = 0;
  let gardenerCalls = 0;
  let burnChecks = 0;

  const baseDeps = {
    env: {},
    nowMs: () => Date.parse("2026-12-01T12:00:00Z"),
    nowIso: () => "2026-12-01T12:00:00.000Z",
    loadConfig: () => cfg,
    recalculateCredits: () => null,
    watchOnce: () => { watchCalls += 1; return []; },
    watchFixPrs: () => { fixWatchCalls += 1; return []; },
    spawnAutoPass: () => { fixAutoCalls += 1; return "started"; },
    drain: async () => { drainCalls += 1; return []; },
    lessonsTick: async () => { lessonsCalls += 1; return { did: false }; },
    spawnScheduledNightResearchPass: () => { nightResearchCalls += 1; return { spawned: false }; },
    spawnScheduledGardenerPass: () => { gardenerCalls += 1; return { spawned: false }; },
    eligiblePacedProviders: () => { burnChecks += 1; return { eligible: [] }; },
    spawnBurnUsefulPass: () => ({ spawned: false }),
    readLedger: () => [],
    readClosures: () => ({}),
    log: () => {},
    errLog: (m) => { throw new Error(`unexpected daemon error: ${m}`); },
  };

  await runDaemonCycle({ cfg, lastWatch: 0, lastBurnUseful: 0 }, baseDeps);
  assert.equal(watchCalls, 0, "CI watcher stays off while watch.enabled is false");
  assert.equal(fixWatchCalls, 0, "retired fix PR watcher is never scheduled");
  assert.equal(fixAutoCalls, 0, "retired fix auto pass is never scheduled");
  assert.equal(drainCalls, 1);
  assert.equal(lessonsCalls, 1);
  assert.equal(nightResearchCalls, 1);
  assert.equal(gardenerCalls, 0);
  assert.equal(burnChecks, 1);

  const enabledCfg = {
    ...cfg,
    watch: { ...cfg.watch, enabled: true },
    // A legacy pre-tombstone fix block must not revive the retired lane.
    fix: { auto: true },
  };
  await runDaemonCycle(
    { cfg: enabledCfg, lastWatch: 0, lastBurnUseful: 0 },
    { ...baseDeps, loadConfig: () => enabledCfg },
  );
  assert.equal(watchCalls, 1, "CI watcher runs when watch.enabled is explicitly true");
  assert.equal(fixWatchCalls, 0, "retired fix PR watcher stays unscheduled under a legacy fix.auto: true");
  assert.equal(fixAutoCalls, 0, "retired fix auto pass stays unscheduled under a legacy fix.auto: true");
});

test("shipped bin/oracle CLI & daemon preserve pre-upgrade state and enforce fresh/upgrade 2026-12-01b defaults without gh calls", async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "oracle-upgrade-compat-")));
  try {
    const oracleBin = join(ROOT, "bin", "oracle");
    const fakeBin = join(tmp, "bin");
    const ghLog = join(tmp, "gh-calls.log");
    mkdirSync(fakeBin, { recursive: true });
    const fakeGh = join(fakeBin, "gh");
    writeFileSync(
      fakeGh,
      [
        "#!/usr/bin/env sh",
        `printf '%s\\n' "$*" >> ${JSON.stringify(ghLog)}`,
        'if [ "$1" = "pr" ] && [ "$2" = "list" ]; then printf "[]\\n"; exit 0; fi',
        "exit 1",
      ].join("\n") + "\n",
    );
    chmodSync(fakeGh, 0o755);

    const makeEnv = (stateDir, runsDir, homeDir, extra = {}) => ({
      PATH: `${fakeBin}:${process.env.PATH}`,
      HOME: homeDir,
      ORACLE_NO_PROMPT: "1",
      ORACLE_STATE_DIR: stateDir,
      ORACLE_RUNS_DIR: runsDir,
      ...extra,
    });
    const runCli = (args, env) => {
      const r = spawnSync(process.execPath, [oracleBin, ...args], { env, encoding: "utf8", timeout: 20_000 });
      assert.equal(r.status, 0, `oracle ${args.join(" ")} failed (exit ${r.status}): ${r.stderr}`);
      return r;
    };
    const runRetiredFix = (args, env) => {
      const r = spawnSync(process.execPath, [oracleBin, ...args], { env, encoding: "utf8", timeout: 20_000 });
      assert.equal(r.status, 2, `oracle ${args.join(" ")} must refuse with exit 2 (got ${r.status}): ${r.stderr}`);
      assert.match(r.stderr, /oracle fix is retired \(tombstoned 2026-12-17/);
      assert.equal(r.stdout, "");
      return r;
    };
    const readGhLog = () => (existsSync(ghLog) ? readFileSync(ghLog, "utf8").trim().split("\n").filter(Boolean) : []);
    const runDaemonOnce = (env) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [oracleBin, "daemon"], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(stopTimer);
        fn(val);
      };
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", (e) => done(reject, e));
      child.on("close", () => done(resolve, { stdout, stderr }));
      // Wait briefly after daemon startup so the first runDaemonCycle executes, then stop cleanly.
      const stopTimer = setTimeout(() => { try { child.kill("SIGTERM"); } catch {} }, 1200);
      const killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} done(reject, new Error("daemon did not exit")); }, 8000);
    });

    // 1. Fresh install: empty state/runs dirs.
    const freshState = join(tmp, "fresh-state");
    const freshRuns = join(tmp, "fresh-runs");
    const freshHome = join(tmp, "fresh-home");
    mkdirSync(freshState, { recursive: true });
    mkdirSync(freshRuns, { recursive: true });
    mkdirSync(freshHome, { recursive: true });
    const freshEnv = makeEnv(freshState, freshRuns, freshHome);

    assert.deepEqual(JSON.parse(runCli(["watch"], freshEnv).stdout), []);
    assert.equal(existsSync(join(freshState, "ci-seen.json")), false, "disabled watch does not seed ci-seen.json");
    runRetiredFix(["fix", "--auto", "--dry-run"], freshEnv);
    assert.equal(existsSync(join(freshState, "fix")), false, "retired fix lane creates no state/fix/");
    const freshBurn = JSON.parse(runCli(["burn-useful", "--dry-run", "--json"], freshEnv).stdout);
    assert.equal(freshBurn.planned.some((p) => p.lane === "pr-audit"), false);
    const freshStatus = JSON.parse(runCli(["status", "--json"], freshEnv).stdout);
    assert.equal(freshStatus.queue, 0);
    assert.equal(freshStatus.unreadBriefs, 0);
    assert.deepEqual(readGhLog(), [], "fresh CLI checks made zero gh calls");

    // 2. Pre-upgrade operational state seeded with realistic legacy files.
    const upState = join(tmp, "upgrade-state");
    const upRuns = join(tmp, "upgrade-runs");
    const upHome = join(tmp, "upgrade-home");
    for (const d of [
      join(upState, "queue"),
      join(upState, "guards", "candidates"),
      join(upState, "fix"),
      join(upState, "lessons"),
      join(upRuns, "global", "20261130-120000-cc03"),
      upHome,
    ]) mkdirSync(d, { recursive: true });

    const seeded = {
      ciSeen: [join(upState, "ci-seen.json"), JSON.stringify({ "example-org/api-oracle#99001": "20261130-120000-aa01" }, null, 2) + "\n"],
      fixPrSeen: [join(upState, "fix", "pr-seen.json"), JSON.stringify({ "example-org/api-oracle#77": { outcome: "closed-no-revoke", updatedAt: "2026-11-30T10:00:00Z" } }, null, 2) + "\n"],
      guardLedger: [join(upState, "guards", "ledger.json"), JSON.stringify({ findings: 12, guards: [{ id: "existing-ci-guard", category: "existing-ci-guard", priority: "P1", recurrence: 3, repos: ["example-org/api-oracle"], layer: "2-ci", guard_type: "test", guard: "keep check green", where: "test/config.test.mjs", fixRuns: [] }] }, null, 2) + "\n"],
      approvals: [join(upState, "guards", "approvals.json"), JSON.stringify({ "existing-ci-guard": { approvedAt: "2026-11-29T08:00:00Z", by: "maintainer" } }, null, 2) + "\n"],
      candidate: [join(upState, "guards", "candidates", "lesson-preupgrade-rule.json"), JSON.stringify({ id: "lesson-preupgrade-rule", category: "preupgrade-rule", priority: "P2", recurrence: 2, repos: ["example-org/api-oracle"], layer: "3-skill", guard_type: "skill-rule", guard: "document rule", where: "AGENTS.md", source: "lessons:2026-11-30" }, null, 2) + "\n"],
      queuedTicket: [join(upState, "queue", "20261130-120000-bb02.json"), JSON.stringify({ id: "20261130-120000-bb02", lane: "synthesis", repo: tmp, files: ["README.md"], question: "summary", createdAt: "2026-11-30T12:00:00Z" }, null, 2) + "\n"],
      ledger: [join(upState, "ledger.jsonl"), [
        JSON.stringify({ at: "2026-11-30T10:00:00Z", id: "20261130-100000-0001", lane: "pr-audit", provider: "openai", costUsd: 0.42 }),
        JSON.stringify({ at: "2026-11-30T11:00:00Z", id: "20261130-110000-0002", lane: "ci-triage", provider: "openai", costUsd: 0.18, prComment: "https://github.com/example-org/api-oracle/pull/1#issuecomment-1", as: "api-oracle[bot]" }),
        JSON.stringify({ at: "2026-11-30T12:00:00Z", id: "20261130-120000-0003", lane: "fix", guardId: "old-guard", provider: "anthropic", costUsd: 3.1 }),
      ].join("\n") + "\n"],
      nights: [join(upState, "lessons", "nights.json"), JSON.stringify({ "2026-11-30": { status: "landed", prNumber: 80, added: 1, referenced: 0, routed: [] } }, null, 2) + "\n"],
    };
    for (const [p, content] of Object.values(seeded)) writeFileSync(p, content);
    writeFileSync(join(upRuns, "global", "20261130-120000-cc03", "brief.md"), "# brief\n\nVERDICT: pre-upgrade brief\n");
    writeFileSync(join(upRuns, "global", "20261130-120000-cc03", "meta.json"), JSON.stringify({ id: "20261130-120000-cc03", lane: "synthesis", provider: "openai", costUsd: 0.05, read: false, createdAt: "2026-11-30T12:00:00Z", verdict: "pre-upgrade brief" }, null, 2) + "\n");

    const upEnv = makeEnv(upState, upRuns, upHome);
    assert.deepEqual(JSON.parse(runCli(["watch"], upEnv).stdout), []);
    const upStatus = JSON.parse(runCli(["status", "--json"], upEnv).stdout);
    assert.equal(upStatus.queue, 1, "existing queued ticket preserved");
    assert.equal(upStatus.unreadBriefs, 1, "existing unread brief preserved");
    const upReport = JSON.parse(runCli(["report", "2026-11"], upEnv).stdout);
    assert.equal(upReport.lanes["pr-audit"].runs, 1, "historical pr-audit ledger rows remain readable");
    assert.equal(upReport.lanes["ci-triage"].runs, 1, "historical ci-triage ledger rows remain readable");
    assert.equal(upReport.lanes.fix.runs, 1, "historical fix ledger rows remain readable");
    assert.equal(upReport.lanes.fix.retired, true, "the tombstoned fix lane is reported as retired");
    assert.equal(upReport.byProvider.anthropic, 3.1, "historical fix spend stays in provider totals");
    assert.match(runCli(["guards", "list"], upEnv).stdout, /existing-ci-guard/);
    assert.match(runCli(["lessons", "candidates"], upEnv).stdout, /lesson-preupgrade-rule/);
    const upBurn = JSON.parse(runCli(["burn-useful", "--dry-run", "--json"], upEnv).stdout);
    assert.equal(upBurn.planned.some((p) => p.lane === "pr-audit"), false);
    assert.deepEqual(readGhLog(), [], "upgrade read-only/watch/burn-useful CLI commands made zero gh calls");

    // The retired `oracle fix` refuses over pre-upgrade state without reading or touching it.
    runRetiredFix(["fix", "--auto", "--dry-run"], upEnv);
    runRetiredFix(["fix", "existing-ci-guard", "--approve"], upEnv);
    assert.deepEqual(readGhLog(), [], "retired fix commands made zero gh calls");
    for (const [name, [p, expected]] of Object.entries(seeded)) {
      assert.equal(readFileSync(p, "utf8"), expected, `pre-upgrade state file ${name} stayed byte-identical`);
    }

    // 3. Shipped `bin/oracle daemon` without ORACLE_NO_WATCH=1: config defaults alone prevent watchOnce/watchFixPrs/spawnAutoPass.
    const daemonStateDir = join(tmp, "daemon-state");
    const daemonRunsDir = join(tmp, "daemon-runs");
    mkdirSync(join(daemonStateDir, "guards"), { recursive: true });
    mkdirSync(join(daemonStateDir, "fix"), { recursive: true });
    mkdirSync(daemonRunsDir, { recursive: true });
    writeFileSync(join(daemonStateDir, "ci-seen.json"), seeded.ciSeen[1]);
    writeFileSync(join(daemonStateDir, "fix", "pr-seen.json"), seeded.fixPrSeen[1]);
    writeFileSync(join(daemonStateDir, "guards", "ledger.json"), seeded.guardLedger[1]);
    writeFileSync(join(daemonStateDir, "guards", "approvals.json"), seeded.approvals[1]);
    writeFileSync(join(daemonStateDir, "ledger.jsonl"), seeded.ledger[1]);
    const ghCallsBeforeDaemon = readGhLog().length;
    const daemonRes = await runDaemonOnce(makeEnv(daemonStateDir, daemonRunsDir, upHome, {
      ORACLE_NO_LESSONS: "1",
      ORACLE_NO_NIGHT_RESEARCH: "1",
      ORACLE_NO_BURN_USEFUL: "1",
    }));
    assert.match(daemonRes.stdout, /oracle daemon start .* · ci watch off · fix retired/);
    assert.equal(daemonRes.stderr.trim(), "", `unexpected daemon stderr: ${daemonRes.stderr}`);
    assert.equal(readGhLog().length, ghCallsBeforeDaemon, "shipped daemon made zero gh calls without ORACLE_NO_WATCH=1");
    assert.equal(readFileSync(join(daemonStateDir, "ci-seen.json"), "utf8"), seeded.ciSeen[1]);
    assert.equal(readFileSync(join(daemonStateDir, "guards", "approvals.json"), "utf8"), seeded.approvals[1]);
    assert.equal(readFileSync(join(daemonStateDir, "ledger.jsonl"), "utf8"), seeded.ledger[1]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
