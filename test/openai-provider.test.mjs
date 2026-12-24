// OpenAI Responses parsing, offline: a fixture fetch stands in for the API.
import { test } from "node:test";
import assert from "node:assert/strict";
import { call as openai } from "../src/providers/openai.mjs";

const schema = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"], additionalProperties: false };

async function withResponse(payload, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(payload) });
  try { return await fn(); } finally { globalThis.fetch = original; }
}

const message = (text) => ({ type: "message", content: [{ type: "output_text", text }] });

test("two assistant messages: schema mode parses the last one instead of the joined text", async () => {
  // Shape of the 2026-11-03..05 diff-audit failures: a preamble JSON document,
  // then the real audit, which the old "\n" join turned into invalid JSON.
  const preamble = JSON.stringify({ verdict: "Cannot audit without repository access in this interface.", findings: [] });
  const answer = JSON.stringify({ verdict: "CI likely fails due to an unmapped new command", findings: [{ file: "bin/x" }] });
  const r = await withResponse({ status: "completed", output: [message(preamble), message(answer)], usage: {} },
    () => openai({ model: "fixture", system: "s", user: "u", apiKey: "unused", schema }));
  assert.equal(r.ok, true);
  assert.equal(r.jsonError, undefined);
  assert.equal(r.json.verdict, "CI likely fails due to an unmapped new command");
  assert.equal(r.meta.messages, 2);
  assert.equal(r.meta.answerMessage, 1);
  assert.equal(r.text, `${preamble}\n${answer}`);
});

test("a reasoning item without content is ignored, and one message still parses", async () => {
  const answer = JSON.stringify({ verdict: "ok" });
  const r = await withResponse({ status: "completed", output: [{ type: "reasoning", summary: [] }, message(answer)], usage: {} },
    () => openai({ model: "fixture", system: "s", user: "u", apiKey: "unused", schema }));
  assert.equal(r.json.verdict, "ok");
  assert.equal(r.meta.messages, 1);
  assert.equal(r.meta.stopReason, "completed");
});

test("an output_text split across parts of one message is rejoined without a separator", async () => {
  const r = await withResponse({ status: "completed", output: [{ type: "message", content: [
    { type: "output_text", text: "{\"verdict\":\"sp" }, { type: "output_text", text: "lit\"}" },
  ] }], usage: {} }, () => openai({ model: "fixture", system: "s", user: "u", apiKey: "unused", schema }));
  assert.equal(r.json.verdict, "split");
});

test("an incomplete response with no parseable message reports why it stopped", async () => {
  const r = await withResponse({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [message("{\"verdict\":\"trunc")], usage: {} },
    () => openai({ model: "fixture", system: "s", user: "u", apiKey: "unused", schema }));
  assert.equal(r.ok, true);
  assert.equal(r.json, undefined);
  assert.equal(r.jsonError, "response was not valid JSON");
  assert.equal(r.meta.stopReason, "max_output_tokens");
});

test("a valid preamble followed by a truncated final answer stays an error, never the preamble", async () => {
  const preamble = JSON.stringify({ verdict: "Cannot audit", findings: [], skipped: "repository access" });
  const r = await withResponse({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
    output: [message(preamble), message("{\"verdict\":\"Found a bug")], usage: {} },
  () => openai({ model: "fixture", system: "s", user: "u", apiKey: "unused", schema }));
  assert.equal(r.json, undefined);
  assert.equal(r.jsonError, "response was not valid JSON");
  assert.equal(r.meta.stopReason, "max_output_tokens");
  assert.equal(r.meta.messages, 2);
});

test("an empty output is a JSON error in schema mode", async () => {
  const r = await withResponse({ status: "completed", output: [], usage: {} },
    () => openai({ model: "fixture", system: "s", user: "u", apiKey: "unused", schema }));
  assert.equal(r.jsonError, "response was not valid JSON");
  assert.equal(r.json, undefined);
});

test("without a schema the text is returned and nothing is parsed", async () => {
  const r = await withResponse({ status: "completed", output: [message("first"), message("second")], usage: {} },
    () => openai({ model: "fixture", system: "s", user: "u", apiKey: "unused" }));
  assert.equal(r.text, "first\nsecond");
  assert.equal(r.json, undefined);
  assert.equal(r.jsonError, undefined);
});

test("Responses usage cannot under-bill when cached tokens exceed input or counts are negative or non-finite", async () => {
  const r = await withResponse({
    status: "completed",
    output: [message("ok")],
    usage: {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 50 },
      output_tokens: -8,
    },
  }, () => openai({ model: "fixture", system: "s", user: "u", apiKey: "unused" }));
  assert.equal(r.ok, true);
  assert.equal(r.usage.input, 0);
  assert.equal(r.usage.cachedInput, 50);
  assert.equal(r.usage.output, 0);

  const poisoned = await withResponse({
    status: "completed",
    output: [message("ok")],
    usage: { input_tokens: Number.NaN, output_tokens: Number.POSITIVE_INFINITY },
  }, () => openai({ model: "fixture", system: "s", user: "u", apiKey: "unused" }));
  assert.equal(poisoned.usage.input, 0);
  assert.equal(poisoned.usage.cachedInput, 0);
  assert.equal(poisoned.usage.output, 0);
});
