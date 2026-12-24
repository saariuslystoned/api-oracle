// Fixed key resolver. Order on an interactive workstation: verification env
// override → machine-local cache (macOS Keychain, Linux secret service, else a
// 0600 file) → 1Password. In headless service-account mode
// (`ORACLE_SERVICE_ACCOUNT_ONLY=1` or `keys.serviceAccountOnly: true`) or
// whenever a 1Password service-account token file is configured or present,
// 1Password reads run non-interactively through the verified 0400 single-line
// token file, never accept ambient `OP_SERVICE_ACCOUNT_TOKEN`, and never read
// or write the local cache. Never prints or exports a value.
import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir, platform } from "node:os";
import { STATE_DIR } from "./config.mjs";

const SERVICE = "api-oracle";
const FIELDS = { openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY", gemini: "GEMINI_API_KEY" };
export const JEV_FIELD = "TYPESAFE_API_KEY";
const FIELD_RE = /^[A-Za-z0-9_]+$/;

export function providerKeyFields(cfg, provider) {
  const pcfg = cfg?.providers?.[provider];
  if (!pcfg?.keyField) throw new Error(`unknown provider ${provider}`);
  const primary = pcfg.keyField;
  if (typeof primary !== "string" || !FIELD_RE.test(primary)) throw new Error(`Invalid keyField for ${provider}`);
  const backups = Array.isArray(pcfg.backupKeyFields)
    ? pcfg.backupKeyFields.filter((f) => typeof f === "string" && FIELD_RE.test(f) && f !== primary)
    : [];
  return [...new Set([primary, ...backups])];
}

export function allProviderKeyFields(cfg) {
  const out = new Set();
  for (const p of Object.keys(FIELDS)) {
    try {
      for (const f of providerKeyFields(cfg, p)) out.add(f);
    } catch {
      out.add(FIELDS[p]);
    }
  }
  return [...out];
}
const MAX_TOKEN_FILE_BYTES = 4096;

const SERVICE_ACCOUNT_TOKEN_BASENAME = "1password-service-account-token";
export const DEFAULT_SERVICE_ACCOUNT_TOKEN_SUBPATH = join(".config", "api-oracle", SERVICE_ACCOUNT_TOKEN_BASENAME);

const KNOWN_ORACLE_ENV_VARS = new Set([
  "ORACLE_APP_BOT",
  "ORACLE_APP_ID",
  "ORACLE_APP_PRIVATE_KEY",
  "ORACLE_APP_SLUG",
  "ORACLE_BASE",
  "ORACLE_CODEX_NOTIFY_DEPTH",
  "ORACLE_CONFIG_DIR",
  "ORACLE_CONVERSATION_ARCHIVE_DB",
  "ORACLE_DEEPSEC_WORKSPACE",
  "ORACLE_FIREBED_LEDGER",
  "ORACLE_HOME",
  "ORACLE_HOOK_DEBUG",
  "ORACLE_IGNORE_USER_CONFIG",
  "ORACLE_KEYS_FROM_ENV",
  "ORACLE_LIVE",
  "ORACLE_NIGHT_RESEARCH_ARCHIVE",
  "ORACLE_NO_BURN_USEFUL",
  "ORACLE_NO_KEY_CACHE",
  "ORACLE_NO_LESSONS",
  "ORACLE_NO_NIGHT_RESEARCH",
  "ORACLE_NO_PROMPT",
  "ORACLE_NO_WATCH",
  "ORACLE_PR_COMMENTS",
  "ORACLE_RUNS_DIR",
  "ORACLE_SERVICE_ACCOUNT_ONLY",
  "ORACLE_SERVICE_ACCOUNT_TOKEN_FILE",
  "ORACLE_SID",
  "ORACLE_STATE_DIR",
  "ORACLE_TNS_ADMIN",
  "ORACLE_UNAVAILABLE_PROVIDERS",
  "ORACLE_VERBOSE",
]);

function detectLegacyIsolationEnvVars(env) {
  if (!env || typeof env !== "object") return [];
  const unknown = [];
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith("ORACLE_")) continue;
    if (KNOWN_ORACLE_ENV_VARS.has(k)) continue;
    const raw = typeof v === "string" ? v.trim().toLowerCase() : "";
    if (!raw || raw === "0" || raw === "false") continue;
    unknown.push(k);
  }
  return unknown.sort();
}

