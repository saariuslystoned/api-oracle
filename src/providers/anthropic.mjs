// Anthropic Messages API, raw HTTP. Supports: cache-first prompt layout
// (stable content in `system` with a 1h breakpoint), the advisor tool
// (cheap executor + strong advisor), structured JSON output, and server-side
// web search as a grounded fallback. One request; server tool loops are
// resumed on pause_turn up to a small cap.
const VERSION = "2023-06-01";

function systemBlocks(system, cache) {
  if (!cache) return system;
  return [{ type: "text", text: system, cache_control: { type: "ephemeral", ttl: "1h" } }];
}

function resolveAnthropicOrigin(apiBaseUrl) {
  if (!apiBaseUrl) return "https://api.anthropic.com";
  const u = new URL(apiBaseUrl);
  if (u.origin === "https://api.anthropic.com" || (u.protocol === "http:" && u.hostname === "127.0.0.1")) return u.origin;
  throw new Error(`disallowed Anthropic apiBaseUrl origin: ${u.origin}`);
}

export async function call({ model, system, user, apiKey, apiBaseUrl = null, cache = false, maxTokens = 8192, advisor = null, grounded = false, maxSearches = 3, schema = null, effort = null, speed = null, singleShot = false }) {
  const origin = resolveAnthropicOrigin(apiBaseUrl);
  const tools = [];
  const betas = [];
  let sys = system;
  if (advisor) {
    betas.push("advisor-tool-2026-03-01");
    tools.push({ type: "advisor_20260301", name: "advisor", model: advisor, max_uses: 2 });
    sys = `${system}\n\nBefore writing the verdict, consult the advisor tool once with the diff's riskiest points and weigh its guidance.`;
  }
  if (grounded) {
    if (!Number.isSafeInteger(maxSearches) || maxSearches <= 0) {
      throw new Error("Anthropic maxSearches must be a positive integer");
    }
    // Use turn-scoped direct search (`allowed_callers: ["direct"]`) rather than
    // dynamic-filtering code execution so Anthropic counts prior `pause_turn`
    // searches toward `max_uses` across continuations while keeping pending
    // server tool declarations intact.
    tools.push({ type: "web_search_20260209", name: "web_search", max_uses: maxSearches, allowed_callers: ["direct"] });
  }

  const baseBody = {
    model,
    system: systemBlocks(sys, cache),
    ...(typeof speed === "string" && speed.trim() ? { speed: speed.trim() } : {}),
    ...(tools.length ? { tools } : {}),
  };
  if (schema && !grounded) baseBody.output_config = { ...(effort ? { effort } : {}), format: { type: "json_schema", schema } };
  else if (effort) baseBody.output_config = { effort };

  const headers = { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": VERSION };
  if (betas.length) headers["anthropic-beta"] = betas.join(",");

  let messages = [{ role: "user", content: user }];
  let containerId = null;
  let text = "";
  let usage = { input: 0, cachedInput: 0, cacheWrite: 0, output: 0 };
  let advisorCalls = 0;
  let searches = 0;
  let last = null;
  let exhausted = false;
  const allIterations = []; // across every request in a pause_turn loop
  const MAX_ITER = singleShot ? 1 : 4;
  for (let i = 0; i < MAX_ITER; i++) {
    const remainingTokens = maxTokens - usage.output;
    if (remainingTokens <= 0) {
      return { ok: false, status: 0, error: `cumulative output budget (${maxTokens} tokens) exhausted before pause_turn completed`, usage, meta: { iterations: allIterations, advisorCalls, searches } };
    }
    const reqBody = {
      ...baseBody,
      max_tokens: remainingTokens,
      messages,
      ...(containerId ? { container: containerId } : {}),
    };
    const res = await fetch(`${origin}/v1/messages`, { method: "POST", headers, body: JSON.stringify(reqBody) });
    const raw = await res.text();
    if (!res.ok) return { ok: false, status: res.status, error: raw.slice(0, 2000), usage, meta: { iterations: allIterations, advisorCalls, searches } };
    // A later 200 whose body is not JSON must not throw: the worker would drop
    // usage already billed on earlier pause_turn requests and retry at $0.
    let j;
    try {
      j = JSON.parse(raw);
    } catch (e) {
      return { ok: false, status: 502, error: `Anthropic response was not valid JSON: ${e.message}`, usage, meta: { iterations: allIterations, advisorCalls, searches, speed: speed ?? null } };
    }
    last = j;
    const u = j.usage ?? {};
    usage.input += u.input_tokens ?? 0;
    usage.cachedInput += u.cache_read_input_tokens ?? 0;
    usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
    usage.output += u.output_tokens ?? 0;
    advisorCalls += (j.content ?? []).filter((c) => c.type === "advisor_tool_result").length;
    const reqSearches = u.server_tool_use?.web_search_requests ?? (j.content ?? []).filter((c) => c.type === "server_tool_use" && c.name === "web_search").length;
    searches += reqSearches;
    if (searches > 0) usage.searches = searches;
    // Per-request iterations, each tagged with the model that ran it. A request
    // without a breakdown counts as one executor iteration of its own usage.
    const its = u.iterations?.length
      ? u.iterations.map((it, idx) => ({ model: it.type === "advisor_message" ? (it.model ?? advisor) : model, kind: it.type, input: it.input_tokens ?? 0, cachedInput: it.cache_read_input_tokens ?? 0, cacheWrite: it.cache_creation_input_tokens ?? 0, output: it.output_tokens ?? 0, ...(idx === 0 && reqSearches > 0 ? { searches: reqSearches } : {}) }))
      : [{ model, kind: "message", input: u.input_tokens ?? 0, cachedInput: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0, ...(reqSearches > 0 ? { searches: reqSearches } : {}) }];
    allIterations.push(...its);
    // The answer is the text of the final message (all its text blocks, in
    // order); text from earlier pause_turn requests is narration, not answer.
    const contentBlocks = Array.isArray(j.content) ? j.content : [];
    if (grounded) {
      const lastToolIdx = contentBlocks.reduce((acc, c, idx) => (c?.type && c.type !== "text" && c.type !== "thinking" && c.type !== "redacted_thinking" ? idx : acc), -1);
      text = contentBlocks.slice(lastToolIdx + 1).filter((c) => c.type === "text").map((c) => c.text).join("").trim();
    } else {
      text = contentBlocks.filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
    }
    if (j.stop_reason !== "pause_turn") break;
    if (i === MAX_ITER - 1) {
      exhausted = true;
      break;
    }
    containerId = j.container?.id ?? containerId;
    messages = [...messages, { role: "assistant", content: j.content }];
  }
  if (exhausted) return { ok: false, status: 0, error: `server tool loop did not finish within ${MAX_ITER} iterations (stop_reason pause_turn)`, usage, meta: { iterations: allIterations, advisorCalls, searches, speed: speed ?? null } };
  if (grounded && (last?.stop_reason !== "end_turn" || !text)) {
    const why = last?.stop_reason !== "end_turn"
      ? `stop_reason ${last?.stop_reason ?? "unknown"}`
      : "missing final answer after tool execution";
    return { ok: false, status: 0, error: `Anthropic grounded response incomplete (${why})`, usage, meta: { stopReason: last?.stop_reason ?? null, advisorCalls, searches, speed: speed ?? null, iterations: allIterations, rawUsage: last?.usage ?? null } };
  }
  // Advisor consultations are reported as `advisor_message` iterations on the
  // advisor model and are NOT in the top-level totals; cost is summed over
  // every iteration of every request.
  const iterations = allIterations;
  const out = { ok: true, text, usage, meta: { stopReason: last?.stop_reason, advisorCalls, searches, speed: speed ?? null, iterations, rawUsage: last?.usage ?? null } };
  if (schema && !grounded) {
    try { out.json = JSON.parse(text); } catch {
      const stopReason = last?.stop_reason ?? null;
      const thinkingTokens = last?.usage?.output_tokens_details?.thinking_tokens ?? 0;
      if (stopReason === "max_tokens") {
        if (!text && usage.output > 0 && (thinkingTokens === 0 || thinkingTokens >= usage.output)) {
          out.errorCode = "thinking_budget_exhausted";
          out.jsonError = `thinking_budget_exhausted: Anthropic hit max_tokens (${usage.output} output${thinkingTokens ? `, ${thinkingTokens} thinking` : ""}) with empty JSON output`;
        } else {
          out.errorCode = "max_tokens_truncated";
          out.jsonError = `max_tokens_truncated: Anthropic hit max_tokens (${usage.output} output${thinkingTokens ? `, ${thinkingTokens} thinking` : ""}) before completing JSON`;
        }
      } else {
        out.jsonError = "response was not valid JSON";
      }
    }
  }
  return out;
}

export async function listModels({ apiKey, apiBaseUrl = null }) {
  const origin = resolveAnthropicOrigin(apiBaseUrl);
  const res = await fetch(`${origin}/v1/models?limit=100`, { headers: { "x-api-key": apiKey, "anthropic-version": VERSION } });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 500) };
  return { ok: true, models: JSON.parse(text).data.map((m) => m.id).sort() };
}

// ---- Message Batches (half price, no clock) ----
const H = (apiKey) => ({ "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": VERSION });

export async function submitBatch({ apiKey, requests }) {
  const res = await fetch("https://api.anthropic.com/v1/messages/batches", { method: "POST", headers: H(apiKey), body: JSON.stringify({ requests }) });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 2000) };
  return { ok: true, batch: JSON.parse(text) };
}

export async function batchStatus({ apiKey, id }) {
  const res = await fetch(`https://api.anthropic.com/v1/messages/batches/${id}`, { headers: H(apiKey) });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 2000) };
  return { ok: true, batch: JSON.parse(text) };
}

export async function batchResults({ apiKey, resultsUrl }) {
  const res = await fetch(resultsUrl, { headers: H(apiKey) });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 2000) };
  return { ok: true, rows: text.split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
}
