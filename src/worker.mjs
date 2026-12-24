// Worker child: receives one payload on stdin (or newline-delimited JSON
// payloads with `--ndjson`), holds exactly one provider key in its
// environment, prints one JSON result per request. Nothing else.
import { createInterface } from "node:readline";

const provider = process.argv[2];
const ndjsonMode = process.argv.includes("--ndjson");
const mods = {
  openai: () => import("./providers/openai.mjs"),
  anthropic: () => import("./providers/anthropic.mjs"),
  gemini: () => import("./providers/gemini.mjs"),
  jev: () => import("./providers/jev.mjs"),
};
const fields = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  jev: "TYPESAFE_API_KEY",
};

let cachedMod = null;
async function dispatchPayload(payload) {
  const apiKey = process.env[fields[provider]];
  if (!apiKey) throw new Error(`worker: no key for ${provider}`);
  if (!mods[provider]) throw new Error(`worker: unknown provider ${provider}`);
  cachedMod ??= await mods[provider]();
  const mod = cachedMod;
  const ops = {
    models: () => mod.listModels({ apiKey, apiBaseUrl: payload.apiBaseUrl ?? null }),
    decisions: () => mod.evaluateDecisions({ apiKey, apiBaseUrl: payload.apiBaseUrl ?? null, model: payload.model, state: payload.state, questions: payload.questions }),
    batch_submit: () => mod.submitBatch({ apiKey, requests: payload.requests }),
    batch_status: () => mod.batchStatus({ apiKey, id: payload.id }),
    batch_results: () => mod.batchResults({ apiKey, resultsUrl: payload.resultsUrl }),
    dr_start: () => mod.startDeepResearch({ apiKey, prompt: payload.prompt, agent: payload.agent, timeoutMs: payload.timeoutMs }),
    dr_status: () => mod.pollDeepResearch({ apiKey, id: payload.id, timeoutMs: payload.timeoutMs }),
    dr_cancel: () => mod.cancelDeepResearch({ apiKey, id: payload.id, timeoutMs: payload.timeoutMs }),
    generate: () => mod.call({
      apiKey,
      model: payload.model,
      system: payload.system,
      user: payload.user,
      images: payload.images ?? [],
      grounded: Boolean(payload.grounded),
      schema: payload.schema ?? null,
      maxTokens: payload.maxTokens ?? null,
      thinkingLevel: payload.thinkingLevel ?? null,
      timeoutMs: payload.timeoutMs,
    }),
  };
  return payload.op && ops[payload.op] ? await ops[payload.op]() : await mod.call({ ...payload, apiKey });
}

if (ndjsonMode) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    chain = chain.then(async () => {
      try {
        const payload = JSON.parse(line);
        const r = await dispatchPayload(payload);
        process.stdout.write(JSON.stringify(r) + "\n");
      } catch (e) {
        process.stdout.write(JSON.stringify({ ok: false, status: 0, error: String(e?.message ?? e) }) + "\n");
      }
    });
  });
  rl.on("close", () => {
    chain.finally(() => process.exit(0));
  });
} else {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => (input += d));
  process.stdin.on("end", async () => {
    let attemptId;
    try {
      const payload = JSON.parse(input);
      // A journaled single-shot worker must also expire if its parent dies.
      const deadline = payload.singleShot && payload.attemptId && payload.deadlineMs;
      if (deadline) {
        attemptId = payload.attemptId;
        if (deadline <= Date.now()) process.exit(1);
        setTimeout(() => process.exit(1), deadline - Date.now()).unref();
      }
      const r = await dispatchPayload(payload);
      process.stdout.write(JSON.stringify(attemptId ? { ...r, attemptId } : r));
    } catch (e) {
      process.stdout.write(JSON.stringify({ ok: false, status: 0, attemptId, error: attemptId ? "worker error" : String(e?.message ?? e) }));
    }
  });
}
