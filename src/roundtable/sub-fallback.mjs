// Seat-level same-model local subscription fallback transport for
// `oracle roundtable converge` (Owner Amendment 3 / x-api#1093).
//
// Used ONLY when a seat's API credits are depleted (quota-closed, all API key
// slots hit quota refusal, or API keys unavailable) — never on content refusal,
// never downgrading the pinned seat model, and never exporting any provider
// API key into the subscription child environment.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SUB_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "TERM",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
];

// Explicit denylist enforced on top of the allowlist as defense in depth so
// provider API keys or auth overrides can never leak into subscription CLIs.
export const FORBIDDEN_SUB_ENV_KEYS = Object.freeze([
  "OPENAI_API_KEY",
  "OPENAI_API_KEY_B",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GEMINI_API_KEY_B",
  "GEMINI_API_KEY_C",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "TYPESAFE_API_KEY",
  "JEV_API_KEY",
  "OP_SERVICE_ACCOUNT_TOKEN",
  "ORACLE_KEYS_FROM_ENV",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "GOOGLE_GEMINI_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
]);

const MODEL_ID_RE = /^[A-Za-z0-9._-]+$/;
const SUB_AUTH_SLUG_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_SUB_AUTH_LABEL_RE = /^(?:claude\.ai:[A-Za-z0-9._-]{1,64}|oauth:[A-Za-z0-9._-]{1,64}|chatgpt)$/;
const MAX_SUB_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_SUB_STDERR_BYTES = 256 * 1024;
const MAX_WORKER_STDOUT_BYTES = MAX_SUB_STDOUT_BYTES * 2 + 64 * 1024;
const MAX_AUTH_STDOUT_BYTES = 256 * 1024;
const MAX_AUTH_STDERR_BYTES = 64 * 1024;
const DEFAULT_AUTH_TIMEOUT_MS = 10_000;
const PARENT_TIMEOUT_GRACE_MS = 2_000;
const KILL_GRACE_MS = 500;
const IS_POSIX = process.platform !== "win32";
export const SUB_FALLBACK_WORKER_PATH = fileURLToPath(new URL("./sub-fallback-worker.mjs", import.meta.url));
export const SUB_FALLBACK_REFUSAL_REASONS = Object.freeze([
  "refusal",
  "SAFETY",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "RECITATION",
]);
export const PI_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const DEFAULT_GEMINI_SUB_THINKING = "medium";

export function isSubFallbackRefusal(res) {
  return Boolean(res?.refusal || SUB_FALLBACK_REFUSAL_REASONS.includes(res?.meta?.stopReason));
}

export function subFallbackDiagnosticCode(value, screenFn = null) {
  if (typeof value !== "string" || !value.trim()) return null;
  if (!screenFn) return value.trim();
  try { return screenFn(value); } catch { return null; }
}

export function formatSubFallbackUnavailable(provider, spec = null, { resumeRunId = null, screenFn = null } = {}) {
  const base = `${provider} subscription fallback unavailable`;
  const bin = typeof spec?.bin === "string" && spec.bin.trim() ? spec.bin.trim() : null;
  const safeRunId = typeof resumeRunId === "string" && resumeRunId.trim() ? resumeRunId.trim() : null;
  const action = safeRunId
    ? `repair install/auth and run 'oracle roundtable converge --resume ${safeRunId}', or pass '--no-sub-fallback'`
    : `repair install/auth or pass '--no-sub-fallback'`;
  const detail = bin
    ? `${base} (requires '${bin}' CLI with active subscription login; ${action})`
    : `${base} (${action})`;
  if (!screenFn) return detail;
  try { return screenFn(detail); } catch { return base; }
}

export function formatSubFallbackFailed(provider, phase, entry = null, { freshCommand = null, screenFn = null } = {}) {
  const base = `${provider} subscription fallback failed`;
  const cause = subFallbackDiagnosticCode(entry?.errorCode, screenFn)
    ?? subFallbackDiagnosticCode(entry?.stopReason, screenFn)
    ?? "harness_error";
  const transport = subFallbackDiagnosticCode(entry?.transport, screenFn);
  const via = transport ? ` via ${transport}` : "";
  const retryHint = freshCommand
    ? `, then start a fresh '${freshCommand}' run or pass '--no-sub-fallback'`
    : ", or pass '--no-sub-fallback'";
  const where = phase ? ` during ${phase}` : "";
  const detail = `${base}${where} (${cause}${via}; check subscription CLI rate limits/health or restore ${provider} API credits${retryHint})`;
  if (!screenFn) return detail;
  try { return screenFn(detail); } catch { return base; }
}

