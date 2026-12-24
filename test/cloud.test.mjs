import { test } from "node:test";
import assert from "node:assert/strict";
import { planBootstrap, CLOUD_ENV } from "../src/cloud.mjs";
import { formatPrComment, PR_MARKER } from "../src/brief.mjs";

const keys = { OPENAI_API_KEY: "x", ANTHROPIC_API_KEY: "y", GEMINI_API_KEY: "z" };

test("bootstrap does nothing outside a cloud session", () => {
  const p = planBootstrap({ env: { ...keys }, pidAlive: false });
  assert.equal(p.remote, false);
  assert.equal(p.startDaemon, false);
  assert.deepEqual(p.exportsNeeded, []);
});

test("bootstrap starts the drainer once and exports the cloud flags", () => {
  const env = { CLAUDE_CODE_REMOTE: "true", ...keys };
  const first = planBootstrap({ env, pidAlive: false });
  assert.equal(first.startDaemon, true);
  assert.deepEqual(first.exportsNeeded.sort(), Object.keys(CLOUD_ENV).sort());
  const second = planBootstrap({ env: { ...env, ...CLOUD_ENV }, pidAlive: true });
  assert.equal(second.startDaemon, false);
  assert.deepEqual(second.exportsNeeded, []);
  assert.match(second.message, /already running/);
});

test("bootstrap refuses to start with no keys and names them", () => {
  const p = planBootstrap({ env: { CLAUDE_CODE_REMOTE: "true" }, pidAlive: false });
  assert.equal(p.startDaemon, false);
  assert.deepEqual(p.keys, { OPENAI_API_KEY: false, ANTHROPIC_API_KEY: false, GEMINI_API_KEY: false });
  assert.match(p.message, /no provider keys/);
});

test("PR comment carries marker, lane, provider, model, cost, and drops the H1", () => {
  const body = formatPrComment(
    { id: "20261029-1200-abcd", lane: "diff-audit", provider: "openai", model: "gpt-5.5", costUsd: 0.0123 },
    "# diff-audit · 20261029-1200-abcd\n\n- repo: /x\n\nVERDICT: fine\n\nFINDINGS:\n- none\n",
  );
  assert.ok(body.startsWith(`${PR_MARKER} 20261029-1200-abcd -->`));
  assert.match(body, /\*\*api-oracle diff-audit\*\* · openai \(gpt-5\.5\) · \$0\.0123/);
  assert.ok(!body.includes("# diff-audit ·"));
  assert.match(body, /VERDICT: fine/);
  assert.match(body, /oracle rate 20261029-1200-abcd useful\|noise/);
});
