import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  postDecision,
  postEligible,
  commentsPostedToday,
  pairRunWithPr,
  runFactsFrom,
  prFactsFrom,
  canonicalLogin,
  normalizeVerdictSignature,
  extractCommentVerdict,
  duplicatePrComment,
} from "../src/post-guard.mjs";
import { formatPrComment } from "../src/brief.mjs";
import { loadConfig } from "../src/config.mjs";
import { postAsApp } from "../src/run.mjs";
import { readQuotas } from "../src/quota.mjs";

const cfg = { comments: { enabled: true, lanes: ["ci-triage", "pr-audit"], onlyTrustedAuthors: true, appSlug: "api-oracle", appIdField: "A", appPrivateKeyField: "K" }, watch: { trustedAuthors: ["example-maintainer", "api-oracle[bot]"] } };
const repo = "example-org/api-oracle";
const trustedPr = { number: 9, state: "OPEN", author: "example-maintainer", headSha: "aaaa111", headRepo: repo, repo };
const sameRepoRun = { headRepo: repo, headSha: "aaaa111", headBranch: "claude/enable-app-comments", prNumbers: [9] };

test("pr-audit on an open PR by a trusted author is allowed on the live author, not the ticket's claim", () => {
  const d = postDecision({ cfg, ticket: { lane: "pr-audit", ghRepo: repo, pr: 9 }, pr: trustedPr });
  assert.equal(d.allowed, true);
  assert.equal(d.author, "example-maintainer");
});

test("a ticket that claims a trusted author is refused when the live PR author is not trusted", () => {
  const d = postDecision({ cfg, ticket: { lane: "pr-audit", ghRepo: repo, pr: 9, prAuthor: "example-maintainer" }, pr: { ...trustedPr, author: "stranger" } });
  assert.equal(d.allowed, false);
  assert.match(d.why, /author stranger not trusted/);
});

test("closed PRs, missing PRs, mismatched numbers and non-posting lanes are refused", () => {
  assert.equal(postDecision({ cfg, ticket: { lane: "pr-audit", ghRepo: repo, pr: 9 }, pr: { ...trustedPr, state: "MERGED" } }).allowed, false);
  assert.equal(postDecision({ cfg, ticket: { lane: "pr-audit", ghRepo: repo, pr: 9 }, pr: null }).allowed, false);
  assert.equal(postDecision({ cfg, ticket: { lane: "pr-audit", ghRepo: repo, pr: 9 }, pr: { ...trustedPr, number: 10 } }).allowed, false);
  assert.equal(postDecision({ cfg, ticket: { lane: "synthesis", ghRepo: repo, pr: 9 }, pr: trustedPr }).allowed, false);
  assert.equal(postDecision({ cfg: { ...cfg, comments: { ...cfg.comments, enabled: false } }, ticket: { lane: "pr-audit", ghRepo: repo, pr: 9 }, pr: trustedPr }).allowed, false);
});

test("ci-triage posts only when the run's head repository and head sha are the PR's own", () => {
  const ticket = { lane: "ci-triage", ghRepo: repo, pr: 9, runId: 41120979598 };
  assert.equal(postDecision({ cfg, ticket, pr: trustedPr, run: sameRepoRun }).allowed, true);
  assert.equal(postDecision({ cfg, ticket, pr: trustedPr, run: { ...sameRepoRun, prNumbers: [] } }).allowed, true, "GitHub omits pull_requests for some runs; identity still holds");
  assert.match(postDecision({ cfg, ticket, pr: trustedPr, run: null }).why, /not found/);
  assert.match(postDecision({ cfg, ticket, pr: trustedPr, run: { ...sameRepoRun, prNumbers: [12] } }).why, /other pull requests/);
  assert.match(postDecision({ cfg, ticket, pr: trustedPr, run: { ...sameRepoRun, headSha: "bbbb222" } }).why, /stale run: its head bbbb222 is not the PR head aaaa111/);
});

test("a fork run sharing a trusted PR's branch name is refused before any effect, even with a spoofed queued author", () => {
  const forkRun = { headRepo: "stranger/api-oracle", headSha: "cccc333", headBranch: "claude/enable-app-comments", prNumbers: [] };
  const d = postDecision({ cfg, ticket: { lane: "ci-triage", ghRepo: repo, pr: 9, runId: 1, prAuthor: "example-maintainer" }, pr: trustedPr, run: forkRun });
  assert.equal(d.allowed, false);
  assert.match(d.why, /head repository stranger\/api-oracle is not the PR head repository example-org\/api-oracle/);
});

test("a trusted author's own fork PR keeps its CI brief: the run's head is that PR's head", () => {
  const forkPr = { number: 14, state: "OPEN", author: "example-maintainer", headSha: "eeee555", headRepo: "example-maintainer/api-oracle", repo };
  const forkRun = { headRepo: "example-maintainer/api-oracle", headSha: "eeee555", headBranch: "fix/thing", prNumbers: [] };
  assert.equal(postDecision({ cfg, ticket: { lane: "ci-triage", ghRepo: repo, pr: 14, runId: 2 }, pr: forkPr, run: forkRun }).allowed, true);
  assert.equal(postDecision({ cfg, ticket: { lane: "ci-triage", ghRepo: repo, pr: 14, runId: 2 }, pr: { ...forkPr, author: "stranger" }, run: forkRun }).allowed, false);
});

