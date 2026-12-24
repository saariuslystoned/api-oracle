// Offline regressions for the six roundtable defects in brief 20261126-230621-1fb8.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, loadConfig } from "../src/config.mjs";
import { commentOnPr } from "../src/github-app.mjs";
import { costFromIterations, effectiveLedgerEntries, monthStartIso, planCapReservation, reconcileCapReservation, spendSince } from "../src/ledger.mjs";
import { formatPrComment } from "../src/brief.mjs";
import { commentsPostedToday } from "../src/post-guard.mjs";
import { readQuotas } from "../src/quota.mjs";
import { GEMINI_CALL_RESERVE_USD, providerOpen, remainingByGrant } from "../src/router.mjs";
import { postAsApp, runTicket } from "../src/run.mjs";

const now = new Date("2026-11-10T12:00:00Z");

// Production Gemini monthlyCapUsd is $500 (#95/#96). Near-cap regressions pin
// $100 so the original two-$5-hold / refused-third / month-rollover arithmetic
// still proves reserve+settle guards without undoing the raised live cap.
function loadConfigWithGeminiCap(usd = 100) {
  const cfg = loadConfig();
  return {
    ...cfg,
    providers: {
      ...cfg.providers,
      gemini: { ...cfg.providers.gemini, monthlyCapUsd: usd },
    },
  };
}

test("post-expiry charges are not allocated to an expired grant", () => {
  const grants = [
    { id: "expired", provider: "anthropic", amountUsd: 100, expires: "2026-11-01T00:00:00Z", stacks: false },
    { id: "current", provider: "anthropic", amountUsd: 100, expires: "2026-12-01T00:00:00Z", stacks: false },
  ];
  const later = new Date("2026-11-15T00:00:00Z");
  const remaining = remainingByGrant(grants, [
    { at: "2026-10-20T00:00:00Z", provider: "anthropic", costUsd: 40 },
    { at: "2026-11-10T00:00:00Z", provider: "anthropic", costUsd: 25 },
  ], later);
  assert.equal(remaining.get("expired"), 60);
  assert.equal(remaining.get("current"), 75);

  const only = [{ id: "gone", provider: "openai", amountUsd: 50, expires: "2026-11-01T00:00:00Z", stacks: false }];
  assert.equal(remainingByGrant(only, [{ at: "2026-11-01T00:00:00Z", provider: "openai", costUsd: 20 }], later).get("gone"), 50);
  assert.equal(remainingByGrant(only, [{ at: "2026-10-20T00:00:00Z", provider: "openai", costUsd: 20 }], later).get("gone"), 30);
});

test("concurrent capped calls cannot spend the same monthly reserve", async () => {
  const cfg = loadConfigWithGeminiCap();
  const entries = [{ at: now.toISOString(), provider: "gemini", costUsd: 90 }];
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const deps = {
    cfg,
    now,
    readLedger: () => entries,
    readClosures: () => ({}),
    resolveKey: () => ({ value: "synthetic", source: "test" }),
    build: () => ({ system: "s", user: "u" }),
    appendLedger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
    writeBrief: () => ({ dir: "unused" }),
    callFn: async () => {
      calls += 1;
      await gate;
      return { ok: true, text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: { input: 1_000, output: 100 }, meta: {} };
    },
  };
  let skipped;
  const both = Promise.all([
    runTicket({ id: "cap-a", lane: "ux-explore" }, { deps }),
    runTicket({ id: "cap-b", lane: "ux-explore" }, { deps }).then((result) => { skipped = result; return result; }),
  ]);
  await Promise.resolve();
  assert.equal(calls, 1, "the second call must not start a provider request");
  assert.equal(skipped.ok, false);
  assert.match(skipped.decision.reasons.join("; "), /monthly cap/);
  const held = providerOpen("gemini", { closures: {}, entries, providers: cfg.providers, now });
  assert.equal(held.open, false);
  assert.equal(spendSince(entries, "gemini", monthStartIso(now)), 90 + GEMINI_CALL_RESERVE_USD);
  release();
  const [winner] = await both;
  assert.equal(winner.ok, true);
  assert.equal(calls, 1);
  const spent = spendSince(entries, "gemini", monthStartIso(now));
  assert.equal(spent, 90 + winner.costUsd);
  assert.ok(winner.costUsd > 0 && winner.costUsd < GEMINI_CALL_RESERVE_USD);
  assert.equal(effectiveLedgerEntries(entries).some((entry) => entry.reservation), false);
  assert.equal(entries.filter((entry) => entry.failed).length, 0);
});

