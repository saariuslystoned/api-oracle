// diff-audit worktree dedupe: an unchanged diff is skipped before any
// provider call, and a changed one is audited with the worktree's earlier
// findings as a do-not-repeat list (review synthesis: ~$20 of $30.59 went on
// re-auditing the same worktrees and re-reporting the same top finding).
// Briefs and findings are injected; the git cases use a throwaway repo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, realpathSync, existsSync, symlinkSync, lstatSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  diffHash,
  diffLineTokens,
  tokenDeltaLines,
  readDiffTokens,
  writeDiffTokens,
  diffAuditGate,
  briefFindings,
  doNotRepeatBlock,
  skippedBriefText,
  DO_NOT_REPEAT_MAX,
} from "../src/diff-audit/dedupe.mjs";
import { build, currentDiff, resolveDiffBase } from "../src/lanes/index.mjs";
import { updateMeta, writeBrief } from "../src/brief.mjs";
import { onTurnEnd } from "../src/hooks.mjs";
import { gateDiffAudit } from "../src/run.mjs";
import { loadConfig } from "../src/config.mjs";

const diff = { committed: "diff --git a/x b/x\n+a\n", working: "", untracked: "" };
const audit = (id, hash, extra = {}) => ({ id, lane: "diff-audit", provider: "openai", error: null, createdAt: `2026-11-01T00:00:0${id.at(-1)}Z`, dir: id, diffHash: hash, diffBranch: "feat", diffBase: "main", ...extra });
const shrink = { severity: "medium", location: "test/tiers.mjs:12", text: "PR-tier coverage shrinks." };
const other = { severity: "low", location: "src/a.mjs:3", text: "Unchecked null." };
const findingsBy = { a1: [shrink], a2: [shrink, other] };
const findings = (dir) => findingsBy[dir] ?? [];

test("an unchanged diff is skipped and names the audit it duplicates", () => {
  const h = diffHash(diff);
  const g = diffAuditGate({ diff, branch: "feat", briefs: [audit("a1", "old"), audit("a2", h)], findings });
  assert.equal(g.skip, true);
  assert.equal(g.last.id, "a2");
  assert.match(g.why, /diff unchanged since diff-audit a2/);
  assert.match(skippedBriefText(g), /^VERDICT: skipped: diff unchanged/);
});

test("a changed diff runs with every earlier finding once as the do-not-repeat list", () => {
  const g = diffAuditGate({ diff, branch: "feat", briefs: [audit("a1", "h1"), audit("a2", "h2")], findings });
  assert.equal(g.skip, false);
  assert.deepEqual(g.doNotRepeat, [shrink, other]);
  assert.deepEqual(g.meta, { diffHash: diffHash(diff), diffBranch: "feat", diffBase: "main" });
});

test("only real audits of the same branch and base count: other branches, bases, errors, skips and pre-dedupe briefs do not", () => {
  const h = diffHash(diff);
  const briefs = [
    audit("b1", h, { diffBranch: "other" }),
    audit("b2", h, { diffBase: "develop" }),
    audit("b3", h, { error: "openai 500" }),
    audit("b4", h, { provider: null }),
    audit("b5", undefined),
    audit("b6", h, { lane: "pr-audit" }),
  ];
  const g = diffAuditGate({ diff, branch: "feat", briefs, findings: () => [shrink] });
  assert.equal(g.skip, false);
  assert.equal(g.last, null);
  assert.deepEqual(g.doNotRepeat, []);
});

test("the base is part of the hash, and the do-not-repeat list keeps the newest findings up to the cap", () => {
  assert.notEqual(diffHash(diff, "main"), diffHash(diff, "develop"));
  const many = Array.from({ length: DO_NOT_REPEAT_MAX + 5 }, (_, i) => ({ severity: "low", location: `f.mjs:${i}`, text: "x" }));
  const g = diffAuditGate({ diff, branch: "feat", briefs: [audit("c1", "h1"), audit("c2", "h2")], findings: (dir) => (dir === "c2" ? many.slice(0, 3) : many) });
  assert.equal(g.doNotRepeat.length, DO_NOT_REPEAT_MAX);
  assert.deepEqual(g.doNotRepeat.slice(0, 3), many.slice(0, 3));
});

