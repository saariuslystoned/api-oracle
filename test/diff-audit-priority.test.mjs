import { test } from "node:test";
import assert from "node:assert/strict";
import { prioritizeDiff, build } from "../src/lanes/index.mjs";

test("prioritizeDiff places core source files ahead of docs and summarizes oversized lockfiles/ledgers", () => {
  const bigLedger = `diff --git a/.grilltrack/ledger.json b/.grilltrack/ledger.json\nindex 1..2 100644\n` + "+line\n".repeat(5000);
  const bigLock = `diff --git a/package-lock.json b/package-lock.json\nindex 1..2 100644\n` + "+pkg\n".repeat(5000);
  const docsDiff = `diff --git a/docs/guide.md b/docs/guide.md\nindex 1..2 100644\n+hello docs\n`;
  const srcDiff = `diff --git a/src/core/engine.mjs b/src/core/engine.mjs\nindex 1..2 100644\n+export const realBug = true;\n`;

  const raw = bigLedger + docsDiff + bigLock + srcDiff;
  const out = prioritizeDiff(raw, { maxChars: 2000, lowSignalMaxChars: 500 });

  const idxSrc = out.indexOf("src/core/engine.mjs");
  const idxDocs = out.indexOf("docs/guide.md");
  const idxLedger = out.indexOf(".grilltrack/ledger.json");
  const idxLock = out.indexOf("package-lock.json");

  assert.ok(idxSrc >= 0, "core implementation diff must not be truncated");
  assert.ok(out.includes("export const realBug = true;"));
  assert.ok(idxSrc < idxDocs, "source code must appear before docs");
  assert.ok(idxDocs < idxLedger, "docs must appear before ledger/lockfiles");
  assert.ok(idxDocs < idxLock);
  assert.match(out, /\[omitted low-signal generated\/lockfile diff:/);
});

test("build(diff-audit) applies prioritizeDiff so core implementation survives behind huge proof/lockfile diffs", () => {
  const hugeProof = `diff --git a/proof/run-1/log.txt b/proof/run-1/log.txt\n` + "+log\n".repeat(40000);
  const coreSrc = `diff --git a/src/router.mjs b/src/router.mjs\n+export const criticalFix = 42;\n`;

  const built = build(
    "diff-audit",
    { repo: "/tmp/repo", base: "main", diff: { committed: hugeProof + coreSrc, working: "", untracked: "" } },
    { maxFindings: 8 },
  );

  assert.ok(built.user.includes("export const criticalFix = 42;"));
  assert.match(built.user, /\[omitted low-signal generated\/lockfile diff:/);
});

test("prioritizeDiff keeps lockfile-only and in-budget lockfile diffs intact when within maxChars", () => {
  const lockfileOnly = `diff --git a/package-lock.json b/package-lock.json\nindex 1..2 100644\n` + '+"integrity": "sha512-abc"\n'.repeat(600);
  assert.ok(lockfileOnly.length > 12_000 && lockfileOnly.length < 180_000);
  const out = prioritizeDiff(lockfileOnly, { maxChars: 180_000, lowSignalMaxChars: 12_000 });
  assert.ok(out.includes('"integrity": "sha512-abc"'));
  assert.doesNotMatch(out, /omitted low-signal/);
});

test("prioritizeDiff recognizes Git-quoted non-ASCII source paths ahead of docs", () => {
  const docsDiff = `diff --git a/docs/long.md b/docs/long.md\n` + "+doc\n".repeat(400);
  const quotedSrc = `diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"\n+export const cafe = 1;\n`;
  const out = prioritizeDiff(docsDiff + quotedSrc, { maxChars: 1200 });
  assert.ok(out.indexOf("export const cafe = 1;") >= 0);
  assert.ok(out.indexOf("export const cafe = 1;") < out.indexOf("docs/long.md"));
});

test("prioritizeDiff ranks nested package docs behind package implementation files", () => {
  const nestedDocs = `diff --git a/packages/widget/docs/api.md b/packages/widget/docs/api.md\n` + "+doc line\n".repeat(40);
  const nestedDist = `diff --git a/packages/widget/dist/bundle.js b/packages/widget/dist/bundle.js\n` + "+dist line\n".repeat(4000);
  const nestedSrc = `diff --git a/packages/widget/src/index.ts b/packages/widget/src/index.ts\n+export const widget = true;\n`;
  const out = prioritizeDiff(nestedDist + nestedDocs + nestedSrc, { maxChars: 1200, lowSignalMaxChars: 500 });
  assert.ok(out.indexOf("export const widget = true;") >= 0);
  assert.ok(out.indexOf("export const widget = true;") < out.indexOf("packages/widget/docs/api.md"));
  assert.ok(out.indexOf("packages/widget/docs/api.md") < out.indexOf("packages/widget/dist/bundle.js"));
  assert.match(out, /\[omitted low-signal generated\/lockfile diff:/);
});
