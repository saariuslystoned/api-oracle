import { readFileSync, existsSync, mkdirSync, lstatSync, realpathSync, writeFileSync, renameSync, chmodSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve, isAbsolute, parse, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_SCHEMA_PATH = join(ROOT, "config", "oracle.schema.json");
export const ARCHIVED_EXCLUDED_REPOS = new Set(["example-org/archived-repo"]);

export function isArchivedExcludedRepo(repo, cfg = null) {
  const normalized = String(repo ?? "").trim().toLowerCase();
  if (!normalized) return false;
  if (ARCHIVED_EXCLUDED_REPOS.has(normalized)) return true;
  const configured = cfg?.archivedExcludedRepos ?? cfg?.providers?.archivedExcludedRepos;
  if (Array.isArray(configured)) {
    return configured.some((r) => String(r ?? "").trim().toLowerCase() === normalized);
  }
  return false;
}

export class ConfigValidationError extends Error {
  constructor(message, { code = "CONFIG_INVALID", errors = [] } = {}) {
    super(message);
    this.name = "ConfigValidationError";
    this.code = code;
    this.errors = errors;
  }
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const REPO_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const KEY_FIELD_RE = /^[A-Za-z0-9_]+$/;
const OP_REF_RE = /^op:\/\/[A-Za-z0-9 ._-]+\/[A-Za-z0-9 ._-]+\/[A-Za-z0-9 ._-]+(?:\/[A-Za-z0-9 ._-]+)?$/;
const SYNTHETIC_REPO_RE = /^(?:example-org|example)\//i;
const OVERLAY_FILES = ["oracle.json", "providers.json", "lanes.json", "grants.json"];
const PROVIDER_TOP_SECTIONS = [
  "policy", "watch", "keys", "comments", "lessons", "proposals", "gardener",
  "deepsec", "threads", "nightResearch", "roundtable", "distill", "burnUseful",
  "fleet", "guards", "grantPilot", "setup", "archivedExcludedRepos",
];

function validateNonSymlinkDir(value, name) {
  if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value) || !isAbsolute(value)) {
    throw new ConfigValidationError(`${name}: expected an existing absolute directory`, { code: "CONFIG_DIR_INVALID" });
  }
  const path = resolve(value);
  if (path === parse(path).root) {
    throw new ConfigValidationError(`${name}: filesystem root is not a valid directory`, { code: "CONFIG_DIR_INVALID" });
  }
  for (let p = path; ; p = dirname(p)) {
    let st;
    try { st = lstatSync(p); } catch {
      throw new ConfigValidationError(`${name}: directory does not exist or is inaccessible`, { code: "CONFIG_DIR_MISSING" });
    }
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new ConfigValidationError(`${name}: all components must be non-symlink directories`, { code: "CONFIG_DIR_SYMLINK" });
    }
    if (p === dirname(p)) break;
  }
  return realpathSync(path);
}