test("an optional posting error does not reverse a persisted run success", async () => {
  const cfg = loadConfig();
  const ledger = [];
  const result = await runTicket({ id: "post-after-success", lane: "synthesis" }, {
    deps: {
      cfg,
      now,
      readLedger: () => [],
      readClosures: () => ({}),
      resolveKey: () => ({ value: "synthetic", source: "test" }),
      build: () => ({ system: "s", user: "u" }),
      appendLedger: (entry) => ledger.push({ at: now.toISOString(), ...entry }),
      writeBrief: () => ({ dir: "unused" }),
      postComment: async () => { throw new Error("github comment failed"); },
      callFn: async () => ({ ok: true, text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: { input: 1_000, output: 100 }, meta: {} }),
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.prComment.error, "github comment failed");
  assert.equal(result.costUsd, ledger.find((entry) => typeof entry.costUsd === "number").costUsd);
  assert.ok(result.costUsd > 0);
  assert.equal(ledger.some((entry) => entry.failed), false);
  assert.equal(ledger.some((entry) => entry.optionalPostFailed && entry.postError === "github comment failed" && entry.costUsd === undefined), true);
});

const commentCfg = {
  comments: {
    enabled: true,
    lanes: ["pr-audit"],
    onlyTrustedAuthors: true,
    appSlug: "api-oracle",
    appIdField: "A",
    appPrivateKeyField: "K",
    dailyCap: 1,
  },
  watch: { trustedAuthors: ["example-maintainer"] },
};
const repo = "example-org/api-oracle";
const openPr = { number: 9, state: "OPEN", author: "example-maintainer", headSha: "aaaa111", headRepo: repo, repo };

test("a PR that closes during token minting does not receive the post", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oracle-pr-close-"));
  try {
    writeFileSync(join(dir, "brief.md"), "# brief\n\nfinding\n");
    const quotasFile = join(dir, "quotas.json");
    const entries = [];
    let phase = "open";
    let posts = 0;
    const meta = { id: "close-during-mint", lane: "pr-audit", provider: "openai", model: "m", costUsd: 0.01 };
    const ticket = { id: meta.id, lane: "pr-audit", ghRepo: repo, pr: 9 };
    const deps = {
      live: () => ({ pr: { ...openPr, state: phase === "closed" ? "CLOSED" : "OPEN" }, run: null, comments: [] }),
      credentials: () => ({ appId: "1", pem: "not-a-key" }),
      mint: async () => { phase = "closed"; return { token: "ghs_test" }; },
      post: async () => { posts += 1; return "https://github.com/example-org/api-oracle/pull/9#issuecomment-should-not"; },
      ledger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
      entries: () => entries,
      quotasFile,
      now,
    };
    const closed = await postAsApp(commentCfg, ticket, meta, join(dir), deps);
    assert.equal(posts, 0);
    assert.match(closed.skipped, /PR is closed/);
    assert.equal(entries.some((entry) => entry.prComment), false);
    assert.deepEqual(readQuotas(quotasFile).comments, []);

    phase = "open";
    deps.mint = async () => ({ token: "ghs_test" });
    const posted = await postAsApp(commentCfg, { ...ticket, id: "after-close" }, { ...meta, id: "after-close" }, join(dir), deps);
    assert.equal(posts, 1);
    assert.match(posted.url, /issuecomment-should-not/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lost POST acknowledgement keeps the comment quota", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oracle-post-ack-"));
  try {
    writeFileSync(join(dir, "brief.md"), "# brief\n\nfinding\n");
    const quotasFile = join(dir, "quotas.json");
    const entries = [];
    let posts = 0;
    let mints = 0;
    const meta = { id: "lost-ack", lane: "pr-audit", provider: "openai", model: "m", costUsd: 0.01 };
    const ticket = { id: meta.id, lane: "pr-audit", ghRepo: repo, pr: 9 };
    const deps = {
      live: () => ({ pr: openPr, run: null, comments: [] }),
      credentials: () => ({ appId: "1", pem: "not-a-key" }),
      mint: async () => { mints += 1; return { token: "ghs_test" }; },
      post: async () => {
        posts += 1;
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      },
      ledger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
      entries: () => entries,
      quotasFile,
      now,
    };
    const lost = await postAsApp(commentCfg, ticket, meta, dir, deps);
    assert.equal(lost.quotaHeld, true);
    assert.match(lost.error, /socket hang up/);
    assert.equal(posts, 1);
    assert.equal(commentsPostedToday(entries, now), 1);
    assert.equal(entries.some((entry) => entry.postAck === "lost"), true);
    assert.deepEqual(readQuotas(quotasFile).comments, []);

    const retry = await postAsApp(commentCfg, { ...ticket, id: "lost-ack-retry" }, { ...meta, id: "lost-ack-retry" }, dir, deps);
    assert.match(retry.skipped, /daily comment cap/);
    assert.equal(posts, 1);
    assert.equal(mints, 1);

    const recoveredFile = join(dir, "recovered-quotas.json");
    const recoveredEntries = [];
    const body = formatPrComment(meta, readFileSync(join(dir, "brief.md"), "utf8"));
    const existingUrl = "https://github.com/example-org/api-oracle/pull/9#issuecomment-already";
    let definitePosts = 0;
    const recovered = await postAsApp(commentCfg, ticket, meta, dir, {
      ...deps,
      quotasFile: recoveredFile,
      entries: () => recoveredEntries,
      ledger: (entry) => recoveredEntries.push({ at: now.toISOString(), ...entry }),
      live: () => ({ pr: openPr, run: null, comments: [{ body, html_url: existingUrl }] }),
      post: async () => { definitePosts += 1; throw new Error("422 Unprocessable Entity"); },
    });
    assert.equal(definitePosts, 1);
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.url, existingUrl);
    assert.equal(commentsPostedToday(recoveredEntries, now), 1);
    const again = await postAsApp(commentCfg, { ...ticket, id: "deduped-retry" }, { ...meta, id: "deduped-retry" }, dir, {
      ...deps,
      quotasFile: recoveredFile,
      entries: () => recoveredEntries,
      ledger: (entry) => recoveredEntries.push({ at: now.toISOString(), ...entry }),
      live: () => ({ pr: openPr, run: null, comments: [{ body, html_url: existingUrl }] }),
      post: async () => { definitePosts += 1; return "https://github.com/example-org/api-oracle/pull/9#issuecomment-second"; },
    });
    assert.match(again.skipped, /daily comment cap/);
    assert.equal(definitePosts, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function geminiDeps(cfg, entries, callFn, extra = {}) {
  return {
    cfg,
    now,
    readLedger: () => entries,
    readClosures: () => ({}),
    resolveKey: () => ({ value: "synthetic", source: "test" }),
    build: extra.build ?? (() => ({ system: "s", user: "u" })),
    appendLedger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
    writeBrief: () => ({ dir: "unused" }),
    callFn,
  };
}

test("a pre-submit failure releases the cap reservation at $0", async () => {
  const cfg = loadConfig();
  const entries = [];
  const result = await runTicket({ id: "pre-submit", lane: "ux-explore" }, {
    deps: geminiDeps(cfg, entries, () => { throw new Error("provider must not be called"); }, {
      build: () => { throw new Error("ticket config invalid"); },
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reservationRetained, undefined);
  const settled = entries.find((entry) => entry.reconcilesReservationId);
  assert.equal(settled.costUsd, 0);
  assert.equal(settled.failed, true);
  assert.equal(effectiveLedgerEntries(entries).some((entry) => entry.reservation), false);
  assert.equal(spendSince(entries, "gemini", monthStartIso(now)), 0);
});

test("a worker crash or status-0 result without usage keeps the cap reservation", async () => {
  const cfg = loadConfig();
  const crashed = [];
  let calls = 0;
  const crash = await runTicket({ id: "worker-crash", lane: "ux-explore" }, {
    deps: geminiDeps(cfg, crashed, () => { calls += 1; throw new Error("worker exited 1"); }),
  });
  assert.equal(crash.reservationRetained, true);
  assert.equal(calls, 1);
  assert.equal(crashed.some((entry) => entry.reconcilesReservationId), false);
  assert.equal(spendSince(crashed, "gemini", monthStartIso(now)), GEMINI_CALL_RESERVE_USD);
  const reservationId = crashed.find((entry) => entry.reservation).reservationId;
  assert.equal(reservationId, `cap-worker-crash-${monthStartIso(now)}-1`);

  const retry = await runTicket({ id: "worker-crash", lane: "ux-explore" }, {
    deps: geminiDeps(cfg, crashed, () => { calls += 1; throw new Error("must not dispatch again"); }),
  });
  assert.equal(retry.needsReconciliation, true);
  assert.equal(calls, 1);
  assert.equal(crashed.filter((entry) => entry.reservation).length, 1);

  const statusZero = [];
  const unknown = await runTicket({ id: "status-zero", lane: "ux-explore" }, {
    deps: geminiDeps(cfg, statusZero, () => ({ ok: false, status: 0, error: "socket hang up" })),
  });
  assert.equal(unknown.reservationRetained, true);
  assert.equal(statusZero.some((entry) => entry.reconcilesReservationId), false);
  // The same usage-free failure is returned for the Hydrogen attempt, so that
  // attempt's reserve stays beside the primary hold instead of being released.
  assert.equal(statusZero.filter((entry) => entry.reservation).length, 2);
  assert.equal(spendSince(statusZero, "gemini", monthStartIso(now)), 2 * GEMINI_CALL_RESERVE_USD);

  const known = [];
  const priced = await runTicket({ id: "status-zero-usage", lane: "ux-explore" }, {
    deps: geminiDeps(cfg, known, () => ({ ok: false, status: 0, error: "partial", usage: { input: 1_000, output: 100 } })),
  });
  assert.equal(priced.reservationRetained, undefined);
  assert.ok(known.some((entry) => entry.reconcilesReservationId && entry.costUsd > 0));
  assert.equal(effectiveLedgerEntries(known).some((entry) => entry.reservation), false);

  const rejected = [];
  const refusal = await runTicket({ id: "pre-accept", lane: "ux-explore" }, {
    deps: geminiDeps(cfg, rejected, () => ({ ok: false, status: 400, error: "invalid argument" })),
  });
  assert.equal(refusal.ok, false);
  assert.equal(refusal.reservationRetained, undefined);
  assert.equal(rejected.find((entry) => entry.reconcilesReservationId).costUsd, 0);
  assert.equal(spendSince(rejected, "gemini", monthStartIso(now)), 0);
});

test("P1: capped Gemini fallback success after ambiguous primary retains the reservation", async () => {
  const cfg = loadConfig();
  const entries = [];
  const calls = [];
  const fallbackUsage = { input: 1_000, output: 100 };
  const result = await runTicket({ id: "p1-fallback-success", lane: "ux-explore" }, {
    deps: geminiDeps(cfg, entries, (_provider, _field, _key, payload) => {
      calls.push(payload.model);
      if (calls.length === 1) return { ok: false, status: 503, error: "primary down" };
      return { ok: true, text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: fallbackUsage, meta: {} };
    }),
  });
  assert.deepEqual(calls, ["gemini-4-neon", "gemini-4-hydrogen"]);
  assert.equal(result.ok, true);
  assert.equal(result.reservationRetained, true, "uncertain primary spend must never be released on fallback success");
  assert.equal(entries.some((entry) => entry.reconcilesReservationId === result.reservationId), false, "primary hold is not settled by fallback success");
  assert.equal(entries.some((entry) => entry.reconcilesReservationId && entry.reconcilesReservationId !== result.reservationId), true);
  assert.equal(effectiveLedgerEntries(entries).some((entry) => entry.reservation), true);
  const fallbackCost = costFromIterations(cfg.providers.gemini, "gemini-4-hydrogen", fallbackUsage, [], {});
  assert.ok(fallbackCost > 0);
  assert.equal(spendSince(entries, "gemini", monthStartIso(now)), GEMINI_CALL_RESERVE_USD + fallbackCost);
});

test("P1: capped Gemini confirmed fallback rejection after ambiguous primary retains the reservation", async () => {
  const cfg = loadConfig();
  const entries = [];
  const calls = [];
  const result = await runTicket({ id: "p1-fallback-rejected", lane: "ux-explore" }, {
    deps: geminiDeps(cfg, entries, (_provider, _field, _key, payload) => {
      calls.push(payload.model);
      if (calls.length === 1) return { ok: false, status: 0, error: "socket hang up" };
      return { ok: false, status: 400, error: "invalid argument" };
    }),
  });
  assert.deepEqual(calls, ["gemini-4-neon", "gemini-4-hydrogen"]);
  assert.equal(result.ok, false);
  assert.equal(result.reservationRetained, true, "uncertain primary spend must never be released on fallback rejection");
  assert.equal(entries.some((entry) => entry.reconcilesReservationId === result.reservationId), false, "primary hold is not settled by a confirmed fallback rejection");
  assert.equal(entries.some((entry) => entry.reconcilesReservationId && entry.costUsd === 0), true, "fallback hold is released at $0 when the attempt was not accepted");
  assert.equal(spendSince(entries, "gemini", monthStartIso(now)), GEMINI_CALL_RESERVE_USD);
});

// ClawSweeper P1 on a9fa1eea: $89 spent, two $5 primary holds, then each
// usage-free primary (status 0) lets its retry exclude that hold. Both see
// $94 + $5 and dispatch Hydrogen with no second commitment. $4.10 + $2.05
// twice reaches $101.30. The next attempt must keep the unresolved hold
// counted and persist its own reserve before dispatch.
const PRIMARY_WORST_USD = 4.1;
const HYDROGEN_WORST_USD = 2.05;

function reservationsFor(entries, ticketId) {
  return entries.filter((entry) => entry.reservation && entry.id === ticketId);
}

async function flushMicrotasks(turns = 30) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

// ClawSweeper P1 on priced primaries: $84 spent, two $5 holds, each Neon
// failure bills ~$4.10. canRetryModel excluded the hold and only added known
// spend to a temporary array, so both dispatched Hydrogen while the ledger
// still showed $94. A third admission then fit under $100; two $2.05 fallbacks
// plus the third $4.10 primary breached the cap (~$100.40). Priced failures
// must publish known spend and reserve the next attempt before dispatch.
const NEON_PRICED_USAGE = { input: 0, output: 273_334 };
const HYDROGEN_PRICED_USAGE = { input: 0, output: 273_334 };

test("P1: two priced primaries cannot leave room for a third admission under the cap", async () => {
  const cfg = loadConfigWithGeminiCap();
  const neonCost = costFromIterations(cfg.providers.gemini, "gemini-4-neon", NEON_PRICED_USAGE, [], {});
  const hydrogenCost = costFromIterations(cfg.providers.gemini, "gemini-4-hydrogen", HYDROGEN_PRICED_USAGE, [], {});
  assert.ok(Math.abs(neonCost - PRIMARY_WORST_USD) < 0.01, `neon fixture ${neonCost}`);
  assert.ok(Math.abs(hydrogenCost - HYDROGEN_WORST_USD) < 0.01, `hydrogen fixture ${hydrogenCost}`);

  const entries = [{ at: now.toISOString(), provider: "gemini", costUsd: 84 }];
  let releasePrimary;
  let releaseFallback;
  const primaryGate = new Promise((resolve) => { releasePrimary = resolve; });
  const fallbackGate = new Promise((resolve) => { releaseFallback = resolve; });
  let primaries = 0;
  let fallbacks = 0;
  const exposureAtFallback = [];
  const deps = {
    cfg,
    now,
    readLedger: () => entries,
    readClosures: () => ({}),
    resolveKey: () => ({ value: "synthetic", source: "test" }),
    build: () => ({ system: "s", user: "u" }),
    appendLedger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
    writeBrief: () => ({ dir: "unused" }),
    callFn: async (_provider, _field, _key, payload) => {
      if (payload.model === "gemini-4-hydrogen") {
        fallbacks += 1;
        exposureAtFallback.push(spendSince(entries, "gemini", monthStartIso(now)));
        await fallbackGate;
        return { ok: true, text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: HYDROGEN_PRICED_USAGE, meta: {} };
      }
      primaries += 1;
      await primaryGate;
      return { ok: false, status: 503, error: "primary down", usage: NEON_PRICED_USAGE };
    },
  };
  const both = Promise.all([
    runTicket({ id: "cap-priced-a", lane: "ux-explore" }, { deps }),
    runTicket({ id: "cap-priced-b", lane: "ux-explore" }, { deps }),
  ]);
  try {
    await Promise.resolve();
    assert.equal(primaries, 2, "both priced primaries fit under the cap and must be in flight together");
    assert.equal(fallbacks, 0);
    assert.equal(spendSince(entries, "gemini", monthStartIso(now)), 84 + 2 * GEMINI_CALL_RESERVE_USD);
    releasePrimary();
    await flushMicrotasks();
    assert.equal(fallbacks, 1, "at most one priced fallback may reserve+dispatch; the other must be refused");
    assert.ok(exposureAtFallback[0] <= 100, `fallback dispatched at $${exposureAtFallback[0]}`);
    assert.ok(
      exposureAtFallback[0] >= 84 + neonCost + 2 * GEMINI_CALL_RESERVE_USD,
      "known primary spend and the next-attempt hold must both be on the ledger before dispatch",
    );

    // While the winner's fallback is still pending, a third concurrent admission
    // must see published spend + holds and be refused — the bug admitted it.
    const third = await runTicket({ id: "cap-priced-c", lane: "ux-explore" }, {
      deps: {
        ...deps,
        callFn: async () => {
          throw new Error("third admission must not dispatch");
        },
      },
    });
    assert.equal(third.ok, false);
    assert.match(third.decision.reasons.join("; "), /monthly cap/);
    assert.equal(primaries, 2, "third run must not reach a provider call");
    assert.ok(spendSince(entries, "gemini", monthStartIso(now)) <= 100);

    releaseFallback();
    const results = await both;
    const winners = results.filter((result) => result.ok);
    const refused = results.filter((result) => !result.ok);
    assert.equal(winners.length, 1);
    assert.equal(refused.length, 1);
    assert.match(refused[0].decision.reasons.join("; "), /monthly cap|skipped/);
    const finalSpend = spendSince(entries, "gemini", monthStartIso(now));
    assert.ok(finalSpend <= 100, `settled spend ${finalSpend} must stay under the cap`);
    const bugWouldHaveSpent = 84 + neonCost * 2 + hydrogenCost * 2 + neonCost;
    assert.ok(bugWouldHaveSpent > 100, `bug arithmetic ${bugWouldHaveSpent} must exceed the cap`);
    const effectiveCost = effectiveLedgerEntries(entries)
      .filter((entry) => entry.provider === "gemini")
      .reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0);
    assert.equal(effectiveCost, finalSpend, "no double-count of published primary spend");
    assert.equal(effectiveLedgerEntries(entries).some((entry) => entry.reservation), false);
  } finally {
    releaseFallback();
  }
});

test("P1: unknown primary hold survives model-fallback quota then backup-key rotation", async () => {
  const cfg = loadConfigWithGeminiCap();
  const entries = [{ at: now.toISOString(), provider: "gemini", costUsd: 80 }];
  const slots = [];
  const models = [];
  let exposureAtBackup = null;
  let primaryId = null;
  const resolveKey = (_c, _p, opts) => {
    const field = opts?.field ?? "GEMINI_API_KEY";
    const value = field === "GEMINI_API_KEY" ? "gem-a" : field === "GEMINI_API_KEY_B" ? "gem-b" : "gem-c";
    return { value, source: "test", field };
  };
  const result = await runTicket({ id: "cap-uncertain-backup", lane: "ux-explore", provider: "gemini", strict: true }, {
    deps: {
      cfg,
      now,
      readLedger: () => entries,
      readClosures: () => ({}),
      resolveKey,
      build: () => ({ system: "s", user: "u" }),
      appendLedger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
      writeBrief: () => ({ dir: "unused" }),
      callFn: async (_provider, _field, value, payload) => {
        slots.push(value);
        models.push(payload.model);
        if (payload.model === "gemini-4-neon") {
          primaryId = entries.find((entry) => entry.reservation && entry.id === "cap-uncertain-backup")?.reservationId ?? null;
          return { ok: false, status: 503, error: "primary down" };
        }
        if (value === "gem-b") {
          return {
            ok: false,
            status: 429,
            error: "RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.",
          };
        }
        exposureAtBackup = spendSince(entries, "gemini", monthStartIso(now));
        return { ok: true, text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: { input: 1_000, output: 100 }, meta: {} };
      },
    },
  });
  assert.deepEqual(models, ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-hydrogen"]);
  assert.deepEqual(slots, ["gem-b", "gem-b", "gem-c"]);
  assert.equal(result.ok, true);
  assert.equal(result.reservationRetained, true, "uncertain primary must stay retained after backup success");
  assert.equal(result.reservationId, primaryId);
  assert.ok(primaryId);
  assert.equal(entries.some((entry) => entry.reconcilesReservationId === primaryId), false, "primary hold must never be settled at $0 during backup rotation");
  assert.equal(effectiveLedgerEntries(entries).some((entry) => entry.reservation && entry.reservationId === primaryId), true);
  assert.ok(exposureAtBackup >= 80 + 2 * GEMINI_CALL_RESERVE_USD, "primary + backup holds both count before backup dispatch");
  assert.ok(exposureAtBackup <= 100);
  const fallbackSettled = entries.filter((entry) => entry.reconcilesReservationId && entry.reconcilesReservationId !== primaryId);
  assert.ok(fallbackSettled.some((entry) => entry.costUsd === 0), "quota-refused fallback hold settles at $0");
  assert.ok(fallbackSettled.some((entry) => entry.costUsd > 0), "successful backup settles its own hold");
});

test("P1: priced backup-key retry publishes known spend and reserves before dispatch", async () => {
  const cfg = loadConfigWithGeminiCap();
  const neonCost = costFromIterations(cfg.providers.gemini, "gemini-4-neon", NEON_PRICED_USAGE, [], {});
  // 90 + $4.10 published + $5 next hold = $99.10 under the $100 cap; without
  // publishing, a temporary canRetry check would under-count concurrent risk.
  const entries = [{ at: now.toISOString(), provider: "gemini", costUsd: 90 }];
  const slots = [];
  let exposureAtBackup = null;
  const resolveKey = (_c, _p, opts) => {
    const field = opts?.field ?? "GEMINI_API_KEY";
    const value = field === "GEMINI_API_KEY" ? "gem-a" : field === "GEMINI_API_KEY_B" ? "gem-b" : "gem-c";
    return { value, source: "test", field };
  };
  const result = await runTicket({ id: "cap-priced-backup", lane: "ux-explore", provider: "gemini", strict: true }, {
    deps: {
      cfg,
      now,
      readLedger: () => entries,
      readClosures: () => ({}),
      resolveKey,
      build: () => ({ system: "s", user: "u" }),
      appendLedger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
      writeBrief: () => ({ dir: "unused" }),
      callFn: async (_provider, _field, value) => {
        slots.push(value);
        if (value === "gem-b") {
          return {
            ok: false,
            status: 429,
            error: "RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.",
            usage: NEON_PRICED_USAGE,
          };
        }
        exposureAtBackup = spendSince(entries, "gemini", monthStartIso(now));
        return { ok: true, text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: { input: 1_000, output: 100 }, meta: {} };
      },
    },
  });
  assert.deepEqual(slots, ["gem-b", "gem-c"]);
  assert.equal(result.ok, true);
  assert.ok(exposureAtBackup !== null);
  assert.ok(
    exposureAtBackup >= 90 + neonCost + GEMINI_CALL_RESERVE_USD,
    `backup must see published primary spend + next hold (got $${exposureAtBackup})`,
  );
  assert.ok(exposureAtBackup <= 100);
  assert.ok(spendSince(entries, "gemini", monthStartIso(now)) <= 100);
  assert.equal(effectiveLedgerEntries(entries).some((entry) => entry.reservation), false);
  const settled = entries.filter((entry) => entry.reconcilesReservationId);
  assert.ok(settled.length >= 2, "primary hold settled before backup; backup hold settled on success");
  assert.ok(settled.some((entry) => Math.abs(entry.costUsd - neonCost) < 1e-9), "primary priced spend published once");
});

test("P1: two ambiguous primaries at $89 cannot both dispatch a fallback", async () => {
  const cfg = loadConfigWithGeminiCap();
  const entries = [{ at: now.toISOString(), provider: "gemini", costUsd: 89 }];
  let releasePrimary;
  const primaryGate = new Promise((resolve) => { releasePrimary = resolve; });
  let primaries = 0;
  let fallbacks = 0;
  const exposureAtFallback = [];
  const deps = {
    cfg,
    now,
    readLedger: () => entries,
    readClosures: () => ({}),
    resolveKey: () => ({ value: "synthetic", source: "test" }),
    build: () => ({ system: "s", user: "u" }),
    appendLedger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
    writeBrief: () => ({ dir: "unused" }),
    callFn: async (_provider, _field, _key, payload) => {
      if (payload.model === "gemini-4-hydrogen") {
        fallbacks += 1;
        exposureAtFallback.push(spendSince(entries, "gemini", monthStartIso(now)));
        return { ok: true, text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: { input: 1_000, output: 100 }, meta: {} };
      }
      primaries += 1;
      await primaryGate;
      return { ok: false, status: 0, error: "socket hang up" };
    },
  };
  const both = Promise.all([
    runTicket({ id: "cap-ambiguous-a", lane: "ux-explore" }, { deps }),
    runTicket({ id: "cap-ambiguous-b", lane: "ux-explore" }, { deps }),
  ]);
  await Promise.resolve();
  assert.equal(primaries, 2, "both primaries fit under the cap and must be in flight together");
  assert.equal(fallbacks, 0);
  assert.equal(spendSince(entries, "gemini", monthStartIso(now)), 89 + 2 * GEMINI_CALL_RESERVE_USD);
  releasePrimary();
  const results = await both;
  assert.equal(fallbacks, 0, "99 + a third $5 reserve is over the $100 cap, so no fallback may dispatch");
  assert.equal(exposureAtFallback.length, 0);
  const worstCase = 89 + PRIMARY_WORST_USD * 2 + HYDROGEN_WORST_USD * fallbacks;
  assert.ok(worstCase <= 100, `worst-case exposure ${worstCase} would reach the $101.30 overspend`);
  assert.equal(spendSince(entries, "gemini", monthStartIso(now)), 99);
  assert.equal(entries.filter((entry) => entry.reservation).length, 2, "refused fallbacks must not persist an extra hold");
  assert.equal(entries.some((entry) => entry.reconcilesReservationId), false);
  for (const result of results) {
    assert.equal(result.ok, false);
    assert.equal(result.reservationRetained, true);
    assert.match(result.decision.reasons.join("; "), /monthly cap/);
    assert.equal(entries.some((entry) => entry.reconcilesReservationId === result.reservationId), false);
  }
  assert.equal(reservationsFor(entries, "cap-ambiguous-a").length, 1);
  assert.equal(reservationsFor(entries, "cap-ambiguous-b").length, 1);
});

test("P1: when one fallback reserve fits, the second ambiguous run is refused before dispatch", async () => {
  const cfg = loadConfigWithGeminiCap();
  const entries = [{ at: now.toISOString(), provider: "gemini", costUsd: 84 }];
  let releasePrimary;
  let releaseFallback;
  const primaryGate = new Promise((resolve) => { releasePrimary = resolve; });
  const fallbackGate = new Promise((resolve) => { releaseFallback = resolve; });
  let primaries = 0;
  let fallbacks = 0;
  const exposureAtFallback = [];
  const reservationsAtFallback = [];
  const deps = {
    cfg,
    now,
    readLedger: () => entries,
    readClosures: () => ({}),
    resolveKey: () => ({ value: "synthetic", source: "test" }),
    build: () => ({ system: "s", user: "u" }),
    appendLedger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
    writeBrief: () => ({ dir: "unused" }),
    callFn: async (_provider, _field, _key, payload) => {
      if (payload.model === "gemini-4-hydrogen") {
        fallbacks += 1;
        exposureAtFallback.push(spendSince(entries, "gemini", monthStartIso(now)));
        reservationsAtFallback.push(entries.filter((entry) => entry.reservation).length);
        await fallbackGate;
        return { ok: true, text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: { input: 1_000, output: 100 }, meta: {} };
      }
      primaries += 1;
      await primaryGate;
      return { ok: false, status: 503, error: "primary down" };
    },
  };
  const both = Promise.all([
    runTicket({ id: "cap-one-a", lane: "ux-explore" }, { deps }),
    runTicket({ id: "cap-one-b", lane: "ux-explore" }, { deps }),
  ]);
  try {
    await Promise.resolve();
    assert.equal(primaries, 2);
    assert.equal(fallbacks, 0);
    releasePrimary();
    await flushMicrotasks();
    assert.equal(fallbacks, 1, "at most one fallback may dispatch once both primary holds stay counted");
    assert.ok(exposureAtFallback[0] <= 100, `fallback dispatched at $${exposureAtFallback[0]}`);
    assert.equal(exposureAtFallback[0], 84 + 3 * GEMINI_CALL_RESERVE_USD);
    assert.ok(reservationsAtFallback[0] >= 3, "fallback dispatched before its reserve was persisted");
    releaseFallback();
    const results = await both;
    const winner = results.find((result) => result.ok);
    const refused = results.find((result) => !result.ok);
    assert.equal(winner.reservationRetained, true);
    assert.equal(refused.reservationRetained, true);
    assert.match(refused.decision.reasons.join("; "), /monthly cap/);
    assert.equal(reservationsFor(entries, "cap-one-a").length + reservationsFor(entries, "cap-one-b").length, 3);
    const winnerTicketId = entries.find((entry) => entry.reservation && entry.reservationId === winner.reservationId).id;
    const winnerReservations = reservationsFor(entries, winnerTicketId);
    assert.equal(winnerReservations.length, 2, "the dispatched fallback keeps its own reservation id");
    const fallbackHold = winnerReservations.find((entry) => entry.reservationId.endsWith("-2"));
    assert.equal(entries.some((entry) => entry.reconcilesReservationId === winner.reservationId), false, "unresolved primary hold stays open");
    assert.equal(entries.some((entry) => entry.reconcilesReservationId === fallbackHold.reservationId), true, "known fallback spend supersedes only the fallback hold");
    const fallbackCost = costFromIterations(cfg.providers.gemini, "gemini-4-hydrogen", { input: 1_000, output: 100 }, [], {});
    assert.equal(spendSince(entries, "gemini", monthStartIso(now)), 84 + 2 * GEMINI_CALL_RESERVE_USD + fallbackCost);
    assert.ok(spendSince(entries, "gemini", monthStartIso(now)) <= 100);
  } finally {
    releaseFallback();
  }
});

test("P1: single-run ambiguous primary reserves fallback exposure and reconciles only that hold", async () => {
  const cfg = loadConfig();
  const entries = [{ at: now.toISOString(), provider: "gemini", costUsd: 89 }];
  const fallbackUsage = { input: 1_000, output: 100 };
  let exposureAtFallback = null;
  let reservationsAtFallback = 0;
  const result = await runTicket({ id: "p1-fallback-headroom", lane: "ux-explore" }, {
    deps: geminiDeps(cfg, entries, (_provider, _field, _key, payload) => {
      if (payload.model === "gemini-4-hydrogen") {
        exposureAtFallback = spendSince(entries, "gemini", monthStartIso(now));
        reservationsAtFallback = entries.filter((entry) => entry.reservation).length;
        return { ok: true, text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: fallbackUsage, meta: {} };
      }
      return { ok: false, status: 503, error: "primary down" };
    }),
  });
  const primaryId = `cap-p1-fallback-headroom-${monthStartIso(now)}-1`;
  const fallbackId = `cap-p1-fallback-headroom-${monthStartIso(now)}-2`;
  assert.equal(reservationsAtFallback, 2, "fallback reserve is persisted before the fallback request");
  assert.equal(exposureAtFallback, 89 + 2 * GEMINI_CALL_RESERVE_USD);
  assert.ok(exposureAtFallback <= 100);
  assert.equal(result.ok, true);
  assert.equal(result.reservationRetained, true);
  assert.equal(result.reservationId, primaryId);
  const fallbackCost = costFromIterations(cfg.providers.gemini, "gemini-4-hydrogen", fallbackUsage, [], {});
  assert.equal(spendSince(entries, "gemini", monthStartIso(now)), 89 + GEMINI_CALL_RESERVE_USD + fallbackCost);
  assert.equal(entries.some((entry) => entry.reconcilesReservationId === primaryId), false);
  assert.equal(entries.find((entry) => entry.reconcilesReservationId === fallbackId).costUsd, fallbackCost);
  assert.equal(effectiveLedgerEntries(entries).some((entry) => entry.reservation && entry.reservationId === primaryId), true);
  assert.equal(effectiveLedgerEntries(entries).some((entry) => entry.reservationId === fallbackId && entry.reservation), false);
  const effectiveCost = effectiveLedgerEntries(entries).reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0);
  assert.equal(effectiveCost, 89 + GEMINI_CALL_RESERVE_USD + fallbackCost);

  const appended = [];
  reconcileCapReservation({ reservationId: primaryId, costUsd: 4, entries, append: (entry) => appended.push(entry) });
  const merged = [...entries, ...appended];
  assert.equal(spendSince(merged, "gemini", monthStartIso(now)), 89 + 4 + fallbackCost);
  assert.equal(effectiveLedgerEntries(merged).some((entry) => entry.reservation || entry.reservationRetained), false);
  assert.equal(effectiveLedgerEntries(merged).reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0), 89 + 4 + fallbackCost);
});

test("P1: a second ambiguous attempt keeps its own reserve beside the primary hold", async () => {
  const cfg = loadConfig();
  const entries = [];
  const calls = [];
  const result = await runTicket({ id: "p1-both-ambiguous", lane: "ux-explore" }, {
    deps: geminiDeps(cfg, entries, (_provider, _field, _key, payload) => {
      calls.push(payload.model);
      return { ok: false, status: 0, error: "socket hang up" };
    }),
  });
  assert.deepEqual(calls, ["gemini-4-neon", "gemini-4-hydrogen"]);
  assert.equal(result.reservationRetained, true);
  assert.equal(result.reservationId, `cap-p1-both-ambiguous-${monthStartIso(now)}-1`);
  assert.equal(entries.filter((entry) => entry.reservation).length, 2);
  assert.equal(entries.some((entry) => entry.reconcilesReservationId), false);
  assert.equal(spendSince(entries, "gemini", monthStartIso(now)), 2 * GEMINI_CALL_RESERVE_USD);
  assert.equal(effectiveLedgerEntries(entries).filter((entry) => entry.reservation).length, 2);
});

test("P2: reconciling a reservation supersedes the retained partial subtotal exactly once", () => {
  const at = "2026-11-10T12:00:00.000Z";
  const reservationId = `cap-p2-partial-${monthStartIso(now)}-1`;
  const entries = [
    { at, id: "p2-partial", lane: "ux-explore", provider: "gemini", model: "gemini-4-neon", reservation: true, reservationId, reservationMonth: monthStartIso(now), costUsd: GEMINI_CALL_RESERVE_USD },
    { at, id: "p2-partial", lane: "ux-explore", provider: "gemini", model: "gemini-4-hydrogen", failed: true, reservationRetained: true, reservationId, status: 503, usage: null, costUsd: 0.3 },
  ];
  const appended = [];
  reconcileCapReservation({ reservationId, costUsd: 1.25, entries, append: (entry) => appended.push(entry) });
  const merged = [...entries, ...appended];
  assert.equal(spendSince(merged, "gemini", monthStartIso(now)), 1.25, "reconciled total counts once, not $0.30 + $1.25 = $1.55");
  const effectiveCost = effectiveLedgerEntries(merged).reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0);
  assert.equal(effectiveCost, 1.25);
  assert.equal(effectiveLedgerEntries(merged).some((entry) => entry.reservation || entry.reservationRetained), false);
});

test("an interrupted cap reservation is recoverable and does not lock the next month", () => {
  const cfg = loadConfigWithGeminiCap();
  const october = new Date("2026-10-31T23:00:00.000Z");
  const december = new Date("2026-12-15T00:00:00.000Z");
  const entries = [
    { at: "2026-10-20T00:00:00.000Z", provider: "gemini", costUsd: 91 },
    { at: october.toISOString(), id: "interrupted", lane: "ux-explore", provider: "gemini", reservation: true, reservationId: planCapReservation([], "interrupted", october).reservationId, reservationMonth: monthStartIso(october), costUsd: GEMINI_CALL_RESERVE_USD },
  ];
  assert.equal(entries[1].reservationId, `cap-interrupted-${monthStartIso(october)}-1`);
  assert.equal(providerOpen("gemini", { closures: {}, entries, providers: cfg.providers, now: october }).open, false);
  assert.equal(providerOpen("gemini", { closures: {}, entries, providers: cfg.providers, now: december }).open, true);
  assert.equal(spendSince(entries, "gemini", monthStartIso(december)), 0);
  assert.equal(spendSince(entries, "gemini", monthStartIso(october)), 91 + GEMINI_CALL_RESERVE_USD);

  const appended = [];
  const settled = reconcileCapReservation({
    reservationId: entries[1].reservationId,
    costUsd: 1.25,
    entries,
    append: (entry) => appended.push(entry),
    note: "provider invoice",
  });
  assert.equal(settled.at, october.toISOString());
  assert.equal(appended[0].costUsd, 1.25);
  assert.equal(appended[0].note, "provider invoice");
  const merged = [...entries, ...appended];
  assert.equal(effectiveLedgerEntries(merged).some((entry) => entry.reservation), false);
  assert.equal(spendSince(merged, "gemini", monthStartIso(october)), 92.25);
  assert.equal(spendSince(merged, "gemini", monthStartIso(december)), 0);
  assert.throws(() => reconcileCapReservation({ reservationId: entries[1].reservationId, costUsd: 0, entries: merged, append: () => {} }), /already reconciled/);
});

test("oracle ledger reconcile settles an interrupted cap reservation in its billing month", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oracle-ledger-reconcile-")));
  const stateDir = join(root, "state");
  const runsDir = join(root, "runs");
  try {
    mkdirSync(stateDir);
    mkdirSync(runsDir);
    const reservationId = "cap-ticket-2026-10-01T00:00:00.000Z-1";
    writeFileSync(join(stateDir, "ledger.jsonl"), `${JSON.stringify({
      at: "2026-10-31T23:00:00.000Z",
      id: "ticket",
      lane: "ux-explore",
      provider: "gemini",
      reservation: true,
      reservationId,
      reservationMonth: "2026-10-01T00:00:00.000Z",
      costUsd: 5,
    })}\n`);
    const env = { ...process.env, ORACLE_STATE_DIR: stateDir, ORACLE_RUNS_DIR: runsDir, ORACLE_NO_PROMPT: "1" };
    const out = execFileSync(process.execPath, [join(ROOT, "bin/oracle"), "ledger", "reconcile", reservationId, "--cost-usd", "1.25"], { env, encoding: "utf8" });
    assert.match(out, /reconciled cap-ticket-2026-10-01T00:00:00.000Z-1 at \$1\.2500/);
    const lines = readFileSync(join(stateDir, "ledger.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].costUsd, 5);
    assert.equal(lines[1].at, "2026-10-31T23:00:00.000Z");
    assert.equal(lines[1].costUsd, 1.25);
    assert.equal(lines[1].reconcilesReservationId, reservationId);
    assert.equal(spendSince(lines, "gemini", "2026-10-01T00:00:00.000Z"), 1.25);
    assert.equal(spendSince(lines, "gemini", "2026-11-01T00:00:00.000Z"), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

test("ghApi keeps the comment quota when a 201 body cannot be read or parsed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oracle-ghapi-ack-"));
  const quotasFile = join(dir, "quotas.json");
  writeFileSync(join(dir, "brief.md"), "# brief\n\nfinding\n");
  const meta = { id: "body-ack", lane: "pr-audit", provider: "openai", model: "m", costUsd: 0.01 };
  const ticket = { id: meta.id, lane: "pr-audit", ghRepo: repo, pr: 9 };
  const badJson = createServer((req, res) => {
    res.writeHead(201, { "content-type": "application/json" });
    res.end("{");
  });
  const dropped = createServer(async (req, res) => {
    res.writeHead(201, { "content-type": "application/json", "content-length": "80" });
    res.flushHeaders();
    await new Promise((resolve) => setTimeout(resolve, 30));
    res.destroy();
  });
  try {
    const jsonPort = await listen(badJson);
    const entries = [];
    const parsed = await postAsApp(commentCfg, ticket, meta, dir, {
      live: () => ({ pr: openPr, run: null, comments: [] }),
      credentials: () => ({ appId: "1", pem: "not-a-key" }),
      mint: async () => ({ token: "ghs_test" }),
      post: (args) => commentOnPr({ ...args, apiBase: `http://127.0.0.1:${jsonPort}` }),
      ledger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
      entries: () => entries,
      quotasFile,
      now,
    });
    assert.equal(parsed.quotaHeld, true);
    assert.equal(entries.some((entry) => entry.postAck === "lost"), true);
    assert.equal(commentsPostedToday(entries, now), 1);
    assert.equal(readQuotas(quotasFile).comments.length, 0);

    const bodyPort = await listen(dropped);
    const bodyEntries = [];
    const bodyFile = join(dir, "body-quotas.json");
    const bodyResult = await postAsApp(commentCfg, { ...ticket, id: "body-reset" }, { ...meta, id: "body-reset" }, dir, {
      live: () => ({ pr: openPr, run: null, comments: [] }),
      credentials: () => ({ appId: "1", pem: "not-a-key" }),
      mint: async () => ({ token: "ghs_test" }),
      post: (args) => commentOnPr({ ...args, apiBase: `http://127.0.0.1:${bodyPort}` }),
      ledger: (entry) => bodyEntries.push({ at: now.toISOString(), ...entry }),
      entries: () => bodyEntries,
      quotasFile: bodyFile,
      now,
    });
    assert.equal(bodyResult.quotaHeld, true);
    assert.equal(commentsPostedToday(bodyEntries, now), 1);

    const cause = Object.assign(new Error("other side closed"), { code: "ECONNRESET" });
    const causeEntries = [];
    const causeFile = join(dir, "cause-quotas.json");
    const caused = await postAsApp(commentCfg, { ...ticket, id: "cause-reset" }, { ...meta, id: "cause-reset" }, dir, {
      live: () => ({ pr: openPr, run: null, comments: [] }),
      credentials: () => ({ appId: "1", pem: "not-a-key" }),
      mint: async () => ({ token: "ghs_test" }),
      post: async () => { throw Object.assign(new TypeError("terminated"), { cause }); },
      ledger: (entry) => causeEntries.push({ at: now.toISOString(), ...entry }),
      entries: () => causeEntries,
      quotasFile: causeFile,
      now,
    });
    assert.equal(caused.quotaHeld, true);

    const refused = createServer((req, res) => {
      res.writeHead(422, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "invalid" }));
    });
    const refusedPort = await listen(refused);
    const refusedEntries = [];
    const refusedFile = join(dir, "refused-quotas.json");
    const definite = await postAsApp(commentCfg, { ...ticket, id: "definite-422" }, { ...meta, id: "definite-422" }, dir, {
      live: () => ({ pr: openPr, run: null, comments: [] }),
      credentials: () => ({ appId: "1", pem: "not-a-key" }),
      mint: async () => ({ token: "ghs_test" }),
      post: (args) => commentOnPr({ ...args, apiBase: `http://127.0.0.1:${refusedPort}` }),
      ledger: (entry) => refusedEntries.push({ at: now.toISOString(), ...entry }),
      entries: () => refusedEntries,
      quotasFile: refusedFile,
      now,
    });
    assert.equal(definite.quotaHeld, undefined);
    assert.equal(definite.error.includes("422"), true);
    assert.equal(readQuotas(refusedFile).comments.length, 0);
    await new Promise((resolve) => refused.close(resolve));

    const refusedBody = createServer(async (req, res) => {
      res.writeHead(422, { "content-type": "application/json", "content-length": "80" });
      res.flushHeaders();
      await new Promise((resolve) => setTimeout(resolve, 30));
      res.destroy();
    });
    const refusedBodyPort = await listen(refusedBody);
    const refusedBodyEntries = [];
    const refusedBodyFile = join(dir, "refused-body-quotas.json");
    const definiteBody = await postAsApp(commentCfg, { ...ticket, id: "definite-422-body" }, { ...meta, id: "definite-422-body" }, dir, {
      live: () => ({ pr: openPr, run: null, comments: [] }),
      credentials: () => ({ appId: "1", pem: "not-a-key" }),
      mint: async () => ({ token: "ghs_test" }),
      post: (args) => commentOnPr({ ...args, apiBase: `http://127.0.0.1:${refusedBodyPort}` }),
      ledger: (entry) => refusedBodyEntries.push({ at: now.toISOString(), ...entry }),
      entries: () => refusedBodyEntries,
      quotasFile: refusedBodyFile,
      now,
    });
    assert.equal(definiteBody.quotaHeld, undefined);
    assert.equal(refusedBodyEntries.some((entry) => entry.prComment), false);
    assert.equal(readQuotas(refusedBodyFile).comments.length, 0);
    await new Promise((resolve) => refusedBody.close(resolve));

    const closed = createServer((_req, res) => res.end("no"));
    const closedPort = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));
    const preEntries = [];
    const preFile = join(dir, "presend-quotas.json");
    const preSend = await postAsApp(commentCfg, { ...ticket, id: "pre-send" }, { ...meta, id: "pre-send" }, dir, {
      live: () => ({ pr: openPr, run: null, comments: [] }),
      credentials: () => ({ appId: "1", pem: "not-a-key" }),
      mint: async () => ({ token: "ghs_test" }),
      post: (args) => commentOnPr({ ...args, apiBase: `http://127.0.0.1:${closedPort}` }),
      ledger: (entry) => preEntries.push({ at: now.toISOString(), ...entry }),
      entries: () => preEntries,
      quotasFile: preFile,
      now,
    });
    assert.equal(preSend.quotaHeld, undefined);
    assert.equal(preEntries.some((entry) => entry.prComment), false);
    assert.equal(readQuotas(preFile).comments.length, 0);
  } finally {
    await new Promise((resolve) => badJson.close(resolve));
    await new Promise((resolve) => dropped.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pre-change ledger without reservation fields loads, spends, and accepts new entries", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oracle-legacy-ledger-")));
  const stateDir = join(root, "state");
  const runsDir = join(root, "runs");
  try {
    mkdirSync(stateDir);
    mkdirSync(runsDir);
    const original = [
      { at: "2026-10-02T00:00:00.000Z", id: "legacy-1", lane: "synthesis", provider: "gemini", model: "gemini-4-argon", costUsd: 1.25 },
      { at: "2026-10-03T00:00:00.000Z", id: "legacy-2", lane: "pr-audit", provider: "openai", model: "gpt-6.2-sol", costUsd: 0.5, usage: { input: 10, output: 2 } },
    ];
    const ledgerPath = join(stateDir, "ledger.jsonl");
    writeFileSync(ledgerPath, `${original.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    const script = `
      import { readLedger, spendSince, effectiveLedgerEntries, appendLedger, reconcileCapReservation } from ${JSON.stringify(join(ROOT, "src/ledger.mjs"))};
      import { remainingByGrant } from ${JSON.stringify(join(ROOT, "src/router.mjs"))};
      const before = readLedger();
      const snapshot = JSON.stringify(before);
      if (before.length !== 2) throw new Error("load count " + before.length);
      if (before.some((entry) => entry.reservation || entry.reservationId || entry.reconcilesReservationId)) throw new Error("legacy row gained reservation fields");
      const spend = spendSince(before, "gemini", "2026-10-01T00:00:00.000Z");
      if (spend !== 1.25) throw new Error("spend " + spend);
      const grants = [{ id: "g", provider: "gemini", amountUsd: 100, stacks: true }];
      const left = remainingByGrant(grants, before, new Date("2026-10-15T00:00:00.000Z")).get("g");
      if (left !== 98.75) throw new Error("grant " + left);
      const reservationId = "cap-legacy-upgrade-2026-10-01T00:00:00.000Z-1";
      appendLedger({ id: "legacy-upgrade", lane: "ux-explore", provider: "gemini", reservation: true, reservationId, reservationMonth: "2026-10-01T00:00:00.000Z", costUsd: 5 });
      const mid = readLedger();
      if (mid.length !== 3) throw new Error("append count " + mid.length);
      if (JSON.stringify(mid.slice(0, 2)) !== snapshot) throw new Error("legacy rows changed");
      if (!effectiveLedgerEntries(mid).some((entry) => entry.reservationId === reservationId)) throw new Error("new hold missing");
      reconcileCapReservation({ reservationId, costUsd: 1.5, entries: readLedger() });
      const after = readLedger();
      if (after.length !== 4) throw new Error("reconcile count " + after.length);
      if (JSON.stringify(after.slice(0, 2)) !== snapshot) throw new Error("legacy rows changed after reconcile");
      if (effectiveLedgerEntries(after).some((entry) => entry.reservation)) throw new Error("hold remained");
      const settledSpend = spendSince(after, "gemini", "2026-10-01T00:00:00.000Z");
      if (settledSpend !== 2.75) throw new Error("settled spend " + settledSpend);
      console.log("ok");
    `;
    const env = { ...process.env, ORACLE_STATE_DIR: stateDir, ORACLE_RUNS_DIR: runsDir, ORACLE_NO_PROMPT: "1" };
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" });
    assert.match(out, /^ok\n/);
    const onDisk = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(onDisk.length, 4);
    assert.deepEqual(onDisk.slice(0, 2), original);
    assert.equal(onDisk[3].reconcilesReservationId, "cap-legacy-upgrade-2026-10-01T00:00:00.000Z-1");
    assert.equal(onDisk[3].costUsd, 1.5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loopback: postAsApp real HTTP transport posts only while author trust and CI head stay eligible", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oracle-loopback-post-"));
  writeFileSync(join(dir, "brief.md"), "# brief\n\nfinding\n");
  let postCount = 0;
  const seen = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      postCount += 1;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null, body: raw });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ html_url: "https://github.com/example-org/api-oracle/pull/9#issuecomment-loopback" }));
    });
  });
  try {
    const port = await listen(server);
    const apiBase = `http://127.0.0.1:${port}`;
    const runFacts = { headRepo: repo, headSha: "aaaa111", prNumbers: [9] };

    // (a) allowed posting sends the real HTTP POST and succeeds (no deps.post: default commentOnPr -> ghApi -> fetch).
    {
      const entries = [];
      const meta = { id: "loopback-allowed", lane: "pr-audit", provider: "openai", model: "m", costUsd: 0.01 };
      const ticket = { id: meta.id, lane: "pr-audit", ghRepo: repo, pr: 9, runId: "123" };
      const before = postCount;
      const posted = await postAsApp(commentCfg, ticket, meta, dir, {
        live: () => ({ pr: openPr, run: runFacts, comments: [] }),
        credentials: () => ({ appId: "1", pem: "not-a-key" }),
        mint: async () => ({ token: "ghs_test" }),
        ledger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
        entries: () => entries,
        quotasFile: join(dir, "loopback-allowed-quotas.json"),
        apiBase,
        now,
      });
      assert.equal(postCount, before + 1);
      assert.equal(posted.url, "https://github.com/example-org/api-oracle/pull/9#issuecomment-loopback");
      const hit = seen[seen.length - 1];
      assert.equal(hit.method, "POST");
      assert.equal(hit.url, "/repos/example-org/api-oracle/issues/9/comments");
      assert.equal(hit.auth, "Bearer ghs_test");
      assert.match(JSON.parse(hit.body).body, /api-oracle brief loopback-allowed/);
    }

    // (b) author trust revoked during token minting: reject before any HTTP POST.
    {
      const entries = [];
      let author = "example-maintainer";
      const meta = { id: "loopback-untrusted", lane: "pr-audit", provider: "openai", model: "m", costUsd: 0.01 };
      const ticket = { id: meta.id, lane: "pr-audit", ghRepo: repo, pr: 9, runId: "123" };
      const before = postCount;
      const refused = await postAsApp(commentCfg, ticket, meta, dir, {
        live: () => ({ pr: { ...openPr, author }, run: runFacts, comments: [] }),
        credentials: () => ({ appId: "1", pem: "not-a-key" }),
        mint: async () => { author = "untrusted-eve"; return { token: "ghs_test" }; },
        ledger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
        entries: () => entries,
        quotasFile: join(dir, "loopback-untrusted-quotas.json"),
        apiBase,
        now,
      });
      assert.equal(postCount, before, "postCount must stay 0 for this case (no HTTP POST hits the server)");
      assert.match(refused.skipped, /not trusted/);
      assert.equal(entries.some((entry) => entry.prComment), false);
    }

    // (c) CI head moves during token minting: reject before any HTTP POST.
    {
      const entries = [];
      let headSha = "aaaa111";
      const meta = { id: "loopback-stale-head", lane: "pr-audit", provider: "openai", model: "m", costUsd: 0.01 };
      const ticket = { id: meta.id, lane: "pr-audit", ghRepo: repo, pr: 9, runId: "123" };
      const before = postCount;
      const refused = await postAsApp(commentCfg, ticket, meta, dir, {
        live: () => ({ pr: { ...openPr, headSha }, run: runFacts, comments: [] }),
        credentials: () => ({ appId: "1", pem: "not-a-key" }),
        mint: async () => { headSha = "bbbb222"; return { token: "ghs_test" }; },
        ledger: (entry) => entries.push({ at: now.toISOString(), ...entry }),
        entries: () => entries,
        quotasFile: join(dir, "loopback-stale-quotas.json"),
        apiBase,
        now,
      });
      assert.equal(postCount, before, "postCount must stay 0 for this case (no HTTP POST hits the server)");
      assert.match(refused.skipped, /stale run/);
      assert.equal(entries.some((entry) => entry.prComment), false);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pre-upgrade compatibility: legacy ledger cap-check, concurrent admission, and reconciliation preserve prior rows", async () => {
  const cfg = loadConfigWithGeminiCap();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oracle-preupgrade-")));
  try {
    // Seed origin/main-shaped JSONL (no reservation/reconciliation fields) as raw bytes.
    const legacy = [
      { at: now.toISOString(), id: "legacy-gemini", lane: "ux-explore", provider: "gemini", model: "gemini-4-neon", costUsd: 90 },
      { at: now.toISOString(), id: "legacy-openai", lane: "synthesis", provider: "openai", model: "gpt-6.2-sol", costUsd: 0.5, usage: { input: 10, output: 2 } },
    ];
    const legacyBytes = `${legacy.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
    const ledgerPath = join(root, "ledger.jsonl");
    writeFileSync(ledgerPath, legacyBytes);
    const loaded = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(loaded, legacy);
    assert.equal(loaded.some((entry) => entry.reservation || entry.reservationId || entry.reconcilesReservationId), false);
    assert.equal(spendSince(loaded, "gemini", monthStartIso(now)), 90);
    assert.equal(providerOpen("gemini", { closures: {}, entries: loaded, providers: cfg.providers, now }).open, true);

    // Concurrent cap admission against the legacy rows: only one caller may spend the reserve.
    const entries = loaded.map((entry) => ({ ...entry }));
    const legacySnapshot = JSON.stringify(entries);
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const deps = geminiDeps(cfg, entries, async () => {
      calls += 1;
      await gate;
      return { ok: true, text: "VERDICT: ok\n\nFINDINGS:\n- none\n\nSKIPPED: nothing", usage: { input: 1_000, output: 100 }, meta: {} };
    });
    let skipped;
    const both = Promise.all([
      runTicket({ id: "preupgrade-a", lane: "ux-explore" }, { deps }),
      runTicket({ id: "preupgrade-b", lane: "ux-explore" }, { deps }).then((result) => { skipped = result; return result; }),
    ]);
    await Promise.resolve();
    assert.equal(calls, 1);
    assert.equal(skipped.ok, false);
    release();
    const [winner] = await both;
    assert.equal(winner.ok, true);
    assert.equal(JSON.stringify(entries.slice(0, 2)), legacySnapshot, "legacy rows must not be mutated by cap admission");

    // Interrupted-reservation reconciliation appends after the legacy prefix without rewriting it.
    const reservationId = `cap-preupgrade-${monthStartIso(now)}-1`;
    appendFileSync(ledgerPath, `${JSON.stringify({ at: now.toISOString(), id: "preupgrade", lane: "ux-explore", provider: "gemini", reservation: true, reservationId, reservationMonth: monthStartIso(now), costUsd: GEMINI_CALL_RESERVE_USD })}\n`);
    const midBytes = readFileSync(ledgerPath, "utf8");
    assert.ok(midBytes.startsWith(legacyBytes), "legacy prefix bytes preserved after reservation append");
    const mid = midBytes.trim().split("\n").map((line) => JSON.parse(line));
    reconcileCapReservation({
      reservationId,
      costUsd: 1.5,
      entries: mid,
      append: (entry) => appendFileSync(ledgerPath, `${JSON.stringify({ at: now.toISOString(), ...entry })}\n`),
    });
    const afterBytes = readFileSync(ledgerPath, "utf8");
    assert.ok(afterBytes.startsWith(legacyBytes), "legacy prefix bytes preserved after reconciliation");
    const after = afterBytes.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(after.slice(0, 2), legacy);
    assert.equal(effectiveLedgerEntries(after).some((entry) => entry.reservation), false);
    assert.equal(spendSince(after, "gemini", monthStartIso(now)), 91.5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
