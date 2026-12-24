// Hosted TypeSafe Jev System-1 decision provider (`POST /v1/systemone`).
// Executed exclusively inside the isolated `src/worker.mjs` child with only
// `TYPESAFE_API_KEY` in its allowlisted environment.

const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isProb = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const nonNegInt = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null);

export function normalizeJevUsage(raw) {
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
  const input = hasSplitInput ? (rawInput ?? 0) : Math.max(0, (rawInput ?? 0) - cached);
  return {
    input,
    cachedInput: cached,
    output: rawOutput ?? 0,
  };
}

export function resolveJevOrigin(baseUrl) {
  const raw = baseUrl || "https://api.typesafe.ai";
  const u = new URL(raw);
  if (u.origin === "https://api.typesafe.ai" || (u.protocol === "http:" && u.hostname === "127.0.0.1")) return u.origin;
  throw new Error(`disallowed Jev baseUrl origin: ${u.origin}`);
}

export function encodeJevRequest({ model = "jev-1.13.0", state, questions }) {
  if (!isRecord(questions) || !Object.keys(questions).length) {
    throw new Error("Jev systemone requires a non-empty questions map");
  }
  const wireQuestions = {};
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === "boolean") wireQuestions[id] = { ...q, type: "noul" };
    else if (q.type === "choice" || q.type === "score") wireQuestions[id] = { ...q };
    else throw new Error(`Unsupported Jev question type for ${id}: ${q?.type}`);
  }
  return {
    state: typeof state === "string" ? state : JSON.stringify(state ?? ""),
    model,
    questions: wireQuestions,
  };
}

export function decodeJevResponse(payload, questions) {
  const usage = isRecord(payload) ? normalizeJevUsage(payload.usage) : null;
  const modelMeta = isRecord(payload) && typeof payload.model === "string" && payload.model ? { model: payload.model } : {};
  const fail = (error) => ({
    ok: false,
    error,
    ...modelMeta,
    ...(usage ? { usage } : {}),
  });
  if (!isRecord(payload) || !isRecord(payload.answers)) {
    return fail("invalid Jev systemone payload");
  }
  const answers = {};
  for (const [id, q] of Object.entries(questions ?? {})) {
    const a = payload.answers[id];
    if (!isRecord(a)) return fail(`missing Jev answer for ${id}`);
    if (q.type === "boolean") {
      const p = isProb(a.noul) ? a.noul : isProb(a.probabilityTrue) ? a.probabilityTrue : null;
      if (p === null) return fail(`invalid Jev noul answer for ${id}`);
      answers[id] = { type: "boolean", probabilityTrue: p, answer: p >= 0.5 };
      continue;
    }
    if (q.type === "choice") {
      const labels = Object.keys(q.criteria ?? {});
      if (typeof a.choice !== "string" || !labels.includes(a.choice)) {
        return fail(`invalid Jev choice ${JSON.stringify(a.choice)} for ${id}`);
      }
      const confidence = isProb(a.confidence)
        ? a.confidence
        : (isRecord(a.probabilities) && isProb(a.probabilities[a.choice]) ? a.probabilities[a.choice] : 0.5);
      answers[id] = {
        type: "choice",
        choice: a.choice,
        confidence,
        probabilities: isRecord(a.probabilities) ? a.probabilities : {},
      };
      continue;
    }
    if (q.type === "score") {
      const levels = Array.isArray(q.criteria) ? q.criteria.length : 0;
      if (levels < 2 || typeof a.score !== "number" || !Number.isFinite(a.score) || a.score < 0 || a.score > levels - 1) {
        return fail(`invalid Jev score ${JSON.stringify(a.score)} for ${id}`);
      }
      const confidence = isProb(a.confidence) ? a.confidence : 0.5;
      answers[id] = {
        type: "score",
        score: a.score,
        confidence,
        probabilities: Array.isArray(a.probabilities) ? a.probabilities : [],
      };
      continue;
    }
    return fail(`unsupported Jev question decode for ${id}`);
  }
  return {
    ok: true,
    model: String(payload.model ?? "jev-1.13.0"),
    answers,
    ...(usage ? { usage } : {}),
  };
}

export const JEV_TIMEOUT_MS = 15_000;
export const JEV_MAX_BYTES = 2 * 1024 * 1024;

// Only an explicit byte-limit overflow carries this code. A stalled, aborted
// or disconnected body rejects with the transport's own error instead.
function jevTooLarge() {
  return Object.assign(new Error("Jev response too large"), { code: "JEV_BODY_TOO_LARGE" });
}

async function readJevBody(res, maxBytes) {
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          reader.cancel().catch(() => {});
          throw jevTooLarge();
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text) > maxBytes) throw jevTooLarge();
  return text;
}

export async function evaluateDecisions({
  apiKey,
  apiBaseUrl = null,
  model = "jev-1.13.0",
  state,
  questions,
  fetchImpl = fetch,
  timeoutMs = JEV_TIMEOUT_MS,
  maxBytes = JEV_MAX_BYTES,
}) {
  if (!apiKey) return { ok: false, status: 0, error: "Jev API key unavailable" };
  const origin = resolveJevOrigin(apiBaseUrl);
  const body = encodeJevRequest({ model, state, questions });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetchImpl(`${origin}/v1/systemone`, {
        method: "POST",
        redirect: "error",
        signal: ctrl.signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
      });
    } catch (e) {
      if (ctrl.signal.aborted) return { ok: false, status: 0, error: `Jev request timed out after ${timeoutMs}ms` };
      return { ok: false, status: 0, error: `Jev network error: ${String(e?.message ?? e).split("\n")[0]}` };
    }
    let text;
    try {
      text = await readJevBody(res, maxBytes);
    } catch (e) {
      // Fixed strings only: the upstream body and the transport's own message
      // never reach the caller.
      if (e?.code === "JEV_BODY_TOO_LARGE") return { ok: false, status: res.status || 502, error: "Jev response too large" };
      if (ctrl.signal.aborted) return { ok: false, status: 504, error: `Jev response body timed out after ${timeoutMs}ms` };
      return { ok: false, status: 502, error: "Jev response body read failed (transport error)" };
    }
    if (!res.ok) {
      let errUsage = null;
      try { errUsage = normalizeJevUsage(JSON.parse(text)?.usage); } catch {}
      return { ok: false, status: res.status, error: `Jev request failed (${res.status})`, ...(errUsage ? { usage: errUsage } : {}) };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, status: 502, error: "Jev response was not valid JSON" };
    }
    const decoded = decodeJevResponse(parsed, questions);
    if (!decoded.ok) {
      return {
        ok: false,
        status: 502,
        error: decoded.error,
        ...(decoded.model ? { model: decoded.model } : {}),
        ...(decoded.usage ? { usage: decoded.usage } : {}),
      };
    }
    return {
      ok: true,
      status: res.status,
      model: decoded.model,
      answers: decoded.answers,
      ...(decoded.usage ? { usage: decoded.usage } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}
