function finiteNonNeg(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

const INTERACTIONS_API_BASE = "https://generativelanguage.googleapis.com/v1beta/interactions";
const INTERACTIONS_API_REVISION = "2026-05-20";
export const DEFAULT_DEEP_RESEARCH_AGENT = "deep-research-preview-04-2026";
export const MAX_DEEP_RESEARCH_AGENT = "deep-research-max-preview-04-2026";

export function parseInteractionUsage(u = {}, steps = []) {
  const cached = finiteNonNeg(u?.total_cached_tokens);
  const totalIn = finiteNonNeg(u?.total_input_tokens);
  const toolIn = finiteNonNeg(u?.total_tool_use_tokens);
  const out = finiteNonNeg(u?.total_output_tokens) + finiteNonNeg(u?.total_thought_tokens);
  let searches = 0;
  let hasReportedSearches = false;
  if (Array.isArray(u?.grounding_tool_count)) {
    for (const entry of u.grounding_tool_count) {
      if (entry && String(entry.type ?? "").toLowerCase().includes("google_search") && Number.isFinite(Number(entry.count))) {
        searches += Math.max(0, Number(entry.count));
        hasReportedSearches = true;
      }
    }
  } else {
    const reportedSearches = u?.grounding_tool_count ?? u?.total_search_queries ?? u?.search_count;
    if (reportedSearches !== undefined && reportedSearches !== null && Number.isFinite(Number(reportedSearches)) && Number(reportedSearches) >= 0) {
      searches = Number(reportedSearches);
      hasReportedSearches = true;
    }
  }
  if (!hasReportedSearches && Array.isArray(steps) && steps.length) {
    const callSteps = steps.filter((s) => s && s.type === "google_search_call");
    if (callSteps.length) {
      for (const s of callSteps) {
        const queries = s?.arguments?.queries;
        searches += Array.isArray(queries) && queries.length ? queries.length : 1;
      }
    } else {
      searches = steps.filter((s) => s && s.type === "google_search_result").length;
    }
  }
  return {
    input: Math.max(0, totalIn + toolIn - cached),
    cachedInput: Math.max(0, cached),
    output: Math.max(0, out),
    ...(searches > 0 ? { searches } : {}),
  };
}

export function extractInteractionOutput(interaction = {}) {
  const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
  const discovered = new Set();
  const cited = new Set();
  const addTo = (set, raw) => {
    if (typeof raw !== "string") return;
    const cleaned = raw.trim().replace(/[),.;:!?]+$/, "");
    if (/^https:\/\/[^\s"'<>]+$/i.test(cleaned)) set.add(cleaned);
  };

  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    if (step.type === "google_search_result" && Array.isArray(step.result)) {
      for (const item of step.result) addTo(discovered, item?.url ?? item?.uri);
    }
    if (step.type === "url_context_call" && Array.isArray(step.arguments?.urls)) {
      for (const u of step.arguments.urls) addTo(discovered, u);
    }
    if (step.type === "url_context_result" && Array.isArray(step.result)) {
      for (const item of step.result) addTo(discovered, item?.url ?? item?.uri);
    }
    if (Array.isArray(step.content)) {
      for (const part of step.content) {
        for (const ann of part?.annotations ?? part?.citations ?? []) {
          addTo(cited, ann?.url ?? ann?.uri);
        }
      }
    }
  }

  let text = typeof interaction?.output_text === "string" ? interaction.output_text.trim() : "";
  if (!text && steps.length) {
    let endIdx = -1;
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i]?.type === "model_output") {
        endIdx = i;
        break;
      }
    }
    if (endIdx >= 0) {
      let startIdx = endIdx;
      while (startIdx > 0 && steps[startIdx - 1]?.type === "model_output") startIdx--;
      const chunks = [];
      for (let i = startIdx; i <= endIdx; i++) {
        for (const part of steps[i]?.content ?? []) {
          if (typeof part?.text === "string" && part.text) chunks.push(part.text);
        }
      }
      text = chunks.join("\n").trim();
    }
  }
  if (!text && Array.isArray(interaction?.outputs)) {
    text = interaction.outputs
      .map((o) => (typeof o?.text === "string" ? o.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
  }

  for (const match of text.matchAll(/https:\/\/[^\s<>)\]"']+/g)) {
    addTo(cited, match[0]);
  }

  const citedUrls = [...cited].sort();
  const discoveredUrls = [...discovered].sort();
  const urls = [...new Set([...citedUrls, ...discoveredUrls])].sort();
  return { text, urls, citedUrls, discoveredUrls };
}

function interactionHeaders(apiKey) {
  return {
    "Api-Revision": INTERACTIONS_API_REVISION,
    "content-type": "application/json",
    "x-goog-api-key": apiKey,
  };
}

const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
const DEFAULT_GENERATE_TIMEOUT_MS = 180_000;

function fetchWithTimeout(fetchImpl, url, opts, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  const signal = Number.isFinite(timeoutMs) && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  return fetchImpl(url, signal ? { ...opts, signal } : opts);
}

export async function startDeepResearch({
  apiKey,
  prompt,
  agent = DEFAULT_DEEP_RESEARCH_AGENT,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  const res = await fetchWithTimeout(fetchImpl, INTERACTIONS_API_BASE, {
    method: "POST",
    headers: interactionHeaders(apiKey),
    body: JSON.stringify({
      agent,
      input: prompt,
      agent_config: {
        type: "deep-research",
        thinking_summaries: "auto",
        visualization: "off",
        collaborative_planning: false,
      },
      background: true,
    }),
  }, timeoutMs);
  const raw = await res.text();
  if (!res.ok) return { ok: false, status: res.status, error: raw.slice(0, 2000) };
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    return { ok: false, status: 502, error: "deep-research start returned invalid JSON" };
  }
  if (typeof parsed?.id !== "string" || !parsed.id) {
    return { ok: false, status: 502, error: "deep-research interaction missing id" };
  }
  return {
    ok: true,
    status: res.status,
    id: parsed.id,
    state: String(parsed.status ?? "queued"),
    agent,
    usage: parseInteractionUsage(parsed.usage, parsed.steps),
  };
}

export async function pollDeepResearch({ apiKey, id, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, fetchImpl = fetch }) {
  if (!id || typeof id !== "string") {
    return { ok: false, status: 400, error: "deep-research poll requires interaction id" };
  }
  const res = await fetchWithTimeout(fetchImpl, `${INTERACTIONS_API_BASE}/${encodeURIComponent(id)}`, {
    method: "GET",
    headers: interactionHeaders(apiKey),
  }, timeoutMs);
  const raw = await res.text();
  if (!res.ok) return { ok: false, status: res.status, error: raw.slice(0, 2000) };
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    return { ok: false, status: 502, error: "deep-research poll returned invalid JSON" };
  }
  if (parsed?.id && parsed.id !== id) {
    return { ok: false, status: 502, error: "deep-research poll identity mismatch" };
  }
  const state = String(parsed?.status ?? "in_progress");
  const extractOutput = ["completed", "incomplete", "budget_exceeded"].includes(state);
  const { text, urls, citedUrls, discoveredUrls } = extractOutput
    ? extractInteractionOutput(parsed)
    : { text: "", urls: [], citedUrls: [], discoveredUrls: [] };
  const hasUsage = Boolean(parsed?.usage && typeof parsed.usage === "object" && Object.keys(parsed.usage).length > 0);
  return {
    ok: true,
    status: res.status,
    id,
    state,
    text,
    urls,
    citedUrls,
    discoveredUrls,
    hasUsage,
    usage: parseInteractionUsage(parsed?.usage, parsed?.steps),
  };
}