export async function executeSubFallback({
  provider,
  model,
  phase = "audit",
  payload,
  spec = null,
  cfg = null,
  timeoutMs = 300_000,
  attemptId = null,
  onSpawn,
  hasSpawned = null,
  deps = {},
} = {}) {
  const resolvedSpec = spec ?? subFallbackSpec(provider, model, cfg);
  let spawned = false;
  const trackSpawn = (pid) => {
    spawned = true;
    return onSpawn?.(pid);
  };
  let res;
  try {
    if (deps?.subFallbackFn) {
      const cleanEnv = subFallbackEnv(deps.env);
      res = await deps.subFallbackFn({
        provider,
        model,
        phase,
        payload,
        spec: resolvedSpec,
        env: cleanEnv,
        timeoutMs,
        attemptId,
        onSpawn: trackSpawn,
      });
    } else {
      res = await callSubFallbackChild(resolvedSpec, payload, {
        timeoutMs,
        env: deps?.env,
        spawnFn: deps?.subSpawnFn,
        authFn: deps?.subAuthFn,
        onSpawn: trackSpawn,
      });
    }
  } catch (e) {
    const alreadySpawned = hasSpawned ? Boolean(hasSpawned()) : spawned;
    res = !alreadySpawned
      ? { ok: false, unavailable: true, errorCode: e?.code || "spawn_error", error: e?.message || "spawn error" }
      : { ok: false, errorCode: e?.code || "sub_fallback_error", error: e?.message || "subscription fallback error" };
  }
  return {
    spec: resolvedSpec,
    res,
    refused: isSubFallbackRefusal(res),
    subAuth: sanitizeSubAuthLabel(res?.subAuth),
    spawnCallbackError: res?.spawnCallbackError ?? null,
  };
}

function isSafeIsolatedCwd(dir) {
  if (typeof dir !== "string" || !dir) return false;
  try {
    const resolvedTmp = realpathSync(tmpdir());
    const resolvedDir = existsSync(dir) ? realpathSync(dir) : resolve(dir);
    if (!basename(resolvedDir).startsWith("oracle-sub-fallback-")) return false;
    const rel = relative(resolvedTmp, resolvedDir);
    return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel) && !rel.includes(sep);
  } catch {
    return false;
  }
}

export function createIsolatedCwd() {
  const baseTmp = realpathSync(tmpdir());
  const dir = mkdtempSync(join(baseTmp, "oracle-sub-fallback-"));
  chmodSync(dir, 0o700);
  return dir;
}

export function removeIsolatedCwd(dir) {
  if (!isSafeIsolatedCwd(dir)) return;
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

export function sanitizeSubAuthLabel(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return SAFE_SUB_AUTH_LABEL_RE.test(trimmed) ? trimmed : null;
}

export function terminateChildTree(child, { detached = IS_POSIX, graceMs = KILL_GRACE_MS } = {}) {
  if (!child) return null;
  const send = (sig) => {
    let sentGroup = false;
    if (IS_POSIX && detached && Number.isInteger(child.pid) && child.pid > 0) {
      try {
        process.kill(-child.pid, sig);
        sentGroup = true;
      } catch {
        // Fall through to direct child.kill (covers mocks and non-pgrp children).
      }
    }
    if (!sentGroup) {
      try { child.kill(sig); } catch { /* ignore */ }
    }
  };
  send("SIGTERM");
  const killTimer = setTimeout(() => send("SIGKILL"), graceMs);
  killTimer.unref?.();
  return killTimer;
}

export function subFallbackEnv(env = process.env) {
  const src = env ?? {};
  const out = {
    NODE_NO_WARNINGS: "1",
    ORACLE_NO_PROMPT: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const k of SUB_ENV_ALLOWLIST) {
    if (typeof src[k] === "string" && src[k].length > 0) out[k] = src[k];
  }
  for (const k of FORBIDDEN_SUB_ENV_KEYS) delete out[k];
  for (const k of Object.keys(out)) {
    if (/_API_KEY(?:_[A-Z0-9]+)?$/i.test(k) || k.startsWith("OP_SESSION_")) delete out[k];
  }
  return out;
}

export function stripProviderPrefix(model) {
  const s = String(model ?? "").trim();
  const slash = s.indexOf("/");
  return slash >= 0 ? s.slice(slash + 1) : s;
}

export function modelsMatch(reported, expected) {
  if (!reported || typeof reported !== "string") return true;
  return stripProviderPrefix(reported) === String(expected ?? "").trim();
}

// Parse strict JSON text or a single clean full-response markdown JSON fence.
// Never extracts JSON embedded inside prose or leading monologue so placeholder
// and monologue-leak validation remains airtight.
export function extractJsonFromText(rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return { text: "", json: undefined };
  try {
    return { text: trimmed, json: JSON.parse(trimmed) };
  } catch { /* check full-response fenced JSON below */ }
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  if (fenced) {
    const inner = fenced[1].trim();
    try {
      return { text: inner, json: JSON.parse(inner) };
    } catch { /* fall through to unparsed text */ }
  }
  return { text: trimmed, json: undefined };
}

function normalizeStopReason(reason) {
  if (typeof reason !== "string" || !reason.trim()) return null;
  if (reason === "length") return "max_tokens";
  return reason.trim();
}

function extractPiMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(b => b && b.type === "text" && typeof b.text === "string")
    .map(b => b.text)
    .join("");
}

