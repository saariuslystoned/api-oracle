import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.mjs";
import { formatStatus, status } from "../src/report.mjs";

test("grants.json records the single $200 Anthropic grant renewing on the 3rd and the tombstoned fix lane has no config", () => {
  const cfg = loadConfig();
  const anthropicGrants = cfg.grants.filter((g) => g.provider === "anthropic");
  assert.equal(anthropicGrants.length, 1);
  assert.equal(anthropicGrants[0].id, "anthropic-monthly");
  assert.equal(anthropicGrants[0].amountUsd, 200);
  assert.equal(anthropicGrants[0].renewDay, 3);
  assert.equal(anthropicGrants[0].stacks, false);
  assert.equal(cfg.grants.find((g) => g.id === "anthropic-expiring"), undefined);
  assert.equal(cfg.fix, undefined);
  assert.equal(cfg.providers.fix, undefined);
  assert.equal(cfg.lanes.fix, undefined);
});

test("status() waterfalls OpenAI spend across openai-a and openai-b instead of subtracting total spend from each grant", () => {
  const cfg = loadConfig();
  const now = new Date("2026-11-10T12:00:00Z");
  const entries = [
    { at: "2026-11-02T10:00:00Z", provider: "openai", lane: "diff-audit", costUsd: 600 },
    { at: "2026-11-05T10:00:00Z", provider: "anthropic", lane: "arch-checkpoint", costUsd: 45 },
  ];
  const s = status({ cfg, entries, closures: {}, now });
  const oa = s.grants.find((g) => g.id === "openai-a");
  const ob = s.grants.find((g) => g.id === "openai-b");
  const am = s.grants.find((g) => g.id === "anthropic-monthly");

  assert.equal(oa.estRemainingUsd, 0, "first $500 OpenAI grant exhausted");
  assert.equal(ob.estRemainingUsd, 400, "second $500 OpenAI grant absorbs only the $100 overflow");
  assert.equal(am.estRemainingUsd, 155, "Anthropic $200 grant subtracts spend since Nov 3 renewal");
  // On 2026-11-10 (past Nov 3), the effective next renewal is 2026-12-03 even though static g.expires says 2026-11-03.
  assert.equal(am.expires, "2026-12-03");

  const formatted = formatStatus({
    ...s,
    keys: {
      openai: { field: "OPENAI_API_KEY", backend: "never-cached", cached: false, serviceAccount: "ok", envPresent: false },
    },
  });
  assert.match(formatted, /est remaining \$400/);
  assert.match(formatted, /expires 2026-12-03/);
  assert.match(formatted, /service-account ok/);
});

test("status({ withKeys: true }) reports effective expiring-first slot order without breaking existing key fields", () => {
  const cfg = loadConfig();
  const active = status({ withKeys: true, cfg, entries: [], closures: {}, now: new Date("2026-12-16T12:00:00Z") });
  assert.deepEqual(active.providers.gemini.keySlots, ["GEMINI_API_KEY_B", "GEMINI_API_KEY_C", "GEMINI_API_KEY"]);
  assert.deepEqual(active.providers.openai.keySlots, ["OPENAI_API_KEY", "OPENAI_API_KEY_B"]);
  assert.deepEqual(active.providers.anthropic.keySlots, ["ANTHROPIC_API_KEY"]);
  assert.equal(active.keys.gemini.field, "GEMINI_API_KEY");
  assert.deepEqual(active.keys.gemini.slotOrder, ["GEMINI_API_KEY_B", "GEMINI_API_KEY_C", "GEMINI_API_KEY"]);
  assert.equal(active.keys.GEMINI_API_KEY_B.slotRank, 1);
  assert.equal(active.keys.GEMINI_API_KEY_C.slotRank, 2);
  assert.equal(active.keys.gemini.slotRank, 3);
  const formatted = formatStatus(active);
  assert.match(formatted, /slot order: .*gemini GEMINI_API_KEY_B → GEMINI_API_KEY_C → GEMINI_API_KEY/);

  const expired = status({ withKeys: true, cfg, entries: [], closures: {}, now: new Date("2099-03-16T12:00:00Z") });
  assert.deepEqual(expired.providers.gemini.keySlots, ["GEMINI_API_KEY", "GEMINI_API_KEY_B", "GEMINI_API_KEY_C"]);
  assert.equal(expired.keys.gemini.slotRank, 1);
  assert.equal(expired.keys.GEMINI_API_KEY_B.slotRank, 2);
  assert.equal(expired.keys.GEMINI_API_KEY_C.slotRank, 3);
});