function isLegacyTokenFilename(name, { isCurrentDir = false } = {}) {
  if (typeof name !== "string" || !name) return false;
  if (name.endsWith(`-${SERVICE_ACCOUNT_TOKEN_BASENAME}`)) return true;
  if (!isCurrentDir && name === SERVICE_ACCOUNT_TOKEN_BASENAME) return true;
  return false;
}

function detectLegacyTokenFiles(home) {
  const configRoot = join(home, ".config");
  let entries;
  try {
    const st = lstatSync(configRoot);
    if (!st.isDirectory() || st.isSymbolicLink()) return [];
    entries = readdirSync(configRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    if (ent.isFile() && isLegacyTokenFilename(ent.name, { isCurrentDir: false })) {
      found.push(join(configRoot, ent.name));
      continue;
    }
    if (!ent.isDirectory()) continue;
    const subDir = join(configRoot, ent.name);
    let subEntries;
    try {
      subEntries = readdirSync(subDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const isCurrentDir = ent.name === "api-oracle";
    for (const sub of subEntries) {
      if (isLegacyTokenFilename(sub.name, { isCurrentDir })) {
        const candidate = join(subDir, sub.name);
        if (pathPresentOnDisk(candidate)) found.push(candidate);
      }
    }
  }
  return found.sort();
}

export function defaultServiceAccountTokenFile(home = homedir()) {
  return join(home, DEFAULT_SERVICE_ACCOUNT_TOKEN_SUBPATH);
}

function expandHomePath(raw, home = homedir()) {
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return join(home, raw.slice(2));
  return resolve(raw);
}

export function selectorFor(cfg, field) {
  const references = cfg.keys.references ?? {};
  if (Object.hasOwn(references, field)) {
    const reference = references[field];
    if (typeof reference !== "string" || !/^op:\/\/[A-Za-z0-9 ._-]+\/[A-Za-z0-9 ._-]+\/[A-Za-z0-9 ._-]+(?:\/[A-Za-z0-9 ._-]+)?$/.test(reference)) {
      throw new Error(`Invalid 1Password reference for ${field}`);
    }
    return reference;
  }
  return `op://${cfg.keys.vault}/${cfg.keys.item}/${field}`;
}

function validateTokenShape(raw, label = "service-account token") {
  const trimmed = String(raw ?? "").replace(/\r?\n$/, "");
  if (!trimmed || /\s/.test(trimmed) || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`Invalid ${label}: must be a single non-empty line with no whitespace`);
  }
  return trimmed;
}

// Strict service-account token file check: parent directory must be a non-symlink
// 0700 directory owned by uid; token file must be a non-symlink regular file
// with nlink === 1, exact mode 0400, owned by uid, opened with O_NOFOLLOW and
// re-verified via fstat, holding one bounded non-whitespace line. Never echoes
// file contents in errors.
export function verifyServiceAccountTokenFile(tokenPath, { uid = process.getuid?.() } = {}) {
  if (typeof tokenPath !== "string" || !tokenPath.trim()) {
    throw new Error("Invalid service-account token file path");
  }
  const resolved = resolve(tokenPath);
  const parent = dirname(resolved);
  let parentStat;
  try {
    parentStat = lstatSync(parent);
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
      const err = new Error(`Service-account token directory missing (${parent})`);
      err.code = "MISSING";
      throw err;
    }
    throw new Error(`Service-account token directory unreadable (${parent}): ${e.code ?? "error"}`);
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`Service-account token parent must be a real directory, not a symlink (${parent})`);
  }
  if (uid != null && parentStat.uid !== uid) {
    throw new Error(`Service-account token parent directory is not owned by uid ${uid} (${parent})`);
  }
  const parentMode = parentStat.mode & 0o777;
  if (parentMode !== 0o700) {
    throw new Error(`Service-account token parent directory mode must be 0700, found 0${parentMode.toString(8)} (${parent})`);
  }

  let linkStat;
  try {
    linkStat = lstatSync(resolved);
  } catch (e) {
    if (e?.code === "ENOENT") {
      const err = new Error(`Service-account token file missing (${resolved})`);
      err.code = "MISSING";
      throw err;
    }
    throw new Error(`Service-account token file unreadable (${resolved}): ${e.code ?? "error"}`);
  }
  if (linkStat.isSymbolicLink()) {
    throw new Error(`Service-account token file must not be a symlink (${resolved})`);
  }
  if (!linkStat.isFile()) {
    throw new Error(`Service-account token file must be a regular file (${resolved})`);
  }
  if (linkStat.nlink !== 1) {
    throw new Error(`Service-account token file must not have hard links (${resolved})`);
  }
  if (uid != null && linkStat.uid !== uid) {
    throw new Error(`Service-account token file is not owned by uid ${uid} (${resolved})`);
  }
  const fileMode = linkStat.mode & 0o777;
  if (fileMode !== 0o400) {
    throw new Error(`Service-account token file mode must be 0400, found 0${fileMode.toString(8)} (${resolved})`);
  }

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(resolved, flags);
  } catch (e) {
    throw new Error(`Service-account token file open refused (${resolved}): ${e.code ?? "error"}`);
  }
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.dev !== linkStat.dev || fdStat.ino !== linkStat.ino) {
      throw new Error(`Service-account token file changed during open (${resolved})`);
    }
    if (fdStat.nlink !== 1) {
      throw new Error(`Service-account token file must not have hard links (${resolved})`);
    }
    if (uid != null && fdStat.uid !== uid) {
      throw new Error(`Service-account token file is not owned by uid ${uid} (${resolved})`);
    }
    if ((fdStat.mode & 0o777) !== 0o400) {
      throw new Error(`Service-account token file mode must be 0400 (${resolved})`);
    }
    if (fdStat.size <= 0 || fdStat.size > MAX_TOKEN_FILE_BYTES) {
      throw new Error(`Service-account token file size out of bounds (${resolved})`);
    }
    const buf = Buffer.alloc(fdStat.size);
    const bytes = readSync(fd, buf, 0, fdStat.size, 0);
    const token = validateTokenShape(buf.subarray(0, bytes).toString("utf8"), `service-account token file (${resolved})`);
    return { path: resolved, token };
  } finally {
    closeSync(fd);
  }
}

