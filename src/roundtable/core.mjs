import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { ROOT, assertLiveConfig } from "../config.mjs";
import { childEnv } from "../keys.mjs";
import { canonicalGhRepo } from "../brief.mjs";
import { unredactedSecretRule } from "../threads/redact.mjs";
import { costFromIterations } from "../ledger.mjs";

export const ROUNDTABLE_PROVIDERS = ["openai", "anthropic", "gemini"];
export const WORKER_SETTLEMENT_GRACE_MS = 5_000;
export const DEFAULT_GEMINI_THINKING_LEVEL = "medium";
export const DEFAULT_ROUNDTABLE_MAX_RETRIES = 1;
export const MAX_ROUNDTABLE_RETRIES = 1;

const ENV_VAR_NAME = "[A-Z][A-Z0-9_]{1,63}";
const ASSIGN_OP = String.raw`(?:\?\?=|\|\|=|&&=|[+?&|:-]?=(?!=))`;
// Strict positive terminator allowlist for Python/JS/TS/Bun/Deno env-var reads:
// optional empty-fallback chain (`|| ""`, `?? null`, `or None`) MUST terminate
// at EOL/EOS, `;`, a key-value `,` separator, or a closing delimiter not
// followed by a continuation/fallback/concatenation operator. Any chained
// non-empty fallback, comment+fallback, multiline continuation, or assignment
// stays unmasked for the secret detector.
const CONTINUATION_OP = String.raw`(?:\|\||\?\?|&&|\bor\b|\+|\?|:|\.|\/\*)`;
const SKIP_COMMENT_LINES = String.raw`(?:[ \t]*(?:(?://|#)[^\r\n]*)?\r?\n)*`;
const SAFE_FALLBACK_CHAIN = String.raw`(?:[ \t]*(?:\|\||\?\?|\bor\b)[ \t]*(?:""|\x27\x27|null\b|undefined\b|None\b))*`;
const SAFE_COMMA_SEP = String.raw`,(?=[ \t]*$|(?:[ \t]*\r?\n)*[ \t]*(?:[\)\]}]|(?:["\x27][^"\x27\r\n]+["\x27]|[A-Za-z_][A-Za-z0-9_.-]*)[ \t]*[:=]))`;
const SAFE_EXPR_END = String.raw`${SAFE_FALLBACK_CHAIN}(?=[ \t]*(?:$|;|${SAFE_COMMA_SEP}|[\)\]}](?![ \t]*(?:${CONTINUATION_OP}|\r?\n${SKIP_COMMENT_LINES}[ \t]*${CONTINUATION_OP}))|\r?\n(?!${SKIP_COMMENT_LINES}[ \t]*${CONTINUATION_OP})))`;
// Normalize env assignment targets (`os.environ["GH_TOKEN"] = ...`,
// `process.env.RECEIVER_TOKEN ??= ...`, `process.env["API_KEY"] = ...`) to
// `GH_TOKEN = ...` so the secret detector scans the assigned value while
// read-only lookups remain exempted below.
const ENV_ASSIGN_TARGET_RE = new RegExp(
  String.raw`\b(?:os\.environ\[\s*(["\x27])(${ENV_VAR_NAME})\1\s*\]|(?:process\.env|import\.meta\.env|Bun\.env)(?:\.(${ENV_VAR_NAME})\b|\[\s*(["\x27])(${ENV_VAR_NAME})\4\s*\]))[ \t]*${ASSIGN_OP}`,
  "g",
);
// Whole-token boundaries for shell & Actions env refs: mask ONLY when the
// entire token up to whitespace/EOL is purely the env-var expression (no
// prefix, no suffix, no trailing punctuation chains like `}}}#opaque`).
const SHELL_LEFT = String.raw`(?<=^|[\s=:])`;
const SHELL_RIGHT = String.raw`(?=$|\s)`;
const SAFE_ENV_VAR_REF_RULES = [
  // Python: os.environ["X"], os.environ.get("X"[, ""|''|None]), os.getenv("X"[, ""|''|None])
  new RegExp(
    String.raw`\bos\.(?:environ(?:\[\s*(["\x27])${ENV_VAR_NAME}\1\s*\]|\.get\(\s*(["\x27])${ENV_VAR_NAME}\2(?:\s*,\s*(?:None|""|\x27\x27))?\s*\))|getenv\(\s*(["\x27])${ENV_VAR_NAME}\3(?:\s*,\s*(?:None|""|\x27\x27))?\s*\))(?:\.strip\(\))?${SAFE_EXPR_END}`,
    "g",
  ),
  // JS/TS/Bun/Deno: process.env.X, process.env?.X, process.env["X"], import.meta.env.X, Bun.env.X, Deno.env.get("X")
  new RegExp(
    String.raw`\b(?:(?:process\.env|import\.meta\.env|Bun\.env)(?:\??\.${ENV_VAR_NAME}\b|\??\[\s*(["\x27])${ENV_VAR_NAME}\1\s*\])|Deno\.env\.get\(\s*(["\x27])${ENV_VAR_NAME}\2\s*\))(?:\??\.trim\(\))?${SAFE_EXPR_END}`,
    "g",
  ),
  // Shell: standalone $VAR, ${VAR}, ${VAR:-}, "$VAR", "${VAR}", "${VAR:-}" only
  // (never adjacent to literal prefixes/suffixes like "$PREFIX"opaque or ${VAR}suffix)
  new RegExp(
    String.raw`${SHELL_LEFT}(?:"\$(?:${ENV_VAR_NAME}|\{${ENV_VAR_NAME}(?::?-)?\})"|\$(?:${ENV_VAR_NAME}|\{${ENV_VAR_NAME}(?::?-)?\}))${SHELL_RIGHT}`,
    "g",
  ),
  // GitHub Actions: standalone ${{ secrets.VAR }}, ${{ env.VAR }}, ${{ github.token }}
  new RegExp(
    String.raw`${SHELL_LEFT}\$\{\{\s*(?:(?:secrets|env)\.${ENV_VAR_NAME}|github\.token)\s*\}\}${SHELL_RIGHT}`,
    "g",
  ),
];

