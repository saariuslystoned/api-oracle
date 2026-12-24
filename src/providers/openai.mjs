function finiteNonNeg(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

function resolveOpenAiOrigin(apiBaseUrl) {
  if (!apiBaseUrl) return "https://api.openai.com";
  const u = new URL(apiBaseUrl);
  if (u.origin === "https://api.openai.com" || (u.protocol === "http:" && u.hostname === "127.0.0.1")) return u.origin;
  throw new Error(`disallowed OpenAI apiBaseUrl origin: ${u.origin}`);
}

export async function call({ model, system, user, apiKey, apiBaseUrl = null, reasoning = "medium", serviceTier = null, grounded = false, maxSearches = 5, schema = null, maxTokens, singleShot = false }) {
  const origin = resolveOpenAiOrigin(apiBaseUrl);
  const body = {
    model,
    instructions: system,
    input: user,
    reasoning: { effort: reasoning },
  };
  if (typeof serviceTier === "string" && serviceTier.trim()) {
    body.service_tier = serviceTier.trim();
  }
  if (maxTokens !== undefined) {
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) throw new Error("OpenAI maxTokens must be a positive integer");
    body.max_output_tokens = maxTokens;
  }
  if (grounded) {
    if (!Number.isSafeInteger(maxSearches) || maxSearches <= 0) throw new Error("OpenAI maxSearches must be a positive integer");
    body.tools = [{ type: "web_search" }];
    body.max_tool_calls = maxSearches;
  }
  if (schema && !grounded) body.text = { format: { type: "json_schema", name: "brief", schema, strict: true } };
  const res = await fetch(`${origin}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 2000) };
  const j = JSON.parse(text);
  // The Responses API can return more than one assistant message (for example a
  // short preamble before the final answer). Keep each message's text separate
  // so schema mode parses one message, never the "\n"-joined concatenation of
  // two JSON documents.
  const outputItems = Array.isArray(j.output) ? j.output : [];
  const messages = outputItems
    .map((o) => (o.content ?? []).filter((c) => c.type === "output_text").map((c) => c.text).join(""))
    .filter((t) => t.length > 0);
  const lastToolIdx = outputItems.reduce((acc, o, idx) => (o?.type && o.type !== "message" && o.type !== "reasoning" ? idx : acc), -1);
  const postToolMessages = outputItems
    .slice(lastToolIdx + 1)
    .map((o) => (o.content ?? []).filter((c) => c.type === "output_text").map((c) => c.text).join(""))
    .filter((t) => t.trim().length > 0);
  const out = grounded ? (postToolMessages.at(-1)?.trim() ?? "") : messages.join("\n");
  const u = j.usage ?? {};
  const inputTokens = finiteNonNeg(u.input_tokens);
  const cachedTokens = finiteNonNeg(u.input_tokens_details?.cached_tokens);
  const reportedSearches = j.tool_usage?.web_search?.num_requests;
  const searches = Number.isSafeInteger(reportedSearches) && reportedSearches >= 0
    ? reportedSearches
    : outputItems.filter((o) => o.type === "web_search_call" && (!o.action || o.action.type === "search")).length;
  const stopReason = j.status === "incomplete" ? (j.incomplete_details?.reason ?? "incomplete") : (j.status ?? null);
  const usage = {
    input: Math.max(0, inputTokens - cachedTokens),
    cachedInput: cachedTokens,
    output: finiteNonNeg(u.output_tokens),
    ...(searches > 0 ? { searches } : {}),
  };
  const meta = { rawUsage: j.usage ?? null, toolUsage: j.tool_usage ?? null, stopReason, messages: messages.length, searches, serviceTier: serviceTier ?? null };
  if (grounded && (j.status !== "completed" || !out)) {
    const why = j.status !== "completed"
      ? `status=${j.status ?? "unknown"} (${stopReason ?? "incomplete"})`
      : "missing final answer after tool execution";
    return { ok: false, status: 0, error: `OpenAI grounded response incomplete: ${why}`, usage, meta };
  }
  const result = {
    ok: true,
    text: out,
    usage,
    meta,
  };
  if (singleShot && outputItems.some(o => o.content?.some(c => c.type === "refusal"))) {
    return { ok: false, status: 422, refusal: true, usage };
  }
  if (schema && !grounded) {
    // The final message is the answer; earlier ones are preambles. Never fall
    // back to a preamble: a truncated or invalid final answer stays an error.
    const last = messages.length - 1;
    try {
      if (last < 0) throw new Error("no message");
      result.json = JSON.parse(messages[last]);
      result.meta.answerMessage = last;
    } catch {
      const reasoningTokens = u.output_tokens_details?.reasoning_tokens ?? 0;
      if (stopReason === "max_output_tokens") {
        result.errorCode = !out.trim() && usage.output > 0 && (reasoningTokens === 0 || reasoningTokens >= usage.output)
          ? "thinking_budget_exhausted"
          : "max_tokens_truncated";
      }
      result.jsonError = "response was not valid JSON";
    }
  }
  return result;
}

export async function listModels({ apiKey, apiBaseUrl = null }) {
  const origin = resolveOpenAiOrigin(apiBaseUrl);
  const res = await fetch(`${origin}/v1/models`, { headers: { authorization: `Bearer ${apiKey}` } });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 500) };
  return { ok: true, models: JSON.parse(text).data.map((m) => m.id).sort() };
}

const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isProb = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const nonNegInt = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null);
const toText = (v) => (typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v));

export function normalizeDecisionsUsage(raw) {
  if (!isRecord(raw)) return null;
  const rawInput = nonNegInt(raw.input_tokens ?? raw.inputTokens ?? raw.input);
  const rawCached = nonNegInt(
    raw.input_tokens_details?.cached_tokens ??
      raw.cached_input_tokens ??
      raw.cachedInputTokens ??
      raw.cachedInput,
  );
  const rawOutput = nonNegInt(raw.output_tokens ?? raw.outputTokens ?? raw.output);
  if (rawInput === null && rawCached === null && rawOutput === null) return null;
  const cached = rawCached ?? 0;
  const hasSplitInput = raw.input !== undefined && raw.input_tokens === undefined && raw.inputTokens === undefined;
  return {
    input: hasSplitInput ? (rawInput ?? 0) : Math.max(0, (rawInput ?? 0) - cached),
    cachedInput: cached,
    output: rawOutput ?? 0,
  };
}

export function encodeDecisionsRequest({ model = "gpt-6-luna", state, questions }) {
  if (!isRecord(questions) || !Object.keys(questions).length) {
    throw new Error("OpenAI decisions requires a non-empty questions map");
  }
  return {
    model,
    input: toText(state),
    questions: Object.entries(questions).map(([name, q]) => {
      let instructions = toText(q?.instructions).trim();
      if (!instructions) throw new Error(`OpenAI decisions question ${name} requires non-empty instructions`);
      if (q.type === "boolean") {
        if (isRecord(q.criteria)) {
          if (q.criteria.true !== undefined) instructions += `\nTrue criterion: ${toText(q.criteria.true)}`;
          if (q.criteria.false !== undefined) instructions += `\nFalse criterion: ${toText(q.criteria.false)}`;
        }
        return { name, type: "predicate", instructions };
      }
      if (q.type === "choice") {
        if (!isRecord(q.criteria) || Object.keys(q.criteria).length < 2) {
          throw new Error(`OpenAI decisions choice question ${name} requires >= 2 criteria labels`);
        }
        return {
          name,
          type: "choice",
          instructions,
          choices: Object.entries(q.criteria).map(([value, description]) => ({ value, description: toText(description) })),
        };
      }
      if (q.type === "score") {
        if (!Array.isArray(q.criteria) || q.criteria.length < 2) {
          throw new Error(`OpenAI decisions score question ${name} requires >= 2 ordered criteria levels`);
        }
        return {
          name,
          type: "score",
          instructions,
          levels: q.criteria.map((description, index) => ({ label: String(index), description: toText(description) })),
        };
      }
      throw new Error(`Unsupported OpenAI decisions question type for ${name}: ${q?.type}`);
    }),
  };
}

export function decodeDecisionsResponse(payload, questions) {
  const normalizedUsage = isRecord(payload) ? normalizeDecisionsUsage(payload.usage) : null;
  const modelMeta = isRecord(payload) && typeof payload.model === "string" && payload.model ? { model: payload.model } : {};
  const fail = (error, extra = {}) => ({
    ok: false,
    error,
    ...modelMeta,
    ...(normalizedUsage ? { usage: normalizedUsage } : {}),
    ...extra,
  });
  if (!isRecord(payload) || typeof payload.model !== "string" || !payload.model || !Array.isArray(payload.answers)) {
    return fail("invalid OpenAI decisions payload");
  }
  const entries = Object.entries(questions ?? {});
  if (payload.answers.length !== entries.length) {
    return fail(`OpenAI decisions returned ${payload.answers.length} answers for ${entries.length} questions`);
  }
  const byName = new Map();
  for (const a of payload.answers) {
    if (!isRecord(a) || typeof a.name !== "string" || byName.has(a.name)) {
      return fail("duplicate or malformed OpenAI decisions answer");
    }
    byName.set(a.name, a);
  }
  const answers = {};
  for (const [name, q] of entries) {
    const a = byName.get(name);
    if (!a) return fail(`missing OpenAI decisions answer for ${name}`);
    if (a.type === "refusal") return fail(`OpenAI decision refused on ${name}`, { refusal: true });
    if (q.type === "boolean") {
      if (a.type !== "predicate" || !isProb(a.probability)) {
        return fail(`invalid predicate answer for ${name}`);
      }
      answers[name] = { type: "boolean", probabilityTrue: a.probability, answer: a.probability >= 0.5 };
      continue;
    }
    if (a.type !== q.type || !Array.isArray(a.probabilities) || !isProb(a.confidence)) {
      return fail(`invalid ${q.type} answer for ${name}`);
    }
    const labels = q.type === "choice" ? Object.keys(q.criteria) : q.criteria.map((_, i) => String(i));
    const dist = {};
    for (const item of a.probabilities) {
      if (!isRecord(item)) return fail(`malformed probability entry for ${name}`);
      const label = item[q.type === "choice" ? "value" : "label"];
      if (!labels.includes(label) || label in dist || !isProb(item.probability)) {
        return fail(`unexpected probability label for ${name}`);
      }
      dist[label] = item.probability;
    }
    if (Object.keys(dist).length !== labels.length) {
      return fail(`incomplete probability distribution for ${name}`);
    }
    if (q.type === "choice") {
      if (!(a.choice in dist)) return fail(`choice ${a.choice} missing from probabilities for ${name}`);
      answers[name] = { type: "choice", choice: a.choice, confidence: a.confidence, probabilities: dist };
    } else {
      if (!Number.isFinite(a.score) || a.score < 0 || a.score > labels.length - 1) {
        return fail(`score out of range for ${name}`);
      }
      answers[name] = { type: "score", score: a.score, confidence: a.confidence, probabilities: labels.map((l) => dist[l]) };
    }
  }
  const usage = normalizedUsage ?? { input: 0, cachedInput: 0, output: 0 };
  return { ok: true, model: payload.model, answers, usage };
}

export async function evaluateDecisions({ model = "gpt-6-luna", state, questions, apiKey, apiBaseUrl = null }) {
  const origin = resolveOpenAiOrigin(apiBaseUrl);
  const body = encodeDecisionsRequest({ model, state, questions });
  const res = await fetch(`${origin}/v1/decisions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    let errUsage = null;
    try { errUsage = normalizeDecisionsUsage(JSON.parse(text)?.usage); } catch {}
    return { ok: false, status: res.status, error: text.slice(0, 2000), ...(errUsage ? { usage: errUsage } : {}) };
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { ok: false, status: 502, error: "OpenAI decisions response was not valid JSON" }; }
  const decoded = decodeDecisionsResponse(parsed, questions);
  if (!decoded.ok) {
    return {
      ok: false,
      status: decoded.refusal ? 422 : 502,
      refusal: Boolean(decoded.refusal),
      error: decoded.error,
      ...(decoded.model ? { model: decoded.model } : {}),
      ...(decoded.usage ? { usage: decoded.usage } : {}),
    };
  }
  return decoded;
}
