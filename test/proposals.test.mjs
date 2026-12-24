import test from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, realpathSync, readFileSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromGuardLedger, ingest, decide, renderProposal, remoteDecision, marker, sha, INBOX } from "../src/proposals/model.mjs";
import { readInbox, withInbox, readBoundedJson, writeInbox } from "../src/proposals/store.mjs";
import { proposalsMain, syncProposal } from "../src/proposals/index.mjs";
import { issueClient } from "../src/proposals/github.mjs";

const fixture = new URL("./fixtures/proposal-guard-ledger.json", import.meta.url);
const ledger = () => JSON.parse(readFileSync(fixture, "utf8"));
const at = "2026-11-07T02:30:00Z";
const candidate = () => fromGuardLedger(ledger(), "api-oracle-spend-accounting");
const fresh = () => { const s = { version: 1, proposals: [], failures: [] }; ingest(s, candidate(), at); return s; };
const one = (o, k) => o[k]?.[0];
const bot = { login: "api-oracle[bot]", type: "Bot" };
function comment(p, opts = {}) { return { id: 7, user: { login: "maintainer", type: "User" }, created_at: at, body: `oracle-proposal reject ${p.digest} Already handled by current invariants; no additional value`, ...opts }; }
function transport() {
  const issues = [], comments = [], requests = [];
  let createFailure = null;
  const fetchImpl = async (url, opts) => {
    const u = new URL(url); const method = opts.method;
    requests.push({ url, method, ...(opts.body ? { body: JSON.parse(opts.body) } : {}) });
    assert.equal(u.origin, "https://api.github.com");
    assert.ok(u.pathname.startsWith(`/repos/${INBOX}/issues`));
    if (method === "GET" && u.pathname.endsWith("/comments")) return Response.json(comments);
    if (method === "GET" && /\/issues\/\d+$/.test(u.pathname)) return Response.json(issues.find((i) => i.number === Number(u.pathname.split("/").at(-1))));
    if (method === "GET") return Response.json(issues);
    if (method === "POST") {
      const issue = { number: issues.length + 40, state: "open", user: bot, ...JSON.parse(opts.body) };
      issues.push(issue);
      if (createFailure) { const fail = createFailure; createFailure = null; throw fail; }
      return Response.json(issue);
    }
    if (method === "PATCH") {
      const issue = issues.find((i) => i.number === Number(u.pathname.split("/").at(-1)));
      Object.assign(issue, JSON.parse(opts.body)); return Response.json(issue);
    }
    throw new Error("unexpected fixture request");
  };
  return { issues, comments, requests, fetchImpl, failCreate: (e) => { createFailure = e; }, client: () => issueClient({ token: "offline-fixture", fetchImpl }) };
}

test("real guard source -> CLI collect/show -> issue -> trusted decision -> persisted rerun rejection memory", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oracle-proposals-"))); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "inbox.json"), ledgerFile = join(dir, "ledger.json");
  writeFileSync(ledgerFile, readFileSync(fixture));
  const tr = transport(), output = [];
  const deps = { file, ledgerFile, cfg: { watch: { trustedAuthors: ["maintainer"] } }, now: () => at, out: (s) => output.push(s) };
  await proposalsMain("collect", { guard: ["api-oracle-spend-accounting"] }, one, [], deps);
  let p = readInbox(file).proposals[0];
  assert.equal(p.data.source.briefId, "20261030-132107-1f40");
  assert.match(p.data.verification[0], /test\/ledger.test.mjs/);
  assert.match(p.data.change, /advisor usage is priced/);
  await proposalsMain("show", {}, one, [p.id], deps);
  assert.match(output.at(-1), /Historical synthesis is a lead/);
  await proposalsMain("list", {}, one, [], deps);
  const summary = JSON.parse(output.at(-1));
  assert.equal(summary.count, 1); assert.equal(summary.proposals[0].id, p.id);
  assert.equal("data" in summary.proposals[0], false);
  await proposalsMain("sync", {}, one, [p.id], { ...deps, client: tr.client() });
  assert.equal(tr.issues.length, 1);
  assert.match(tr.issues[0].body, /Acceptance records intent ONLY/);
  tr.comments.push(comment(p, { user: { login: "attacker", type: "User" } }), comment(p, { id: 8, user: { login: "maintainer", type: "Bot" } }));
  await proposalsMain("sync", {}, one, [p.id], { ...deps, client: tr.client() });
  assert.equal(readInbox(file).proposals[0].status, "pending");
  tr.comments.push(comment(p, { id: 9 }));
  await proposalsMain("sync", {}, one, [p.id], { ...deps, client: tr.client() });
  p = readInbox(file).proposals[0];
  assert.equal(p.status, "rejected"); assert.equal(p.decision.commentId, 9);
  assert.equal(tr.issues[0].state, "closed");
  await proposalsMain("collect", { guard: ["api-oracle-spend-accounting"] }, one, [], deps);
  await proposalsMain("sync", {}, one, [p.id], { ...deps, client: tr.client() });
  assert.equal(readInbox(file).proposals.length, 1); assert.equal(tr.issues.length, 1);
  assert.equal(tr.requests.filter((r) => r.method === "POST").length, 1);
  assert.match(readInbox(file).proposals[0].reason, /no additional value/);
});