function pathPresentOnDisk(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch (e) {
    return e?.code !== "ENOENT" && e?.code !== "ENOTDIR";
  }
}

// Inspects active service-account configuration without exposing any secret.
// `includeToken: true` is used internally only when spawning `op read`.
// Ambient `OP_SERVICE_ACCOUNT_TOKEN` is never accepted as a service-account
// source: headless service-account mode requires the verified 0400 token file.
export function serviceAccountState(cfg, { env = process.env, home = homedir(), uid = process.getuid?.(), includeToken = false } = {}) {
  const legacyEnvVars = detectLegacyIsolationEnvVars(env);
  const serviceAccountOnly = env.ORACLE_SERVICE_ACCOUNT_ONLY === "1" || cfg?.keys?.serviceAccountOnly === true || legacyEnvVars.length > 0;
  const hasEnvOverride = Object.hasOwn(env, "ORACLE_SERVICE_ACCOUNT_TOKEN_FILE") && env.ORACLE_SERVICE_ACCOUNT_TOKEN_FILE !== undefined;
  const rawCfgFile = cfg?.keys?.serviceAccountTokenFile;
  const hasCfgOverride = rawCfgFile !== null && rawCfgFile !== undefined;
  const defaultFile = defaultServiceAccountTokenFile(home);

  if (legacyEnvVars.length > 0 && env.ORACLE_SERVICE_ACCOUNT_ONLY !== "1" && cfg?.keys?.serviceAccountOnly !== true) {
    return {
      status: "invalid",
      serviceAccountOnly: true,
      configured: true,
      source: "legacy-env",
      path: defaultFile,
      reason: `Legacy or unrecognized ORACLE_* isolation env var (${legacyEnvVars.join(", ")}) detected; refusing workstation cache fallback. Migrate to ORACLE_SERVICE_ACCOUNT_ONLY=1 and ORACLE_SERVICE_ACCOUNT_TOKEN_FILE (or keys.serviceAccountOnly / keys.serviceAccountTokenFile).`,
    };
  }

  if (hasEnvOverride || hasCfgOverride) {
    const rawOverride = hasEnvOverride ? env.ORACLE_SERVICE_ACCOUNT_TOKEN_FILE : rawCfgFile;
    if (typeof rawOverride !== "string" || !rawOverride.trim()) {
      return { status: "invalid", serviceAccountOnly, configured: true, source: "file", path: null, reason: "Service-account token file override is empty" };
    }
    const explicitFile = expandHomePath(rawOverride.trim(), home);
    try {
      const verified = verifyServiceAccountTokenFile(explicitFile, { uid });
      return { status: "ok", serviceAccountOnly, configured: true, source: "file", path: verified.path, ...(includeToken ? { token: verified.token } : {}) };
    } catch (e) {
      return { status: e?.code === "MISSING" ? "missing" : "invalid", serviceAccountOnly, configured: true, source: "file", path: explicitFile, reason: e.message };
    }
  }

  if (pathPresentOnDisk(defaultFile)) {
    try {
      const verified = verifyServiceAccountTokenFile(defaultFile, { uid });
      return { status: "ok", serviceAccountOnly, configured: true, source: "file", path: verified.path, ...(includeToken ? { token: verified.token } : {}) };
    } catch (e) {
      return { status: e?.code === "MISSING" ? "missing" : "invalid", serviceAccountOnly, configured: true, source: "file", path: defaultFile, reason: e.message };
    }
  }

  const legacyTokenFiles = detectLegacyTokenFiles(home);
  if (legacyTokenFiles.length > 0) {
    return {
      status: "invalid",
      serviceAccountOnly: true,
      configured: true,
      source: "legacy-token-file",
      path: legacyTokenFiles[0],
      reason: `Found unmigrated service-account token file at legacy path (${legacyTokenFiles[0]}); refusing workstation cache fallback. Move it to ${defaultFile} or configure keys.serviceAccountTokenFile / ORACLE_SERVICE_ACCOUNT_TOKEN_FILE.`,
    };
  }

  if (serviceAccountOnly) {
    return {
      status: "missing",
      serviceAccountOnly,
      configured: true,
      source: "file",
      path: defaultFile,
      reason: `Service-account-only mode requires the 0400 1Password service-account token file at ${defaultFile}`,
    };
  }

  return { status: "none", serviceAccountOnly: false, configured: false, source: null, path: defaultFile, reason: null };
}