export async function cancelDeepResearch({ apiKey, id, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, fetchImpl = fetch }) {
  if (!id || typeof id !== "string") {
    return { ok: false, status: 400, error: "deep-research cancel requires interaction id" };
  }
  const res = await fetchWithTimeout(fetchImpl, `${INTERACTIONS_API_BASE}/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
    headers: interactionHeaders(apiKey),
  }, timeoutMs);
  const raw = await res.text();
  if (!res.ok) return { ok: false, status: res.status, error: raw.slice(0, 2000) };
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    return { ok: false, status: 502, error: "deep-research cancel returned invalid JSON" };
  }
  if (parsed?.id && parsed.id !== id) {
    return { ok: false, status: 502, error: "deep-research cancel identity mismatch" };
  }
  if (typeof parsed?.status !== "string" || !parsed.status.trim()) {
    return { ok: false, status: 502, error: "deep-research cancel missing status" };
  }
  const hasUsage = Boolean(parsed?.usage && typeof parsed.usage === "object" && Object.keys(parsed.usage).length > 0);
  return {
    ok: true,
    status: res.status,
    id,
    state: parsed.status,
    hasUsage,
    usage: parseInteractionUsage(parsed?.usage, parsed?.steps),
  };
}

function resolveGeminiOrigin(apiBaseUrl) {
  if (!apiBaseUrl) return "https://generativelanguage.googleapis.com";
  const u = new URL(apiBaseUrl);
  if (u.origin === "https://generativelanguage.googleapis.com" || (u.protocol === "http:" && u.hostname === "127.0.0.1")) return u.origin;
  throw new Error(`disallowed Gemini apiBaseUrl origin: ${u.origin}`);
}

function countGroundingSearches(candidates) {
  if (!Array.isArray(candidates)) return 0;
  let searches = 0;
  for (const c of candidates) {
    const gm = c?.groundingMetadata;
    if (!gm || typeof gm !== "object") continue;
    const webQueries = Array.isArray(gm.webSearchQueries)
      ? gm.webSearchQueries.filter((q) => typeof q === "string" && q.trim().length > 0).length
      : 0;
    const imageQueries = Array.isArray(gm.imageSearchQueries)
      ? gm.imageSearchQueries.filter((q) => typeof q === "string" && q.trim().length > 0).length
      : 0;
    if (webQueries + imageQueries > 0) {
      searches += webQueries + imageQueries;
    } else if ((Array.isArray(gm.groundingChunks) && gm.groundingChunks.length > 0) || Boolean(gm.searchEntryPoint)) {
      searches += 1;
    }
  }
  return searches;
}

const GEMINI_32K_HOP_RE = /^gemini-4-(?:carbon|argon)(?:$|-)/i;
const GEMINI_THINKING_LEVEL_RE = /^gemini-[34](?:[.-]|$)/i;
const GEMINI_THINKING_BUDGET_RE = /^gemini-2\.5-/i;

// Official Gemini API thinking rules:
// - maxOutputTokens caps thoughts + output tokens combined without telling the
//   model to finish thinking earlier.
// - Gemini 3.5+ / Gemini 4 models use thinkingLevel (low/medium/high/xhigh),
//   never numeric thinkingBudget.
// - gemini-4-carbon / gemini-4-argon default to "medium" and cap a single
//   non-streaming hop at 32,768 tokens; running at "high" under a single-shot
//   or <=32k structured-JSON cap routinely exhausts all 32,768 tokens in
//   thinking or leaks thought monologue into JSON strings.
// - Legacy Gemini 2.5 models use numeric thinkingBudget, bounded relative to
//   maxTokens when schema is set so JSON output keeps guaranteed headroom.
export function resolveGeminiThinkingConfig({
  model = "",
  schema = null,
  maxTokens = null,
  thinkingLevel = null,
  thinkingBudget = null,
  singleShot = false,
} = {}) {
  const rawLevel = typeof thinkingLevel === "string" && thinkingLevel.trim()
    ? thinkingLevel.trim().toLowerCase()
    : null;
  const rawBudget = Number.isInteger(thinkingBudget) && thinkingBudget >= 0 ? thinkingBudget : null;
  const boundedMax = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : null;

  if (GEMINI_THINKING_BUDGET_RE.test(model)) {
    if (schema && boundedMax) {
      const reserve = Math.min(Math.max(4096, Math.floor(boundedMax * 0.35)), Math.floor(boundedMax * 0.5));
      const maxBudget = Math.max(0, boundedMax - reserve);
      return { thinkingBudget: rawBudget !== null ? Math.min(rawBudget, maxBudget) : maxBudget };
    }
    if (rawBudget !== null) return { thinkingBudget: rawBudget };
    return rawLevel ? { thinkingLevel: rawLevel } : null;
  }

  if (GEMINI_THINKING_LEVEL_RE.test(model) || rawLevel) {
    let level = rawLevel;
    if (schema && level) {
      if (GEMINI_32K_HOP_RE.test(model)) {
        if (boundedMax !== null && boundedMax <= 16_384 && (level === "high" || level === "xhigh" || level === "medium")) {
          level = "low";
        } else if ((singleShot || (boundedMax !== null && boundedMax <= 32_768)) && (level === "high" || level === "xhigh")) {
          level = "medium";
        }
      } else if (boundedMax !== null && boundedMax <= 16_384 && (level === "high" || level === "xhigh")) {
        level = "medium";
      } else if ((singleShot || (boundedMax !== null && boundedMax <= 65_536)) && level === "xhigh") {
        level = "high";
      }
    }
    return level ? { thinkingLevel: level } : null;
  }

  return rawBudget !== null ? { thinkingBudget: rawBudget } : null;
}

export async function call({
  model,
  system,
  user,
  apiKey,
  apiBaseUrl = null,
  images = [],
  grounded = false,
  schema = null,
  maxTokens = null,
  thinkingLevel = null,
  thinkingBudget = null,
  timeoutMs = DEFAULT_GENERATE_TIMEOUT_MS,
  singleShot = false,
  fetchImpl = fetch,
}) {
  const origin = resolveGeminiOrigin(apiBaseUrl);
  const parts = [{ text: user }];
  for (const img of images) parts.push({ inline_data: { mime_type: img.mimeType, data: img.base64 } });
  const body = {
    system_instruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts }],
  };
  if (grounded) body.tools = [{ google_search: {} }];
  const generationConfig = {};
  if (schema) {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseJsonSchema = schema;
  }
  if (Number.isInteger(maxTokens) && maxTokens > 0) {
    generationConfig.maxOutputTokens = maxTokens;
  }
  const thinkingConfig = resolveGeminiThinkingConfig({
    model, schema, maxTokens, thinkingLevel, thinkingBudget, singleShot,
  });
  if (thinkingConfig) {
    generationConfig.thinkingConfig = thinkingConfig;
  }
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;

  const MAX_CONTINUATION_HOPS = singleShot ? 1 : 8;
  const deadline = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : null;
  let continuationToken = null;
  let hops = 0;
  let out = "";
  let finishReason = null;
  let thoughtsTokens = 0;
  let candidatesTokens = 0;
  let searches = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let lastRawUsage = null;

  const currentUsage = () => ({
    input: inputTokens,
    cachedInput: cachedInputTokens,
    output: candidatesTokens + thoughtsTokens,
    ...(searches > 0 ? { searches } : {}),
  });
  const currentMeta = () => ({
    finishReason,
    stopReason: finishReason,
    thoughtsTokens,
    candidatesTokens,
    searches,
    ...(thinkingConfig ? { thinkingConfig } : {}),
    ...(hops > 1 ? { hops } : {}),
    rawUsage: lastRawUsage,
  });

  while (true) {
    const hopTimeoutMs = deadline !== null ? Math.max(0, deadline - Date.now()) : timeoutMs;
    if (deadline !== null && hopTimeoutMs <= 0 && hops > 0) {
      return {
        ok: false,
        status: 0,
        error: `Gemini continuation timed out after ${timeoutMs}ms`,
        usage: currentUsage(),
        meta: currentMeta(),
      };
    }
    const reqBody = continuationToken ? { ...body, continuationToken } : body;
    let res;
    let text;
    try {
      res = await fetchWithTimeout(
        fetchImpl,
        `${origin}/v1beta/models/${model}:generateContent`,
        { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": apiKey }, body: JSON.stringify(reqBody) },
        hopTimeoutMs,
      );
      text = await res.text();
    } catch (e) {
      if (hops > 0) {
        const rawErr = String(e?.message ?? e);
        const errMsg = e?.name === "TimeoutError" && !/timeout|timed out/i.test(rawErr)
          ? `Gemini continuation timed out: ${rawErr}`
          : rawErr;
        return {
          ok: false,
          status: 0,
          error: errMsg,
          usage: currentUsage(),
          meta: currentMeta(),
        };
      }
      throw e;
    }
    if (!res.ok) {
      return hops > 0
        ? { ok: false, status: res.status, error: text.slice(0, 2000), usage: currentUsage(), meta: currentMeta() }
        : { ok: false, status: res.status, error: text.slice(0, 2000) };
    }
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      if (hops > 0) {
        return {
          ok: false,
          status: 502,
          error: `Gemini continuation returned invalid JSON: ${e.message}`,
          usage: currentUsage(),
          meta: currentMeta(),
        };
      }
      throw e;
    }
    hops += 1;
    const cand = j.candidates?.[0] ?? null;
    const hopOut = (cand?.content?.parts ?? []).map((p) => p.text ?? "").join("\n");
    out = hops === 1 ? hopOut : `${out}${hopOut}`;
    finishReason = cand?.finishReason ?? null;
    const u = j.usageMetadata ?? {};
    lastRawUsage = j.usageMetadata ?? null;
    const hopThoughts = finiteNonNeg(u.thoughtsTokenCount);
    const hopCandidates = finiteNonNeg(u.candidatesTokenCount);
    const hopToolUsePrompt = finiteNonNeg(u.toolUsePromptTokenCount);
    const hopCached = finiteNonNeg(u.cachedContentTokenCount);
    thoughtsTokens += hopThoughts;
    candidatesTokens += hopCandidates;
    inputTokens += Math.max(0, finiteNonNeg(u.promptTokenCount) + hopToolUsePrompt - hopCached);
    cachedInputTokens += hopCached;
    searches += countGroundingSearches(j.candidates);
    if (singleShot && j.promptFeedback?.blockReason) {
      return { ok: false, status: 422, refusal: true, usage: currentUsage() };
    }

    const nextToken = typeof cand?.continuationToken === "string" && cand.continuationToken.length > 0
      ? cand.continuationToken
      : null;
    if (finishReason !== "CONTINUATION" || !nextToken) break;
    if (singleShot && schema) break;
    if (hops >= MAX_CONTINUATION_HOPS) {
      return {
        ok: false,
        status: 0,
        error: `Gemini continuation loop did not finish within ${MAX_CONTINUATION_HOPS} hops`,
        usage: currentUsage(),
        meta: currentMeta(),
      };
    }
    continuationToken = nextToken;
  }

  const usage = currentUsage();
  const meta = currentMeta();
  if (schema) {
    try {
      return { ok: true, text: out, json: JSON.parse(out), usage, meta };
    } catch (e) {
      const hitMaxTokens = finishReason === "MAX_TOKENS"
        || (singleShot && finishReason === "CONTINUATION")
        || (Number.isInteger(maxTokens) && maxTokens > 0 && usage.output >= maxTokens);
      if (hitMaxTokens) {
        const thinkingNote = thoughtsTokens ? `, ${thoughtsTokens} thoughts` : "";
        if (!out.trim() && ((thoughtsTokens > 0 && candidatesTokens === 0) || (thoughtsTokens === 0 && candidatesTokens === 0 && usage.output > 0))) {
          return {
            ok: true,
            text: out,
            errorCode: "thinking_budget_exhausted",
            jsonError: `thinking_budget_exhausted: Gemini exhausted output budget (${usage.output} tokens${thinkingNote}) with empty JSON output`,
            usage,
            meta,
          };
        }
        return {
          ok: true,
          text: out,
          errorCode: "max_tokens_truncated",
          jsonError: `max_tokens_truncated: Gemini hit MAX_TOKENS (${usage.output} tokens${thinkingNote}) before completing JSON`,
          usage,
          meta,
        };
      }
      return { ok: true, text: out, jsonError: `invalid JSON from gemini: ${e.message}`, usage, meta };
    }
  }
  return { ok: true, text: out, usage, meta };
}

export async function listModels({ apiKey, fetchImpl = fetch }) {
  const res = await fetchImpl("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": apiKey } });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 500) };
  return { ok: true, models: (JSON.parse(text).models ?? []).filter((m) => (m.supportedGenerationMethods ?? []).includes("generateContent")).map((m) => m.name.replace(/^models\//, "")).sort() };
}