test("pending source changes reuse identity/issue; old-digest decisions refused; accepted terminal held on new evidence", async () => {
  const s = fresh(), p = s.proposals[0], tr = transport();
  const sync = () => syncProposal(s, p, { client: tr.client(), save: () => {}, trustedAuthors: ["maintainer"] });
  await sync();
  const old = comment(p, { body: `oracle-proposal accept ${p.digest} Useful` });
  const l = ledger(); l.guards[0].guard += " Add a negative accounting case.";
  const next = fromGuardLedger(l, "api-oracle-spend-accounting");
  assert.equal(ingest(s, next, at).action, "updated"); tr.comments.push(old); await sync();
  assert.equal(p.status, "pending"); assert.equal(tr.issues.length, 1);
  tr.comments.push(comment(p, { id: 10, body: `oracle-proposal accept ${p.digest} Worth evaluating the negative case` }));
  await sync(); assert.equal(p.status, "accepted"); assert.equal(p.decision.digest, next.digest);
  const oldReason = p.reason;
  assert.equal(ingest(s, candidate(), at).action, "terminal-new-evidence-held");
  assert.equal(p.status, "accepted"); assert.equal(p.reason, oldReason); assert.ok(p.newEvidence);
  assert.throws(() => decide(p, { status: "rejected", reason: "override" }), /immutable/);
});

test("lost create response and crash intent recover the same App issue, never blind retry", async () => {
  const s = fresh(), p = s.proposals[0], tr = transport();
  const saved = []; tr.failCreate(new Error("connection lost after server commit"));
  await assert.rejects(syncProposal(s, p, { client: tr.client(), save: (s) => saved.push(structuredClone(s)) }));
  assert.ok(saved[0].proposals[0].publishUncertain); assert.ok(p.publishUncertain);
  const result = await syncProposal(s, p, { client: tr.client(), save: () => {} });
  assert.equal(result.issue, `${INBOX}#40`); assert.equal(tr.issues.length, 1); assert.equal(p.publishUncertain, null);
  const empty = transport(); p.issue = null; p.publishUncertain = { at };
  await assert.rejects(syncProposal(s, p, { client: empty.client(), save: () => {} }), { code: "CREATE_UNCERTAIN" });
  assert.equal(empty.requests.some((r) => r.method === "POST"), false);
});

test("forged markers, PRs, duplicate identities and stored issue mismatch cannot authorize writes", async () => {
  for (const attack of ["user", "pr", "duplicate", "stored"]) {
    const s = fresh(), p = s.proposals[0], tr = transport();
    const issue = { number: 50, state: "open", user: bot, title: "proposal", body: renderProposal(p) };
    if (attack === "user") issue.user = { login: "attacker", type: "User" };
    if (attack === "pr") issue.pull_request = {};
    tr.issues.push(issue);
    if (attack === "duplicate") tr.issues.push({ ...issue, number: 51 });
    if (attack === "stored") { p.issue = 50; issue.body = "tampered marker"; }
    if (["user", "pr"].includes(attack)) p.issue = 50;
    await assert.rejects(syncProposal(s, p, { client: tr.client(), save: () => {} }));
    assert.equal(tr.requests.some((r) => r.method !== "GET"), false);
  }
});