function extractUsageCounts(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const pick = (...keys) => {
    for (const k of keys) {
      const v = raw[k];
      if (Number.isSafeInteger(v) && v >= 0) return v;
    }
    return 0;
  };
  return {
    input: pick("input", "input_tokens"),
    cachedInput: pick("cachedInput", "cacheRead", "cache_read_input_tokens"),
    output: pick("output", "output_tokens"),
    cacheWrite: pick("cacheWrite", "cache_creation_input_tokens"),
    cacheWrite5m: pick("cacheWrite5m"),
  };
}

// Parse `pi --print --no-session --mode json` LF-delimited JSONL stream.
export function parsePiJsonlOutput(stdout, expectedModel) {
  const lines = String(stdout ?? "").split("\n");
  let parsedCount = 0;
  let assistantMessage = null;
  let lastError = null;
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== "object") continue;
    parsedCount += 1;
    if (ev.type === "message_end" && ev.message?.role === "assistant") {
      assistantMessage = ev.message;
    } else if (ev.type === "turn_end" && ev.message?.role === "assistant" && !assistantMessage) {
      assistantMessage = ev.message;
    } else if (ev.type === "agent_end" && Array.isArray(ev.messages)) {
      const last = [...ev.messages].reverse().find(m => m?.role === "assistant");
      if (last) assistantMessage = last;
    } else if (ev.type === "error") {
      lastError = typeof ev.error === "string" ? ev.error : (ev.message || "pi_error");
    } else if (ev.type === "message_update" && ev.assistantMessageEvent?.type === "error") {
      lastError = ev.assistantMessageEvent.error || ev.assistantMessageEvent.reason || "pi_stream_error";
    }
  }
  if (parsedCount === 0 || !assistantMessage) {
    return { ok: false, errorCode: "sub_fallback_invalid_envelope", error: lastError || "no assistant message in pi JSONL output" };
  }
  if (assistantMessage.model && !modelsMatch(assistantMessage.model, expectedModel)) {
    return {
      ok: false,
      errorCode: "model_mismatch",
      error: `subscription fallback model mismatch: expected ${expectedModel}, got ${assistantMessage.model}`,
    };
  }
  const stopReason = normalizeStopReason(assistantMessage.stopReason ?? assistantMessage.stop_reason);
  if (stopReason === "refusal") {
    return { ok: false, refusal: true, meta: { stopReason: "refusal" }, usage: extractUsageCounts(assistantMessage.usage) };
  }
  if (stopReason === "error" || stopReason === "aborted" || assistantMessage.errorMessage) {
    return {
      ok: false,
      errorCode: "sub_fallback_error",
      error: String(assistantMessage.errorMessage || stopReason || lastError || "pi assistant error"),
      meta: { stopReason },
    };
  }
  const rawText = extractPiMessageText(assistantMessage.content);
  if (!rawText.trim()) {
    return { ok: false, errorCode: "empty_output", error: "empty assistant text in pi JSONL output", meta: { stopReason } };
  }
  const { text, json } = extractJsonFromText(rawText);
  return {
    ok: true,
    text,
    ...(json !== undefined ? { json } : {}),
    meta: { stopReason },
    usage: extractUsageCounts(assistantMessage.usage),
  };
}