export function maskSafeEnvVarRefs(text) {
  let out = String(text ?? "").replace(
    ENV_ASSIGN_TARGET_RE,
    (_m, _q1, pyKey, dotKey, _q2, brKey) => `${pyKey || dotKey || brKey} =`,
  );
  for (const re of SAFE_ENV_VAR_REF_RULES) {
    out = out.replace(re, (m) => (m.startsWith('"') && m.endsWith('"') ? '"[REDACTED]"' : "[REDACTED]"));
  }
  return out;
}

export class ScreenRejection extends Error {
  constructor(rule) {
    super("roundtable: suspected secret; input refused");
    this.rule = rule;
  }
}

export function screen(text) {
  const rule = unredactedSecretRule(maskSafeEnvVarRefs(text));
  if (rule !== null) throw new ScreenRejection(rule);
  return text;
}

// The operator's main checkout of <owner>/<name>: ~/Developer/repos/<owner>/<name>.
export function mainCheckoutFor(ghRepo, home = homedir()) {
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(String(ghRepo ?? ""));
  if (!m) throw new Error(`--repo must be owner/name, got ${JSON.stringify(ghRepo ?? null)}`);
  return join(home, "Developer", "repos", m[1], m[2]);
}

export function resolveTargetRepo({ repo, ghRepo, home = homedir(), mainCheckoutFn = mainCheckoutFor }) {
  if (repo && existsSync(repo)) {
    return { repoRoot: repo, gh: ghRepo ?? canonicalGhRepo(repo) };
  }
  const slug = ghRepo ?? (repo && /^[^/\s]+\/[^/\s]+$/.test(repo) && !repo.startsWith(".") && !repo.startsWith("/") ? repo : null);
  if (!slug) throw new Error(`roundtable: repo path not found: ${repo}`);
  return { repoRoot: mainCheckoutFn(slug, home), gh: slug };
}