export function opEnv({ env = process.env, serviceAccountToken = null } = {}) {
  const baseKeep = ["PATH", "HOME", "USER", "TMPDIR", "XDG_CONFIG_HOME"];
  const out = {};
  for (const k of baseKeep) if (env[k]) out[k] = env[k];
  if (serviceAccountToken) {
    // Scoped strictly to the `op read` child; never mixed with desktop OP_ACCOUNT
    // and never written back into process.env.
    out.OP_SERVICE_ACCOUNT_TOKEN = serviceAccountToken;
    return out;
  }
  if (env.OP_ACCOUNT) out.OP_ACCOUNT = env.OP_ACCOUNT;
  return out;
}

function minEnv(env = process.env) {
  const out = {};
  for (const k of ["PATH", "HOME", "USER", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) if (env[k]) out[k] = env[k];
  return out;
}

// ---- 1Password (desktop mode may prompt; service-account mode never prompts) ----
export function readFromOp(cfg, field, { env = process.env, home = homedir(), uid = process.getuid?.(), serviceAccountToken = null, opBin = "op", spawn = spawnSync } = {}) {
  const sel = selectorFor(cfg, field);
  let token = serviceAccountToken;
  if (!token) {
    const sa = serviceAccountState(cfg, { env, home, uid, includeToken: true });
    if (sa.status === "ok") token = sa.token;
    else if (sa.configured) throw new Error(sa.reason);
  }
  const r = spawn(opBin, ["read", "--no-newline", sel], { encoding: "utf8", env: opEnv({ env, serviceAccountToken: token }) });
  if (r.status !== 0 || !r.stdout) {
    const why = (r.stderr || r.error?.message || "").split("\n")[0].replace(/op:\/\/\S+/g, "<selector>");
    throw new Error(`1Password read failed for ${field} (${sel}): ${why || "empty or unreadable"}`);
  }
  return r.stdout;
}

// ---- local cache ----
// `security find-generic-password -w` prints a stored value as hex digits
// whenever it holds a byte the tool will not show as text (a newline, for
// one), so a PEM cached as-is reads back as "2d2d2d2d..." instead of the key.
// Values with such bytes are stored base64 behind a marker and decoded on
// read; single-line values are stored untouched, so entries cached before
// this existed read back unchanged. A value that happens to start with the
// marker is encoded too, which keeps decoding unambiguous.
const KEYCHAIN_B64 = "b64:";
export function encodeForKeychain(value) {
  return /[^\x20-\x7e]/.test(value) || value.startsWith(KEYCHAIN_B64)
    ? KEYCHAIN_B64 + Buffer.from(value, "utf8").toString("base64")
    : value;
}
export function decodeFromKeychain(stored) {
  return stored.startsWith(KEYCHAIN_B64) ? Buffer.from(stored.slice(KEYCHAIN_B64.length), "base64").toString("utf8") : stored;
}

function assertSafeFieldName(field) {
  if (typeof field !== "string" || !/^[A-Za-z0-9_]+$/.test(field)) {
    throw new Error("Invalid key cache field name");
  }
}

export function fileCachePath(field, stateDir = STATE_DIR) {
  assertSafeFieldName(field);
  const dir = resolve(stateDir, "keys");
  const target = resolve(dir, field);
  if (dirname(target) !== dir) throw new Error("Invalid key cache field path");
  return target;
}

export function cacheBackend() {
  if (platform() === "darwin") return "keychain";
  if (spawnSync("secret-tool", ["--version"], { env: minEnv() }).status === 0) return "secret-service";
  return "file";
}

export function readFromCache(field, { backend = cacheBackend(), stateDir = STATE_DIR } = {}) {
  assertSafeFieldName(field);
  if (backend === "keychain") {
    const r = spawnSync("security", ["find-generic-password", "-a", field, "-s", SERVICE, "-w"], { encoding: "utf8", env: minEnv() });
    return r.status === 0 && r.stdout ? decodeFromKeychain(r.stdout.replace(/\n$/, "")) : null;
  }
  if (backend === "secret-service") {
    const r = spawnSync("secret-tool", ["lookup", "service", SERVICE, "account", field], { encoding: "utf8", env: minEnv() });
    return r.status === 0 && r.stdout ? r.stdout : null;
  }
  const p = fileCachePath(field, stateDir);
  return existsSync(p) ? readFileSync(p, "utf8").replace(/\n$/, "") : null;
}

export function writeToCache(field, value, { backend = cacheBackend(), stateDir = STATE_DIR } = {}) {
  assertSafeFieldName(field);
  if (backend === "keychain") {
    // -U updates in place. The value passes as an argument to the system tool,
    // which is how `security` accepts it; it is not logged or echoed.
    const r = spawnSync("security", ["add-generic-password", "-U", "-a", field, "-s", SERVICE, "-l", `${SERVICE} ${field}`, "-w", encodeForKeychain(value)], { env: minEnv() });
    if (r.status !== 0) throw new Error(`keychain write failed for ${field}`);
    return backend;
  }
  if (backend === "secret-service") {
    const r = spawnSync("secret-tool", ["store", `--label=${SERVICE} ${field}`, "service", SERVICE, "account", field], { input: value, env: minEnv() });
    if (r.status !== 0) throw new Error(`secret-service write failed for ${field}`);
    return backend;
  }
  const p = fileCachePath(field, stateDir);
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  writeFileSync(p, value, { mode: 0o600 });
  chmodSync(p, 0o600);
  return backend;
}

export function clearCache(field, { backend = cacheBackend(), stateDir = STATE_DIR } = {}) {
  assertSafeFieldName(field);
  if (backend === "keychain") spawnSync("security", ["delete-generic-password", "-a", field, "-s", SERVICE], { env: minEnv() });
  else if (backend === "secret-service") spawnSync("secret-tool", ["clear", "service", SERVICE, "account", field], { env: minEnv() });
  else {
    const p = fileCachePath(field, stateDir);
    if (existsSync(p)) writeFileSync(p, "");
  }
}

export function resolveClearFields(cfg, target = undefined) {
  const extras = extraFields(cfg);
  if (target === undefined) {
    return [...new Set([...allProviderKeyFields(cfg), JEV_FIELD, ...extras])];
  }
  if (target === "app") return extras;
  if (target === "jev" || target === JEV_FIELD) return [JEV_FIELD];
  if (Object.hasOwn(FIELDS, target)) return providerKeyFields(cfg, target);
  if (allProviderKeyFields(cfg).includes(target)) return [target];
  if (extras.includes(target)) return [target];
  throw new Error(`unknown key target: ${target} (expected ${[...Object.keys(FIELDS), "jev", "app", ...extras, ...allProviderKeyFields(cfg).filter((f) => !extras.includes(f) && f !== JEV_FIELD)].join("|")})`);
}

export function clearKeys(cfg, target = undefined, { clear = clearCache, backend, stateDir } = {}) {
  const fields = resolveClearFields(cfg, target);
  for (const f of fields) clear(f, { backend, stateDir });
  return fields;
}

// ---- resolver ----
function resolveProviderField(cfg, provider, field) {
  const allowed = providerKeyFields(cfg, provider);
  if (!field) return allowed[0];
  if (!allowed.includes(field)) throw new Error(`unknown key field ${field} for ${provider} (expected ${allowed.join("|")})`);
  return field;
}

export function resolveKey(cfg, provider, { field = null, env = process.env, home = homedir(), uid = process.getuid?.(), readCache = readFromCache, opBin = "op", spawn = spawnSync } = {}) {
  const resolvedField = resolveProviderField(cfg, provider, field);
  // Diagnostic: simulate a withheld key (as a cloud environment does) to
  // exercise fallback. Comma-separated provider names.
  if ((env.ORACLE_UNAVAILABLE_PROVIDERS ?? "").split(",").map((s) => s.trim()).includes(provider)) {
    throw new Error(`key for ${provider} marked unavailable by ORACLE_UNAVAILABLE_PROVIDERS`);
  }
  const sa = serviceAccountState(cfg, { env, home, uid, includeToken: true });
  if (sa.configured) {
    if (sa.status !== "ok") throw new Error(sa.reason);
    return { value: readFromOp(cfg, resolvedField, { env, home, uid, serviceAccountToken: sa.token, opBin, spawn }), source: "op-service-account", field: resolvedField };
  }
  if (env.ORACLE_KEYS_FROM_ENV === "1" && env[resolvedField]) return { value: env[resolvedField], source: "env", field: resolvedField };
  const cached = readCache(resolvedField);
  if (cached) return { value: cached, source: cacheBackend(), field: resolvedField };
  if (env.ORACLE_NO_PROMPT === "1") {
    throw new Error(`key for ${provider} is not in the local cache and prompting is disabled; run: oracle keys sync ${provider}`);
  }
  return { value: readFromOp(cfg, resolvedField, { env, home, uid, opBin, spawn }), source: "op", field: resolvedField };
}

// All resolvable keys for a provider, in configured order [keyField, ...backupKeyFields].
// Missing/unconfigured slots are skipped so a provider with only the primary
// configured degrades to single-key behavior without crashing.
export function resolveProviderKeys(cfg, provider, opts = {}) {
  const fields = providerKeyFields(cfg, provider);
  const out = [];
  for (const f of fields) {
    try {
      const r = resolveKey(cfg, provider, { ...opts, field: f });
      if (r?.value) out.push({ field: f, value: r.value, source: r.source });
    } catch {
      // Slot unavailable: unavailable provider, missing cache entry, op failure, etc.
    }
  }
  return out;
}

// Non-throwing single-slot resolver for rotation paths.
export function tryResolveProviderKey(cfg, provider, field, opts = {}) {
  try {
    const r = resolveKey(cfg, provider, { ...opts, field });
    if (!r?.value) return null;
    return { field: r.field ?? field, value: r.value, source: r.source };
  } catch {
    return null;
  }
}

// Resolve the TypeSafe Jev System-1 decision key through the same fixed
// resolver: service-account 0400 token file first (never reading cache
// or ambient env), then ORACLE_KEYS_FROM_ENV=1 override, the api-oracle
// machine-local cache (`TYPESAFE_API_KEY`, synced by `oracle keys sync jev` and
// revoked by `oracle keys clear`), and finally 1Password unless ORACLE_NO_PROMPT=1.
export function resolveJevKey(
  cfg,
  {
    env = process.env,
    home = homedir(),
    uid = process.getuid?.(),
    readCache = readFromCache,
    opBin = "op",
    spawn = spawnSync,
  } = {},
) {
  const unavailable = String(env.ORACLE_UNAVAILABLE_PROVIDERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (env.JEV_DISABLED === "1" || unavailable.includes("jev") || unavailable.includes("*")) {
    throw new Error("key for jev marked unavailable by ORACLE_UNAVAILABLE_PROVIDERS");
  }
  const sa = serviceAccountState(cfg, { env, home, uid, includeToken: true });
  if (sa.configured) {
    if (sa.status !== "ok") throw new Error(sa.reason);
    return { value: readFromOp(cfg, JEV_FIELD, { env, home, uid, serviceAccountToken: sa.token, opBin, spawn }), source: "op-service-account" };
  }
  if (env.ORACLE_KEYS_FROM_ENV === "1") {
    const fromEnv = String(env[JEV_FIELD] ?? env.JEV_API_KEY ?? "").trim();
    if (fromEnv) return { value: fromEnv, source: "env" };
  }
  const cached = readCache(JEV_FIELD);
  if (cached) return { value: cached, source: cacheBackend() };
  if (env.ORACLE_NO_PROMPT === "1") {
    throw new Error("key for jev is not in the local cache and prompting is disabled; run: oracle keys sync jev");
  }
  return { value: readFromOp(cfg, JEV_FIELD, { env, home, uid, opBin, spawn }), source: "op" };
}

// Pull from 1Password into the local cache. One prompt per key, once per
// interactive workstation. Refused on service-account-only hosts where
// keys are never cached. `targets` may be omitted (syncs all provider keys plus
// configured App fields), or list provider names, `"app"`, or explicit extra
// field names.
export function syncKeys(cfg, targets = undefined, { env = process.env, home = homedir(), uid = process.getuid?.(), opBin = "op", spawn = spawnSync, writeCache = writeToCache } = {}) {
  const sa = serviceAccountState(cfg, { env, home, uid });
  if (sa.serviceAccountOnly || sa.configured) {
    throw new Error("oracle keys sync is disabled in service-account mode: keys resolve non-interactively through the 0400 service-account token file and are never cached");
  }
  const extras = extraFields(cfg);
  const out = {};
  const syncField = (outKey, field) => {
    try { out[outKey] = { synced: true, backend: writeCache(field, readFromOp(cfg, field, { env, home, uid, opBin, spawn })) }; }
    catch (e) { out[outKey] = { synced: false, error: e.message.replace(/op:\/\/\S+/g, "<selector>") }; }
  };
  if (targets === undefined) {
    for (const field of extras) syncField(field, field);
    for (const p of Object.keys(FIELDS)) {
      const fields = providerKeyFields(cfg, p);
      syncField(p, fields[0]);
      for (const f of fields.slice(1)) {
        syncField(f, f);
      }
    }
    return out;
  }
  for (const t of targets) {
    if (t === "app") {
      for (const field of extras) syncField(field, field);
    } else if (t === "jev" || t === JEV_FIELD) {
      syncField(t, JEV_FIELD);
    } else if (Object.hasOwn(FIELDS, t)) {
      const fields = providerKeyFields(cfg, t);
      syncField(t, fields[0]);
      for (const f of fields.slice(1)) syncField(f, f);
    } else if (extras.includes(t) || allProviderKeyFields(cfg).includes(t)) {
      syncField(t, t);
    } else {
      out[t] = { synced: false, error: `unknown key target: ${t}` };
    }
  }
  return out;
}

// Resolve a configured field (e.g. the GitHub App id and private key)
// through the same service-account-first, then workstation cache-then-1Password path.
export function resolveField(cfg, field, { env = process.env, home = homedir(), uid = process.getuid?.(), readCache = readFromCache, opBin = "op", spawn = spawnSync } = {}) {
  const sa = serviceAccountState(cfg, { env, home, uid, includeToken: true });
  if (sa.configured) {
    if (sa.status !== "ok") throw new Error(sa.reason);
    return { value: readFromOp(cfg, field, { env, home, uid, serviceAccountToken: sa.token, opBin, spawn }), source: "op-service-account" };
  }
  if (env.ORACLE_KEYS_FROM_ENV === "1" && env[field]) return { value: env[field], source: "env" };
  const cached = readCache(field);
  if (cached) return { value: cached, source: cacheBackend() };
  if (env.ORACLE_NO_PROMPT === "1") throw new Error(`${field} is not in the local cache and prompting is disabled; run: oracle keys sync`);
  return { value: readFromOp(cfg, field, { env, home, uid, opBin, spawn }), source: "op" };
}

// Non-interactive field resolver for unattended background callers (lessons,
// proposals): in service-account mode, bypasses the local cache completely
// and reads strictly through the verified 0400 service-account token file; on
// workstations without a service account, reads the local cache only and never
// prompts desktop `op`.
export function resolveUnattendedField(cfg, field, { env = process.env, home = homedir(), uid = process.getuid?.(), readCache = readFromCache, opBin = "op", spawn = spawnSync } = {}) {
  const sa = serviceAccountState(cfg, { env, home, uid, includeToken: true });
  if (sa.configured) {
    if (sa.status !== "ok") return { value: null, source: null, error: sa.reason };
    try {
      const value = readFromOp(cfg, field, { env, home, uid, serviceAccountToken: sa.token, opBin, spawn });
      return { value, source: "op-service-account", error: null };
    } catch (e) {
      return { value: null, source: null, error: String(e.message).split("\n")[0] };
    }
  }
  if (env.ORACLE_KEYS_FROM_ENV === "1" && env[field]) return { value: env[field], source: "env", error: null };
  const cached = readCache(field);
  if (cached) return { value: cached, source: cacheBackend(), error: null };
  return { value: null, source: null, error: null };
}

export function extraFields(cfg) {
  const c = cfg.comments ?? {};
  return [c.appIdField, c.appPrivateKeyField].filter(Boolean);
}

export function childEnv(field, value, env = process.env) {
  // Explicit allowlist: OP_SERVICE_ACCOUNT_TOKEN and other ambient secrets are
  // never forwarded into provider worker children.
  const out = { PATH: env.PATH, HOME: env.HOME, NODE_NO_WARNINGS: "1" };
  out[field] = value;
  return out;
}

// Shape-only status. `op` is only probed when asked, since desktop `op` may prompt.
export function keyStatus(cfg, { probeOp = false, env = process.env, home = homedir(), uid = process.getuid?.(), readCache = readFromCache, opBin = "op", spawn = spawnSync } = {}) {
  const sa = serviceAccountState(cfg, { env, home, uid, includeToken: probeOp });
  const bypassCache = sa.configured;
  const out = {};
  const statusRow = (field) => {
    const row = {
      field,
      backend: bypassCache ? "never-cached" : cacheBackend(),
      cached: bypassCache ? false : Boolean(readCache(field)),
      serviceAccount: sa.status,
      envPresent: Boolean(env[field]),
    };
    if (probeOp) {
      if (sa.configured && sa.status !== "ok") {
        row.op = false;
      } else {
        const r = spawn(opBin, ["read", "--no-newline", selectorFor(cfg, field)], {
          encoding: "utf8",
          env: opEnv({ env, serviceAccountToken: sa.status === "ok" ? sa.token : null }),
          timeout: 20_000,
        });
        row.op = r.status === 0 && Boolean(r.stdout);
      }
    }
    return row;
  };
  for (const p of Object.keys(FIELDS)) {
    const fields = providerKeyFields(cfg, p);
    out[p] = statusRow(fields[0]);
    for (const f of fields.slice(1)) out[f] = statusRow(f);
  }
  out.jev = statusRow(JEV_FIELD);
  for (const field of extraFields(cfg)) out[field] = statusRow(field);
  return out;
}