test("the watcher pairs a run with a PR by identity: same head repository and head sha, and GitHub's list when it has one", () => {
  const candidates = [
    { number: 9, author: "example-maintainer", headSha: "aaaa111", headRepo: repo, labels: [] },
    { number: 12, author: "x", headSha: "dddd444", headRepo: repo, labels: [] },
    { number: 14, author: "example-maintainer", headSha: "eeee555", headRepo: "example-maintainer/api-oracle", labels: [] },
  ];
  assert.equal(pairRunWithPr({ run: sameRepoRun, candidates }).pr?.number, 9);
  assert.equal(pairRunWithPr({ run: { ...sameRepoRun, prNumbers: [12] }, candidates }).pr, undefined, "GitHub lists another PR for this run");
  assert.equal(pairRunWithPr({ run: { ...sameRepoRun, prNumbers: [] }, candidates }).pr?.number, 9, "no list from GitHub: identity alone pairs");
  assert.equal(pairRunWithPr({ run: { headRepo: "example-maintainer/api-oracle", headSha: "eeee555", prNumbers: [] }, candidates }).pr?.number, 14, "a fork run pairs with its own fork's PR");
  assert.deepEqual(pairRunWithPr({ run: { headRepo: "stranger/api-oracle", headSha: "aaaa111", prNumbers: [] }, candidates }), {}, "same branch name and even the same sha from another fork does not pair");
  assert.deepEqual(pairRunWithPr({ run: null, candidates }), {});
});

test("a run whose PR has moved to a newer head is reported stale, not paired and not treated as PR-less", () => {
  const candidates = [{ number: 9, author: "example-maintainer", headSha: "newer99", headRepo: repo, labels: [] }];
  const r = pairRunWithPr({ run: sameRepoRun, candidates });
  assert.equal(r.pr, undefined);
  assert.equal(r.stale?.number, 9);
  const d = postDecision({ cfg, ticket: { lane: "ci-triage", ghRepo: repo, pr: 9, runId: 3 }, pr: { ...trustedPr, headSha: "newer99" }, run: sameRepoRun });
  assert.equal(d.allowed, false);
  assert.match(d.why, /stale run: its head aaaa111 is not the PR head newer99/);
});

test("repository names compare case-insensitively and a fork is a different repository id", () => {
  assert.equal(pairRunWithPr({ run: { ...sameRepoRun, headRepo: "Example-Org/API-Oracle" }, candidates: [{ number: 9, headSha: "aaaa111", headRepo: repo }] }).pr?.number, 9);
  assert.equal(postDecision({ cfg, ticket: { lane: "ci-triage", ghRepo: repo, pr: 9, runId: 3 }, pr: trustedPr, run: { ...sameRepoRun, headRepo: "EXAMPLE-ORG/api-oracle" } }).allowed, true);
  assert.equal(runFactsFrom({ repository: { id: 1, full_name: repo }, head_repository: { id: 1, full_name: "Example-Org/api-oracle" }, head_sha: "x" }).fork, false);
  assert.equal(runFactsFrom({ repository: { id: 1 }, head_repository: { id: 2 }, head_sha: "x" }).fork, true);
  assert.equal(runFactsFrom({ head_sha: "x" }).fork, null);
});

test("App authors are matched in their REST spelling whichever way GitHub reports them", () => {
  assert.equal(canonicalLogin("app/api-oracle"), "api-oracle[bot]");
  assert.equal(canonicalLogin("api-oracle[bot]"), "api-oracle[bot]");
  assert.equal(canonicalLogin("example-maintainer"), "example-maintainer");
  assert.equal(canonicalLogin(undefined), "");
  const pr = prFactsFrom({ number: 1, state: "OPEN", author: { login: "app/api-oracle" }, headRefOid: "s", headRepository: { name: "api-oracle" }, headRepositoryOwner: { login: "example-org" } }, repo);
  assert.equal(postDecision({ cfg, ticket: { lane: "pr-audit", ghRepo: repo, pr: 1 }, pr }).allowed, true);
});

test("non-posting lanes and PR-less tickets are ineligible before any lookup", () => {
  assert.equal(postEligible(cfg, { lane: "synthesis", ghRepo: repo, pr: 9 }), false);
  assert.equal(postEligible(cfg, { lane: "ci-triage", ghRepo: repo }), false);
  assert.equal(postEligible(cfg, { lane: "ci-triage", ghRepo: repo, pr: 9 }), true);
  assert.equal(postEligible({ ...cfg, comments: { ...cfg.comments, enabled: false } }, { lane: "ci-triage", ghRepo: repo, pr: 9 }), false);
});

test("GitHub record shapes map onto the facts the guard reads", () => {
  const run = runFactsFrom({ head_repository: { full_name: repo }, head_sha: "aaaa111", head_branch: "b", pull_requests: [{ number: 9 }] });
  assert.deepEqual(run, { headRepo: repo, headSha: "aaaa111", headBranch: "b", prNumbers: [9], fork: null });
  const pr = prFactsFrom({ number: 9, state: "OPEN", author: { login: "example-maintainer" }, headRefOid: "aaaa111", headRepository: { name: "api-oracle" }, headRepositoryOwner: { login: "example-org" }, labels: [{ name: "x" }] }, repo);
  assert.deepEqual(pr, { number: 9, state: "OPEN", author: "example-maintainer", headSha: "aaaa111", headRepo: repo, repo, labels: ["x"] });
  assert.equal(runFactsFrom(null), null);
  assert.equal(prFactsFrom(null, repo), null);
});

// Final-effect evidence with recorders: a forbidden case reads no credential,
// mints no token and posts nothing; an allowed case posts exactly once to the
// ticket's PR with the App token.
function recorders() {
  const calls = { credentials: 0, mint: 0, post: [], ledger: [] };
  return {
    calls,
    deps: {
      credentials: () => { calls.credentials++; return { appId: "1", pem: "not-a-key" }; },
      mint: async () => { calls.mint++; return { token: "ghs_test" }; },
      post: async (a) => { calls.post.push(a); return `https://github.com/${a.ghRepo}/pull/${a.number}#issuecomment-1`; },
      ledger: (e) => calls.ledger.push(e),
    },
  };
}
const briefDir = mkdtempSync(join(tmpdir(), "oracle-brief-"));
writeFileSync(join(briefDir, "brief.md"), "# brief\n\nfinding one\n");
const meta = { id: "t1", lane: "ci-triage", provider: "openai", model: "m", costUsd: 0.01 };