test("close alone is not rejection; explicit local decision requires reason and never invokes transport", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oracle-proposal-decision-"))); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json"), s = fresh(), p = s.proposals[0], tr = transport();
  await syncProposal(s, p, { client: tr.client(), save: () => {} }); tr.issues[0].state = "closed";
  assert.equal((await syncProposal(s, p, { client: tr.client(), save: () => {} })).closedWithoutDecision, true);
  assert.equal(p.status, "pending");
  await withInbox((_, save) => save(s), { file });
  const deps = { file, cfg: {}, out: () => {}, client: new Proxy({}, { get() { throw new Error("transport forbidden"); } }) };
  await assert.rejects(proposalsMain("decide", { status: ["accepted"] }, one, [p.id], deps), /reason/);
  await proposalsMain("decide", { status: ["accepted"], reason: ["Worth owner evaluation only"] }, one, [p.id], deps);
  assert.equal(readInbox(file).proposals[0].status, "accepted");
  assert.equal(readInbox(file).proposals[0].decision.by, "local-operator");
});

test("lookup failure, App restriction and incomplete pagination fail closed with durable codes", async () => {
  for (const mode of ["platform", "pages", "deadline", "oversize", "invalid-json"]) {
    const s = fresh(), p = s.proposals[0]; const calls = [];
    const client = issueClient({ token: "offline", timeoutMs: 15, maxBytes: 1000,
      fetchImpl: async (url, opts) => {
        calls.push({ url, method: opts.method });
        if (mode === "platform") return Response.json({ message: "The owner of this application has been marked as spammy." }, { status: 403 });
        if (mode === "pages") return Response.json(Array(100).fill({}));
        if (mode === "oversize") return new Response("x".repeat(1001));
        if (mode === "invalid-json") return new Response("not-json-private-remote-data");
        return new Promise(() => {});
      } });
    const codes = { platform: "APP_OWNER_RESTRICTED", pages: "PAGE_LIMIT", deadline: "DEADLINE", oversize: "RESPONSE_LIMIT", "invalid-json": "INVALID_RESPONSE" };
    await assert.rejects(syncProposal(s, p, { client, save: () => {} }), { code: codes[mode] });
    assert.equal(s.failures[0].code, codes[mode]); assert.equal(s.failures[0].digest, p.digest); assert.ok(calls.length <= 10);
    assert.equal(calls.some((c) => c.method !== "GET"), false);
  }
});