// Parse `claude -p --output-format json` JSON envelope.
export function parseClaudeJsonOutput(stdout, expectedModel) {
  let obj;
  try { obj = JSON.parse(String(stdout ?? "").trim()); }
  catch {
    return { ok: false, errorCode: "sub_fallback_invalid_envelope", error: "unparseable claude JSON output" };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, errorCode: "sub_fallback_invalid_envelope", error: "invalid claude JSON envelope" };
  }
  const stopReason = normalizeStopReason(obj.stop_reason ?? obj.stopReason);
  if (obj.subtype === "refusal" || stopReason === "refusal") {
    return { ok: false, refusal: true, meta: { stopReason: "refusal" }, usage: extractUsageCounts(obj.usage) };
  }
  if (obj.is_error === true || (typeof obj.subtype === "string" && obj.subtype.startsWith("error"))) {
    return {
      ok: false,
      errorCode: "sub_fallback_error",
      error: typeof obj.result === "string" && obj.result.trim() ? obj.result.trim() : (obj.subtype || "claude error"),
      meta: { stopReason },
    };
  }
  if (typeof obj.model === "string" && obj.model.trim() && !modelsMatch(obj.model, expectedModel)) {
    return {
      ok: false,
      errorCode: "model_mismatch",
      error: `subscription fallback model mismatch: expected ${expectedModel}, got ${obj.model}`,
    };
  }
  if (obj.modelUsage && typeof obj.modelUsage === "object" && !Array.isArray(obj.modelUsage)) {
    const used = Object.keys(obj.modelUsage).filter(Boolean);
    if (used.length > 0 && !used.some(m => modelsMatch(m, expectedModel))) {
      return {
        ok: false,
        errorCode: "model_mismatch",
        error: `subscription fallback model mismatch: expected ${expectedModel}, got ${used.join(",")}`,
      };
    }
  }
  if (obj.structured_output && typeof obj.structured_output === "object" && !Array.isArray(obj.structured_output)) {
    return {
      ok: true,
      json: obj.structured_output,
      text: JSON.stringify(obj.structured_output),
      meta: { stopReason },
      usage: extractUsageCounts(obj.usage),
    };
  }
  if (typeof obj.result !== "string" || !obj.result.trim()) {
    return { ok: false, errorCode: "empty_output", error: "empty result in claude JSON output", meta: { stopReason } };
  }
  const { text, json } = extractJsonFromText(obj.result);
  return {
    ok: true,
    text,
    ...(json !== undefined ? { json } : {}),
    meta: { stopReason },
    usage: extractUsageCounts(obj.usage),
  };
}

// Parse `codex exec --ephemeral --model <model> -` text output.
export function parseCodexOutput(stdout) {
  const raw = String(stdout ?? "").trim();
  if (!raw) return { ok: false, errorCode: "empty_output", error: "empty codex output" };
  const { text, json } = extractJsonFromText(raw);
  return { ok: true, text, ...(json !== undefined ? { json } : {}), meta: { stopReason: null } };
}

export function buildSubFallbackPrompts(payload) {
  const baseSystem = String(payload?.system ?? "");
  const systemPrompt = payload?.schema
    ? `${baseSystem}\n\nReturn ONLY a single valid JSON object conforming strictly to this JSON Schema (no markdown fences, no commentary, no extra keys):\n${JSON.stringify(payload.schema)}`
    : baseSystem;
  return { systemPrompt, userPrompt: String(payload?.user ?? "") };
}