export function normalizeRepoRelativePath(filePath) {
  const raw = String(filePath ?? "").trim().replace(/\\/g, "/");
  if (!raw || raw.includes("\0") || raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    throw new Error(`roundtable: path must be repo-relative, got ${JSON.stringify(filePath)}`);
  }
  const clean = posix.normalize(raw).replace(/^\.\//, "");
  if (!clean || clean === "." || clean === ".." || clean.startsWith("../")) {
    throw new Error(`roundtable: path traversal rejected: ${JSON.stringify(filePath)}`);
  }
  return clean;
}

export function collectFreshRemoteFiles({
  repo,
  base = "main",
  files = [],
  maxFiles = 12,
  maxFileChars = 60_000,
  maxTotalChars = 240_000,
  execFn = execFileSync,
  offline = false,
} = {}) {
  if (!repo) throw new Error("roundtable: --repo is required");
  if (!Array.isArray(files) || !files.length) throw new Error("roundtable: at least one --file is required");
  if (files.length > maxFiles) throw new Error(`roundtable: too many files (${files.length} > maxFiles ${maxFiles})`);
  const normalized = [...new Set(files.map(normalizeRepoRelativePath))];
  const git = (args, opts = {}) => execFn("git", ["-C", repo, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    ...(offline ? { env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } } : {}),
    ...opts,
  });
  try {
    if (!offline) git(["fetch", "--quiet", "origin", base], { timeout: 60_000 });
  } catch (e) {
    throw new Error(`roundtable: failed to fetch origin/${base} in ${repo}: ${String(e.message).split("\n")[0]}`);
  }

  let baseSha = "";
  try {
    baseSha = String(git(["rev-parse", "--verify", `origin/${base}`])).trim();
  } catch (e) {
    throw new Error(`roundtable: could not resolve origin/${base} in ${repo}: ${String(e.message).split("\n")[0]}`);
  }

  const fileContents = [];
  let totalChars = 0;
  for (const rel of normalized) {
    let rawContent;
    try {
      rawContent = String(git(["show", `${baseSha}:${rel}`], { maxBuffer: 16 * 1024 * 1024 }));
    } catch (e) {
      throw new Error(`roundtable: missing ${rel} at origin/${base}@${baseSha.slice(0, 12)}: ${String(e.message).split("\n")[0]}`);
    }
    const truncated = rawContent.length > maxFileChars;
    const content = truncated ? `${rawContent.slice(0, maxFileChars)}\n…[truncated ${rawContent.length - maxFileChars} chars]` : rawContent;
    if (totalChars + content.length > maxTotalChars) {
      const remaining = Math.max(0, maxTotalChars - totalChars);
      if (remaining === 0) break;
      fileContents.push({ file: rel, content: `${content.slice(0, remaining)}\n…[truncated at maxTotalChars]`, bytes: Buffer.byteLength(rawContent, "utf8"), truncated: true });
      break;
    }
    totalChars += content.length;
    fileContents.push({ file: rel, content, bytes: Buffer.byteLength(rawContent, "utf8"), truncated });
  }
  return { base, baseSha, fileContents };
}

// Owner-locked default roster. The shipped config must resolve to exactly
// these seats; drift is refused instead of silently substituting another
// model (for example Opus or Sol). Changing a seat requires an explicit
// per-run --seat-model override that is echoed in every header and JSON.
export const CANONICAL_ROUNDTABLE_SEATS = Object.freeze({
  openai: "gpt-6.3-astra",
  anthropic: "claude-fable-5-2",
  gemini: "gemini-4-carbon",
});

// Short names are ambiguous and drift as vendors ship new versions.
const SEAT_MODEL_ALIASES = new Set([
  "opus", "sonnet", "haiku", "fable", "claude", "sol", "astra", "terra", "luna", "gpt", "chatgpt",
  "carbon", "neon", "hydrogen", "gemini", "latest", "default", "auto",
]);

function seatError(message) {
  return new Error(`roundtable: ${message}`);
}

