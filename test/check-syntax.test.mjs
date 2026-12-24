// `npm run check` must check every file, not the first: node --check with
// several arguments parses only the first (confirmed on Node 24), which is
// how the previous check script covered one file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditSyntax, sourceFiles, repositoryRoot } from "../scripts/check-syntax.mjs";

test("every source module of this repository parses, and the list covers the CLI, the scripts and each src/ tier", () => {
  const files = sourceFiles(repositoryRoot);
  for (const expected of ["bin/oracle", "src/cli.mjs", "src/providers/anthropic.mjs", "src/lanes/index.mjs", "src/diff-audit/dedupe.mjs", "src/guards/index.mjs", "src/fix/auto.mjs", "src/lessons/index.mjs", "src/gardener/index.mjs", "scripts/check-syntax.mjs"]) {
    assert.ok(files.includes(expected), `${expected} is checked`);
  }
  assert.deepEqual(auditSyntax(files, repositoryRoot), []);
});

test("a broken file after a good one is still reported, by name", async () => {
  const root = await mkdtemp(join(tmpdir(), "oracle-syntax-"));
  try {
    await writeFile(join(root, "good.mjs"), "export const ok = 1;\n");
    await writeFile(join(root, "bad.mjs"), "export const bad = ;\n");
    const findings = auditSyntax(["good.mjs", "bad.mjs"], root);
    assert.equal(findings.length, 1);
    assert.match(findings[0], /^bad\.mjs: SyntaxError/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