test("forbidden: a fork run that is not the PR's own is refused before credentials, token or POST", async () => {
  const { calls, deps } = recorders();
  const ticket = { id: "t1", lane: "ci-triage", ghRepo: repo, pr: 9, runId: 1, prAuthor: "example-maintainer" };
  const live = () => ({ pr: trustedPr, run: { headRepo: "stranger/api-oracle", headSha: "cccc333", headBranch: "claude/enable-app-comments", prNumbers: [] } });
  const r = await postAsApp(cfg, ticket, meta, briefDir, { ...deps, live });
  assert.match(r.skipped, /head repository stranger\/api-oracle/);
  assert.equal(calls.credentials, 0);
  assert.equal(calls.mint, 0);
  assert.equal(calls.post.length, 0);
  assert.equal(calls.ledger.length, 1);
  assert.equal(calls.ledger[0].postGuard, "refused");
});

test("allowed: a same-repo run associated with a trusted PR posts once, to that PR, with the App token", async () => {
  const { calls, deps } = recorders();
  const ticket = { id: "t2", lane: "ci-triage", ghRepo: repo, pr: 9, runId: 2 };
  const live = () => ({ pr: trustedPr, run: sameRepoRun });
  const r = await postAsApp(cfg, ticket, meta, briefDir, { ...deps, live });
  assert.equal(r.pr, 9);
  assert.match(r.url, /pull\/9#issuecomment/);
  assert.equal(calls.credentials, 1);
  assert.equal(calls.mint, 1);
  assert.equal(calls.post.length, 1);
  assert.equal(calls.post[0].ghRepo, repo);
  assert.equal(calls.post[0].number, 9);
  assert.equal(calls.post[0].token, "ghs_test");
  assert.match(calls.post[0].body, /api-oracle ci-triage/);
  assert.deepEqual(calls.ledger.map((e) => e.postGuard ?? e.as), ["allowed", "api-oracle[bot]"]);
});

test("daily comment cap: postAsApp refuses before credentials, token or POST once comments.dailyCap is reached for the UTC day", async () => {
  const realCfg = loadConfig();
  assert.equal(realCfg.comments.enabled, false, "2026-12-01b pruning disables api-oracle[bot] PR comments by default");
  assert.deepEqual(realCfg.comments.lanes, [], "2026-12-01b pruning empties comments.lanes");
  assert.equal(postEligible(realCfg, { lane: "ci-triage", ghRepo: repo, pr: 9 }), false);
  assert.equal(postEligible(realCfg, { lane: "pr-audit", ghRepo: repo, pr: 9 }), false);
  assert.equal(realCfg.comments.dailyCap, 20);
  const now = new Date("2026-11-06T18:00:00Z");
  const cappedCfg = { ...cfg, comments: { ...cfg.comments, dailyCap: 2 } };
  const entries = [
    { at: "2026-11-05T23:59:59Z", lane: "pr-audit", prComment: "https://github.com/example-org/api-oracle/pull/1#issuecomment-1", as: "api-oracle[bot]" },
    { at: "2026-11-06T02:00:00Z", lane: "pr-audit", prComment: "https://github.com/example-org/api-oracle/pull/9#issuecomment-2", as: "api-oracle[bot]" },
    { at: "2026-11-06T03:00:00Z", lane: "ci-triage", postGuard: "refused", why: "stale run" },
    { at: "2026-11-06T04:00:00Z", lane: "ci-triage", prComment: "https://github.com/example-org/api-oracle/pull/9#issuecomment-3", as: "api-oracle[bot]" },
  ];
  assert.equal(commentsPostedToday(entries, now), 2, "counts only today's posted App comments");

  // Under the cap (1 posted today), posting still succeeds.
  const okRec = recorders();
  const okRes = await postAsApp(cappedCfg, { id: "t-under", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, { ...okRec.deps, live: () => ({ pr: trustedPr, run: null }), entries: () => entries.slice(0, 2), now });
  assert.equal(okRes.pr, 9);
  assert.equal(okRec.calls.post.length, 1);

  // At the cap (2 posted today), refused before reading credentials or minting a token.
  const capRec = recorders();
  const capRes = await postAsApp(cappedCfg, { id: "t-capped", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, { ...capRec.deps, live: () => ({ pr: trustedPr, run: null }), entries: () => entries, now });
  assert.match(capRes.skipped, /daily comment cap: 2 of comments\.dailyCap 2 posted today/);
  assert.equal(capRec.calls.credentials, 0);
  assert.equal(capRec.calls.mint, 0);
  assert.equal(capRec.calls.post.length, 0);
  assert.equal(capRec.calls.ledger.length, 1);
  assert.equal(capRec.calls.ledger[0].postGuard, "refused");
});

test("an ineligible ticket returns null with no lookup, no ledger line and no effect, as before the guard", async () => {
  const { calls, deps } = recorders();
  let lookups = 0;
  const r = await postAsApp(cfg, { id: "t4", lane: "synthesis", repo: "/x" }, meta, briefDir, { ...deps, live: () => { lookups++; return { pr: null, run: null }; } });
  assert.equal(r, null);
  assert.equal(lookups, 0);
  assert.equal(calls.ledger.length, 0);
  assert.equal(calls.mint + calls.post.length + calls.credentials, 0);
});

test("allowed on live facts only: when the lookup fails the guard refuses and nothing is sent", async () => {
  const { calls, deps } = recorders();
  const r = await postAsApp(cfg, { id: "t3", lane: "pr-audit", ghRepo: repo, pr: 9, prAuthor: "example-maintainer" }, meta, briefDir, { ...deps, live: () => ({ pr: null, run: null }) });
  assert.match(r.skipped, /not found/);
  assert.equal(calls.mint + calls.post.length + calls.credentials, 0);
});

test("concurrent postAsApp drains at 19/20 comments: atomic reservation posts #20, refuses #21 before credentials/JWT/POST, and releases on post failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oracle-comment-quota-"));
  try {
    const now = new Date("2026-11-06T18:00:00Z");
    const cappedCfg = { ...cfg, comments: { ...cfg.comments, dailyCap: 20 } };
    const quotasFile = join(dir, "quotas.json");
    const ledgerFile = join(dir, "ledger.jsonl");
    for (let i = 1; i <= 19; i++) {
      appendFileSync(ledgerFile, JSON.stringify({ at: `2026-11-06T0${Math.floor(i / 3)}:${String(i).padStart(2, "0")}:00Z`, id: `seed-${i}`, lane: "pr-audit", prComment: `https://x/${i}`, as: "api-oracle[bot]" }) + "\n");
    }
    const readEntries = () => readFileSync(ledgerFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const writeEntry = (e) => appendFileSync(ledgerFile, JSON.stringify({ at: now.toISOString(), ...e }) + "\n");

    let credReads = 0;
    let mintCalls = 0;
    let postCalls = 0;
    const mkDeps = () => ({
      live: () => ({ pr: trustedPr, run: null }),
      credentials: () => { credReads += 1; return { appId: "5650832", pem: "KEY" }; },
      mint: async () => { mintCalls += 1; await new Promise((r) => setTimeout(r, 30)); return { token: "ghs_test" }; },
      post: async ({ number }) => { postCalls += 1; await new Promise((r) => setTimeout(r, 20)); return `https://github.com/${repo}/pull/${number}#issuecomment-20`; },
      ledger: writeEntry,
      entries: readEntries,
      quotasFile,
      now,
    });

    const [r1, r2] = await Promise.all([
      postAsApp(cappedCfg, { id: "race-a", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, mkDeps()),
      postAsApp(cappedCfg, { id: "race-b", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, mkDeps()),
    ]);
    const posted = [r1, r2].filter((r) => r?.url);
    const skipped = [r1, r2].filter((r) => r?.skipped);
    assert.equal(posted.length, 1, "exactly one concurrent writer posts the 20th comment");
    assert.equal(skipped.length, 1, "concurrent 21st writer is refused");
    assert.match(skipped[0].skipped, /daily comment cap: 20 of comments\.dailyCap 20 posted today/);
    assert.equal(credReads, 1, "refused concurrent writer never reads App credentials");
    assert.equal(mintCalls, 1, "refused concurrent writer never mints an App JWT");
    assert.equal(postCalls, 1, "refused concurrent writer never sends a POST");
    assert.equal(commentsPostedToday(readEntries(), now), 20);
    assert.deepEqual(readQuotas(quotasFile).comments, [], "committed slot is removed atomically once ledgered");

    // Failed POST releases its reserved slot so a retry can still post within the cap.
    const failQuotas = join(dir, "quotas-fail.json");
    const failLedger = join(dir, "ledger-fail.jsonl");
    for (let i = 1; i <= 19; i++) {
      appendFileSync(failLedger, JSON.stringify({ at: "2026-11-06T01:00:00Z", id: `f-${i}`, lane: "pr-audit", prComment: `https://x/${i}`, as: "api-oracle[bot]" }) + "\n");
    }
    const readFail = () => readFileSync(failLedger, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const writeFail = (e) => appendFileSync(failLedger, JSON.stringify({ at: now.toISOString(), ...e }) + "\n");
    const errRes = await postAsApp(cappedCfg, { id: "fail-20", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, {
      live: () => ({ pr: trustedPr, run: null }),
      credentials: () => ({ appId: "5650832", pem: "KEY" }),
      mint: async () => ({ token: "ghs_test" }),
      post: async () => { throw new Error("502 Bad Gateway"); },
      ledger: writeFail,
      entries: readFail,
      quotasFile: failQuotas,
      now,
    });
    assert.equal(errRes.error, "502 Bad Gateway");
    assert.deepEqual(readQuotas(failQuotas).comments, [], "failed post releases its quota reservation");
    const retryRes = await postAsApp(cappedCfg, { id: "retry-20", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, {
      live: () => ({ pr: trustedPr, run: null }),
      credentials: () => ({ appId: "5650832", pem: "KEY" }),
      mint: async () => ({ token: "ghs_test" }),
      post: async () => `https://github.com/${repo}/pull/9#issuecomment-retry-20`,
      ledger: writeFail,
      entries: readFail,
      quotasFile: failQuotas,
      now,
    });
    assert.match(retryRes.url, /issuecomment-retry-20/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delayed live writers (>10m), dead-PID reclamation, and UTC midnight rollover preserve comments.dailyCap without premature eviction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oracle-comment-rollover-"));
  try {
    // 1. Live writer delayed 10 minutes in token minting retains its slot; dead-PID reservations are reclaimed.
    let clock = new Date("2026-11-06T12:00:00Z");
    const capped20 = { ...cfg, comments: { ...cfg.comments, dailyCap: 20 } };
    const delayQuotas = join(dir, "delay-quotas.json");
    const delayLedger = join(dir, "delay-ledger.jsonl");
    for (let i = 1; i <= 19; i++) {
      appendFileSync(delayLedger, JSON.stringify({ at: "2026-11-06T08:00:00Z", id: `d-${i}`, lane: "pr-audit", prComment: `https://x/${i}`, as: "api-oracle[bot]" }) + "\n");
    }
    const readDelay = () => readFileSync(delayLedger, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const writeDelay = (e) => appendFileSync(delayLedger, JSON.stringify({ at: clock.toISOString(), ...e }) + "\n");

    let releaseMintA;
    let mintAEnteredResolve;
    const mintAEntered = new Promise((r) => { mintAEnteredResolve = r; });
    const mintAGate = new Promise((r) => { releaseMintA = r; });
    let workerBCreds = 0;
    let workerBMints = 0;
    let workerBPosts = 0;

    const workerAPromise = postAsApp(capped20, { id: "delayed-a", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, {
      live: () => ({ pr: trustedPr, run: null }),
      credentials: () => ({ appId: "5650832", pem: "KEY" }),
      mint: async () => { mintAEnteredResolve(); await mintAGate; return { token: "ghs_delayed_a" }; },
      post: async () => `https://github.com/${repo}/pull/9#issuecomment-delayed-20`,
      ledger: writeDelay,
      entries: readDelay,
      quotasFile: delayQuotas,
      now: () => clock,
      pid: 4101,
      isAlive: (p) => p === 4101 || p === 4102,
    });
    await mintAEntered;

    // Advance 10 minutes (past the removed 5-minute TTL) while PID 4101 is still alive.
    clock = new Date("2026-11-06T12:10:00Z");
    const workerBRes = await postAsApp(capped20, { id: "contender-b", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, {
      live: () => ({ pr: trustedPr, run: null }),
      credentials: () => { workerBCreds += 1; return { appId: "5650832", pem: "KEY" }; },
      mint: async () => { workerBMints += 1; return { token: "ghs_b" }; },
      post: async () => { workerBPosts += 1; return `https://github.com/${repo}/pull/9#issuecomment-21`; },
      ledger: writeDelay,
      entries: readDelay,
      quotasFile: delayQuotas,
      now: () => clock,
      pid: 4102,
      isAlive: (p) => p === 4101 || p === 4102,
    });
    assert.match(workerBRes.skipped, /daily comment cap: 20 of comments\.dailyCap 20 posted today/);
    assert.equal(workerBCreds + workerBMints + workerBPosts, 0, "delayed live reservation prevented contender B from reading creds, minting, or posting");

    releaseMintA();
    const workerARes = await workerAPromise;
    assert.match(workerARes.url, /issuecomment-delayed-20/);
    assert.equal(commentsPostedToday(readDelay(), clock), 20);
    assert.deepEqual(readQuotas(delayQuotas).comments, []);

    // Dead holder PID is reclaimed automatically so crashed workers do not wedge capacity.
    const deadQuotas = join(dir, "dead-quotas.json");
    const deadLedger = join(dir, "dead-ledger.jsonl");
    for (let i = 1; i <= 19; i++) {
      appendFileSync(deadLedger, JSON.stringify({ at: "2026-11-06T08:00:00Z", id: `x-${i}`, lane: "pr-audit", prComment: `https://x/${i}`, as: "api-oracle[bot]" }) + "\n");
    }
    writeFileSync(deadQuotas, JSON.stringify({ comments: [{ token: "crashed-slot", id: "crashed-slot", pid: 999991, day: "2026-11-06", at: Date.parse("2026-11-06T11:59:00Z") }], fixPrs: [] }) + "\n");
    const reclaimRes = await postAsApp(capped20, { id: "reclaim-20", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, {
      live: () => ({ pr: trustedPr, run: null }),
      credentials: () => ({ appId: "5650832", pem: "KEY" }),
      mint: async () => ({ token: "ghs_reclaim" }),
      post: async () => `https://github.com/${repo}/pull/9#issuecomment-reclaimed-20`,
      ledger: (e) => appendFileSync(deadLedger, JSON.stringify({ at: clock.toISOString(), ...e }) + "\n"),
      entries: () => readFileSync(deadLedger, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
      quotasFile: deadQuotas,
      now: () => clock,
      pid: 4103,
      isAlive: (p) => p === 4103,
    });
    assert.match(reclaimRes.url, /issuecomment-reclaimed-20/);
    assert.deepEqual(readQuotas(deadQuotas).comments, []);

    // 2. UTC midnight rollover (23:59:59Z -> 00:00:02Z): prior-day live writer holds capacity against Day-2 burst so Day 2 never exceeds cap.
    let rollClock = new Date("2026-11-06T23:59:59Z");
    const capped2 = { ...cfg, comments: { ...cfg.comments, dailyCap: 2 } };
    const rollQuotas = join(dir, "roll-quotas.json");
    const rollLedger = join(dir, "roll-ledger.jsonl");
    writeFileSync(rollLedger, "");
    const readRoll = () => readFileSync(rollLedger, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const writeRoll = (e) => appendFileSync(rollLedger, JSON.stringify({ at: rollClock.toISOString(), ...e }) + "\n");

    let releaseRollA;
    let rollAEnteredResolve;
    const rollAEntered = new Promise((r) => { rollAEnteredResolve = r; });
    const rollAGate = new Promise((r) => { releaseRollA = r; });
    let day2Posts = 0;

    const rollWorkerA = postAsApp(capped2, { id: "roll-a", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, {
      live: () => ({ pr: trustedPr, run: null }),
      credentials: () => ({ appId: "5650832", pem: "KEY" }),
      mint: async () => { rollAEnteredResolve(); await rollAGate; return { token: "ghs_roll_a" }; },
      post: async () => { day2Posts += 1; return `https://github.com/${repo}/pull/9#issuecomment-roll-a`; },
      ledger: writeRoll,
      entries: readRoll,
      quotasFile: rollQuotas,
      now: () => rollClock,
      pid: 5101,
      isAlive: (p) => p >= 5101 && p <= 5103,
    });
    await rollAEntered;

    // Cross UTC midnight into 2026-11-07 while rollWorkerA is still minting.
    rollClock = new Date("2026-11-07T00:00:01Z");
    const day2First = await postAsApp(capped2, { id: "day2-1", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, {
      live: () => ({ pr: trustedPr, run: null }),
      credentials: () => ({ appId: "5650832", pem: "KEY" }),
      mint: async () => ({ token: "ghs_d2_1" }),
      post: async () => { day2Posts += 1; return `https://github.com/${repo}/pull/9#issuecomment-day2-1`; },
      ledger: writeRoll,
      entries: readRoll,
      quotasFile: rollQuotas,
      now: () => rollClock,
      pid: 5102,
      isAlive: (p) => p >= 5101 && p <= 5103,
    });
    assert.match(day2First.url, /issuecomment-day2-1/);

    let day2SecondCreds = 0;
    const day2Second = await postAsApp(capped2, { id: "day2-2", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, {
      live: () => ({ pr: trustedPr, run: null }),
      credentials: () => { day2SecondCreds += 1; return { appId: "5650832", pem: "KEY" }; },
      mint: async () => ({ token: "ghs_d2_2" }),
      post: async () => { day2Posts += 1; return `https://github.com/${repo}/pull/9#issuecomment-day2-2`; },
      ledger: writeRoll,
      entries: readRoll,
      quotasFile: rollQuotas,
      now: () => rollClock,
      pid: 5103,
      isAlive: (p) => p >= 5101 && p <= 5103,
    });
    assert.match(day2Second.skipped, /daily comment cap: 2 of comments\.dailyCap 2 posted today/);
    assert.equal(day2SecondCreds, 0, "prior-day in-flight writer held the 2nd Day-2 slot");

    rollClock = new Date("2026-11-07T00:00:02Z");
    releaseRollA();
    const rollARes = await rollWorkerA;
    assert.match(rollARes.url, /issuecomment-roll-a/);
    assert.equal(day2Posts, 2, "Day 2 published exactly 2 comments (cap = 2), never 3");
    assert.equal(commentsPostedToday(readRoll(), rollClock), 2);
    assert.deepEqual(readQuotas(rollQuotas).comments, []);

    // 3. Pre-publication revalidation refuses before POST if Day 2 already reached cap while writer A crossed midnight.
    let prefillClock = new Date("2026-11-06T23:59:59Z");
    const prefillQuotas = join(dir, "prefill-quotas.json");
    const prefillLedger = join(dir, "prefill-ledger.jsonl");
    writeFileSync(prefillLedger, "");
    const readPrefill = () => readFileSync(prefillLedger, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const writePrefill = (e) => appendFileSync(prefillLedger, JSON.stringify({ at: prefillClock.toISOString(), ...e }) + "\n");
    let prefillPosts = 0;
    const prefillRes = await postAsApp(capped2, { id: "prefill-a", lane: "pr-audit", ghRepo: repo, pr: 9 }, meta, briefDir, {
      live: () => ({ pr: trustedPr, run: null }),
      credentials: () => ({ appId: "5650832", pem: "KEY" }),
      mint: async () => {
        prefillClock = new Date("2026-11-07T00:00:02Z");
        appendFileSync(prefillLedger, JSON.stringify({ at: "2026-11-07T00:00:01Z", id: "ext-1", lane: "pr-audit", prComment: "https://x/e1", as: "api-oracle[bot]" }) + "\n");
        appendFileSync(prefillLedger, JSON.stringify({ at: "2026-11-07T00:00:01Z", id: "ext-2", lane: "pr-audit", prComment: "https://x/e2", as: "api-oracle[bot]" }) + "\n");
        return { token: "ghs_prefill" };
      },
      post: async () => { prefillPosts += 1; return `https://github.com/${repo}/pull/9#issuecomment-never`; },
      ledger: writePrefill,
      entries: readPrefill,
      quotasFile: prefillQuotas,
      now: () => prefillClock,
      pid: 6101,
      isAlive: (p) => p === 6101,
    });
    assert.match(prefillRes.skipped, /daily comment cap: 2 of comments\.dailyCap 2 posted today/);
    assert.equal(prefillPosts, 0, "revalidate() aborted publication before POST once Day 2 was already at cap");
    assert.deepEqual(readQuotas(prefillQuotas).comments, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ci-triage comment dedupe authenticates App author, distinguishes findings, and proves production HTTP transport", async () => {
  const sigA = normalizeVerdictSignature("VERDICT: Trailing whitespace in PR #914 at 2026-11-24T10:00:00Z (abc1234) failed.");
  const sigB = normalizeVerdictSignature("VERDICT: Trailing whitespace in PR #999 at 2026-11-25T01:02:03Z (def5678) failed");
  assert.equal(sigA.sig, sigB.sig);
  assert.ok(sigA.sig.length === 12);

  // Leading bullet/quote markers still dedupe while diagnostic operators remain distinct.
  const bulletDash = normalizeVerdictSignature("VERDICT: Lint failed.\nFINDINGS:\n- src/check.mjs:10 — PR #12 failed at abc1234\n");
  const bulletStar = normalizeVerdictSignature("VERDICT: Lint failed.\nFINDINGS:\n* src/check.mjs:10 — PR #99 failed at def5678\n");
  assert.equal(bulletDash.sig, bulletStar.sig);

  const briefEq = "# ci-triage · eq\n\nVERDICT: Lint check failed.\n\nFINDINGS:\n- [high] src/check.mjs:10 — Unexpected use of '=='\n\nSKIPPED: nothing\n";
  const briefNeq = "# ci-triage · neq\n\nVERDICT: Lint check failed.\n\nFINDINGS:\n- [high] src/check.mjs:10 — Unexpected use of '!='\n\nSKIPPED: nothing\n";
  const briefGt = "# ci-triage · gt\n\nVERDICT: Comparison check failed.\n\nFINDINGS:\n- [high] src/check.mjs:10 — Assertion failed: a > b\n\nSKIPPED: nothing\n";
  const briefLt = "# ci-triage · lt\n\nVERDICT: Comparison check failed.\n\nFINDINGS:\n- [high] src/check.mjs:10 — Assertion failed: a < b\n\nSKIPPED: nothing\n";
  assert.notEqual(normalizeVerdictSignature(briefEq).sig, normalizeVerdictSignature(briefNeq).sig);
  assert.notEqual(normalizeVerdictSignature(briefGt).sig, normalizeVerdictSignature(briefLt).sig);
  assert.equal(duplicatePrComment({
    lane: "ci-triage",
    body: formatPrComment({ id: "op-2", lane: "ci-triage", provider: "openai", model: "gpt-6.1-sol", costUsd: 0.01 }, briefNeq),
    expectedBot: "api-oracle[bot]",
    existingComments: [{
      body: formatPrComment({ id: "op-1", lane: "ci-triage", provider: "openai", model: "gpt-6.1-sol", costUsd: 0.01 }, briefEq),
      user: { login: "api-oracle[bot]", type: "Bot" },
    }],
  }).duplicate, false);

  const briefText = "# ci-triage · c1\n\nVERDICT: Trailing whitespace in proof Markdown caused the verifier gate to fail.\n\nFINDINGS:\n- [low] proof/a.md:1 — trailing space\n\nSKIPPED: nothing\n";
  const briefSameDifferentFindings = "# ci-triage · c1b\n\nVERDICT: Trailing whitespace in proof Markdown caused the verifier gate to fail.\n\nFINDINGS:\n- [high] docs/b.md:42 — missing verifier gate\n\nSKIPPED: nothing\n";
  const commentA = formatPrComment({ id: "c1", lane: "ci-triage", provider: "openai", model: "gpt-6.1-sol", costUsd: 0.01 }, briefText);
  const commentB = formatPrComment({ id: "c2", lane: "ci-triage", provider: "openai", model: "gpt-6.1-sol", costUsd: 0.01 }, briefText);
  const commentDiffFindings = formatPrComment({ id: "c2b", lane: "ci-triage", provider: "openai", model: "gpt-6.1-sol", costUsd: 0.01 }, briefSameDifferentFindings);
  assert.match(commentA, /<!-- api-oracle sig [0-9a-f]{12} -->/);
  assert.equal(extractCommentVerdict(commentA), "Trailing whitespace in proof Markdown caused the verifier gate to fail.");
  assert.notEqual(normalizeVerdictSignature(briefText).sig, normalizeVerdictSignature(briefSameDifferentFindings).sig);

  // Matches authentic App bot comments (both marker-tagged and legacy markerless), ignores forged non-App commenters and missing expectedBot.
  const legacyComment = commentA.replace(/<!-- api-oracle sig [0-9a-f]{12} -->\n/, "");
  const authenticUser = { login: "api-oracle[bot]", type: "Bot" };
  const dupViaMarker = duplicatePrComment({
    lane: "ci-triage",
    body: commentB,
    expectedBot: "api-oracle[bot]",
    existingComments: [{ body: commentA, user: authenticUser, html_url: "https://github.com/example-org/api-oracle/pull/9#issuecomment-100" }],
  });
  assert.equal(dupViaMarker.duplicate, true);
  assert.equal(dupViaMarker.priorUrl, "https://github.com/example-org/api-oracle/pull/9#issuecomment-100");
  const dupViaLegacy = duplicatePrComment({
    lane: "ci-triage",
    body: commentB,
    expectedBot: "api-oracle[bot]",
    existingComments: [{ body: legacyComment, user: authenticUser, html_url: "https://github.com/example-org/api-oracle/pull/9#issuecomment-99" }],
  });
  assert.equal(dupViaLegacy.duplicate, true);

  // Unauthenticated commenter with exact copied markers/body cannot suppress genuine App output.
  assert.equal(duplicatePrComment({
    lane: "ci-triage",
    body: commentB,
    expectedBot: "api-oracle[bot]",
    existingComments: [{ body: commentA, user: { login: "stranger", type: "User" } }],
  }).duplicate, false);
  // Spoofed login with type "User" or omitted expectedBot fails closed (no suppression).
  assert.equal(duplicatePrComment({
    lane: "ci-triage",
    body: commentB,
    expectedBot: "api-oracle[bot]",
    existingComments: [{ body: commentA, user: { login: "api-oracle[bot]", type: "User" } }],
  }).duplicate, false);
  assert.equal(duplicatePrComment({
    lane: "ci-triage",
    body: commentB,
    existingComments: [{ body: commentA, user: authenticUser }],
  }).duplicate, false);

  // Same verdict with different FINDINGS or different verdict, and pr-audit lane, are not suppressed.
  assert.equal(duplicatePrComment({
    lane: "ci-triage",
    body: commentDiffFindings,
    expectedBot: "api-oracle[bot]",
    existingComments: [{ body: commentA, user: authenticUser }],
  }).duplicate, false);
  const different = formatPrComment({ id: "c3", lane: "ci-triage", provider: "openai", model: "gpt-6.1-sol", costUsd: 0.01 }, "VERDICT: New test registry mismatch in test/foo.test.mjs.\n");
  assert.equal(duplicatePrComment({
    lane: "ci-triage",
    body: different,
    expectedBot: "api-oracle[bot]",
    existingComments: [{ body: commentA, user: authenticUser }],
  }).duplicate, false);
  const prAuditComment = formatPrComment({ id: "p1", lane: "pr-audit", provider: "openai", model: "gpt-6.1-sol", costUsd: 0.01 }, briefText);
  assert.doesNotMatch(prAuditComment, /<!-- api-oracle sig/);
  assert.equal(postDecision({ cfg, ticket: { lane: "pr-audit", ghRepo: repo, pr: 9 }, pr: trustedPr, existingComments: [{ body: commentA, user: authenticUser }], body: prAuditComment }).allowed, true);

  // End-to-end production-path proof over loopback HTTP with real RS256 App JWT minting (`installationToken`) and real `commentOnPr`:
  // 1) Forged comment with matching markers/sig is ignored and real `api-oracle[bot]` comment is POSTed;
  // 2) Second identical report sees authentic `api-oracle[bot]` comment and refuses BEFORE credentials/token/POST;
  // 3) Third report with matching verdict summary but different FINDINGS is NOT suppressed and POSTs cleanly.
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const serverComments = [
    { id: 501, body: commentA, user: { login: "stranger", type: "User" }, html_url: "https://github.com/example-org/api-oracle/pull/9#issuecomment-501" },
  ];
  let installationsHits = 0;
  let accessTokenHits = 0;
  let postCommentHits = 0;
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString("utf8");
    if (req.method === "GET" && req.url === "/app/installations?per_page=100") {
      installationsHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 777, account: { login: "example-org" } }]));
      return;
    }
    if (req.method === "POST" && req.url === "/app/installations/777/access_tokens") {
      accessTokenHits += 1;
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ token: `ghs_loopback_${accessTokenHits}`, expires_at: "2099-01-01T00:00:00Z" }));
      return;
    }
    if (req.method === "POST" && req.url === "/repos/example-org/api-oracle/issues/9/comments") {
      assert.equal(req.headers.authorization, `Bearer ghs_loopback_${accessTokenHits}`);
      const parsed = JSON.parse(bodyStr);
      postCommentHits += 1;
      const id = 600 + postCommentHits;
      const created = {
        id,
        body: parsed.body,
        user: { login: "api-oracle[bot]", type: "Bot" },
        html_url: `https://github.com/example-org/api-oracle/pull/9#issuecomment-${id}`,
      };
      serverComments.push(created);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify(created));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((res) => srv.listen(0, "127.0.0.1", res));
  const apiBase = `http://127.0.0.1:${srv.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "oracle-dup-ci-"));
  try {
    const ledgerEvents = [];
    let credReads = 0;
    const creds = () => { credReads += 1; return { appId: "5650832", pem }; };

    writeFileSync(join(dir, "brief.md"), briefText);
    const first = await postAsApp(cfg, { id: "e2e-1", lane: "ci-triage", ghRepo: repo, pr: 9, runId: 2 }, { id: "e2e-1", lane: "ci-triage", provider: "openai", model: "gpt-6.1-sol", costUsd: 0.01 }, dir, {
      apiBase,
      credentials: creds,
      live: () => ({ pr: trustedPr, run: sameRepoRun, comments: [...serverComments] }),
      ledger: (e) => ledgerEvents.push(e),
    });
    assert.equal(first.url, "https://github.com/example-org/api-oracle/pull/9#issuecomment-601");
    assert.equal(credReads, 1);
    assert.equal(installationsHits, 1);
    assert.equal(accessTokenHits, 1);
    assert.equal(postCommentHits, 1);

    // Second identical ci-triage report sees authentic api-oracle[bot] comment -> suppressed at $0 before creds/JWT/POST.
    writeFileSync(join(dir, "brief.md"), "# ci-triage · e2e-2\n\nVERDICT: Trailing whitespace in proof Markdown caused the verifier gate to fail.\n\nFINDINGS:\n- [low] proof/a.md:1 — trailing space\n\nSKIPPED: nothing\n");
    const second = await postAsApp(cfg, { id: "e2e-2", lane: "ci-triage", ghRepo: repo, pr: 9, runId: 2 }, { id: "e2e-2", lane: "ci-triage", provider: "openai", model: "gpt-6.1-sol", costUsd: 0.01 }, dir, {
      apiBase,
      credentials: () => { throw new Error("must not read credentials on genuine duplicate"); },
      live: () => ({ pr: trustedPr, run: sameRepoRun, comments: [...serverComments] }),
      ledger: (e) => ledgerEvents.push(e),
    });
    assert.match(second.skipped, /duplicate ci-triage comment already posted on PR #9/);
    assert.equal(installationsHits, 1);
    assert.equal(accessTokenHits, 1);
    assert.equal(postCommentHits, 1);

    // Third run with same VERDICT summary but distinct FINDINGS still publishes.
    writeFileSync(join(dir, "brief.md"), briefSameDifferentFindings);
    const third = await postAsApp(cfg, { id: "e2e-3", lane: "ci-triage", ghRepo: repo, pr: 9, runId: 2 }, { id: "e2e-3", lane: "ci-triage", provider: "openai", model: "gpt-6.1-sol", costUsd: 0.01 }, dir, {
      apiBase,
      credentials: creds,
      live: () => ({ pr: trustedPr, run: sameRepoRun, comments: [...serverComments] }),
      ledger: (e) => ledgerEvents.push(e),
    });
    assert.equal(third.url, "https://github.com/example-org/api-oracle/pull/9#issuecomment-602");
    assert.equal(postCommentHits, 2);

    // Fourth & fifth runs: identical VERDICT + same file/line, differing only by '==' vs '!=' operator, both publish.
    writeFileSync(join(dir, "brief.md"), briefEq);
    const fourth = await postAsApp(cfg, { id: "e2e-4", lane: "ci-triage", ghRepo: repo, pr: 9, runId: 2 }, { id: "e2e-4", lane: "ci-triage", provider: "openai", model: "gpt-6.1-sol", costUsd: 0.01 }, dir, {
      apiBase,
      credentials: creds,
      live: () => ({ pr: trustedPr, run: sameRepoRun, comments: [...serverComments] }),
      ledger: (e) => ledgerEvents.push(e),
    });
    assert.equal(fourth.url, "https://github.com/example-org/api-oracle/pull/9#issuecomment-603");
    assert.equal(postCommentHits, 3);

    writeFileSync(join(dir, "brief.md"), briefNeq);
    const fifth = await postAsApp(cfg, { id: "e2e-5", lane: "ci-triage", ghRepo: repo, pr: 9, runId: 2 }, { id: "e2e-5", lane: "ci-triage", provider: "openai", model: "gpt-6.1-sol", costUsd: 0.01 }, dir, {
      apiBase,
      credentials: creds,
      live: () => ({ pr: trustedPr, run: sameRepoRun, comments: [...serverComments] }),
      ledger: (e) => ledgerEvents.push(e),
    });
    assert.equal(fifth.url, "https://github.com/example-org/api-oracle/pull/9#issuecomment-604");
    assert.equal(postCommentHits, 4);
  } finally {
    await new Promise((res) => srv.close(res));
    rmSync(dir, { recursive: true, force: true });
  }
});
