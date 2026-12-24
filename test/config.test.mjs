import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { auditConfig } from "../scripts/check-config.mjs";

test("config files parse and every lane names a primary the providers table knows", async () => {
  const cfg = loadConfig();
  for (const [lane, def] of Object.entries(cfg.lanes)) {
    assert.ok(cfg.providers[def.primary], `${lane}: unknown primary ${def.primary}`);
    if (def.fallback) assert.ok(cfg.providers[def.fallback], `${lane}: unknown fallback ${def.fallback}`);
    if (def.fallbacks) {
      assert.ok(Array.isArray(def.fallbacks) && def.fallbacks.length > 0, `${lane}: fallbacks must be a non-empty array`);
      for (const fb of def.fallbacks) assert.ok(cfg.providers[fb], `${lane}: unknown fallback ${fb}`);
    }
  }
  assert.ok(cfg.grants.length >= 3);
  assert.ok(cfg.watch.prRepos.length >= 4);

  // 2026-12-01b pruning defaults: noisy autopilot/PR comments off, high-value lanes preserved.
  assert.equal(cfg.lanes.fix, undefined, "oracle fix tombstoned 2026-12-17");
  assert.equal(cfg.lessons.autoApprove, false);
  assert.equal(cfg.watch.enabled, false);
  assert.equal(cfg.comments.enabled, false);
  assert.deepEqual(cfg.comments.lanes, []);
  assert.equal(cfg.threads.enabled, true);
  assert.equal(cfg.providers.gardener, undefined);
  assert.equal(cfg.deepsec.enabled, undefined);
  assert.ok(cfg.deepsec.repos.length > 0);
  assert.equal(cfg.nightResearch.enabled, true);

  const findings = await auditConfig();
  assert.equal(findings.length, 0);
});

test("auditConfig accepts watch.enabled=false and empty comments.lanes=[] and rejects malformed values", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-cfg-audit-"));
  try {
    mkdirSync(join(tmp, "config"), { recursive: true });
    writeFileSync(join(tmp, "config", "lanes.json"), JSON.stringify({ alpha: { primary: "openai", fallback: null } }));
    writeFileSync(join(tmp, "config", "grants.json"), JSON.stringify({ grants: [{ id: "g", provider: "openai" }] }));

    writeFileSync(join(tmp, "config", "providers.json"), JSON.stringify({
      openai: { keyField: "OPENAI_API_KEY" },
      watch: { enabled: false },
      comments: { enabled: false, lanes: [] },
    }));
    assert.equal((await auditConfig(tmp)).length, 0);

    writeFileSync(join(tmp, "config", "providers.json"), JSON.stringify({
      openai: { keyField: "OPENAI_API_KEY" },
      watch: { enabled: "no" },
      comments: { enabled: "no", lanes: ["nonexistent-lane"] },
    }));
    const bad = await auditConfig(tmp);
    assert.ok(bad.some((f) => f.includes("watch.enabled")));
    assert.ok(bad.some((f) => f.includes("comments.enabled")));
    assert.ok(bad.some((f) => f.includes("comments.lanes entry")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