// Resolve once at process startup, before any module can write data. Explicit
// selections must already exist: a typo must not create a fresh quota/ledger.
export function dataRoots(env = process.env, root = ROOT) {
  const names = ["ORACLE_STATE_DIR", "ORACLE_RUNS_DIR"];
  if (names.every((k) => env[k] === undefined)) return { stateDir: join(root, "state"), runsDir: join(root, "runs"), external: false };
  const paths = names.map((name) => {
    const value = env[name];
    if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value) || !isAbsolute(value)) {
      throw new Error(`${name}: expected an existing absolute directory (set both data roots)`);
    }
    const path = resolve(value);
    if (path === parse(path).root) throw new Error(`${name}: filesystem root is not a data directory`);
    // Check every component without following symlinks, including dangling ones.
    for (let p = path; ; p = dirname(p)) {
      let st;
      try { st = lstatSync(p); } catch { throw new Error(`${name}: directory does not exist or is inaccessible`); }
      if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${name}: all components must be non-symlink directories`);
      if (p === dirname(p)) break;
    }
    return realpathSync(path);
  });
  const inside = (a, b) => { const r = relative(a, b); return !r || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };
  if (inside(paths[0], paths[1]) || inside(paths[1], paths[0])) throw new Error("Oracle state and runs directories must not overlap");
  return { stateDir: paths[0], runsDir: paths[1], external: true };
}

const DATA_ROOTS = dataRoots();
export const STATE_DIR = DATA_ROOTS.stateDir;
export const RUNS_DIR = DATA_ROOTS.runsDir;
// Only non-secret path settings; never broaden worker credential allowlists.
export function dataRootEnv(env = process.env, home = homedir()) {
  const out = DATA_ROOTS.external ? { ORACLE_STATE_DIR: STATE_DIR, ORACLE_RUNS_DIR: RUNS_DIR } : {};
  if (typeof env?.ORACLE_CONFIG_DIR === "string" && env.ORACLE_CONFIG_DIR.trim()) {
    out.ORACLE_CONFIG_DIR = env.ORACLE_CONFIG_DIR.trim();
    return out;
  }
  const xdg = typeof env?.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim() ? env.XDG_CONFIG_HOME.trim() : "";
  if (xdg && isAbsolute(xdg)) {
    out.XDG_CONFIG_HOME = xdg;
    try {
      const resolved = resolveConfigDir(env, home);
      if (resolved.dir) out.ORACLE_CONFIG_DIR = resolved.dir;
    } catch {
      // Let the target process surface any malformed XDG config directory directly.
    }
  }
  return out;
}
export const QUEUE_DIR = join(STATE_DIR, "queue");
export const LEDGER_FILE = join(STATE_DIR, "ledger.jsonl");
export const CLOSURES_FILE = join(STATE_DIR, "closures.json");
export const MARKERS_FILE = join(STATE_DIR, "audit-markers.json");

export function defaultUserConfigDir(env = process.env, home = homedir()) {
  const xdg = typeof env?.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim() ? env.XDG_CONFIG_HOME.trim() : null;
  if (xdg && isAbsolute(xdg)) return join(xdg, "api-oracle");
  return join(home, ".config", "api-oracle");
}

export function resolveConfigDir(env = process.env, home = homedir()) {
  if (Object.hasOwn(env, "ORACLE_CONFIG_DIR") && env.ORACLE_CONFIG_DIR !== undefined) {
    const dir = validateNonSymlinkDir(env.ORACLE_CONFIG_DIR, "ORACLE_CONFIG_DIR");
    return { dir, explicit: true };
  }
  if (env?.ORACLE_IGNORE_USER_CONFIG === "1") {
    return { dir: null, explicit: false };
  }
  const candidate = defaultUserConfigDir(env, home);
  let present = false;
  try {
    lstatSync(candidate);
    present = true;
  } catch (e) {
    if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") {
      throw new ConfigValidationError(`user config directory unreadable (${candidate}): ${e.code ?? "error"}`, { code: "CONFIG_DIR_UNREADABLE" });
    }
  }
  if (!present) return { dir: null, explicit: false };
  const hasOverlay = OVERLAY_FILES.some((f) => existsSync(join(candidate, f)));
  if (!hasOverlay) return { dir: null, explicit: false };
  const st = lstatSync(candidate);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new ConfigValidationError(`user config directory must be a non-symlink directory (${candidate})`, { code: "CONFIG_DIR_SYMLINK" });
  }
  return { dir: realpathSync(candidate), explicit: false };
}

function readJsonStrict(path, label = path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    throw new ConfigValidationError(`unable to read ${label}: ${e?.code ?? e?.message ?? "error"}`, { code: "CONFIG_MISSING" });
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new ConfigValidationError(`${label}: expected a top-level JSON object`, { code: "CONFIG_MALFORMED" });
    }
    return parsed;
  } catch (e) {
    if (e instanceof ConfigValidationError) throw e;
    throw new ConfigValidationError(`${label} does not parse as JSON: ${e?.message ?? e}`, { code: "CONFIG_MALFORMED" });
  }
}

function deepMerge(base, overlay) {
  if (!isPlainObject(base)) return structuredClone(overlay);
  if (!isPlainObject(overlay)) return structuredClone(overlay);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(overlay)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = structuredClone(v);
  }
  return out;
}

let CACHED_SCHEMA = null;
function loadConfigSchema() {
  if (CACHED_SCHEMA) return CACHED_SCHEMA;
  CACHED_SCHEMA = readJsonStrict(CONFIG_SCHEMA_PATH, "config/oracle.schema.json");
  return CACHED_SCHEMA;
}

function resolveSchemaRef(ref, rootSchema) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return null;
  let cur = rootSchema;
  for (const part of ref.slice(2).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, key)) return null;
    cur = cur[key];
  }
  return cur;
}

function matchesSchemaType(value, expectedType) {
  if (expectedType === "null") return value === null;
  if (expectedType === "boolean") return typeof value === "boolean";
  if (expectedType === "string") return typeof value === "string";
  if (expectedType === "number") return typeof value === "number" && Number.isFinite(value);
  if (expectedType === "integer") return typeof value === "number" && Number.isSafeInteger(value);
  if (expectedType === "array") return Array.isArray(value);
  if (expectedType === "object") return isPlainObject(value);
  return true;
}

function validateAgainstSchema(value, schema, rootSchema, path = "$", errors = []) {
  if (!schema || typeof schema !== "object") return errors;
  if (schema.$ref) {
    const target = resolveSchemaRef(schema.$ref, rootSchema);
    if (!target) {
      errors.push(`${path}: unresolved schema ref ${schema.$ref}`);
      return errors;
    }
    return validateAgainstSchema(value, target, rootSchema, path, errors);
  }
  if (Array.isArray(schema.anyOf)) {
    const ok = schema.anyOf.some((sub) => validateAgainstSchema(value, sub, rootSchema, path, []).length === 0);
    if (!ok) {
      errors.push(`${path}: value ${JSON.stringify(value)} does not match any allowed schema variant`);
      return errors;
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) validateAgainstSchema(value, sub, rootSchema, path, errors);
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesSchemaType(value, t))) {
      errors.push(`${path}: expected ${types.join("|")}, got ${value === null ? "null" : (Array.isArray(value) ? "array" : typeof value)}`);
      return errors;
    }
  }
  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: string length must be >= ${schema.minLength}`);
    }
    if (schema.pattern !== undefined) {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) errors.push(`${path}: ${JSON.stringify(value)} does not match pattern ${schema.pattern}`);
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: ${value} must be >= ${schema.minimum}`);
    }
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      errors.push(`${path}: ${value} must be > ${schema.exclusiveMinimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: ${value} must be <= ${schema.maximum}`);
    }
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
      errors.push(`${path}: ${value} must be < ${schema.exclusiveMaximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: must have at least ${schema.minItems} item(s)`);
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        validateAgainstSchema(value[i], schema.items, rootSchema, `${path}[${i}]`, errors);
      }
    }
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) {
      errors.push(`${path}: must define at least ${schema.minProperties} propert${schema.minProperties === 1 ? "y" : "ies"}`);
    }
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.hasOwn(value, req) || value[req] === undefined) {
          errors.push(`${path}.${req}: required property is missing`);
        }
      }
    }
    const props = schema.properties ?? {};
    const patProps = schema.patternProperties ? Object.entries(schema.patternProperties).map(([p, s]) => [new RegExp(p), s]) : [];
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      let matched = false;
      if (Object.hasOwn(props, k)) {
        matched = true;
        validateAgainstSchema(v, props[k], rootSchema, `${path}.${k}`, errors);
      }
      for (const [re, sub] of patProps) {
        if (re.test(k)) {
          matched = true;
          validateAgainstSchema(v, sub, rootSchema, `${path}.${k}`, errors);
        }
      }
      if (!matched) {
        if (schema.additionalProperties === false) {
          errors.push(`${path}.${k}: unrecognized property is not allowed by config/oracle.schema.json`);
        } else if (isPlainObject(schema.additionalProperties)) {
          validateAgainstSchema(v, schema.additionalProperties, rootSchema, `${path}.${k}`, errors);
        }
      }
    }
  }
  return errors;
}

export function validateConfig(cfg) {
  const errors = [];
  if (!isPlainObject(cfg)) {
    return { ok: false, errors: ["config must be a JSON object"] };
  }

  // Validate against the published JSON Schema (config/oracle.schema.json),
  // folding any top-level section overrides into providers so both assembled
  // loadConfig() objects and direct programmatic configs are checked uniformly.
  const schema = loadConfigSchema();
  const normalizedProviders = isPlainObject(cfg.providers) ? { ...cfg.providers } : cfg.providers;
  if (isPlainObject(normalizedProviders)) {
    for (const section of PROVIDER_TOP_SECTIONS) {
      if (cfg[section] !== undefined) normalizedProviders[section] = cfg[section];
    }
    if (cfg.mode !== undefined && normalizedProviders.mode === undefined) normalizedProviders.mode = cfg.mode;
  }
  const schemaDoc = {
    ...(cfg.mode !== undefined ? { mode: cfg.mode } : {}),
    providers: normalizedProviders,
    lanes: cfg.lanes,
    grants: cfg.grants,
    ...(cfg.accounts !== undefined ? { accounts: cfg.accounts } : (cfg.creditAccounts !== undefined ? { accounts: cfg.creditAccounts } : {})),
  };
  validateAgainstSchema(schemaDoc, schema, schema, "$", errors);

  const providers = normalizedProviders;
  const known = isPlainObject(providers)
    ? Object.entries(providers)
      .filter(([, v]) => isPlainObject(v) && typeof v.keyField === "string")
      .map(([name]) => name)
    : [];
  if (known.length === 0) {
    errors.push("providers must define at least one provider with a valid keyField");
  }
  for (const name of known) {
    const p = providers[name];
    if (!KEY_FIELD_RE.test(p.keyField)) {
      errors.push(`providers.${name}.keyField ${JSON.stringify(p.keyField)} is invalid`);
    }
  }

  const lanes = cfg.lanes;
  const laneNames = isPlainObject(lanes) ? Object.keys(lanes).filter((k) => !k.startsWith("_")) : [];
  if (isPlainObject(lanes) && laneNames.length === 0) {
    errors.push("lanes must be a non-empty JSON object");
  } else if (isPlainObject(lanes)) {
    for (const lane of laneNames) {
      const def = lanes[lane];
      if (!isPlainObject(def)) continue;
      if (!known.includes(def.primary)) {
        errors.push(`lane ${lane}: primary ${JSON.stringify(def.primary)} is not a known provider (${known.join(", ") || "none"})`);
      }
      if (def.fallback !== null && !known.includes(def.fallback)) {
        errors.push(`lane ${lane}: fallback ${JSON.stringify(def.fallback)} must be null or a known provider (${known.join(", ") || "none"})`);
      }
      if (Array.isArray(def.fallbacks)) {
        if (def.fallback === null) {
          errors.push(`lane ${lane}: fallbacks cannot be set when fallback is null`);
        }
        for (const fb of def.fallbacks) {
          if (!known.includes(fb)) {
            errors.push(`lane ${lane}: fallbacks entry ${JSON.stringify(fb)} is not a known provider`);
          }
        }
      }
    }
  }

  const grants = cfg.grants;
  if (Array.isArray(grants)) {
    for (const g of grants) {
      if (!isPlainObject(g)) continue;
      if (!known.includes(g.provider)) {
        errors.push(`grant ${g.id ?? "(no id)"}: provider ${JSON.stringify(g.provider)} is not a known provider`);
      }
    }
  }

  const comments = cfg.comments ?? providers?.comments;
  if (isPlainObject(comments) && Array.isArray(comments.lanes)) {
    for (const lane of comments.lanes) {
      if (!laneNames.includes(lane)) {
        errors.push(`comments.lanes entry ${JSON.stringify(lane)} is not a known lane`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function assertValidConfig(cfg, label = "api-oracle config") {
  const res = validateConfig(cfg);
  if (!res.ok) {
    throw new ConfigValidationError(`${label} invalid: ${res.errors.join("; ")}`, {
      code: "CONFIG_INVALID",
      errors: res.errors,
    });
  }
  return cfg;
}

export function isSyntheticConfig(cfg) {
  if (!isPlainObject(cfg)) return true;
  if (cfg.mode === "operator") return false;
  if (cfg.mode === "synthetic") return true;
  if (cfg._configMeta?.synthetic === true) return true;
  if (cfg.providers?.mode === "synthetic") return true;
  return false;
}

export function isSyntheticRepo(ghRepo) {
  if (typeof ghRepo !== "string") return false;
  const trimmed = ghRepo.trim();
  return SYNTHETIC_REPO_RE.test(trimmed) || /\.example\.com\b/i.test(trimmed);
}

export function isLoopbackUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl);
    return (u.protocol === "http:" || u.protocol === "https:") && ["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

// Fail-closed execution boundary for paid provider calls, remote execution,
// and GitHub writes. Missing or malformed config always fails closed; inert
// synthetic defaults also fail closed unless targeting a local loopback stub.
export function assertLiveConfig(cfg, { kind = "paid-provider", targetRepo = null, apiBaseUrl = null } = {}) {
  if (!isPlainObject(cfg)) {
    throw new ConfigValidationError(
      `Refusing ${kind}: missing configuration. Supply ORACLE_CONFIG_DIR or ~/.config/api-oracle/.`,
      { code: "CONFIG_MISSING" },
    );
  }
  assertValidConfig(cfg, `${kind} config`);
  if (apiBaseUrl && isLoopbackUrl(apiBaseUrl)) return cfg;
  if (kind === "github-write" && targetRepo && isSyntheticRepo(targetRepo)) {
    throw new ConfigValidationError(
      `Refusing GitHub write to placeholder repository ${targetRepo}. Configure ORACLE_CONFIG_DIR or ~/.config/api-oracle/ with mode: "operator" and your repository slug.`,
      { code: "CONFIG_SYNTHETIC_BLOCKED" },
    );
  }
  if (isSyntheticConfig(cfg)) {
    throw new ConfigValidationError(
      `Refusing ${kind} under inert synthetic default config. Configure ORACLE_CONFIG_DIR or ~/.config/api-oracle/ with mode: "operator".`,
      { code: "CONFIG_SYNTHETIC_BLOCKED" },
    );
  }
  return cfg;
}

export function loadConfig({ root = ROOT, env = process.env, home = homedir(), configDir = undefined } = {}) {
  let providers = readJsonStrict(join(root, "config", "providers.json"), "config/providers.json");
  let lanes = readJsonStrict(join(root, "config", "lanes.json"), "config/lanes.json");
  let grantConfig = readJsonStrict(join(root, "config", "grants.json"), "config/grants.json");

  const resolved = configDir !== undefined
    ? { dir: validateNonSymlinkDir(configDir, "configDir"), explicit: true }
    : resolveConfigDir(env, home);

  let overlayApplied = false;
  let overlayExplicitMode = undefined;
  if (resolved.dir) {
    const presentFiles = OVERLAY_FILES.filter((f) => existsSync(join(resolved.dir, f)));
    if (resolved.explicit && presentFiles.length === 0) {
      throw new ConfigValidationError(
        `ORACLE_CONFIG_DIR (${resolved.dir}) contains none of ${OVERLAY_FILES.join(", ")}`,
        { code: "CONFIG_DIR_EMPTY" },
      );
    }
    if (presentFiles.includes("oracle.json")) {
      const bundle = readJsonStrict(join(resolved.dir, "oracle.json"), join(resolved.dir, "oracle.json"));
      overlayApplied = true;
      if (bundle.mode !== undefined) overlayExplicitMode = bundle.mode;
      if (bundle.providers !== undefined) {
        if (!isPlainObject(bundle.providers)) throw new ConfigValidationError("oracle.json: providers must be an object", { code: "CONFIG_MALFORMED" });
        if (bundle.providers.mode !== undefined && overlayExplicitMode === undefined) overlayExplicitMode = bundle.providers.mode;
        providers = deepMerge(providers, bundle.providers);
      }
      for (const section of PROVIDER_TOP_SECTIONS) {
        if (bundle[section] !== undefined) {
          providers = deepMerge(providers, { [section]: bundle[section] });
        }
      }
      if (bundle.lanes !== undefined) {
        if (!isPlainObject(bundle.lanes)) throw new ConfigValidationError("oracle.json: lanes must be an object", { code: "CONFIG_MALFORMED" });
        lanes = deepMerge(lanes, bundle.lanes);
      }
      if (bundle.grants !== undefined || bundle.accounts !== undefined) {
        if (bundle.grants !== undefined && !Array.isArray(bundle.grants)) {
          throw new ConfigValidationError("oracle.json: grants must be an array", { code: "CONFIG_MALFORMED" });
        }
        grantConfig = {
          ...grantConfig,
          ...(bundle.grants !== undefined ? { grants: structuredClone(bundle.grants) } : {}),
          ...(bundle.accounts !== undefined ? { accounts: structuredClone(bundle.accounts) } : {}),
        };
      }
    }
    if (presentFiles.includes("providers.json")) {
      const ovProviders = readJsonStrict(join(resolved.dir, "providers.json"), join(resolved.dir, "providers.json"));
      overlayApplied = true;
      if (ovProviders.mode !== undefined) overlayExplicitMode = ovProviders.mode;
      providers = deepMerge(providers, ovProviders);
    }
    if (presentFiles.includes("lanes.json")) {
      const ovLanes = readJsonStrict(join(resolved.dir, "lanes.json"), join(resolved.dir, "lanes.json"));
      overlayApplied = true;
      lanes = deepMerge(lanes, ovLanes);
    }
    if (presentFiles.includes("grants.json")) {
      const ovGrants = readJsonStrict(join(resolved.dir, "grants.json"), join(resolved.dir, "grants.json"));
      overlayApplied = true;
      grantConfig = deepMerge(grantConfig, ovGrants);
    }
  }

  const mode = overlayApplied ? (overlayExplicitMode ?? "operator") : (providers.mode ?? "synthetic");
  providers = { ...providers, mode };
  const grants = grantConfig.grants;

  const cfg = {
    mode,
    providers,
    lanes,
    grants,
    creditAccounts: grantConfig.accounts ?? [],
    policy: providers.policy ?? {},
    watch: providers.watch ?? {},
    keys: providers.keys ?? {},
    comments: providers.comments ?? {},
    lessons: providers.lessons ?? {},
    proposals: providers.proposals ?? {},
    gardener: providers.gardener ?? {},
    deepsec: providers.deepsec ?? {},
    threads: providers.threads ?? {},
    nightResearch: providers.nightResearch ?? {},
    roundtable: providers.roundtable ?? {},
    distill: providers.distill ?? {},
    burnUseful: providers.burnUseful ?? {},
    fleet: providers.fleet ?? {},
    guards: providers.guards ?? {},
    grantPilot: providers.grantPilot ?? {},
    setup: providers.setup ?? {},
    archivedExcludedRepos: providers.archivedExcludedRepos ?? [],
    _configMeta: {
      mode,
      synthetic: mode === "synthetic",
      configDir: resolved.dir ?? null,
      explicitConfigDir: resolved.explicit,
    },
  };
  assertValidConfig(cfg, resolved.dir ? `config overlay (${resolved.dir})` : "config/");
  return cfg;
}

export function updateOperatorGrant(id, { expires = undefined, amountUsd = undefined } = {}, { root = ROOT, env = process.env, home = homedir(), configDir = undefined } = {}) {
  const cfg = loadConfig({ root, env, home, configDir });
  const activeDir = cfg._configMeta?.configDir;
  if (!activeDir || isSyntheticConfig(cfg)) {
    throw new ConfigValidationError(
      "Refusing to mutate tracked synthetic config/grants.json. Configure an operator overlay in ORACLE_CONFIG_DIR or ~/.config/api-oracle/ (grants.json or oracle.json) and re-run.",
      { code: "CONFIG_SYNTHETIC_BLOCKED" },
    );
  }
  const grantsFile = join(activeDir, "grants.json");
  const bundleFile = join(activeDir, "oracle.json");
  const hasGrantsFile = existsSync(grantsFile);
  const hasBundleFile = existsSync(bundleFile);
  const targetFile = hasGrantsFile
    ? grantsFile
    : (hasBundleFile && Array.isArray(readJsonStrict(bundleFile, bundleFile).grants) ? bundleFile : grantsFile);

  let doc;
  if (targetFile === bundleFile) {
    doc = readJsonStrict(bundleFile, bundleFile);
  } else if (hasGrantsFile) {
    doc = readJsonStrict(grantsFile, grantsFile);
    if (!Array.isArray(doc.grants)) {
      doc = { ...doc, grants: structuredClone(cfg.grants) };
    }
  } else {
    doc = { grants: structuredClone(cfg.grants) };
  }

  const targetGrant = doc.grants.find((x) => x && x.id === id);
  if (!targetGrant) throw new Error(`no grant ${id} in active operator config (${targetFile})`);
  if (expires !== undefined) targetGrant.expires = expires;
  if (amountUsd !== undefined) {
    if (!Number.isFinite(amountUsd) || amountUsd < 0) {
      throw new ConfigValidationError(`grant ${id}: amountUsd must be a non-negative finite number`, { code: "CONFIG_INVALID" });
    }
    targetGrant.amountUsd = amountUsd;
  }

  const candidateCfg = { ...cfg, grants: structuredClone(doc.grants) };
  assertValidConfig(candidateCfg, `updated operator config (${targetFile})`);

  const tmp = `${targetFile}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, targetFile);
  return { grant: targetGrant, path: targetFile };
}

export function ensureStateDirs() {
  for (const d of [STATE_DIR, RUNS_DIR, QUEUE_DIR]) if (!existsSync(d)) mkdirSync(d, { recursive: true });
}

export function repoSlug(repoPath) {
  return resolve(repoPath).replace(/^\/+/, "").replace(/[^a-zA-Z0-9._-]+/g, "_");
}
