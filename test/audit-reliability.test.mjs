// PR30 reliability boundaries, offline: no live provider or operator state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "../src/config.mjs";
import { build } from "../src/lanes/index.mjs";
import { call as anthropic } from "../src/providers/anthropic.mjs";
import { call as openai } from "../src/providers/openai.mjs";

test("diff-audit's 20k output ceiling reaches both providers, with one request each", async () => {
  const request = build("diff-audit", { repo: "/fixture", diff: { committed: "+x", working: "", untracked: "" } }, {});
  const original = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    const text = JSON.stringify({ verdict: "fixture", findings: [], skipped: "nothing" });
    return { ok: true, text: async () => JSON.stringify(body.max_tokens
      ? { stop_reason: "end_turn", content: [{ type: "text", text }], usage: {} }
      : { status: "completed", output: [{ content: [{ type: "output_text", text }] }], usage: {} }) };
  };
  try {
    assert.equal((await anthropic({ ...request, model: "fixture", apiKey: "unused" })).ok, true);
    assert.equal((await openai({ ...request, model: "fixture", apiKey: "unused" })).ok, true);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].max_tokens, 20_000);
    assert.equal(bodies[1].max_output_tokens, 20_000);
  } finally { globalThis.fetch = original; }
});

test("PreInvocation is quiet on no-op, announces and traces once, and preserves other hook traces", () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-announcement-"));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  try {
    // Copy source only, never the real runs/state or machine configuration.
    cpSync(join(ROOT, "src"), join(root, "src"), { recursive: true });
    const init = spawnSync("git", ["init", "-q", root], { env });
    assert.equal(init.status, 0);
    const invoke = (kind) => {
      const code = `import { hookMain } from ${JSON.stringify(pathToFileURL(join(root, "src/hooks.mjs")).href)}; hookMain(${JSON.stringify(kind)});`;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { input: JSON.stringify({ workspacePaths: [root], modelName: "fixture" }), env, encoding: "utf8", timeout: 10_000 });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      return JSON.parse(result.stdout);
    };
    const log = join(root, "state/hooks.log");
    assert.deepEqual(invoke("antigravity-pre-invocation"), {});
    assert.equal(existsSync(log), false);
    const brief = join(root, "runs", root.replace(/^\/+/, "").replace(/[^a-zA-Z0-9._-]+/g, "_"), "fixture");
    mkdirSync(brief, { recursive: true });
    writeFileSync(join(brief, "meta.json"), JSON.stringify({ id: "fixture", lane: "diff-audit", repo: root, verdict: "fixture", read: false, createdAt: "2026-11-06T00:00:00Z" }));
    assert.match(invoke("antigravity-pre-invocation").injectSteps[0].ephemeralMessage, /1 new oracle brief/);
    const announcedLog = readFileSync(log, "utf8");
    assert.match(announcedLog, /antigravity-pre-invocation .*"announced":true/);
    assert.equal(announcedLog.trim().split("\n").length, 1);
    assert.deepEqual(invoke("antigravity-pre-invocation"), {});
    assert.equal(readFileSync(log, "utf8"), announcedLog);
    invoke("antigravity-session-start");
    assert.match(readFileSync(log, "utf8"), /antigravity-session-start/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