test("findings come from result.json, else from the FINDINGS lines of brief.md", () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-diff-audit-"));
  try {
    mkdirSync(join(root, "s"));
    writeFileSync(join(root, "s", "result.json"), JSON.stringify({ verdict: "v", findings: [shrink], skipped: "nothing" }));
    assert.deepEqual(briefFindings(join(root, "s")), [shrink]);
    mkdirSync(join(root, "m"));
    writeFileSync(join(root, "m", "brief.md"), `# diff-audit · m\n\nVERDICT: v\n\nFINDINGS:\n- [${other.severity}] ${other.location} — ${other.text}\n\nSKIPPED: nothing\n`);
    assert.deepEqual(briefFindings(join(root, "m")), [other]);
    assert.deepEqual(briefFindings(join(root, "none")), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the diff-audit prompt carries the do-not-repeat list and asks for new or changed findings only", () => {
  const policy = loadConfig().policy;
  const plain = build("diff-audit", { lane: "diff-audit", repo: "/r", diff }, policy);
  assert.equal(plain.maxTokens, 20_000);
  assert.doesNotMatch(plain.user, /Do not repeat/);
  const withPrior = build("diff-audit", { lane: "diff-audit", repo: "/r", diff, doNotRepeat: [shrink] }, policy);
  assert.ok(withPrior.user.endsWith(doNotRepeatBlock([shrink])));
  assert.match(withPrior.user, /Do not repeat these; report only new findings/);
  assert.match(withPrior.user, /- \[medium\] test\/tiers\.mjs:12 — PR-tier coverage shrinks\./);
});

test("the run gate hashes the live worktree: a second run on the same tree skips, an edit runs again", () => {
  const repo = mkdtempSync(join(tmpdir(), "oracle-diff-audit-repo-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("checkout", "-q", "-b", "feat");
    writeFileSync(join(repo, "a.txt"), "two\n");
    const ticket = { lane: "diff-audit", repo };
    const first = gateDiffAudit(ticket, { briefs: [], findings });
    assert.equal(first.skip, false);
    assert.equal(first.meta.diffBranch, "feat");
    assert.match(first.diff.working, /\+two/);
    const prior = [audit("d1", first.meta.diffHash)];
    assert.equal(gateDiffAudit(ticket, { briefs: prior, findings }).skip, true);
    writeFileSync(join(repo, "a.txt"), "three\n");
    const changed = gateDiffAudit(ticket, { briefs: [audit("a1", first.meta.diffHash)], findings });
    assert.equal(changed.skip, false);
    assert.deepEqual(changed.doNotRepeat, [shrink]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("committing already-audited working-tree changes keeps diffHash invariant and skips re-auditing", () => {
  const repo = mkdtempSync(join(tmpdir(), "oracle-diff-audit-commit-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "app.mjs"), "export const v = 0;\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("checkout", "-q", "-b", "feat/work");

    // 30 lines of working-tree changes (uncommitted).
    const body = Array.from({ length: 30 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n";
    writeFileSync(join(repo, "app.mjs"), body);

    const beforeCommit = gateDiffAudit({ lane: "diff-audit", repo }, { briefs: [], findings });
    assert.equal(beforeCommit.skip, false);

    // Stage and commit the exact same working-tree changes without modifying code.
    git("add", ".");
    git("commit", "-q", "-m", "commit audited work");

    const afterCommit = gateDiffAudit(
      { lane: "diff-audit", repo },
      { briefs: [audit("a1", beforeCommit.meta.diffHash, { diffBranch: "feat/work" })], findings },
    );
    assert.equal(afterCommit.skip, true, "committing already-audited working-tree edits must not re-audit");
    assert.equal(afterCommit.reason, "unchanged");

    // Calling from a subdirectory normalizes repo to the worktree root and still matches prior briefs.
    const subDir = join(repo, "sub");
    mkdirSync(subDir);
    const fromSubdir = gateDiffAudit(
      { lane: "diff-audit", repo: subDir },
      { briefs: [audit("a1", beforeCommit.meta.diffHash, { diffBranch: "feat/work" })], findings },
    );
    assert.equal(fromSubdir.repo, realpathSync(repo));
    assert.equal(fromSubdir.skip, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("onTurnEnd and gateDiffAudit skip small incremental edits (< diffAuditMinLines) on a large branch until cumulative delta reaches threshold", () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-diff-audit-delta-"));
  const repo = join(tmp, "repo");
  const briefDir1 = join(tmp, "brief-1");
  mkdirSync(repo, { recursive: true });
  mkdirSync(briefDir1, { recursive: true });
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "mod.mjs"), "export const base = true;\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("checkout", "-q", "-b", "feat/large");

    const cfg = loadConfig();
    const minLines = cfg.policy.diffAuditMinLines; // 40

    // Initial 45-line feature branch commit (>= diffAuditMinLines 40).
    const initialLines = Array.from({ length: minLines + 5 }, (_, i) => `export const f${i} = ${i};`);
    writeFileSync(join(repo, "mod.mjs"), initialLines.join("\n") + "\n");
    git("add", ".");
    git("commit", "-q", "-m", "initial 45 lines");

    let markerState = {};
    const queued = [];
    const briefs = [];
    const hookDeps = {
      cfg,
      markers: () => markerState,
      writeMarkers: (next) => { markerState = next; },
      listBriefs: () => briefs,
      pending: () => [],
      enqueue: (t) => {
        const entry = { ...t, id: `q-${queued.length + 1}`, createdAt: `2026-11-01T01:00:0${queued.length + 1}Z` };
        queued.push(entry);
        return entry;
      },
    };

    // Turn 1: 45-line initial branch diff enqueues and runs Audit 1.
    const t1 = onTurnEnd({ cwd: repo, source: "stop", deps: hookDeps });
    assert.equal(t1.enqueued, true);
    const g1 = gateDiffAudit({ lane: "diff-audit", repo }, { cfg, briefs, findings });
    assert.equal(g1.skip, false);
    writeDiffTokens(briefDir1, g1.tokens);
    assert.deepEqual(readDiffTokens({ dir: briefDir1 }), g1.tokens);
    writeFileSync(join(briefDir1, "result.json"), JSON.stringify({ verdict: "1 finding", findings: [shrink], skipped: "nothing" }));
    briefs.push(audit("a1", g1.meta.diffHash, { dir: briefDir1, diffBranch: "feat/large" }));

    // Turn 2: 3 new lines added on top of the 45-line branch (total branch diff > 40, but delta since a1 is 3 < 40!).
    writeFileSync(join(repo, "mod.mjs"), [...initialLines, "export const extra1 = 1;", "export const extra2 = 2;", "export const extra3 = 3;"].join("\n") + "\n");
    const t2 = onTurnEnd({ cwd: repo, source: "stop", deps: hookDeps });
    assert.equal(t2.enqueued, false, "small 3-line increment on a 45-line branch must NOT enqueue another diff-audit");
    assert.match(t2.why, new RegExp(`diff delta 3 lines < ${minLines}`));

    const g2 = gateDiffAudit({ lane: "diff-audit", repo }, { cfg, briefs });
    assert.equal(g2.skip, true, "run gate also skips < diffAuditMinLines increment");
    assert.equal(g2.reason, "below-min-delta");
    assert.equal(g2.deltaLines, 3);
    assert.match(skippedBriefText(g2), new RegExp(`VERDICT: skipped: diff delta 3 lines < ${minLines} since diff-audit a1`));

    // Turn 3: 5 more lines added (cumulative delta = 8 < 40) -> still skipped without losing cumulative baseline!
    const eightExtra = Array.from({ length: 8 }, (_, i) => `export const extra${i} = ${i};`);
    writeFileSync(join(repo, "mod.mjs"), [...initialLines, ...eightExtra].join("\n") + "\n");
    const t3 = onTurnEnd({ cwd: repo, source: "stop", deps: hookDeps });
    assert.equal(t3.enqueued, false);
    assert.match(t3.why, new RegExp(`diff delta 8 lines < ${minLines}`));

    // Turn 4: 42 cumulative new lines since a1 (>= 40) -> enqueues and runs Audit 2 with a1's finding in doNotRepeat!
    const overThresholdExtra = Array.from({ length: minLines + 2 }, (_, i) => `export const extra${i} = ${i};`);
    writeFileSync(join(repo, "mod.mjs"), [...initialLines, ...overThresholdExtra].join("\n") + "\n");
    const t4 = onTurnEnd({ cwd: repo, source: "stop", deps: hookDeps });
    assert.equal(t4.enqueued, true, "once cumulative delta since last audit reaches >= diffAuditMinLines, next diff-audit enqueues");
    const g4 = gateDiffAudit({ lane: "diff-audit", repo }, { cfg, briefs });
    assert.equal(g4.skip, false);
    assert.deepEqual(g4.doNotRepeat, [shrink]);
    assert.equal(tokenDeltaLines(diffLineTokens(g1.diff).tokens, diffLineTokens(g4.diff).tokens), minLines + 2);

    // Record Audit 2 at g4 so we can test same-file rearrangement of already-audited added lines.
    const briefDir2 = join(tmp, "brief-2");
    mkdirSync(briefDir2, { recursive: true });
    writeDiffTokens(briefDir2, g4.tokens);
    writeFileSync(join(briefDir2, "result.json"), JSON.stringify({ verdict: "ok", findings: [other], skipped: "nothing" }));
    briefs.push(audit("a2", g4.meta.diffHash, { dir: briefDir2, diffBranch: "feat/large" }));

    // Turn 5: Rearrange the existing added lines in mod.mjs (move 25 lines to the top) without adding/removing any line.
    // The multiset of file+line tokens is identical, but execution order changed by >= diffAuditMinLines!
    const rearranged = [...overThresholdExtra.slice(0, 25), ...initialLines, ...overThresholdExtra.slice(25)];
    writeFileSync(join(repo, "mod.mjs"), rearranged.join("\n") + "\n");
    const rearrangeDelta = tokenDeltaLines(g4.tokens, diffLineTokens(gateDiffAudit({ lane: "diff-audit", repo }, { cfg, briefs: [] }).diff).tokens);
    assert.ok(rearrangeDelta >= minLines, `expected rearrangement edit distance >= ${minLines}, got ${rearrangeDelta}`);
    const t5 = onTurnEnd({ cwd: repo, source: "stop", deps: hookDeps });
    assert.equal(t5.enqueued, true, "rearranging a substantial added block in the same file must enqueue a diff-audit");
    const g5 = gateDiffAudit({ lane: "diff-audit", repo }, { cfg, briefs });
    assert.equal(g5.skip, false, "run gate must NOT skip a substantial same-file rearrangement");

    // Turn 6: Move a 45-line added block across unchanged base code while preserving its internal line order.
    // Seed a multi-line base file on main, add a 45-line block BEFORE the unchanged base code (Audit 3), then move that exact 45-line block AFTER the unchanged base code.
    git("checkout", "-f", "-q", "main");
    const baseBlock = Array.from({ length: 10 }, (_, i) => `export const baseLine${i} = ${i};`);
    writeFileSync(join(repo, "mod.mjs"), baseBlock.join("\n") + "\n");
    git("add", ".");
    git("commit", "-q", "-m", "multi-line base");
    git("checkout", "-q", "-b", "feat/move-across-base");
    const addedBlock = Array.from({ length: minLines + 5 }, (_, i) => `export const moved${i} = ${i};`);
    writeFileSync(join(repo, "mod.mjs"), [...addedBlock, ...baseBlock].join("\n") + "\n");
    const tBeforeMove = onTurnEnd({ cwd: repo, source: "stop", deps: hookDeps });
    assert.equal(tBeforeMove.enqueued, true);
    const gBeforeMove = gateDiffAudit({ lane: "diff-audit", repo }, { cfg, briefs });
    assert.equal(gBeforeMove.skip, false);
    const briefDir3 = join(tmp, "brief-3");
    mkdirSync(briefDir3, { recursive: true });
    writeDiffTokens(briefDir3, gBeforeMove.tokens);
    writeFileSync(join(briefDir3, "result.json"), JSON.stringify({ verdict: "ok", findings: [], skipped: "nothing" }));
    briefs.push(audit("a3", gBeforeMove.meta.diffHash, { dir: briefDir3, diffBranch: "feat/move-across-base" }));

    // Now move `addedBlock` from before `baseBlock` to after `baseBlock` with identical internal line order:
    writeFileSync(join(repo, "mod.mjs"), [...baseBlock, ...addedBlock].join("\n") + "\n");
    const tAfterMove = onTurnEnd({ cwd: repo, source: "stop", deps: hookDeps });
    assert.equal(tAfterMove.enqueued, true, "moving a 45-line added block across unchanged base code must enqueue a diff-audit");
    const gAfterMove = gateDiffAudit({ lane: "diff-audit", repo }, { cfg, briefs });
    assert.equal(gAfterMove.skip, false, "run gate must NOT skip a 45-line added block moved across unchanged base code");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveDiffBase prefers origin/main when local main is stale, and zero-finding diff-audit briefs auto-mark read", () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-diff-base-"));
  const remote = join(tmp, "remote.git");
  const upstream = join(tmp, "upstream");
  const clone = join(tmp, "clone");
  const gitIn = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  try {
    execFileSync("git", ["init", "--bare", "-q", "-b", "main", remote]);
    gitIn(tmp, "clone", "-q", remote, upstream);
    writeFileSync(join(upstream, "base.txt"), "v1\n");
    gitIn(upstream, "add", ".");
    gitIn(upstream, "commit", "-q", "-m", "v1");
    gitIn(upstream, "push", "-q", "origin", "main");

    // Clone while main is at v1.
    gitIn(tmp, "clone", "-q", remote, clone);

    // Advance origin/main to v2, fetch in clone without advancing local main, then branch off origin/main.
    writeFileSync(join(upstream, "merged.txt"), "already-on-origin-main\n");
    gitIn(upstream, "add", ".");
    gitIn(upstream, "commit", "-q", "-m", "v2 merged");
    gitIn(upstream, "push", "-q", "origin", "main");

    gitIn(clone, "fetch", "-q", "origin", "main");
    gitIn(clone, "checkout", "-q", "-b", "feat/fresh", "origin/main");
    writeFileSync(join(clone, "feature.txt"), "new-feature-change\n");
    gitIn(clone, "add", ".");
    gitIn(clone, "commit", "-q", "-m", "feature commit");

    assert.equal(resolveDiffBase(clone, "main"), "origin/main");
    const d = currentDiff(clone, "main");
    assert.match(d.committed, /feature\.txt/);
    assert.doesNotMatch(d.committed, /merged\.txt/, "must not re-audit commits already on origin/main");

    // When local main is ahead of origin/main and feature branched from local main, keep local main.
    gitIn(clone, "checkout", "-q", "main");
    writeFileSync(join(clone, "local-ahead.txt"), "unpushed-local-main\n");
    gitIn(clone, "add", ".");
    gitIn(clone, "commit", "-q", "-m", "local ahead");
    gitIn(clone, "checkout", "-q", "-b", "feat/from-local");
    writeFileSync(join(clone, "local-feat.txt"), "local-feat\n");
    gitIn(clone, "add", ".");
    gitIn(clone, "commit", "-q", "-m", "local feat");
    assert.equal(resolveDiffBase(clone, "main"), "main");

    // Zero-finding structured diff-audit auto-marks read: true, announced: true; non-zero stays unread.
    const runsDir = join(tmp, "runs");
    const zero = writeBrief({
      ticket: { id: "da-zero", lane: "diff-audit", repo: clone },
      decision: { provider: "openai", reasons: [] },
      model: "gpt-6.1-sol",
      usage: { input: 10, output: 10 },
      costUsd: 0.001,
      json: { verdict: "No new actionable bugs confirmed.", findings: [], skipped: "nothing" },
      runsDir,
    });
    const zeroMeta = JSON.parse(readFileSync(join(zero.dir, "meta.json"), "utf8"));
    assert.equal(zeroMeta.read, true);
    assert.equal(zeroMeta.announced, true);

    const withFinding = writeBrief({
      ticket: { id: "da-hit", lane: "diff-audit", repo: clone },
      decision: { provider: "openai", reasons: [] },
      model: "gpt-6.1-sol",
      usage: { input: 10, output: 10 },
      costUsd: 0.001,
      json: { verdict: "One bug found.", findings: [{ severity: "high", location: "a.mjs:1", text: "Bug." }], skipped: "nothing" },
      runsDir,
    });
    const hitMeta = JSON.parse(readFileSync(join(withFinding.dir, "meta.json"), "utf8"));
    assert.equal(hitMeta.read, false);
    assert.equal(hitMeta.announced, undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("onTurnEnd retries a diff after the previous audit errored", () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-diff-audit-retry-"));
  const repo = join(tmp, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "mod.mjs"), "export const base = true;\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("checkout", "-q", "-b", "feat/retry");
    const minLines = loadConfig().policy.diffAuditMinLines;
    writeFileSync(join(repo, "mod.mjs"), Array.from({ length: minLines + 5 }, (_, i) => `export const f${i} = ${i};`).join("\n") + "\n");
    git("add", ".");
    git("commit", "-q", "-m", "large");
    let markerState = {};
    const queued = [];
    const briefs = [];
    const hookDeps = {
      cfg: loadConfig(),
      markers: () => markerState,
      writeMarkers: (next) => { markerState = next; },
      listBriefs: () => briefs,
      pending: () => [],
      enqueue: (t) => {
        const entry = { ...t, id: `q-${queued.length + 1}`, createdAt: "2026-11-01T01:00:00Z" };
        queued.push(entry);
        return entry;
      },
    };
    const first = onTurnEnd({ cwd: repo, source: "stop", deps: hookDeps });
    assert.equal(first.enqueued, true);
    briefs.push({ id: first.id, lane: "diff-audit", provider: "openai", error: "provider 500", createdAt: "2026-11-01T01:00:01Z", diffBranch: "feat/retry", diffBase: "main" });
    const retry = onTurnEnd({ cwd: repo, source: "stop", deps: hookDeps });
    assert.equal(retry.enqueued, true, retry.why);
    briefs.length = 0;
    briefs.push(audit("ok1", diffHash(currentDiff(repo), "main"), { diffBranch: "feat/retry", error: null }));
    const done = onTurnEnd({ cwd: repo, source: "stop", deps: hookDeps });
    assert.equal(done.enqueued, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("writeBrief keeps ticket output inside the runs directory", () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-brief-confine-"));
  const runsDir = join(tmp, "runs");
  const outside = join(tmp, "outside");
  mkdirSync(outside);
  const decision = { provider: "openai", reasons: [] };
  const brief = (id, text = "VERDICT: ok") => writeBrief({
    ticket: { id, lane: "diff-audit", repo: null, ghRepo: null },
    decision,
    text,
    runsDir,
  });
  try {
    const safe = brief("da-safe");
    assert.equal(existsSync(join(safe.dir, "brief.md")), true);
    assert.throws(() => brief("../../outside/pwned"), /safe path segment/);
    assert.equal(existsSync(join(outside, "pwned", "brief.md")), false);
    symlinkSync(outside, join(dirname(safe.dir), "da-link"));
    assert.throws(() => brief("da-link"), /symlink/);
    assert.equal(existsSync(join(outside, "brief.md")), false);
    const secret = join(outside, "meta.json");
    writeFileSync(secret, JSON.stringify({ id: "da-safe", read: false }));
    rmSync(join(safe.dir, "meta.json"));
    symlinkSync(secret, join(safe.dir, "meta.json"));
    assert.throws(() => updateMeta("da-safe", { read: true }, { runsDir }));
    assert.equal(JSON.parse(readFileSync(secret, "utf8")).read, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("writeBrief refuses a pre-existing leaf symlink for every output file", () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-brief-leaf-"));
  const runsDir = join(tmp, "runs");
  const outside = join(tmp, "outside");
  mkdirSync(outside);
  const brief = (id) => writeBrief({
    ticket: { id, lane: "diff-audit", repo: null, ghRepo: null },
    decision: { provider: "openai", reasons: [] },
    json: { verdict: "ok", findings: [{ severity: "P2", location: "a.mjs:1", text: "x" }], skipped: "" },
    runsDir,
  });
  const SENTINEL = "outside-sentinel-bytes\n";
  try {
    for (const name of ["brief.md", "raw.log", "result.json", "meta.json"]) {
      const id = `da-leaf-${name.replace(".", "-")}`;
      const dir = join(runsDir, "global", id);
      mkdirSync(dir, { recursive: true });
      const target = join(outside, `${name}.target`);
      writeFileSync(target, SENTINEL);
      symlinkSync(target, join(dir, name));
      assert.throws(() => brief(id), /brief: path must not be a symlink/, name);
      assert.equal(readFileSync(target, "utf8"), SENTINEL, `${name} target untouched`);
      assert.equal(lstatSync(join(dir, name)).isSymbolicLink(), true, `${name} symlink left in place`);
      assert.deepEqual(readdirSync(dir), [name], `${name}: refusal writes no sibling output`);
    }
    // A dangling leaf symlink must not create its outside target either.
    const dangling = join(runsDir, "global", "da-leaf-dangling");
    mkdirSync(dangling);
    symlinkSync(join(outside, "created-by-brief.txt"), join(dangling, "raw.log"));
    assert.throws(() => brief("da-leaf-dangling"), /symlink/);
    assert.equal(existsSync(join(outside, "created-by-brief.txt")), false);
    // Upgrade compat: an existing regular ticket dir with regular files is overwritten in place.
    const first = brief("da-leaf-normal");
    const again = brief("da-leaf-normal");
    assert.equal(again.dir, first.dir);
    for (const name of ["brief.md", "raw.log", "result.json", "meta.json"]) assert.equal(lstatSync(join(again.dir, name)).isFile(), true, name);
    assert.equal(JSON.parse(readFileSync(join(again.dir, "meta.json"), "utf8")).id, "da-leaf-normal");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