// Resolve exact same-model subscription harness spec for a seat. Fails closed
// on unknown provider or invalid/empty model ID (never downgrades the model).
export function subFallbackSpec(provider, model, cfg = null) {
  const id = String(model ?? "").trim();
  if (!id || !MODEL_ID_RE.test(id)) {
    throw new Error(`converge: invalid seat model for subscription fallback: ${JSON.stringify(model ?? null)}`);
  }
  const subCfg = cfg?.roundtable?.subFallback ?? {};
  const piBin = typeof subCfg.piBin === "string" && subCfg.piBin.trim() ? subCfg.piBin.trim() : "pi";
  const claudeBin = typeof subCfg.claudeBin === "string" && subCfg.claudeBin.trim() ? subCfg.claudeBin.trim() : "claude";
  const codexBin = typeof subCfg.codexBin === "string" && subCfg.codexBin.trim() ? subCfg.codexBin.trim() : "codex";

  if (provider === "openai") {
    if (subCfg.openaiHarness === "codex") {
      return {
        provider,
        model: id,
        harness: "codex",
        transport: "sub-fallback:codex",
        bin: codexBin,
        authArgs: ["login", "status"],
        buildArgs: (_systemPrompt, cwd) => {
          if (typeof cwd !== "string" || !cwd.trim()) {
            throw new Error("converge: codex subscription fallback requires an isolated cwd");
          }
          return [
            "exec", "--ephemeral",
            "--skip-git-repo-check", "-s", "read-only", "-C", cwd,
            "--model", id, "-",
          ];
        },
        stdinFor: (systemPrompt, userPrompt) => `${systemPrompt}\n\nUSER INPUT JSON:\n${userPrompt}\n`,
        parseOutput: (stdout) => parseCodexOutput(stdout, id),
      };
    }
    return {
      provider,
      model: id,
      harness: "pi-openai-codex",
      piProvider: "openai-codex",
      transport: "sub-fallback:pi-openai-codex",
      bin: piBin,
      authArgs: ["auth", "check", "--provider", "openai-codex", "--json"],
      buildArgs: (systemPrompt) => [
        "--print", "--no-session", "--mode", "json",
        "--no-tools", "--no-extensions", "--no-skills",
        "--no-prompt-templates", "--no-themes", "--no-context-files",
        "--provider", "openai-codex", "--model", id,
        "--system-prompt", systemPrompt,
      ],
      stdinFor: (_systemPrompt, userPrompt) => userPrompt,
      parseOutput: (stdout) => parsePiJsonlOutput(stdout, id),
    };
  }
  if (provider === "anthropic") {
    return {
      provider,
      model: id,
      harness: "claude",
      transport: "sub-fallback:claude",
      bin: claudeBin,
      authArgs: ["auth", "status"],
      buildArgs: (systemPrompt) => [
        "-p", "--model", id,
        "--output-format", "json",
        "--no-session-persistence",
        "--setting-sources", "user",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--tools", "",
        "--system-prompt", systemPrompt,
      ],
      stdinFor: (_systemPrompt, userPrompt) => userPrompt,
      parseOutput: (stdout) => parseClaudeJsonOutput(stdout, id),
    };
  }
  if (provider === "gemini") {
    return {
      provider,
      model: id,
      harness: "pi-google-ai-ultra",
      piProvider: "google-ai-ultra",
      transport: "sub-fallback:pi-google-ai-ultra",
      bin: piBin,
      authArgs: ["auth", "check", "--provider", "google-ai-ultra", "--json"],
      buildArgs: (systemPrompt, _cwd = null, payload = null) => {
        const rawThinking = typeof payload?.thinkingLevel === "string"
          ? payload.thinkingLevel.trim().toLowerCase()
          : "";
        const thinkingLevel = PI_THINKING_LEVELS.has(rawThinking) ? rawThinking : DEFAULT_GEMINI_SUB_THINKING;
        return [
          "--print", "--no-session", "--mode", "json",
          "--no-tools", "--no-extensions", "--no-skills",
          "--no-prompt-templates", "--no-themes", "--no-context-files",
          "--provider", "google-ai-ultra", "--model", id,
          "--thinking", thinkingLevel,
          "--system-prompt", systemPrompt,
        ];
      },
      stdinFor: (_systemPrompt, userPrompt) => userPrompt,
      parseOutput: (stdout) => parsePiJsonlOutput(stdout, id),
    };
  }
  throw new Error(`converge: unsupported provider for subscription fallback: ${provider}`);
}