// Parse repeated `--seat-model <provider>=<model>` values. Returns null when
// no override was requested so callers can distinguish opt-in from default.
export function parseSeatModelOverrides(values) {
  if (values === undefined || values === null) return null;
  const list = (Array.isArray(values) ? values : [values]).flatMap((v) => {
    if (v === true || typeof v !== "string") throw seatError("--seat-model requires <provider>=<model>");
    return v.split(",");
  });
  const out = {};
  for (const raw of list) {
    const item = raw.trim();
    const m = /^([a-z]+)=([A-Za-z0-9._-]+)$/.exec(item);
    if (!m) throw seatError(`--seat-model must be <provider>=<model>, got ${JSON.stringify(raw)}`);
    const [, provider, model] = m;
    if (!ROUNDTABLE_PROVIDERS.includes(provider)) throw seatError(`--seat-model unknown provider ${provider}`);
    if (Object.hasOwn(out, provider)) throw seatError(`--seat-model duplicate seat ${provider}`);
    out[provider] = model;
  }
  if (!Object.keys(out).length) throw seatError("--seat-model requires <provider>=<model>");
  return out;
}

// Validate one explicit override. Fail closed on aliases, deprecated IDs,
// IDs outside the per-provider allowlist, and IDs without positive prices.
export function validateSeatModel(cfg, provider, model) {
  const id = String(model ?? "").trim();
  if (!id) throw seatError(`seat ${provider} model is empty`);
  if (SEAT_MODEL_ALIASES.has(id.toLowerCase())) {
    throw seatError(`seat ${provider}: alias ${JSON.stringify(id)} refused; pass a full model ID`);
  }
  const rcfg = cfg.roundtable ?? {};
  if ((rcfg.deprecatedSeatModels?.[provider] ?? []).includes(id)) {
    throw seatError(`seat ${provider}: ${id} is deprecated for roundtable; refused`);
  }
  const allowed = new Set([CANONICAL_ROUNDTABLE_SEATS[provider], ...(rcfg.seatOverrideAllowlist?.[provider] ?? [])]);
  if (!allowed.has(id)) {
    throw seatError(`seat ${provider}: ${id} is not in roundtable.seatOverrideAllowlist.${provider} (allowed: ${[...allowed].join(", ")})`);
  }
  const prices = cfg.providers?.[provider]?.prices?.[id];
  if (!prices || ![prices.input, prices.output].every((n) => Number.isFinite(n) && n > 0)) {
    throw seatError(`seat ${provider}: ${id} has no positive price in providers.${provider}.prices; refused`);
  }
  return id;
}

// Resolve the exact model for each requested seat. Without overrides every
// seat must equal the canonical roster; with overrides only the named seats
// change, and each change is validated and tagged source=override.
export function resolveRoundtableSeats(cfg, { providers = ROUNDTABLE_PROVIDERS, seatModels = null } = {}) {
  const overrides = seatModels ?? {};
  for (const p of Object.keys(overrides)) {
    if (!ROUNDTABLE_PROVIDERS.includes(p)) throw seatError(`--seat-model unknown provider ${p}`);
    if (!providers.includes(p)) throw seatError(`--seat-model ${p} names a seat that is not in --providers`);
  }
  return providers.map((provider) => {
    const canonical = CANONICAL_ROUNDTABLE_SEATS[provider];
    if (Object.hasOwn(overrides, provider)) {
      const model = validateSeatModel(cfg, provider, overrides[provider]);
      return { provider, model, canonical, source: model === canonical ? "canonical" : "override" };
    }
    const configured = baseRoundtableProfile(cfg, provider).model;
    if (configured !== canonical) {
      throw seatError(`default seat ${provider} resolved to ${configured ?? "(none)"}, expected canonical ${canonical}; refusing silent substitution (pass --seat-model ${provider}=<model> to opt in)`);
    }
    return { provider, model: canonical, canonical, source: "canonical" };
  });
}

export function seatSummary(seats = []) {
  const overridden = seats.filter((s) => s.source === "override");
  return {
    roster: overridden.length ? "override" : "canonical",
    text: `seats ${overridden.length ? "OVERRIDE" : "canonical"} ${seats.map((s) => `${s.provider}=${s.model}${s.source === "override" ? "*" : ""}`).join(" ")}`,
  };
}

function baseRoundtableProfile(cfg, provider) {
  const p = cfg.providers?.[provider];
  const profile = { model: p?.model, ...p?.urgentBurn, ...cfg.roundtable?.profiles?.[provider] };
  if (provider === "gemini" && !cfg.roundtable?.profiles?.gemini?.thinkingLevel) {
    profile.thinkingLevel = DEFAULT_GEMINI_THINKING_LEVEL;
  }
  return profile;
}