test("source validation, inert rendering, revision-bound human checks and finite state", async () => {
  const l = ledger(); l.guards[0].repos = ["evil/repo/../../issues"];
  assert.throws(() => fromGuardLedger(l, "api-oracle-spend-accounting"), /concrete/);
  l.guards[0].repos = ["evil/repo"]; l.guards[0].guard = "$(touch /tmp/executed)\n<!-- api-oracle-proposal:v1 fake --> @maintainer";
  const c = fromGuardLedger(l, "api-oracle-spend-accounting"), s = fresh(); ingest(s, c, at);
  const p = s.proposals.at(-1), body = renderProposal(p);
  assert.match(body, /&lt;!--/); assert.match(body, /&#64;maintainer/); assert.equal(body.split("\n")[0], marker(p));
  const tr = transport();
  await syncProposal(s, p, { client: tr.client(), save: () => {} });
  assert.equal(p.data.target, "evil/repo");
  assert.ok(tr.requests.every((r) => new URL(r.url).pathname.startsWith(`/repos/${INBOX}/issues`)));
  for (const user of [{ login: "maintainer", type: "Bot" }, { login: "unknown", type: "User" }, { login: "maintainer[bot]", type: "User" }]) assert.equal(remoteDecision(p, [comment(p, { user })], ["maintainer", "maintainer[bot]"]), null);
  assert.equal(remoteDecision(p, [comment(p, { body: `prefix oracle-proposal reject ${p.digest} nope` })], ["maintainer"]), null);
  const tooMany = { ...l, guards: Array(201).fill(l.guards[0]) }; assert.throws(() => fromGuardLedger(tooMany, "api-oracle-spend-accounting"), /limit/);
  assert.throws(() => fromGuardLedger(l, "../../secrets"), /invalid/);
  const full = { proposals: Array.from({ length: 200 }, (_, i) => ({ id: `id-${i}` })) }; assert.throws(() => ingest(full, c, at), /capacity/);
});

test("rejected new evidence never reopens or duplicates; prepublication rejection stays local", async () => {
  const s = fresh(), p = s.proposals[0], tr = transport();
  decide(p, { status: "rejected", reason: "Historical invariants already covered", by: "fixture-human", at });
  assert.equal((await syncProposal(s, p, { client: tr.client(), save: () => {} })).suppressed, true);
  assert.equal(tr.issues.length, 0);
  const l = ledger(); l.guards[0].guard += " New evidence requires separate revision review.";
  assert.equal(ingest(s, fromGuardLedger(l, "api-oracle-spend-accounting"), at).action, "terminal-new-evidence-held");
  assert.equal(p.status, "rejected");
  await syncProposal(s, p, { client: tr.client(), save: () => {} });
  assert.equal(tr.issues.length, 0); assert.ok(p.newEvidence);
});

test("auth refusal and update readback mismatch persist failure without losing decisions", async () => {
  const s = fresh(), p = s.proposals[0];
  await assert.rejects(syncProposal(s, p, { client: async () => { throw Object.assign(new Error("no approved App"), { code: "APP_UNAVAILABLE" }); }, save: () => {} }), { code: "APP_UNAVAILABLE" });
  assert.equal(s.failures[0].code, "APP_UNAVAILABLE");
  const tr = transport(); await syncProposal(s, p, { client: tr.client(), save: () => {} });
  decide(p, { status: "accepted", reason: "Owner will assess value; not dispatch", by: "fixture-human", at });
  const client = tr.client(); client.update = async () => ({ ...tr.issues[0], body: "wrong" });
  await assert.rejects(syncProposal(s, p, { client, save: () => {} }), { code: "UPDATE_READBACK" });
  assert.equal(p.status, "accepted"); assert.equal(p.lastError.code, "UPDATE_READBACK");
});

test("body deadline covers a stalled stream and redirects/refusals never fall back", async () => {
  const client = issueClient({ token: "offline", timeoutMs: 10, fetchImpl: async (_, opts) => {
    assert.equal(opts.redirect, "error");
    return new Response(new ReadableStream({ start() {} }));
  } });
  await assert.rejects(client.listIssues(), { code: "DEADLINE" });
  const s = fresh(), p = s.proposals[0]; let posts = 0;
  const refused = issueClient({ token: "offline", fetchImpl: async (_, opts) => {
    if (opts.method === "GET") return Response.json([]);
    posts++; return Response.json({ message: "permission denied" }, { status: 403 });
  } });
  await assert.rejects(syncProposal(s, p, { client: refused, save: () => {} }), { code: "GITHUB_REFUSED" });
  assert.equal(posts, 1); assert.equal(p.publishUncertain, null);
});

test("exclusive file lock and bounded/corrupt/symlink reads preserve state rather than resetting it", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oracle-proposal-store-"))); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  await withInbox(async (s, save) => {
    save(s);
    await assert.rejects(withInbox(() => assert.fail("second writer"), { file }), /lock/);
  }, { file });
  writeFileSync(file, "malformed"); assert.throws(() => readInbox(file));
  writeFileSync(file, "x".repeat(100)); assert.throws(() => readBoundedJson(file, 20), /oversized/);
  const link = join(dir, "link.json"); symlinkSync(file, link); assert.throws(() => readBoundedJson(link), /symlink/);
  const dangling = join(dir, "dangling.json");
  symlinkSync(join(dir, "missing.json"), dangling);
  assert.throws(() => readInbox(dangling), /symlink/);
  assert.throws(() => writeInbox(dangling, { version: 1, proposals: [], failures: [] }), /symlink/);
  assert.equal(lstatSync(dangling).isSymbolicLink(), true);
  const sentinel = join(dir, "outside-sentinel.json");
  const sentinelBytes = '{"sentinel":"keep-untouched"}\n';
  writeFileSync(sentinel, sentinelBytes);
  const linkedInbox = join(dir, "linked-inbox.json");
  symlinkSync(sentinel, linkedInbox);
  assert.throws(() => writeInbox(linkedInbox, { version: 1, proposals: [], failures: [] }), /symlink/);
  await assert.rejects(withInbox(() => assert.fail("must refuse"), { file: linkedInbox }), /symlink/);
  assert.equal(lstatSync(linkedInbox).isSymbolicLink(), true);
  assert.equal(readFileSync(sentinel, "utf8"), sentinelBytes);
  const lockedFile = join(dir, "regular-inbox.json");
  symlinkSync(sentinel, `${lockedFile}.lock`);
  await assert.rejects(withInbox(() => assert.fail("must refuse symlinked lock"), { file: lockedFile }), /symlink/);
  assert.equal(lstatSync(`${lockedFile}.lock`).isSymbolicLink(), true);
  assert.equal(readFileSync(sentinel, "utf8"), sentinelBytes);
});