export function parseSubAuthOutput(spec, stdout, stderr = "") {
  const raw = String(stdout ?? "").trim();
  const rawErr = String(stderr ?? "").trim();
  if (spec?.harness === "claude") {
    let obj;
    try { obj = JSON.parse(raw); } catch { obj = null; }
    const subType = typeof obj?.subscriptionType === "string" ? obj.subscriptionType.trim() : "";
    if (
      obj && typeof obj === "object" && !Array.isArray(obj)
      && obj.loggedIn === true
      && obj.authMethod === "claude.ai"
      && obj.apiProvider === "firstParty"
      && SUB_AUTH_SLUG_RE.test(subType)
    ) {
      return { ok: true, subAuth: `claude.ai:${subType}` };
    }
    return {
      ok: false,
      unavailable: true,
      errorCode: "sub_auth_not_subscription",
      error: "claude CLI is not authenticated with a first-party claude.ai subscription",
    };
  }
  if (spec?.harness === "pi-openai-codex" || spec?.harness === "pi-google-ai-ultra") {
    let obj;
    try { obj = JSON.parse(raw); } catch { obj = null; }
    const expectedProvider = spec.piProvider;
    if (
      obj && typeof obj === "object" && !Array.isArray(obj)
      && typeof expectedProvider === "string" && SUB_AUTH_SLUG_RE.test(expectedProvider)
      && obj.status === "ready"
      && obj.provider === expectedProvider
      && obj.authType === "oauth"
    ) {
      return { ok: true, subAuth: `oauth:${expectedProvider}` };
    }
    return {
      ok: false,
      unavailable: true,
      errorCode: "sub_auth_not_subscription",
      error: `pi CLI is not authenticated with an oauth subscription for ${expectedProvider || "provider"}`,
    };
  }
  if (spec?.harness === "codex") {
    const combined = [raw, rawErr].filter(Boolean).join("\n");
    if (/Logged in using ChatGPT/i.test(combined) && !/API\s*key/i.test(combined)) {
      return { ok: true, subAuth: "chatgpt" };
    }
    return {
      ok: false,
      unavailable: true,
      errorCode: "sub_auth_not_subscription",
      error: "codex CLI is not authenticated with a ChatGPT subscription",
    };
  }
  return {
    ok: false,
    unavailable: true,
    errorCode: "sub_auth_not_subscription",
    error: "unsupported subscription harness auth preflight",
  };
}