export function roundtableProfile(cfg, provider, model = null) {
  const profile = baseRoundtableProfile(cfg, provider);
  return model ? { ...profile, model } : profile;
}

export function resolveRoundtableTimeoutMs({ rcfg = {}, provider = null, profile = null, timeoutMs = null } = {}) {
  const pick = (v) => (Number.isFinite(v) && v > 0 ? Math.trunc(v) : null);
  return (
    pick(timeoutMs)
    ?? pick(profile?.timeoutMs)
    ?? pick(provider ? rcfg?.providerTimeoutMs?.[provider] : null)
    ?? pick(rcfg?.timeoutMs)
    ?? 300_000
  );
}

export function resolveRoundtableMaxRetries({ rcfg = {}, provider = null, profile = null, maxRetries = null } = {}) {
  const pick = (v) => (Number.isSafeInteger(v) && v >= 0 ? Math.min(v, MAX_ROUNDTABLE_RETRIES) : null);
  return (
    pick(maxRetries)
    ?? pick(profile?.maxRetries)
    ?? pick(provider ? rcfg?.providerMaxRetries?.[provider] : null)
    ?? pick(rcfg?.maxRetries)
    ?? DEFAULT_ROUNDTABLE_MAX_RETRIES
  );
}

export function summarizeRoundtableReviewers({ requested = null, results = [], skippedProviders = [] } = {}) {
  const requestedCount = Array.isArray(requested)
    ? requested.length
    : (Number.isSafeInteger(requested) && requested >= 0 ? requested : results.length + skippedProviders.length);
  const completedCount = results.filter((r) => r?.ok).length;
  const failedCount = Math.max(0, requestedCount - completedCount);
  const quorum = requestedCount >= 2
    ? Math.min(requestedCount, Math.max(2, Math.floor(requestedCount / 2) + 1))
    : requestedCount;
  const status = completedCount === 0
    ? "failed"
    : completedCount < quorum
      ? "degraded"
      : completedCount < requestedCount
        ? "partial"
        : "complete";
  const degraded = completedCount < quorum;
  return {
    requested: requestedCount,
    completed: completedCount,
    failed: failedCount,
    quorum,
    status,
    degraded,
  };
}

export function roundtableCost(pcfg, profile, usage) {
  return costFromIterations(pcfg, profile.model, usage, null, profile);
}

// A single pipe pair belongs to one attempt. In journaled mode never send
// stdin (and thus never authorize HTTP) until the PID is durable.
export function callWorkerChild(provider, field, value, payload, {
  timeoutMs = 300_000, graceMs = WORKER_SETTLEMENT_GRACE_MS, onSpawn, spawnFn = spawn, cfg = null,
} = {}) {
  if (cfg !== null && spawnFn === spawn) assertLiveConfig(cfg, { kind: "paid-provider", apiBaseUrl: payload?.apiBaseUrl ?? null });
  return new Promise((resolve, reject) => {
    const child = spawnFn(process.execPath, [join(ROOT, "src", "worker.mjs"), provider], {
      env: childEnv(field, value), stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "", err = "", failure, kill;
    const abort = (error) => {
      if (failure) return;
      failure = error;
      child.kill("SIGTERM");
      if (!onSpawn) reject(error); // legacy deadline includes adapter settlement grace
      else kill = setTimeout(() => child.kill("SIGKILL"), 500);
    };
    const timer = timeoutMs > 0
      ? setTimeout(() => abort(new Error(`roundtable worker ${provider} timed out after ${timeoutMs}ms`)), timeoutMs + graceMs)
      : null;
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.stdin.on("error", abort);
    child.on("error", (e) => { failure ??= e; });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(kill);
      if (failure) return reject(failure);
      if (code !== 0) return resolve({ ok: false, status: 0, error: err.trim() || `worker exited ${code}` });
      try { resolve(JSON.parse(out)); }
      catch (e) { resolve({ ok: false, status: 0, error: `worker output unparseable: ${e.message}` }); }
    });
    if (child.pid) {
      try {
        onSpawn?.(child.pid);
        child.stdin.end(JSON.stringify(payload));
      } catch (error) { abort(error); }
    }
  });
}