// Fail-closed, non-secret subscription-only auth preflight executed before any
// provider I/O. Uses the sanitized env and an isolated empty temp cwd.
export function verifySubFallbackAuth(spec, {
  env = process.env,
  cwd = null,
  timeoutMs = DEFAULT_AUTH_TIMEOUT_MS,
  spawnFn = spawn,
} = {}) {
  return new Promise((resolvePromise) => {
    const authArgs = Array.isArray(spec?.authArgs) ? spec.authArgs : null;
    if (!spec?.bin || !authArgs) {
      return resolvePromise({
        ok: false,
        unavailable: true,
        errorCode: "sub_auth_not_subscription",
        error: "missing subscription auth preflight command",
      });
    }
    const cleanEnv = subFallbackEnv(env);
    const ownsCwd = typeof cwd !== "string" || !cwd.trim();
    const targetCwd = ownsCwd ? createIsolatedCwd() : cwd;
    let child;
    try {
      child = spawnFn(spec.bin, authArgs, {
        env: cleanEnv,
        cwd: targetCwd,
        detached: IS_POSIX,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      if (ownsCwd) removeIsolatedCwd(targetCwd);
      return resolvePromise({
        ok: false,
        unavailable: true,
        errorCode: e?.code || "sub_auth_not_subscription",
        error: `subscription auth preflight spawn failed: ${e?.message || "unknown"}`,
      });
    }
    let out = "", err = "";
    let outBytes = 0, errBytes = 0;
    let outOverflow = false;
    let settled = false;
    let timedOut = false;
    let spawnError = null;
    let killTimer = null;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (ownsCwd) removeIsolatedCwd(targetCwd);
      resolvePromise(value);
    };
    const timer = timeoutMs > 0 ? setTimeout(() => {
      if (timedOut || settled) return;
      timedOut = true;
      killTimer = terminateChildTree(child, { detached: IS_POSIX, graceMs: KILL_GRACE_MS });
    }, timeoutMs) : null;
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on?.("data", (d) => {
      const chunk = String(d);
      const bytes = Buffer.byteLength(chunk);
      if (outBytes + bytes <= MAX_AUTH_STDOUT_BYTES) {
        out += chunk;
        outBytes += bytes;
      } else {
        outOverflow = true;
      }
    });
    child.stderr?.on?.("data", (d) => {
      const chunk = String(d);
      const bytes = Buffer.byteLength(chunk);
      if (errBytes + bytes <= MAX_AUTH_STDERR_BYTES) {
        err += chunk;
        errBytes += bytes;
      }
    });
    child.on("error", (e) => {
      spawnError = e;
      if (!child.pid) {
        done({
          ok: false,
          unavailable: true,
          errorCode: e?.code || "sub_auth_not_subscription",
          error: `harness unavailable during auth preflight: ${e?.code || e?.message || "spawn error"}`,
        });
      }
    });
    child.on("close", (code) => {
      if (spawnError && !child.pid) {
        return done({
          ok: false,
          unavailable: true,
          errorCode: spawnError?.code || "sub_auth_not_subscription",
          error: `harness unavailable during auth preflight: ${spawnError?.code || spawnError?.message || "spawn error"}`,
        });
      }
      if (timedOut) {
        return done({
          ok: false,
          unavailable: true,
          errorCode: "sub_auth_not_subscription",
          error: `subscription auth preflight timed out after ${timeoutMs}ms`,
        });
      }
      if (outOverflow) {
        return done({
          ok: false,
          unavailable: true,
          errorCode: "sub_auth_not_subscription",
          error: "subscription auth preflight output exceeded limit",
        });
      }
      if (code !== 0) {
        return done({
          ok: false,
          unavailable: true,
          errorCode: "sub_auth_not_subscription",
          error: `subscription auth preflight exited ${code}`,
        });
      }
      done(parseSubAuthOutput(spec, out, err));
    });
  });
}

// Run fail-closed subscription-only auth preflight, then spawn the dedicated
// `sub-fallback-worker.mjs` wrapper inside a fresh `0700` isolated temp cwd
// with an explicitly sanitized environment (zero API keys) and exact same-model
// flags. Preserves the durable PID boundary via `onSpawn(worker.pid)` before
// sending stdin, and always confirms child exit before resolving.
export async function callSubFallbackChild(spec, payload, {
  timeoutMs = 300_000,
  parentTimeoutMs = null,
  authTimeoutMs = DEFAULT_AUTH_TIMEOUT_MS,
  env = process.env,
  onSpawn,
  spawnFn = spawn,
  authFn = null,
} = {}) {
  const cleanEnv = subFallbackEnv(env);
  const isolatedCwd = createIsolatedCwd();
  let auth;
  try {
    auth = authFn
      ? await authFn(spec, { env: cleanEnv, cwd: isolatedCwd, timeoutMs: authTimeoutMs })
      : await verifySubFallbackAuth(spec, { env: cleanEnv, cwd: isolatedCwd, timeoutMs: authTimeoutMs, spawnFn });
  } catch (e) {
    removeIsolatedCwd(isolatedCwd);
    return {
      ok: false,
      unavailable: true,
      errorCode: e?.code || "sub_auth_not_subscription",
      error: `subscription auth preflight failed: ${e?.message || "unknown"}`,
    };
  }
  const subAuth = auth?.ok ? sanitizeSubAuthLabel(auth.subAuth) : null;
  if (!auth?.ok || !subAuth) {
    removeIsolatedCwd(isolatedCwd);
    return {
      ok: false,
      unavailable: true,
      errorCode: auth?.errorCode || "sub_auth_not_subscription",
      error: auth?.error || "subscription auth preflight rejected",
    };
  }

  let workerPayloadJson;
  try {
    const { systemPrompt, userPrompt } = buildSubFallbackPrompts(payload);
    const args = spec.buildArgs(systemPrompt, isolatedCwd, payload);
    workerPayloadJson = JSON.stringify({
      bin: spec.bin,
      args,
      stdin: spec.stdinFor(systemPrompt, userPrompt),
      cwd: isolatedCwd,
      timeoutMs,
      maxStdoutBytes: MAX_SUB_STDOUT_BYTES,
      maxStderrBytes: MAX_SUB_STDERR_BYTES,
    });
  } catch (e) {
    removeIsolatedCwd(isolatedCwd);
    return {
      ok: false,
      unavailable: true,
      errorCode: "sub_fallback_invalid_spec",
      error: e?.message || "invalid subscription fallback arguments",
    };
  }

  return await new Promise((resolvePromise) => {
    let child;
    try {
      child = spawnFn(process.execPath, [SUB_FALLBACK_WORKER_PATH], {
        env: cleanEnv,
        cwd: isolatedCwd,
        detached: IS_POSIX,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      removeIsolatedCwd(isolatedCwd);
      return resolvePromise({
        ok: false,
        unavailable: true,
        errorCode: e?.code || "spawn_failed",
        error: `harness spawn failed: ${e?.message || "unknown"}`,
      });
    }
    let out = "", err = "";
    let outBytes = 0, errBytes = 0;
    let outOverflow = false;
    let settled = false;
    let timedOut = false;
    let spawnError = null;
    let spawnCallbackError = null;
    let killTimer = null;
    let terminating = false;

    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      removeIsolatedCwd(isolatedCwd);
      resolvePromise(value);
    };

    const abortChild = () => {
      if (terminating || settled) return;
      terminating = true;
      killTimer = terminateChildTree(child, { detached: IS_POSIX, graceMs: KILL_GRACE_MS });
    };

    const effectiveParentTimeoutMs = parentTimeoutMs !== null
      ? parentTimeoutMs
      : (timeoutMs > 0 ? timeoutMs + PARENT_TIMEOUT_GRACE_MS : 0);

    const timer = effectiveParentTimeoutMs > 0 ? setTimeout(() => {
      if (timedOut || settled) return;
      timedOut = true;
      abortChild();
    }, effectiveParentTimeoutMs) : null;

    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on?.("data", (d) => {
      const chunk = String(d);
      const bytes = Buffer.byteLength(chunk);
      if (outBytes + bytes <= MAX_WORKER_STDOUT_BYTES) {
        out += chunk;
        outBytes += bytes;
      } else {
        outOverflow = true;
      }
    });
    child.stderr?.on?.("data", (d) => {
      const chunk = String(d);
      const bytes = Buffer.byteLength(chunk);
      if (errBytes + bytes <= MAX_SUB_STDERR_BYTES) {
        err += chunk;
        errBytes += bytes;
      }
    });
    child.stdin?.on?.("error", () => { /* handled via error/close */ });

    child.on("error", (e) => {
      spawnError = e;
      if (!child.pid) {
        done({
          ok: false,
          unavailable: true,
          errorCode: e?.code || "spawn_error",
          error: `harness unavailable: ${e?.code || e?.message || "spawn error"}`,
        });
      }
    });

    child.on("close", (code) => {
      if (spawnCallbackError) {
        return done({
          ok: false,
          spawnCallbackError,
          errorCode: "spawn_record_failed",
          error: spawnCallbackError?.message || "spawn record failed",
          subAuth,
        });
      }
      if (spawnError && !child.pid) {
        return done({
          ok: false,
          unavailable: true,
          errorCode: spawnError?.code || "spawn_error",
          error: `harness unavailable: ${spawnError?.code || spawnError?.message || "spawn error"}`,
        });
      }
      if (timedOut) {
        return done({
          ok: false,
          timeout: true,
          errorCode: "timeout",
          error: `subscription fallback timed out after ${timeoutMs}ms`,
          subAuth,
        });
      }
      if (outOverflow) {
        return done({
          ok: false,
          errorCode: "output_overflow",
          error: "subscription fallback output exceeded limit",
          subAuth,
        });
      }
      let workerRes = null;
      try {
        const parsed = JSON.parse(out.trim());
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) workerRes = parsed;
      } catch { /* fall through */ }
      if (!workerRes) {
        if (code !== 0) {
          return done({
            ok: false,
            status: code ?? 1,
            errorCode: "exit_nonzero",
            error: `harness worker exited ${code}`,
            subAuth,
          });
        }
        return done({
          ok: false,
          errorCode: "sub_fallback_invalid_envelope",
          error: "unparseable sub-fallback worker envelope",
          subAuth,
        });
      }
      if (!workerRes.ok) {
        return done({ ...workerRes, subAuth });
      }
      done({ ...spec.parseOutput(workerRes.stdout), subAuth });
    });

    if (child.pid) {
      try {
        onSpawn?.(child.pid);
        child.stdin?.end?.(workerPayloadJson);
      } catch (e) {
        spawnCallbackError = e;
        try { child.stdin?.destroy?.(); } catch { /* ignore */ }
        // Confirm child exit before resolving (never return while child is still alive).
        abortChild();
      }
    }
  });
}
