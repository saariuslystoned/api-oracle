// On-demand DeepSec security & cross-file invariant sweep:
//
// - Runs `vercel-labs/deepsec` strictly on machine-local CLI allotments
//   (`--model-auth local --agent claude|codex`; zero Vercel AI Gateway billing
//   and no exported provider API keys).
// - Keeps the multi-repo `.deepsec` config, `INFO.md` threat models, shared
//   custom matchers, exports, and reports strictly under
//   `~/Developer/_machine-runs/oracle-deepsec/` (never inside product repos).
// - Supports incremental `--diff` mode (daily/changed files) and full-repo
//   sweep mode (`--full`, weekly), bounded concurrency, `--max-duration` /
//   `--limit` bounds (failing closed on unenforceable `--max-cost-usd`), and
//   automatic `deepsec revalidate --min-severity MEDIUM --force` + `deepsec report`.
// - Emits structured JSON findings to `state/gardener/deepsec-findings.json`,
//   writes a `$0` Oracle brief, and feeds Flint (`oracle lessons` and
//   `oracle guards` / `state/guards/candidates/`) without duplicating
//   ClawSweeper's exact-head PR review rail.
import { runSyncInProcessGroup } from "../process-group.mjs";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ROOT, STATE_DIR, loadConfig } from "../config.mjs";
import { writeBrief } from "../brief.mjs";
import { acquireLock } from "../fix/auto.mjs";
import { newId } from "../queue.mjs";
import { redactThreadText } from "../threads/redact.mjs";
import {
  DEFAULT_DEEPSEC_IGNORE_GLOBS,
  DEFAULT_DEEPSEC_PRIORITY_PATTERNS,
  checkDeepsecTemplates,
  filterOutGitIgnoredFiles,
  globSafetyError,
  isAgentInstructionPath,
  isInsideNestedGitRepo,
  loadAllRepoMatchers,
  loadRepoMatchers,
  loadRepoScope,
  listFilesInRepo,
  matchesAnyGlob,
  matchesPriorityPattern,
  parseSharedMatchersTs,
  persistedGlobSafetyError,
  preflightRepoMatches,
  priorityRankOf,
  probeGitEligibleFiles,
  renderRepoMatchersTs,
  resolveRepoTemplateDir,
  sortFilesByPriority,
  toDeepsecPriorityPrefixes,
  validateDeclarativeMatcherSpec,
  validateInfoMarkdown,
  validateScopeConfig,
} from "./deepsec-scoping.mjs";

export {
  DEFAULT_DEEPSEC_IGNORE_GLOBS,
  DEFAULT_DEEPSEC_PRIORITY_PATTERNS,
  checkDeepsecTemplates,
  loadAllRepoMatchers,
  loadRepoMatchers,
  loadRepoScope,
  listFilesInRepo,
  matchesAnyGlob,
  matchesPriorityPattern,
  parseSharedMatchersTs,
  persistedGlobSafetyError,
  preflightRepoMatches,
  resolveRepoTemplateDir,
  sortFilesByPriority,
  toDeepsecPriorityPrefixes,
  validateDeclarativeMatcherSpec,
  validateInfoMarkdown,
  validateScopeConfig,
};

// Preserve the pre-retirement state paths and checkpoint semantics. Missing
// files are normal on a fresh install; corrupt files must not be overwritten.
const GARDENER_STATE_DIR = join(STATE_DIR, "gardener");
const CANDIDATES_DIR = join(STATE_DIR, "guards", "candidates");

function utcDateString(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function readJsonOr(file, fallback) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return fallback;
    throw e;
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    const err = new Error(`corrupt JSON state (${file}): ${e?.message ?? e}`, { cause: e });
    err.code = "EBADJSON";
    throw err;
  }
}

function writeJsonAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, file);
}

function resolveReposRoot(cfg, home = homedir()) {
  const configured = cfg?.gardener?.reposRoot;
  if (typeof configured === "string" && configured.trim()) {
    const raw = configured.trim();
    return raw.startsWith("~/") ? join(home, raw.slice(2)) : resolve(raw);
  }
  const siblingRoot = resolve(ROOT, "..", "..");
  if (existsSync(join(siblingRoot, "example-org", "api-oracle"))) return siblingRoot;
  return join(home, "Developer", "repos");
}

export const DEEPSEC_STATE_FILE = join(GARDENER_STATE_DIR, "deepsec-last.json");
export const DEEPSEC_FINDINGS_FILE = join(GARDENER_STATE_DIR, "deepsec-findings.json");
export const DEEPSEC_LOCK_FILE = join(GARDENER_STATE_DIR, "deepsec.lock");

export const DEFAULT_DEEPSEC_REPOS = [
  "example-org/accounts",
  "example-org/books",
  "example-org/bundles",
  "example-org/commerce",
  "example-org/coupons",
  "example-org/courier",
  "example-org/email",
  "example-org/inventory",
  "example-org/payments",
  "example-org/reviews",
  "example-org/ship",
];

export const ALLOWED_AGENTS = new Set(["claude", "codex"]);
export const ALLOWED_MODEL_AUTH = "local";
export const ALLOWED_THINKING_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh"]);
export const SEVERITY_RANK = { CRITICAL: 5, HIGH: 4, HIGH_BUG: 3, MEDIUM: 2, BUG: 1, LOW: 0 };
const REVALIDATE_SEVERITIES = new Set(["CRITICAL", "HIGH", "MEDIUM", "HIGH_BUG", "BUG"]);
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const KNOWN_MANAGED_MATCHERS_SHA256 = new Set([
  // Bundled generated-matchers.ts from PR #50 (origin/main f133ed428d435c789a817c49103ec7b74703b565)
  // so existing PR #50 workspaces auto-upgrade without --sync-matchers unless operator-edited.
  "c667d3a3e5bc9af5f4a0dc9cb9df00bfcc45b4f689592f01ef4051ca6262689c",
]);

const KNOWN_MANAGED_INFO_SHA256 = new Set([
  // Bundled templates/deepsec/info/*/INFO.md from PR #50 (origin/main f133ed428d435c789a817c49103ec7b74703b565)
  // so unchanged stubs in existing PR #50 workspaces auto-upgrade while preserving operator customizations.
  "747fa791ac2202068b1b1a03cfe6938efec0df9c9844785d7fad7a9a5f8a48df",
  "674571c0ba6add6279c35925e205b9ccebdef5143a8f448ccb2eef86db7e3573",
  "47e796bc31f206658768df1e115ada7645dbbd85a8e3c06d0572be3444dd3429",
  "f86385742ebb36cee9bcc7e44d8ab1be2462c7b0459d77916abef07de6975f95",
  "b5db325681d491b71bb0b47c9a3ba9de714f6d1ee20016cd65184e6fadca4a26",
  "b5f1980c0c9d679c8c8b8acd715bd270cf5380309ec8ed1756047427badeee0d",
  "1a2d825b3f71ca4d84800560e3d957a464eba557b8550fe13fc511090a387392",
  "6a03e15f86375ab77d80ae3940a80d51d44989370d8e48be8f6956cfc81de529",
  "e4c7ef8e3c75428573d1e2f0edad0f5fb7ade6334a7452cc79878f5999024e1d",
  "5ea220042f41916e644059aa8624b0befe50cc930e1ca17a63ba1aac4771f8c3",
  "8a832b39d63f6caa2b7aa3deff16ce5acd7ec43caece251f0ad331be128ebb23",
]);

const STRIPPED_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CONFIG_DIR",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AI_GATEWAY_API_KEY",
  "VERCEL_AI_GATEWAY_KEY",
  "VERCEL_OIDC_TOKEN",
  "CODEX_HOME",
  "DOTENV_KEY",
  "OP_SERVICE_ACCOUNT_TOKEN",
  "TYPESAFE_API_KEY",
];

const FORBIDDEN_CLAUDE_SETTINGS_KEYS = [
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "gcpAuthRefresh",
];

const FORBIDDEN_CLAUDE_SETTINGS_ENV_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "AI_GATEWAY_API_KEY",
  "VERCEL_AI_GATEWAY_KEY",
  "VERCEL_OIDC_TOKEN",
]);

const RESOLVED_REVALIDATION_VERDICTS = new Set([
  "fixed",
  "false-positive",
  "accepted-risk",
  "duplicate",
]);

const DEEPSEC_IGNORED_SEGMENTS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "target",
  ".next",
  "coverage",
  ".turbo",
  "__tests__",
  "test",
  "tests",
  "fixtures",
  "testserver",
]);

const FORBIDDEN_WORKSPACE_DOTENV_FILES = [
  ".env",
  ".env.local",
  ".env.vault",
  ".env.development",
  ".env.development.local",
  ".env.production",
  ".env.production.local",
];

export function defaultWorkspaceDir(cfg = {}, env = process.env) {
  const configured = env.ORACLE_DEEPSEC_WORKSPACE || cfg?.deepsec?.workspaceDir;
  if (typeof configured === "string" && configured.trim()) return resolve(configured.trim());
  return join(homedir(), "Developer", "_machine-runs", "oracle-deepsec");
}

function lstatSafe(p) {
  try { return lstatSync(p); } catch { return null; }
}

// Walks up to the nearest existing ancestor, resolves symlinks via realpathSync,
// and re-appends nonexistent trailing segments. Rejects dangling symlinks so a
// nonexistent workspace beneath a symlink can never bypass containment checks.
export function resolveRealPathWithAncestors(targetPath) {
  const abs = resolve(targetPath);
  const tail = [];
  let cur = abs;
  for (;;) {
    const lst = lstatSafe(cur);
    if (lst) {
      if (lst.isSymbolicLink() && !existsSync(cur)) {
        throw new Error(`deepsec path contains a dangling symlink: ${cur}`);
      }
      const realBase = realpathSync(cur);
      return tail.length ? join(realBase, ...tail.reverse()) : realBase;
    }
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.push(basename(cur));
    cur = parent;
  }
}

function isInsideDir(parent, child) {
  const p = resolveRealPathWithAncestors(parent);
  const c = resolveRealPathWithAncestors(child);
  const rel = relative(p, c);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

// Workspace hygiene: .deepsec state, INFO.md, and matchers must NEVER live
// inside a product repo checkout or under the repos root, even when the final
// workspace directory does not exist yet or sits beneath a symlink.
export function assertCleanWorkspaceDir(workspaceDir, { reposRoot = null, targets = [] } = {}) {
  const ws = resolve(workspaceDir);
  const wsStat = lstatSafe(ws);
  if (wsStat?.isSymbolicLink()) {
    throw new Error(`deepsec workspace ${ws} must not be a symlink`);
  }
  const realWs = resolveRealPathWithAncestors(ws);
  if (realWs === dirname(realWs)) {
    throw new Error(`deepsec workspace ${ws} must not be the filesystem root`);
  }
  if (reposRoot && isInsideDir(reposRoot, realWs)) {
    throw new Error(`deepsec workspace ${ws} (resolves to ${realWs}) must not live inside repos root ${reposRoot}; keep it under ~/Developer/_machine-runs/oracle-deepsec/`);
  }
  for (const t of targets) {
    if (t?.repoDir && isInsideDir(t.repoDir, realWs)) {
      throw new Error(`deepsec workspace ${ws} (resolves to ${realWs}) must not live inside product repo ${t.repoDir}`);
    }
  }
  return realWs;
}

// DeepSec unconditionally loads `.env.local` and `.env` (and `.env.vault` via
// DOTENV_KEY) from `cwd` at startup, and its Codex backend prefers API keys
// over subscription auth. Refuse any dotenv file in the workspace (by stat
// only — never reading file contents) so a local-only sweep cannot incur API
// or gateway charges.
export function assertNoWorkspaceDotenv(workspaceDir) {
  const realWs = resolveRealPathWithAncestors(workspaceDir);
  if (!existsSync(realWs)) return realWs;
  const found = [];
  for (const name of FORBIDDEN_WORKSPACE_DOTENV_FILES) {
    if (lstatSafe(join(realWs, name))) found.push(name);
  }
  if (found.length) {
    throw new Error(
      `refusing local-only deepsec sweep: workspace ${realWs} contains dotenv file(s) (${found.join(", ")}); remove them so DeepSec cannot load API or gateway credentials`,
    );
  }
  return realWs;
}

const MANAGED_WORKSPACE_STATE_DIRS = ["data", "exports", "reports"];
const MANAGED_WORKSPACE_FILES = ["deepsec.config.ts", "generated-matchers.ts", "repo-matchers.ts", "repo-matchers.json", "workspace-meta.json", "package.json"];

// DeepSec writes directly to CLI-managed state paths under `data/`, `exports/`,
// and `reports/` (such as `data/<id>/reports/report.json` and `data/<id>/files/`).
// Iteratively validate those subtrees (excluding `node_modules/`) so no symlink
// can redirect CLI writes outside the workspace.
export function assertCleanWorkspaceSubtree(workspaceDir) {
  const realWs = resolveRealPathWithAncestors(workspaceDir);
  if (!existsSync(realWs)) return realWs;
  for (const name of MANAGED_WORKSPACE_FILES) {
    const p = join(realWs, name);
    const lst = lstatSafe(p);
    if (lst?.isSymbolicLink()) {
      throw new Error(`refusing deepsec sweep: managed workspace file ${p} must not be a symlink`);
    }
  }
  const stack = [];
  for (const dirName of MANAGED_WORKSPACE_STATE_DIRS) {
    const root = join(realWs, dirName);
    const lst = lstatSafe(root);
    if (!lst) continue;
    if (lst.isSymbolicLink()) {
      throw new Error(`refusing deepsec sweep: workspace state path ${root} must not be a symlink`);
    }
    if (!lst.isDirectory()) {
      throw new Error(`refusing deepsec sweep: workspace state root ${root} must be a directory`);
    }
    stack.push(root);
  }
  while (stack.length > 0) {
    const cur = stack.pop();
    const resolvedCur = resolveRealPathWithAncestors(cur);
    if (!isInsideDir(realWs, resolvedCur)) {
      throw new Error(`refusing deepsec sweep: workspace state path ${cur} escapes ${realWs}`);
    }
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch (e) {
      throw new Error(`refusing deepsec sweep: cannot inspect workspace state directory ${cur}: ${e.message}`);
    }
    for (const entry of entries) {
      const full = join(cur, entry.name);
      const lst = lstatSafe(full);
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        throw new Error(`refusing deepsec sweep: workspace state path ${full} must not be a symlink`);
      }
      if (lst.isDirectory()) stack.push(full);
    }
  }
  return realWs;
}

export function cleanDeepsecEnv(env = process.env) {
  const out = {
    CI: "1",
    ORACLE_NO_PROMPT: "1",
    GIT_TERMINAL_PROMPT: "0",
    DEEPSEC_MODEL_AUTH: ALLOWED_MODEL_AUTH,
  };
  for (const k of ["PATH", "HOME", "USER", "TMPDIR", "LANG", "TERM", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
    if (env[k]) out[k] = env[k];
  }
  for (const k of STRIPPED_ENV_KEYS) delete out[k];
  for (const k of Object.keys(out)) {
    if (k.startsWith("OP_SESSION_")) delete out[k];
  }
  return out;
}

// DeepSec's Codex backend mirrors `${HOME}/.codex/auth.json` without checking
// whether the cached login came from `codex login --with-api-key` (paid API
// billing) or a ChatGPT subscription. Probe Codex's own file-backed login
// status without ever opening or reading `auth.json` in this process, and fail
// closed unless ChatGPT subscription auth is confirmed.
export function checkLocalCodexSubscriptionAuth({
  workspaceDir = null,
  env = process.env,
  cleanEnv = null,
  spawnFn = runSyncInProcessGroup,
  codexBin = null,
} = {}) {
  const baseEnv = cleanEnv ?? cleanDeepsecEnv(env);
  const home = baseEnv.HOME;
  if (!home) {
    return {
      ok: false,
      mode: "unverified",
      reason: "refusing local-only deepsec codex sweep: HOME is unset so cached Codex subscription login cannot be verified",
    };
  }
  const probeEnv = { ...baseEnv, CODEX_HOME: join(home, ".codex") };
  const candidates = [];
  if (codexBin) {
    candidates.push({ bin: codexBin, prefixArgs: [] });
  } else {
    if (env?.CODEX_BIN) candidates.push({ bin: env.CODEX_BIN, prefixArgs: [] });
    if (workspaceDir) {
      const wsBin = join(workspaceDir, "node_modules", ".bin", "codex");
      if (existsSync(wsBin)) candidates.push({ bin: wsBin, prefixArgs: [] });
      const wsPkgBin = join(workspaceDir, "node_modules", "@openai", "codex", "bin", "codex.js");
      if (existsSync(wsPkgBin)) candidates.push({ bin: process.execPath, prefixArgs: [wsPkgBin] });
    }
    candidates.push({ bin: "codex", prefixArgs: [] });
  }

  let lastUnverified = null;
  for (const c of candidates) {
    const r = spawnFn(
      c.bin,
      [...c.prefixArgs, "-c", 'cli_auth_credentials_store="file"', "login", "status"],
      { env: probeEnv, encoding: "utf8", timeout: 5000 },
    );
    if (r?.error?.code === "ENOENT") {
      lastUnverified = `codex CLI binary not found (${c.bin})`;
      continue;
    }
    const output = `${r?.stdout ?? ""}\n${r?.stderr ?? ""}`.trim();
    if (/\bapi\s*key\b/i.test(output)) {
      return {
        ok: false,
        mode: "api_key",
        reason: "refusing local-only deepsec codex sweep: cached ~/.codex/auth.json uses API-key authentication; run `codex logout && codex login` with a ChatGPT subscription instead",
      };
    }
    if (r?.status === 0 && /\blogged in using chatgpt\b/i.test(output)) {
      return {
        ok: true,
        mode: "chatgpt",
        detail: "Logged in using ChatGPT",
      };
    }
    if (/\bnot logged in\b/i.test(output)) {
      return {
        ok: false,
        mode: "not_logged_in",
        reason: "refusing local-only deepsec codex sweep: ~/.codex/auth.json has no active ChatGPT subscription login (run `codex login`)",
      };
    }
    const rawSummary = output.split(/\r?\n/)[0] || r?.error?.message || `exit ${r?.status ?? "unknown"}`;
    const safeSummary = redactThreadText(rawSummary, { maxChars: 160 });
    return {
      ok: false,
      mode: "unverified",
      reason: `refusing local-only deepsec codex sweep: could not verify ChatGPT subscription auth via \`codex login status\` (${safeSummary})`,
    };
  }
  return {
    ok: false,
    mode: "unverified",
    reason: `refusing local-only deepsec codex sweep: ${lastUnverified ?? "codex CLI unavailable to verify subscription auth"}`,
  };
}

export function assertLocalCodexSubscriptionAuth(opts = {}) {
  const res = checkLocalCodexSubscriptionAuth(opts);
  if (!res.ok) throw new Error(res.reason);
  return res;
}

// Inspect Claude Code settings files for credential or provider overrides
// (checking key presence only — never returning, logging, or copying values).
export function checkClaudeSettingsOverrides({ home = null, workspaceDir = null, repoDirs = [] } = {}) {
  const dirs = [...new Set([home, workspaceDir, ...(repoDirs ?? [])].filter(Boolean).map((d) => resolve(d)))];
  for (const dir of dirs) {
    for (const rel of [join(".claude", "settings.json"), join(".claude", "settings.local.json")]) {
      const file = join(dir, rel);
      const lst = lstatSafe(file);
      if (!lst) continue;
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        return {
          ok: false,
          mode: "settings_override",
          reason: `refusing local-only deepsec claude sweep: unreadable Claude settings file ${file}; cannot verify absence of API-key or cloud-provider overrides`,
        };
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      for (const k of FORBIDDEN_CLAUDE_SETTINGS_KEYS) {
        if (parsed[k] !== undefined && parsed[k] !== null && parsed[k] !== false && parsed[k] !== "") {
          return {
            ok: false,
            mode: "settings_override",
            reason: `refusing local-only deepsec claude sweep: ${file} defines "${k}"; remove credential/provider overrides before running local-only sweeps`,
          };
        }
      }
      if (parsed.env && typeof parsed.env === "object" && !Array.isArray(parsed.env)) {
        for (const k of Object.keys(parsed.env)) {
          if (FORBIDDEN_CLAUDE_SETTINGS_ENV_KEYS.has(k) && parsed.env[k] !== undefined && parsed.env[k] !== null && parsed.env[k] !== "") {
            return {
              ok: false,
              mode: "settings_override",
              reason: `refusing local-only deepsec claude sweep: ${file} sets env.${k}; remove API-key/base-URL/cloud-provider overrides before running local-only sweeps`,
            };
          }
        }
      }
    }
  }
  return { ok: true };
}

// DeepSec's Claude backend delegates authentication to Claude Code using HOME.
// Verify both absence of settings-based credential overrides and active
// first-party claude.ai subscription auth via `claude auth status --json`
// without ever reading credential stores directly.
export function checkLocalClaudeSubscriptionAuth({
  workspaceDir = null,
  repoDirs = [],
  env = process.env,
  cleanEnv = null,
  spawnFn = runSyncInProcessGroup,
  claudeBin = null,
} = {}) {
  const baseEnv = cleanEnv ?? cleanDeepsecEnv(env);
  const home = baseEnv.HOME;
  if (!home) {
    return {
      ok: false,
      mode: "unverified",
      reason: "refusing local-only deepsec claude sweep: HOME is unset so cached Claude subscription login cannot be verified",
    };
  }
  const settingsCheck = checkClaudeSettingsOverrides({ home, workspaceDir, repoDirs });
  if (!settingsCheck.ok) return settingsCheck;

  const candidates = [];
  if (claudeBin) candidates.push(claudeBin);
  else {
    if (env?.CLAUDE_BIN) candidates.push(env.CLAUDE_BIN);
    candidates.push("claude");
  }
  const cwd = workspaceDir && existsSync(workspaceDir) ? workspaceDir : undefined;

  let lastUnverified = null;
  for (const bin of candidates) {
    const r = spawnFn(bin, ["auth", "status", "--json"], {
      ...(cwd ? { cwd } : {}),
      env: baseEnv,
      encoding: "utf8",
      timeout: 5000,
    });
    if (r?.error?.code === "ENOENT") {
      lastUnverified = `claude CLI binary not found (${bin})`;
      continue;
    }
    const rawOut = String(r?.stdout ?? "").trim();
    const rawErr = String(r?.stderr ?? "").trim();
    let parsed = null;
    if (rawOut) {
      try { parsed = JSON.parse(rawOut); } catch { parsed = null; }
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const authMethod = String(parsed.authMethod ?? "").trim().toLowerCase();
      const apiProvider = String(parsed.apiProvider ?? "").trim();
      const apiKeySource = parsed.apiKeySource ? String(parsed.apiKeySource).trim() : "";
      const subscriptionType = typeof parsed.subscriptionType === "string" ? parsed.subscriptionType.trim() : "";

      if (apiKeySource || authMethod === "api_key" || authMethod === "api_key_helper" || authMethod === "console") {
        return {
          ok: false,
          mode: "api_key",
          reason: `refusing local-only deepsec claude sweep: cached Claude auth uses API/Console billing (authMethod=${authMethod || "unknown"}${apiKeySource ? `, apiKeySource=${apiKeySource}` : ""}); run \`claude auth logout && claude auth login\` with a Claude.ai subscription instead`,
        };
      }
      if (authMethod === "third_party" || (apiProvider && apiProvider !== "firstParty")) {
        return {
          ok: false,
          mode: "third_party",
          reason: `refusing local-only deepsec claude sweep: cached Claude auth routes to non-firstParty provider (${apiProvider || authMethod}); disable cloud/third-party billing before running local-only sweeps`,
        };
      }
      if (!parsed.loggedIn || authMethod === "none") {
        return {
          ok: false,
          mode: "not_logged_in",
          reason: "refusing local-only deepsec claude sweep: Claude Code is not logged in (run `claude auth login` with a Claude.ai subscription)",
        };
      }
      if (r?.status === 0 && authMethod === "claude.ai" && apiProvider === "firstParty" && subscriptionType) {
        return {
          ok: true,
          mode: "claude.ai",
          subscriptionType,
          detail: `Logged in via claude.ai (${subscriptionType})`,
        };
      }
      return {
        ok: false,
        mode: "api_key",
        reason: `refusing local-only deepsec claude sweep: Claude auth could not be confirmed as a claude.ai subscription (authMethod=${authMethod || "unknown"}, subscriptionType=${subscriptionType || "none"}); run \`claude auth login\` with a Claude.ai subscription`,
      };
    }
    const rawSummary = (rawErr || rawOut || r?.error?.message || `exit ${r?.status ?? "unknown"}`).split(/\r?\n/)[0];
    const safeSummary = redactThreadText(rawSummary, { maxChars: 160 });
    return {
      ok: false,
      mode: "unverified",
      reason: `refusing local-only deepsec claude sweep: could not verify Claude.ai subscription auth via \`claude auth status --json\` (${safeSummary})`,
    };
  }
  return {
    ok: false,
    mode: "unverified",
    reason: `refusing local-only deepsec claude sweep: ${lastUnverified ?? "claude CLI unavailable to verify subscription auth"}`,
  };
}

export function assertLocalClaudeSubscriptionAuth(opts = {}) {
  const res = checkLocalClaudeSubscriptionAuth(opts);
  if (!res.ok) throw new Error(res.reason);
  return res;
}

export function checkLocalAgentSubscriptionAuth({ agent = "claude", ...opts } = {}) {
  if (agent === "codex") return checkLocalCodexSubscriptionAuth(opts);
  if (agent === "claude") return checkLocalClaudeSubscriptionAuth(opts);
  return { ok: false, mode: "unverified", reason: `unsupported deepsec agent "${agent}"` };
}

export function assertLocalAgentSubscriptionAuth(opts = {}) {
  const res = checkLocalAgentSubscriptionAuth(opts);
  if (!res.ok) throw new Error(res.reason);
  return res;
}

export function parseDurationMs(raw, fallbackMs = 30 * 60_000) {
  if (raw === null || raw === undefined || raw === "") return fallbackMs;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.round(raw * 60_000);
  const s = String(raw).trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(s);
  if (!m) throw new Error(`invalid --max-duration "${raw}"; expected e.g. 30m, 1h, 90s`);
  const val = Number(m[1]);
  const unit = m[2] ?? "m";
  const mult = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "h" ? 3_600_000 : 60_000;
  return Math.max(1000, Math.round(val * mult));
}

export function normalizeTargetRepo(raw, knownRepos = DEFAULT_DEEPSEC_REPOS, defaultOrg = "example-org") {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (REPO_NAME_RE.test(s)) return s;
  const match = knownRepos.find((r) => r.split("/")[1] === s);
  return match ?? `${defaultOrg}/${s}`;
}

function parseStrictPositiveInt(raw) {
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 1 ? raw : Number.NaN;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return Number.NaN;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 1 ? n : Number.NaN;
  }
  return Number.NaN;
}

export function deepsecSettings(cfg = loadConfig(), overrides = {}, now = new Date()) {
  const d = cfg?.deepsec ?? {};
  const modelAuth = overrides.modelAuth ?? ALLOWED_MODEL_AUTH;
  if (modelAuth !== ALLOWED_MODEL_AUTH) {
    throw new Error(`deepsec requires --model-auth local (got "${modelAuth}"); zero gateway or API key billing allowed`);
  }

  const agent = String(overrides.agent ?? d.agent ?? "claude").trim().toLowerCase();
  if (!ALLOWED_AGENTS.has(agent)) {
    throw new Error(`deepsec --agent must be claude or codex (got "${agent}")`);
  }

  const thinkingLevel = String(overrides.thinkingLevel ?? d.thinkingLevel ?? "high").trim().toLowerCase();
  if (!ALLOWED_THINKING_LEVELS.has(thinkingLevel)) {
    throw new Error(`invalid --thinking-level "${thinkingLevel}"`);
  }

  const rawConc = overrides.concurrency ?? d.concurrency ?? 2;
  const parsedConc = parseStrictPositiveInt(rawConc);
  if (!Number.isInteger(parsedConc) || parsedConc < 1) {
    throw new Error(`invalid --concurrency "${rawConc}"; expected a positive integer`);
  }
  const concurrency = Math.min(4, parsedConc);

  const weeklyFullDayUtc = Number.isInteger(d.weeklyFullDayUtc) ? d.weeklyFullDayUtc : 0;
  let mode = overrides.mode ?? null;
  if (!mode) mode = now.getUTCDay() === weeklyFullDayUtc ? "full" : "diff";
  if (mode !== "diff" && mode !== "full") {
    throw new Error(`deepsec --mode must be diff or full (got "${mode}")`);
  }

  const minSeverity = String(overrides.minSeverity ?? d.minSeverity ?? "MEDIUM").trim().toUpperCase();
  if (!REVALIDATE_SEVERITIES.has(minSeverity)) {
    throw new Error(`invalid --min-severity "${minSeverity}"; expected CRITICAL|HIGH|MEDIUM|HIGH_BUG|BUG`);
  }

  const defaultOrg = typeof d.defaultOrg === "string" && d.defaultOrg.trim() ? d.defaultOrg.trim() : "example-org";
  const configuredRepos = Array.isArray(d.repos) && d.repos.length ? d.repos : DEFAULT_DEEPSEC_REPOS;
  const rawRepos = Array.isArray(overrides.repos) && overrides.repos.length ? overrides.repos : configuredRepos;
  const repos = [...new Set(rawRepos.map((r) => normalizeTargetRepo(r, configuredRepos, defaultOrg)).filter(Boolean))];

  const rawLimit = overrides.limit ?? d.limit ?? null;
  let limit = null;
  if (rawLimit !== null && rawLimit !== undefined && rawLimit !== "") {
    const parsedLimit = parseStrictPositiveInt(rawLimit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
      throw new Error(`invalid --limit "${rawLimit}"; expected a positive integer`);
    }
    limit = parsedLimit;
  }

  const rawMaxCost = overrides.maxCostUsd ?? d.maxCostUsd ?? null;
  let maxCostUsd = null;
  if (rawMaxCost !== null && rawMaxCost !== undefined && rawMaxCost !== "") {
    const parsedCost = Number(rawMaxCost);
    if (!Number.isFinite(parsedCost) || parsedCost <= 0) {
      throw new Error(`invalid --max-cost-usd "${rawMaxCost}"; expected a positive number`);
    }
    maxCostUsd = parsedCost;
  }

  const hasOverrideReinvestigate = overrides.reinvestigate !== null && overrides.reinvestigate !== undefined && overrides.reinvestigate !== "";
  const rawReinvestigate = hasOverrideReinvestigate ? overrides.reinvestigate : (d.reinvestigate ?? null);
  const explicitReinvestigateEnabled = hasOverrideReinvestigate && overrides.reinvestigate !== false;
  const anyReinvestigateEnabled = rawReinvestigate !== null && rawReinvestigate !== undefined && rawReinvestigate !== "" && rawReinvestigate !== false;
  const explicitMaxCost = overrides.maxCostUsd !== null && overrides.maxCostUsd !== undefined && overrides.maxCostUsd !== "";

  if (mode === "diff" && explicitReinvestigateEnabled) {
    throw new Error("--reinvestigate is only supported in --full mode (--diff always analyzes changed files directly)");
  }
  if (maxCostUsd !== null && (explicitMaxCost || overrides.enforceExecutionCaps !== false)) {
    throw new Error(
      "--max-cost-usd is not supported by DeepSec 2.3.16 as a total-run cap (`deepsec setup` only bounds processing after unbounded model-backed threat-model/matcher phases, and `deepsec process`/`revalidate` have no cost cap); bound local-CLI sweeps with --limit <files>, --max-duration <dur>, and --concurrency <1..4>",
    );
  }

  let reinvestigateWave = null;
  if (mode === "full") {
    if (anyReinvestigateEnabled) {
      const parsedWave = rawReinvestigate === true
        ? Number(utcDateString(now).replace(/-/g, ""))
        : parseStrictPositiveInt(rawReinvestigate);
      if (!Number.isInteger(parsedWave) || parsedWave < 1) {
        throw new Error(`invalid --reinvestigate "${rawReinvestigate}"; expected a positive integer wave marker`);
      }
      reinvestigateWave = parsedWave;
    } else if (rawReinvestigate !== false) {
      // Recurring weekly full sweeps bump the wave marker (YYYYMMDD) so DeepSec
      // re-investigates previously analyzed files while same-day retries resume cleanly.
      reinvestigateWave = Number(utcDateString(now).replace(/-/g, ""));
    }
  }

  const maxDuration = overrides.maxDuration ?? d.maxDuration ?? "30m";
  const maxDurationMs = parseDurationMs(maxDuration, 30 * 60_000);

  return {
    enabled: false, // Legacy unattended flag; manual runs do not consult it.
    modelAuth: ALLOWED_MODEL_AUTH,
    agent,
    model: overrides.model ?? d.model ?? null,
    thinkingLevel,
    concurrency,
    mode,
    diffRef: String(overrides.diffRef ?? d.diffRef ?? "origin/main").trim() || "origin/main",
    weeklyFullDayUtc,
    minSeverity,
    limit,
    reinvestigateWave,
    maxCostUsd,
    maxDuration: String(maxDuration),
    maxDurationMs,
    revalidate: overrides.revalidate !== false,
    report: overrides.report !== false,
    defaultOrg,
    repos,
    workspaceDir: resolve(overrides.workspaceDir ?? defaultWorkspaceDir(cfg)),
  };
}

export function deepsecProjectId(repo) {
  const [rawOwner = "", rawName = ""] = String(repo ?? "").split("/", 2);
  const owner = rawOwner.trim();
  const name = rawName.trim();
  if (!owner || !name || !REPO_NAME_RE.test(`${owner}/${name}`)) {
    throw new Error(`invalid target repo "${repo}"; expected <owner>/<name>`);
  }
  const canonical = `${owner}--${name}`;
  const needsDisambiguation = owner.includes("--") || name.includes("--") || /^[._-]/.test(canonical) || canonical.length > 64;
  if (!needsDisambiguation) return canonical;
  const hash = createHash("sha256").update(`${owner}/${name}`).digest("hex").slice(0, 8);
  const cleaned = canonical.replace(/^[._-]+/, "").replace(/[^A-Za-z0-9._-]+/g, "-") || "repo";
  const prefix = cleaned.slice(0, 55).replace(/[._-]+$/, "") || "repo";
  return `${prefix}-${hash}`;
}

export function resolveDeepsecTargets({ repos, reposRoot }) {
  const seenIds = new Map();
  return repos.map((repo) => {
    const [owner, name] = repo.split("/", 2);
    const id = deepsecProjectId(repo);
    const prior = seenIds.get(id);
    if (prior && prior !== repo) {
      throw new Error(`deepsec project ID collision ("${id}") between ${prior} and ${repo}`);
    }
    seenIds.set(id, repo);
    const repoDir = join(reposRoot, owner, name);
    const exists = existsSync(repoDir) && existsSync(join(repoDir, ".git"));
    return { repo, owner, name, id, repoDir, exists };
  });
}

export function renderDeepsecConfigTs({ agent = "claude", model = null, thinkingLevel = "high", projects = [], hasMatchers = true, hasRepoMatchers = false } = {}) {
  const defaultAgent = agent === "claude" ? "claude-agent-sdk" : "codex";
  const lines = [`import { defineConfig } from "deepsec/config";`];
  if (hasMatchers) lines.push(`import { generatedMatchersPlugin } from "./generated-matchers.js";`);
  if (hasRepoMatchers) lines.push(`import { repoMatchersPlugin } from "./repo-matchers.js";`);
  lines.push(``);
  lines.push(`export default defineConfig({`);
  lines.push(`  defaultThinkingLevel: ${JSON.stringify(thinkingLevel)}, // <deepsec:default-thinking-level>`);
  if (model) lines.push(`  defaultModel: ${JSON.stringify(model)}, // <deepsec:default-model>`);
  lines.push(`  defaultAgent: ${JSON.stringify(defaultAgent)}, // <deepsec:default-agent>`);
  lines.push(`  ai: {"mode":"local","provider":"local"}, // <deepsec:model-route>`);
  lines.push(`  projects: [`);
  for (const p of projects) {
    const prioritySuffix = Array.isArray(p.priorityPaths) && p.priorityPaths.length
      ? `, priorityPaths: ${JSON.stringify(p.priorityPaths)}`
      : "";
    lines.push(`    { id: ${JSON.stringify(p.id)}, root: ${JSON.stringify(p.repoDir)}${prioritySuffix} },`);
  }
  lines.push(`    // <deepsec:projects-insert-above>`);
  lines.push(`  ],`);
  const plugins = [
    ...(hasMatchers ? ["generatedMatchersPlugin"] : []),
    ...(hasRepoMatchers ? ["repoMatchersPlugin"] : []),
  ];
  if (plugins.length > 0) lines.push(`  plugins: [${plugins.join(", ")}],`);
  lines.push(`});`);
  return lines.join("\n") + "\n";
}

function assertWorkspaceWriteTarget(realWs, targetFile) {
  const lst = lstatSafe(targetFile);
  if (lst?.isSymbolicLink()) {
    throw new Error(`deepsec refuses to write through symlink inside workspace: ${targetFile}`);
  }
  const resolved = resolveRealPathWithAncestors(targetFile);
  if (!isInsideDir(realWs, resolved)) {
    throw new Error(`deepsec write target ${targetFile} escapes workspace ${realWs}`);
  }
}

function existingWorkspaceProjects(realWs) {
  const dataDir = join(realWs, "data");
  if (!existsSync(dataDir)) return [];
  const projects = [];
  let entries = [];
  try { entries = readdirSync(dataDir, { withFileTypes: true }); } catch { return []; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pj = join(dataDir, entry.name, "project.json");
    if (!existsSync(pj)) continue;
    try {
      const parsed = JSON.parse(readFileSync(pj, "utf8"));
      if (typeof parsed?.projectId === "string" && typeof parsed?.rootPath === "string" && parsed.projectId && parsed.rootPath) {
        let priorityPaths = null;
        const cfgPath = join(dataDir, entry.name, "config.json");
        if (existsSync(cfgPath)) {
          try {
            const cfgDoc = JSON.parse(readFileSync(cfgPath, "utf8"));
            if (Array.isArray(cfgDoc?.priorityPaths) && cfgDoc.priorityPaths.length > 0) {
              priorityPaths = cfgDoc.priorityPaths;
            }
          } catch { /* ignore unreadable legacy config.json */ }
        }
        projects.push({ id: parsed.projectId, repoDir: parsed.rootPath, ...(priorityPaths ? { priorityPaths } : {}) });
      }
    } catch { /* ignore unreadable legacy project.json */ }
  }
  return projects;
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function readPersistedProjectConfig(workspaceDir, projectId) {
  const cfgPath = join(workspaceDir, "data", projectId, "config.json");
  const lst = lstatSafe(cfgPath);
  if (!lst) return {};
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`refusing non-regular deepsec project config at ${cfgPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
  } catch (err) {
    throw new Error(
      `invalid persisted deepsec project config at ${cfgPath}: ${err.message} (repair or remove it before running workspace sync)`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `invalid persisted deepsec project config at ${cfgPath}: expected a JSON object (repair or remove it before running workspace sync)`,
    );
  }
  return parsed;
}

function mergeOperatorScope(scope, prevCfg) {
  const prevManagedPriority = new Set(Array.isArray(prevCfg?._oracleManaged?.priorityPaths) ? prevCfg._oracleManaged.priorityPaths : []);
  const prevManagedIgnore = new Set(Array.isArray(prevCfg?._oracleManaged?.ignorePaths) ? prevCfg._oracleManaged.ignorePaths : []);
  const hasPrevManaged = Boolean(prevCfg?._oracleManaged && typeof prevCfg._oracleManaged === "object");
  const prevPriority = Array.isArray(prevCfg?.priorityPaths) ? prevCfg.priorityPaths.filter((p) => typeof p === "string" && p.trim()) : [];
  const prevIgnore = Array.isArray(prevCfg?.ignorePaths) ? prevCfg.ignorePaths.filter((p) => typeof p === "string" && p.trim()) : [];
  const preservedPriority = hasPrevManaged ? prevPriority.filter((p) => !prevManagedPriority.has(p)) : prevPriority;
  const preservedIgnore = hasPrevManaged ? prevIgnore.filter((p) => !prevManagedIgnore.has(p)) : prevIgnore;
  for (const g of [...preservedPriority, ...preservedIgnore]) {
    const err = persistedGlobSafetyError(g);
    if (err) {
      throw new Error(`unsafe persisted deepsec glob "${g}": ${err}`);
    }
  }
  return {
    deepsecPriorityPaths: [...new Set([...scope.deepsecPriorityPaths, ...preservedPriority])],
    ignorePaths: [...new Set([...scope.ignore, ...preservedIgnore])],
    priorityPatterns: [...new Set([...scope.priority, ...preservedPriority])],
    operatorPriorityPrefixes: [...new Set(preservedPriority)],
  };
}

function loadEffectiveRepoScope(target, workspaceDir, { templatesDir, cfgScopes, defaultOrg = "example-org" } = {}) {
  const base = loadRepoScope(target, { templatesDir, cfgScopes, defaultOrg });
  if (!workspaceDir || !existsSync(workspaceDir)) return { ...base, operatorPriorityPrefixes: [] };
  const prevCfg = readPersistedProjectConfig(workspaceDir, target.id);
  const merged = mergeOperatorScope(base, prevCfg);
  return {
    ...base,
    priority: merged.priorityPatterns,
    ignore: merged.ignorePaths,
    deepsecPriorityPaths: merged.deepsecPriorityPaths,
    operatorPriorityPrefixes: merged.operatorPriorityPrefixes,
  };
}

export function ensureDeepsecWorkspace({
  workspaceDir,
  reposRoot = null,
  targets = [],
  agent = "claude",
  model = null,
  thinkingLevel = "high",
  templatesDir = join(ROOT, "templates", "deepsec"),
  cfgScopes = null,
  defaultOrg = "example-org",
  syncMatchers = false,
  dryRun = false,
} = {}) {
  const realWs = assertCleanWorkspaceDir(workspaceDir, { reposRoot, targets });
  assertNoWorkspaceDotenv(realWs);
  assertCleanWorkspaceSubtree(realWs);
  const available = targets.filter((t) => t.exists);
  const existingProjects = existingWorkspaceProjects(realWs);
  const mergedProjectsMap = new Map(existingProjects.map((p) => [p.id, p]));
  const scopesByTargetId = new Map();
  for (const t of available) {
    const existing = mergedProjectsMap.get(t.id);
    if (existing && resolveRealPathWithAncestors(existing.repoDir) !== resolveRealPathWithAncestors(t.repoDir)) {
      throw new Error(
        `deepsec project ID "${t.id}" is already registered to ${existing.repoDir}; refusing to bind ${t.repo} (${t.repoDir}) to the same project state`,
      );
    }
    const scope = loadRepoScope(t, { templatesDir, cfgScopes, defaultOrg });
    const prevCfg = readPersistedProjectConfig(realWs, t.id);
    const mergedScope = mergeOperatorScope(scope, prevCfg);
    scopesByTargetId.set(t.id, { scope, prevCfg, mergedScope });
    mergedProjectsMap.set(t.id, {
      id: t.id,
      repoDir: t.repoDir,
      ...(mergedScope.deepsecPriorityPaths.length ? { priorityPaths: mergedScope.deepsecPriorityPaths } : {}),
    });
  }
  const mergedProjects = [...mergedProjectsMap.values()].sort((a, b) => a.id.localeCompare(b.id));

  const matchersSrc = join(templatesDir, "generated-matchers.ts");
  const matchersDst = join(realWs, "generated-matchers.ts");
  const wsMetaPath = join(realWs, "workspace-meta.json");
  const wsMeta = existsSync(wsMetaPath) ? readJsonOr(wsMetaPath, {}) : {};
  const hasMatchersSource = existsSync(matchersSrc);
  const hasMatchers = existsSync(matchersDst) || hasMatchersSource;

  const srcMatchersSha = hasMatchersSource ? sha256File(matchersSrc) : null;
  const dstMatchersSha = existsSync(matchersDst) ? sha256File(matchersDst) : null;
  const isKnownManagedMatchers = Boolean(
    dstMatchersSha &&
    ((wsMeta?.managedMatchersSha256 && dstMatchersSha === wsMeta.managedMatchersSha256) ||
      KNOWN_MANAGED_MATCHERS_SHA256.has(dstMatchersSha)),
  );
  const managedMatchersUpgrade = Boolean(
    hasMatchersSource &&
    dstMatchersSha &&
    isKnownManagedMatchers &&
    dstMatchersSha !== srcMatchersSha,
  );
  const shouldCopyMatchers = Boolean(
    hasMatchersSource &&
    (!existsSync(matchersDst) || syncMatchers || managedMatchersUpgrade),
  );

  const sharedSlugs = new Set();
  const effectiveSharedMatchersPath = shouldCopyMatchers
    ? matchersSrc
    : (existsSync(matchersDst) ? matchersDst : (hasMatchersSource ? matchersSrc : null));
  if (effectiveSharedMatchersPath && existsSync(effectiveSharedMatchersPath)) {
    try {
      for (const s of parseSharedMatchersTs(effectiveSharedMatchersPath)) {
        if (typeof s?.slug === "string" && s.slug.trim()) sharedSlugs.add(s.slug.trim());
      }
    } catch {
      // Custom operator-edited generated-matchers.ts may define matchers outside `const specs = [...]`.
      const rawShared = readFileSync(effectiveSharedMatchersPath, "utf8");
      for (const m of rawShared.matchAll(/(?:^|[\s,{])["']?slug["']?\s*:\s*["']([^"'\n]+)["']/g)) {
        if (m[1]?.trim()) sharedSlugs.add(m[1].trim());
      }
    }
  }
  const repoMatchersJsonDst = join(realWs, "repo-matchers.json");
  const repoMatchersTsDst = join(realWs, "repo-matchers.ts");
  const availableById = new Map(available.map((t) => [t.id, t]));
  const rawPrevEntries = existsSync(repoMatchersJsonDst) ? readJsonOr(repoMatchersJsonDst, []) : [];
  const prevEntries = Array.isArray(rawPrevEntries) ? rawPrevEntries : [];
  const seenMatcherSlugs = new Set(sharedSlugs);
  const preservedRepoEntries = [];
  for (const entry of prevEntries) {
    if (!entry || typeof entry !== "object") continue;
    const pid = typeof entry.projectId === "string" ? entry.projectId : "";
    if (!pid || availableById.has(pid) || !mergedProjectsMap.has(pid)) continue;
    if (!entry.spec || typeof entry.spec !== "object") continue;
    const errs = validateDeclarativeMatcherSpec(entry.spec, {
      existingSlugs: seenMatcherSlugs,
      sourceLabel: `${repoMatchersJsonDst}(${pid})`,
    });
    if (errs.length) throw new Error(errs.join("; "));
    seenMatcherSlugs.add(entry.spec.slug.trim());
    preservedRepoEntries.push({ projectId: pid, repo: entry.repo ?? pid, spec: entry.spec });
  }
  const freshRepoEntries = loadAllRepoMatchers(available, { templatesDir, existingSlugs: seenMatcherSlugs, defaultOrg });
  const repoMatcherEntries = [...preservedRepoEntries, ...freshRepoEntries].sort(
    (a, b) => String(a.projectId).localeCompare(String(b.projectId)) || String(a.spec?.slug ?? "").localeCompare(String(b.spec?.slug ?? "")),
  );
  const hasRepoMatchers = repoMatcherEntries.length > 0;

  const seededInfo = [];
  const nextManagedInfoHashes = wsMeta?.managedInfoSha256 && typeof wsMeta.managedInfoSha256 === "object"
    ? { ...wsMeta.managedInfoSha256 }
    : {};
  let infoMetaUpdated = false;
  for (const t of available) {
    const dstInfo = join(realWs, "data", t.id, "INFO.md");
    const tpl = resolveRepoTemplateDir(t, templatesDir, { defaultOrg });
    const srcInfo = tpl.infoPath && existsSync(tpl.infoPath) ? tpl.infoPath : null;
    if (!srcInfo) continue;
    const srcInfoSha = sha256File(srcInfo);
    if (!existsSync(dstInfo)) {
      seededInfo.push({ id: t.id, src: srcInfo, dst: dstInfo, sha: srcInfoSha });
      nextManagedInfoHashes[t.id] = srcInfoSha;
      infoMetaUpdated = true;
      continue;
    }
    const dstInfoSha = sha256File(dstInfo);
    const managedSha = nextManagedInfoHashes[t.id];
    const isUntouchedManagedInfo = Boolean(
      (managedSha && dstInfoSha === managedSha) ||
      KNOWN_MANAGED_INFO_SHA256.has(dstInfoSha),
    );
    if (isUntouchedManagedInfo && dstInfoSha !== srcInfoSha) {
      seededInfo.push({ id: t.id, src: srcInfo, dst: dstInfo, sha: srcInfoSha });
      nextManagedInfoHashes[t.id] = srcInfoSha;
      infoMetaUpdated = true;
    } else if (dstInfoSha === srcInfoSha && nextManagedInfoHashes[t.id] !== srcInfoSha) {
      nextManagedInfoHashes[t.id] = srcInfoSha;
      infoMetaUpdated = true;
    }
  }

  if (dryRun) {
    return {
      workspaceDir: realWs,
      configFile: join(realWs, "deepsec.config.ts"),
      matchersFile: matchersDst,
      repoMatchersFile: repoMatcherEntries.length > 0 ? repoMatchersTsDst : null,
      repoMatchersCount: repoMatcherEntries.length,
      wouldCopyMatchers: shouldCopyMatchers,
      wouldWriteRepoMatchers: repoMatcherEntries.length > 0,
      wouldSeedInfo: seededInfo.map((x) => x.id),
      projectCount: mergedProjects.length,
    };
  }

  mkdirSync(realWs, { recursive: true });
  // Re-verify containment, absence of dotenv files, and clean state subtrees on the materialized directory before writing any file.
  assertCleanWorkspaceDir(realWs, { reposRoot, targets });
  assertNoWorkspaceDotenv(realWs);
  assertCleanWorkspaceSubtree(realWs);
  mkdirSync(join(realWs, "exports"), { recursive: true });
  mkdirSync(join(realWs, "reports"), { recursive: true });

  const pkgPath = join(realWs, "package.json");
  if (!existsSync(pkgPath)) {
    assertWorkspaceWriteTarget(realWs, pkgPath);
    writeFileSync(
      pkgPath,
      JSON.stringify({ name: "oracle-deepsec-workspace", version: "0.1.0", private: true, type: "module", dependencies: { deepsec: "^2.3.16" } }, null, 2) + "\n",
    );
  }

  if (shouldCopyMatchers) {
    assertWorkspaceWriteTarget(realWs, matchersDst);
    copyFileSync(matchersSrc, matchersDst);
  }
  const matchersMetaUpdated = Boolean(
    srcMatchersSha && (shouldCopyMatchers || (dstMatchersSha === srcMatchersSha && wsMeta?.managedMatchersSha256 !== srcMatchersSha)),
  );
  if (matchersMetaUpdated || infoMetaUpdated) {
    assertWorkspaceWriteTarget(realWs, wsMetaPath);
    const updatedWsMeta = {
      ...wsMeta,
      ...(matchersMetaUpdated ? { managedMatchersSha256: srcMatchersSha } : {}),
      ...(infoMetaUpdated ? { managedInfoSha256: nextManagedInfoHashes } : {}),
    };
    writeJsonAtomic(wsMetaPath, updatedWsMeta);
  }

  if (repoMatcherEntries.length > 0) {
    assertWorkspaceWriteTarget(realWs, repoMatchersJsonDst);
    writeFileSync(repoMatchersJsonDst, JSON.stringify(repoMatcherEntries, null, 2) + "\n");
    assertWorkspaceWriteTarget(realWs, repoMatchersTsDst);
    writeFileSync(repoMatchersTsDst, renderRepoMatchersTs(repoMatcherEntries));
  } else {
    if (existsSync(repoMatchersTsDst) || lstatSafe(repoMatchersTsDst)?.isSymbolicLink()) {
      assertWorkspaceWriteTarget(realWs, repoMatchersTsDst);
      unlinkSync(repoMatchersTsDst);
    }
    if (existsSync(repoMatchersJsonDst) || lstatSafe(repoMatchersJsonDst)?.isSymbolicLink()) {
      assertWorkspaceWriteTarget(realWs, repoMatchersJsonDst);
      unlinkSync(repoMatchersJsonDst);
    }
  }

  for (const item of seededInfo) {
    assertWorkspaceWriteTarget(realWs, item.dst);
    mkdirSync(dirname(item.dst), { recursive: true });
    copyFileSync(item.src, item.dst);
  }

  for (const t of available) {
    const projectJson = join(realWs, "data", t.id, "project.json");
    if (!existsSync(projectJson)) {
      assertWorkspaceWriteTarget(realWs, projectJson);
      mkdirSync(dirname(projectJson), { recursive: true });
      writeFileSync(
        projectJson,
        JSON.stringify({ projectId: t.id, rootPath: t.repoDir, createdAt: new Date().toISOString() }, null, 2) + "\n",
      );
    }
    const entry = scopesByTargetId.get(t.id);
    if (entry) {
      const { scope, prevCfg, mergedScope } = entry;
      const projectConfigJson = join(realWs, "data", t.id, "config.json");
      assertWorkspaceWriteTarget(realWs, projectConfigJson);
      mkdirSync(dirname(projectConfigJson), { recursive: true });
      const nextCfg = {
        ...prevCfg,
        priorityPaths: mergedScope.deepsecPriorityPaths,
        ignorePaths: mergedScope.ignorePaths,
        _oracleManaged: {
          priorityPaths: scope.deepsecPriorityPaths,
          ignorePaths: scope.ignore,
        },
      };
      writeJsonAtomic(projectConfigJson, nextCfg);
    }
  }

  const configFile = join(realWs, "deepsec.config.ts");
  assertWorkspaceWriteTarget(realWs, configFile);
  const configText = renderDeepsecConfigTs({ agent, model, thinkingLevel, projects: mergedProjects, hasMatchers, hasRepoMatchers });
  writeFileSync(configFile, configText);

  return {
    workspaceDir: realWs,
    configFile,
    matchersFile: matchersDst,
    repoMatchersFile: repoMatcherEntries.length > 0 ? repoMatchersTsDst : null,
    repoMatchersCount: repoMatcherEntries.length,
    copiedMatchers: shouldCopyMatchers,
    seededInfo: seededInfo.map((x) => x.id),
    projectCount: mergedProjects.length,
  };
}

export function resolveDeepsecBin({ workspaceDir, env = process.env, spawnFn = runSyncInProcessGroup } = {}) {
  const candidates = [
    env.DEEPSEC_BIN,
    join(workspaceDir, "node_modules", ".bin", "deepsec"),
  ].filter(Boolean);

  for (const c of candidates) {
    if (existsSync(c)) return { ok: true, bin: c, via: "path" };
  }

  const whichRes = spawnFn("which", ["deepsec"], { encoding: "utf8", env: cleanDeepsecEnv(env), timeout: 3000 });
  const found = String(whichRes.stdout ?? "").trim().split("\n")[0];
  if (whichRes.status === 0 && found && existsSync(found)) {
    return { ok: true, bin: found, via: "PATH" };
  }

  return {
    ok: false,
    bin: null,
    reason: `deepsec CLI binary not found (expected in ${join(workspaceDir, "node_modules", ".bin", "deepsec")} or PATH; install with: pnpm --dir ${workspaceDir} add deepsec)`,
  };
}

// `deepsec.config.ts` and `generated-matchers.ts` import from `"deepsec/config"`
// (an ESM `"import"`-only subpath export in DeepSec 2.3.16). DeepSec's config
// loader silently falls back without custom matchers when that bare import fails,
// so verify `"deepsec/config"` is resolvable from the workspace's ancestor
// `node_modules` chain before spawning even an external PATH or `DEEPSEC_BIN` binary.
export function checkDeepsecWorkspacePackage(workspaceDir) {
  const realWs = resolveRealPathWithAncestors(workspaceDir);
  const missingReason = `deepsec workspace ${realWs} cannot resolve "deepsec/config" (required for deepsec.config.ts and generated-matchers.ts); install with: pnpm --dir ${realWs} add deepsec`;
  if (!existsSync(realWs)) {
    return { ok: false, resolved: null, reason: missingReason };
  }
  let cur = realWs;
  for (;;) {
    const pkgDir = join(cur, "node_modules", "deepsec");
    const pkgJsonPath = join(pkgDir, "package.json");
    if (existsSync(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
        const exp = pkg?.exports?.["./config"];
        const target = typeof exp === "string"
          ? exp
          : (typeof exp?.import === "string" ? exp.import : (typeof exp?.default === "string" ? exp.default : null));
        if (target) {
          const resolved = resolve(pkgDir, target);
          if (isInsideDir(pkgDir, resolved) && existsSync(resolved)) return { ok: true, resolved };
        }
      } catch { /* fall through to fail closed */ }
      return { ok: false, resolved: null, reason: missingReason };
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { ok: false, resolved: null, reason: missingReason };
}

const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
]);

// Mirrors DeepSec's `IGNORE_DIRS` rules while preserving `AGENTS.md` / `CLAUDE.md`
// agent-instruction security surfaces and dropping lockfiles so `--diff --limit`
// bounds only security-relevant files.
export function isDeepsecEligiblePath(rawPath) {
  let rel = String(rawPath ?? "").trim();
  if (!rel || /[\r\n\0\\]/.test(rel)) return false;
  if (rel.startsWith("./")) rel = rel.slice(2);
  if (!rel || rel.startsWith("/") || rel.startsWith("../") || rel === "..") return false;
  const segments = rel.split("/").filter(Boolean);
  if (!segments.length) return false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === "..") return false;
    if (DEEPSEC_IGNORED_SEGMENTS.has(seg)) return false;
    if (seg === ".deepsec" && segments[i + 1] === "data") return false;
    if (seg === "content" && (segments[i + 1] === "docs" || segments[i + 1] === "docs-wip")) return false;
  }
  const base = segments[segments.length - 1];
  if (LOCKFILE_NAMES.has(base)) return false;
  if (/\.(?:mdx|md)$/i.test(base) && !isAgentInstructionPath(base)) return false;
  if (/\.d\.ts$/i.test(base)) return false;
  if (/\.(?:test|spec)\.(?:ts|tsx|js|jsx)$/i.test(base)) return false;
  if (/^jest-setup\./i.test(base)) return false;
  return true;
}

export function filterDeepsecEligiblePaths(files, { ignoreGlobs = [] } = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of files ?? []) {
    let rel = String(raw ?? "").trim().replaceAll("\\", "/");
    if (rel.startsWith("./")) rel = rel.slice(2);
    if (!isDeepsecEligiblePath(rel)) continue;
    if (ignoreGlobs.length > 0 && matchesAnyGlob(rel, ignoreGlobs)) continue;
    if (seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out;
}

function isExactCheckoutRelPath(raw) {
  if (typeof raw !== "string" || !raw) return false;
  if (raw !== raw.trim()) return false;
  if (raw.startsWith("./") || raw.includes("\\") || /[\r\n\0]/.test(raw)) return false;
  if (isAbsolute(raw)) return false;
  return !raw.split("/").some((s) => !s || s === "." || s === "..");
}

// Inspects working-tree diff (`git diff --name-status --diff-filter=AMRCT <ref>`),
// falling back from `origin/main` -> `main` -> `HEAD~1`, while separating unavailable
// git refs/errors (`available: false`) from clean zero-diff repos (`available: true`).
export function changedFilesForDiff({ repoDir, diffRef = "origin/main", spawnFn = runSyncInProcessGroup, env = cleanDeepsecEnv() } = {}) {
  const candidates = [...new Set([diffRef, "origin/main", "main", "HEAD~1"])];
  let refUsed = null;
  for (const ref of candidates) {
    const probe = spawnFn("git", ["-C", repoDir, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf8", env, timeout: 5000 });
    if (probe.status === 0) {
      refUsed = ref;
      break;
    }
  }
  if (!refUsed) {
    return { available: false, hasChanges: false, files: [], refUsed: null, reason: "no_base_ref" };
  }
  const diff = spawnFn("git", ["-C", repoDir, "diff", "--name-status", "-z", "--diff-filter=AMRCT", refUsed], { encoding: "utf8", env, timeout: 10_000 });
  if (diff.status !== 0) {
    return { available: false, hasChanges: false, files: [], refUsed, reason: "git_diff_failed" };
  }
  const tokens = String(diff.stdout ?? "").split("\0");
  const rawSet = new Set();
  const typeChangedSet = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const st = tokens[i];
    if (!st) continue;
    if (st.startsWith("R") || st.startsWith("C")) {
      i++;
      const newPath = tokens[++i];
      if (newPath) rawSet.add(newPath);
    } else {
      const p = tokens[++i];
      if (!p) continue;
      rawSet.add(p);
      if (st.startsWith("T")) typeChangedSet.add(p);
    }
  }
  const rawFiles = [...rawSet];
  const exactRawFiles = rawFiles.filter(isExactCheckoutRelPath);
  const typeChangedFiles = exactRawFiles.filter((f) => typeChangedSet.has(f));
  const files = filterDeepsecEligiblePaths(exactRawFiles);
  const reason = files.length ? "changed_files" : (rawFiles.length ? "no_eligible_diff" : "no_diff");
  return { available: true, hasChanges: files.length > 0, files, rawFiles, rawChangedCount: rawFiles.length, typeChangedFiles, refUsed, reason };
}

export function buildDeepsecCommands({
  mode = "diff",
  projectId,
  repoDir,
  agent = "claude",
  model = null,
  thinkingLevel = "high",
  concurrency = 2,
  limit = null,
  reinvestigateWave = null,
  maxCostUsd = null,
  diffRef = "origin/main",
  filesFrom = null,
  noIgnore = false,
  revalidateManifest = null,
  minSeverity = "MEDIUM",
  revalidate = true,
  report = true,
  exportFile,
} = {}) {
  if (!ALLOWED_AGENTS.has(agent)) throw new Error(`disallowed deepsec agent "${agent}"`);
  if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error(`invalid --limit "${limit}"; expected a positive integer`);
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`invalid --concurrency "${concurrency}"; expected a positive integer`);
  }
  if (maxCostUsd !== null) {
    throw new Error(
      "--max-cost-usd is not supported by DeepSec 2.3.16 as a total-run cap; bound local-CLI sweeps with --limit <files>, --max-duration <dur>, and --concurrency <1..4>",
    );
  }

  const baseAgentFlags = [
    "--project-id", projectId,
    "--root", repoDir,
    "--agent", agent,
    "--concurrency", String(concurrency),
    "--thinking-level", thinkingLevel,
    ...(model ? ["--model", model] : []),
  ];
  const boundedAgentFlags = [
    ...baseAgentFlags,
    ...(limit ? ["--limit", String(limit)] : []),
  ];

  const commands = [];
  if (mode === "full") {
    commands.push({ step: "scan", args: ["scan", "--project-id", projectId, "--root", repoDir] });
    commands.push({
      step: "process",
      usesModel: true,
      args: [
        "process",
        ...boundedAgentFlags,
        ...(reinvestigateWave ? ["--reinvestigate", String(reinvestigateWave)] : []),
      ],
    });
  } else if (filesFrom) {
    // Direct mode does not forward `--limit` in DeepSec 2.3.16; `--files-from`
    // enforces the priority-ordered, scope-filtered file list directly.
    commands.push({
      step: "process",
      usesModel: true,
      args: ["process", ...baseAgentFlags, "--files-from", filesFrom, ...(noIgnore ? ["--no-ignore"] : [])],
      allowDirectFindingsExitOne: true,
    });
  } else {
    commands.push({
      step: "process",
      usesModel: true,
      args: ["process", ...baseAgentFlags, "--diff", diffRef],
      allowDirectFindingsExitOne: true,
    });
  }
  if (revalidate) {
    // Force revalidation when uncapped (`--full` without `--limit`) or scoped
    // to an explicit `--manifest` (such as `--diff` or files processed in this
    // capped full pass). Unscoped `--full --limit N` omits `--force` so
    // DeepSec's severity-sorted revalidation queue drains unvalidated findings
    // instead of repeatedly re-checking the same highest-severity file.
    const forceRevalidate = Boolean(revalidateManifest) || !(mode === "full" && limit !== null);
    commands.push({
      step: "revalidate",
      usesModel: true,
      args: [
        "revalidate",
        ...boundedAgentFlags,
        "--min-severity", minSeverity,
        ...(forceRevalidate ? ["--force"] : []),
        ...(revalidateManifest ? ["--manifest", revalidateManifest] : []),
      ],
    });
  }
  if (report) {
    commands.push({ step: "report", args: ["report", "--project-id", projectId] });
  }
  commands.push({
    step: "export",
    args: ["export", "--project-id", projectId, "--format", "json", "--include-resolved", "--out", exportFile],
  });
  return commands;
}

function buildAgentInstructionsProcessCmd({
  projectId,
  repoDir,
  settings,
  agentInstructionFiles,
  agentFilesManifest,
  conditional = false,
  conditionalReason = null,
}) {
  return {
    step: "process",
    isAgentInstructionsPass: true,
    agentInstructionFiles,
    ...(conditional ? { conditional: true, ...(conditionalReason ? { conditionalReason } : {}) } : {}),
    usesModel: true,
    allowDirectFindingsExitOne: true,
    args: [
      "process",
      "--project-id", projectId,
      "--root", repoDir,
      "--agent", settings.agent,
      "--concurrency", String(settings.concurrency),
      "--thinking-level", settings.thinkingLevel,
      ...(settings.model ? ["--model", settings.model] : []),
      ...(settings.mode === "full" && settings.reinvestigateWave ? ["--reinvestigate", String(settings.reinvestigateWave)] : []),
      "--files-from", agentFilesManifest,
      "--no-ignore",
    ],
  };
}

function stripAnsi(text) {
  return String(text ?? "").replace(/\x1b\[[0-9;]*m/g, "");
}

const DIRECT_FINDINGS_EXIT_LINE_RE = /^[1-9]\d*\s+(?:new\s+)?finding\(s\)\s*(?:(?:—|--|-)\s*exiting\s+1|produced)$/i;
const DIRECT_SUMMARY_FAILURE_RE = /^(?:\d+\s+batch\(es\)\s+errored\b|Errored batches:\s*[1-9]\d*$|(?:✘\s*)?Stopped:.*\bexhausted\b|.*\bquota\s*exhausted\b)/i;
const CLI_FAILURE_LINE_RE = /^(?:error:|TypeError:|SyntaxError:|ReferenceError:|RangeError:|ENOENT\b|unknown option\b|\d+\s+batch\(es\)\s+errored\b|Errored batches:\s*[1-9]\d*$|(?:✘\s*)?Stopped:.*\bexhausted\b)/i;

// `deepsec process --diff` / `--files-from` exits 1 both when new findings are
// produced AND when batches error or quota is exhausted. Only inspect the
// trailing CLI summary block (after `Processing complete.`) so agent tool
// progress logs searching for `Error:` or `ENOENT` never cause a false failure.
export function isDirectFindingsExit(r) {
  if (r?.error) return false;
  const stdoutLines = stripAnsi(r?.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (stdoutLines.length === 0) return false;

  const summaryStart = stdoutLines.findLastIndex((line) => /^Processing complete\./i.test(line));
  if (summaryStart >= 0) {
    const summaryLines = stdoutLines.slice(summaryStart);
    if (summaryLines.some((line) => DIRECT_SUMMARY_FAILURE_RE.test(line))) return false;
    const findingsLine = summaryLines.find((line) => /^Findings:\s*[1-9]\d*$/i.test(line));
    const hasAnalysesLine = summaryLines.some((line) => /^Analyses:\s*\d+$/i.test(line));
    const lastLine = summaryLines[summaryLines.length - 1];
    return Boolean(findingsLine && hasAnalysesLine && DIRECT_FINDINGS_EXIT_LINE_RE.test(lastLine));
  }

  // Fallback for compact test/CLI output without a full `Processing complete.` banner:
  // require the final stdout line to be the findings-exit line and reject any CLI error line.
  const stderrLines = stripAnsi(r?.stderr)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (stdoutLines.some((line) => CLI_FAILURE_LINE_RE.test(line) || DIRECT_SUMMARY_FAILURE_RE.test(line))) {
    return false;
  }
  if (stderrLines.some((line) => CLI_FAILURE_LINE_RE.test(line) || DIRECT_SUMMARY_FAILURE_RE.test(line))) {
    return false;
  }
  return DIRECT_FINDINGS_EXIT_LINE_RE.test(stdoutLines[stdoutLines.length - 1]);
}

export function normalizeSeverity(raw) {
  const upper = String(raw ?? "MEDIUM").trim().toUpperCase();
  if (upper === "CRITICAL" || upper === "HIGH" || upper === "HIGH_BUG") return "high";
  if (upper === "MEDIUM" || upper === "BUG") return "medium";
  return "low";
}

function splitDescription(desc) {
  const text = String(desc ?? "");
  const findingMatch = text.match(/##\s*Finding\s*\n+([\s\S]*?)(?=\n##\s*Recommendation|\n*$)/i);
  const recMatch = text.match(/##\s*Recommendation\s*\n+([\s\S]*)$/i);
  return {
    summary: (findingMatch?.[1] ?? text).trim(),
    recommendation: (recMatch?.[1] ?? "").trim(),
  };
}

export function isResolvedDeepsecItem(item) {
  const directVerdict = String(
    item?.metadata?.revalidation?.verdict ??
      item?.revalidation?.verdict ??
      item?.metadata?.revalidationVerdict ??
      "",
  ).trim().toLowerCase();
  if (RESOLVED_REVALIDATION_VERDICTS.has(directVerdict)) return true;
  if (Array.isArray(item?.labels)) {
    for (const label of item.labels) {
      const m = /^revalidation:(.+)$/i.exec(String(label ?? "").trim());
      if (m && RESOLVED_REVALIDATION_VERDICTS.has(m[1].trim().toLowerCase())) return true;
    }
  }
  return false;
}

function stripSeverityPrefix(title) {
  return String(title ?? "").trim().replace(/^\[(?:CRITICAL|HIGH|HIGH_BUG|MEDIUM|BUG|LOW)\]\s*/i, "").trim();
}

function findingIdentityKey({ repo, filePath, vulnSlug, lineNumbers = [], title = "" }) {
  const cleanTitle = stripSeverityPrefix(title);
  const lines = Array.isArray(lineNumbers) ? lineNumbers.filter((n) => Number.isInteger(n) && n > 0).join(",") : "";
  return `${repo}|${filePath}|${vulnSlug}|${lines}|${cleanTitle}`;
}

export function partitionDeepsecFindings(rawItems, { repo, projectId, mode = "diff", agent = "claude", now = new Date() } = {}) {
  const list = Array.isArray(rawItems) ? rawItems : (Array.isArray(rawItems?.findings) ? rawItems.findings : []);
  const active = [];
  const resolved = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const meta = item.metadata ?? {};
    const filePath = String(meta.filePath ?? item.filePath ?? "").trim() || "unknown";
    const rawLines = Array.isArray(meta.lineNumbers) ? meta.lineNumbers : item.lineNumbers;
    const lineNumbers = Array.isArray(rawLines) ? rawLines.filter((n) => Number.isInteger(n) && n > 0) : [];
    const vulnSlug = String(meta.vulnSlug ?? item.vulnSlug ?? "invariant-violation").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    const severity = String(item.severity ?? meta.severity ?? "MEDIUM").trim().toUpperCase();
    const confidence = String(meta.confidence ?? item.confidence ?? "medium").trim().toLowerCase();
    const { summary, recommendation } = splitDescription(item.description);
    const title = redactThreadText(String(item.title ?? `${vulnSlug} in ${filePath}`), { maxChars: 240 });
    const cleanSummary = redactThreadText(summary || title, { maxChars: 1600 });
    const cleanRec = redactThreadText(recommendation, { maxChars: 1000 });
    const identityKey = findingIdentityKey({ repo, filePath, vulnSlug, lineNumbers, title });
    const digest = createHash("sha256")
      .update(identityKey)
      .digest("hex")
      .slice(0, 12);
    const id = `deepsec:${projectId}:${vulnSlug}:${digest}`;
    const location = lineNumbers.length ? `${filePath}:${lineNumbers[0]}` : filePath;
    const record = {
      id,
      source: "deepsec",
      modelAuth: ALLOWED_MODEL_AUTH,
      agent,
      mode,
      repo,
      projectId,
      severity,
      normalizedSeverity: normalizeSeverity(severity),
      confidence,
      vulnSlug,
      title,
      filePath,
      lineNumbers,
      location,
      summary: cleanSummary,
      recommendation: cleanRec,
      discoveredAt: String(meta.discoveredAt ?? now.toISOString()),
      runId: meta.runId ?? null,
    };
    if (isResolvedDeepsecItem(item)) resolved.push(record);
    else active.push(record);
  }
  const byRank = (a, b) => (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0) || a.id.localeCompare(b.id);
  return { active: active.sort(byRank), resolved: resolved.sort(byRank) };
}

export function normalizeDeepsecFindings(rawItems, opts = {}) {
  return partitionDeepsecFindings(rawItems, opts).active;
}

export function buildDeepsecGuardCandidates(findings, { date, maxCandidates = 10, minSeverity = "MEDIUM" } = {}) {
  const minRank = SEVERITY_RANK[String(minSeverity ?? "MEDIUM").toUpperCase()] ?? 2;
  const eligible = (findings ?? []).filter((f) => (SEVERITY_RANK[f.severity] ?? 0) >= minRank && f.filePath && f.filePath !== "unknown");
  const groups = new Map();
  for (const f of eligible) {
    const key = `${f.repo}|${f.vulnSlug}`;
    let g = groups.get(key);
    if (!g) {
      g = { repo: f.repo, projectId: f.projectId, vulnSlug: f.vulnSlug, findings: [] };
      groups.set(key, g);
    }
    g.findings.push(f);
  }

  const ordered = [...groups.values()].sort((a, b) => {
    const maxA = Math.max(...a.findings.map((x) => SEVERITY_RANK[x.severity] ?? 0));
    const maxB = Math.max(...b.findings.map((x) => SEVERITY_RANK[x.severity] ?? 0));
    return maxB - maxA || b.findings.length - a.findings.length || a.repo.localeCompare(b.repo) || a.vulnSlug.localeCompare(b.vulnSlug);
  });

  const candidates = [];
  for (const g of ordered.slice(0, maxCandidates)) {
    const topSeverity = g.findings.reduce((best, f) => ((SEVERITY_RANK[f.severity] ?? 0) > (SEVERITY_RANK[best] ?? 0) ? f.severity : best), "MEDIUM");
    const priority = topSeverity === "CRITICAL" || topSeverity === "HIGH" || topSeverity === "HIGH_BUG" ? "P1" : "P2";
    const whereFiles = [...new Set(g.findings.map((f) => f.filePath))].slice(0, 6);
    const idHash = createHash("sha256").update(`${g.repo}|${g.vulnSlug}`).digest("hex").slice(0, 6);
    const id = `deepsec-${g.projectId}-${g.vulnSlug.slice(0, 28)}-${idHash}`.replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
    const lead = g.findings[0];
    const guardText = lead.recommendation
      ? `${lead.title}: ${lead.recommendation}`
      : `Harden ${g.vulnSlug} across ${whereFiles.join(", ")} and add a regression test covering the invariant (${lead.title}).`;
    candidates.push({
      id,
      category: `deepsec-${g.vulnSlug}`,
      priority,
      recurrence: g.findings.length,
      repos: [g.repo],
      layer: "2-ci",
      guard_type: "test",
      guard: redactThreadText(guardText, { maxChars: 600 }),
      where: whereFiles.join("; "),
      rationale: redactThreadText(`DeepSec (${g.findings.length} finding(s), top ${topSeverity}): ${g.findings.slice(0, 3).map((f) => `${f.location} — ${f.title}`).join(" | ")}`, { maxChars: 900 }),
      evidence: g.findings.slice(0, 5).map((f) => `${f.id} (${f.location})`),
      confidence: lead.confidence === "high" ? "high" : "medium",
      source: `gardener-deepsec:${date}`,
      proposedAt: date,
    });
  }
  return candidates;
}

function walkDeepsecFileRecords(workspaceDir, projectId) {
  const filesRoot = join(workspaceDir, "data", projectId, "files");
  if (!existsSync(filesRoot)) return [];
  let rootStat;
  try {
    rootStat = lstatSync(filesRoot);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return [];
  const records = [];
  const stack = [filesRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        stack.push(full);
      } else if (st.isFile() && entry.endsWith(".json")) {
        try {
          const doc = JSON.parse(readFileSync(full, "utf8"));
          if (doc && typeof doc === "object" && typeof doc.filePath === "string" && doc.filePath.trim()) {
            records.push(doc);
          }
        } catch {
          // Ignore malformed/partial file records.
        }
      }
    }
  }
  return records;
}

export function snapshotDeepsecProcessedFiles(workspaceDir, projectId) {
  const snapshot = new Map();
  for (const doc of walkDeepsecFileRecords(workspaceDir, projectId)) {
    const history = Array.isArray(doc.analysisHistory) ? doc.analysisHistory : [];
    const processCount = history.filter((h) => h && h.phase !== "revalidate").length;
    snapshot.set(doc.filePath.trim(), processCount);
  }
  return snapshot;
}

export function detectProcessedFilesForRun(workspaceDir, projectId, beforeSnapshot = new Map(), processStdout = "") {
  const cleanOut = stripAnsi(processStdout);
  const runMatch = /^Processing complete\.\s+Run:\s+(\S+)/im.exec(cleanOut);
  const runId = runMatch?.[1]?.trim() ?? null;
  const processed = new Set();
  for (const doc of walkDeepsecFileRecords(workspaceDir, projectId)) {
    const filePath = doc.filePath.trim();
    const history = Array.isArray(doc.analysisHistory) ? doc.analysisHistory : [];
    const processEntries = history.filter((h) => h && h.phase !== "revalidate");
    const matchedRunId = Boolean(runId && processEntries.some((h) => String(h.runId ?? "") === runId));
    const grew = processEntries.length > (beforeSnapshot?.get(filePath) ?? 0);
    if (matchedRunId || grew) processed.add(filePath);
  }
  return [...processed].sort((a, b) => a.localeCompare(b));
}

function snapshotDeepsecFileRecordFindings(workspaceDir, projectId, { repo } = {}) {
  const out = new Map();
  for (const doc of walkDeepsecFileRecords(workspaceDir, projectId)) {
    const filePath = typeof doc?.filePath === "string" ? doc.filePath.trim() : "";
    const fileHash = typeof doc?.fileHash === "string" && doc.fileHash.trim() ? doc.fileHash.trim().toLowerCase() : null;
    const findings = Array.isArray(doc?.findings) ? doc.findings : [];
    for (const rawFinding of findings) {
      if (!rawFinding || typeof rawFinding !== "object") continue;
      const enriched = rawFinding.filePath || rawFinding?.metadata?.filePath
        ? rawFinding
        : { ...rawFinding, filePath };
      const { active, resolved } = partitionDeepsecFindings([enriched], { repo, projectId });
      const normItem = active[0] ?? resolved[0];
      if (!normItem) continue;
      const revalVerdict = String(
        rawFinding?.revalidation?.verdict ?? rawFinding?.validation?.verdict ?? "",
      ).trim().toLowerCase();
      const revalDigest = JSON.stringify(
        rawFinding.revalidation ?? rawFinding.validation ?? rawFinding.validations ?? null,
      );
      const entry = {
        filePath: normItem.filePath || filePath || "",
        fileHash,
        isActive: active.length > 0,
        isConfirmedVerdict: revalVerdict === "true-positive",
        revalDigest,
        producedByRunId: typeof rawFinding.producedByRunId === "string" && rawFinding.producedByRunId.trim()
          ? rawFinding.producedByRunId.trim()
          : null,
      };
      out.set(normItem.id, entry);
      out.set(findingIdentityKey(normItem), entry);
    }
  }
  return out;
}

export function reconcileDeepsecCandidates({
  candidatesDir,
  examinedRepos,
  mergedFindings,
  date,
  minSeverity = "BUG",
} = {}) {
  const removed = [];
  const updated = [];
  if (!candidatesDir || !existsSync(candidatesDir) || !examinedRepos || examinedRepos.size === 0) {
    return { removed, updated };
  }
  const activeForExamined = buildDeepsecGuardCandidates(
    (mergedFindings ?? []).filter((f) => examinedRepos.has(f.repo)),
    { date, maxCandidates: Number.MAX_SAFE_INTEGER, minSeverity },
  );
  const activeById = new Map(activeForExamined.map((c) => [c.id, c]));

  let entries;
  try {
    entries = readdirSync(candidatesDir);
  } catch {
    return { removed, updated };
  }
  for (const entry of entries) {
    if (!entry.startsWith("deepsec-") || !entry.endsWith(".json")) continue;
    const file = join(candidatesDir, entry);
    let st;
    try {
      st = lstatSync(file);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    let doc;
    try {
      doc = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (
      !doc ||
      typeof doc.id !== "string" ||
      !String(doc.source ?? "").startsWith("gardener-deepsec:") ||
      !Array.isArray(doc.repos) ||
      doc.repos.length === 0
    ) {
      continue;
    }
    if (!doc.repos.every((repo) => examinedRepos.has(repo))) continue;
    const active = activeById.get(doc.id);
    if (!active) {
      unlinkSync(file);
      removed.push({ id: doc.id, file, repo: doc.repos[0] });
    } else if (
      JSON.stringify(doc.evidence ?? []) !== JSON.stringify(active.evidence ?? []) ||
      doc.recurrence !== active.recurrence ||
      doc.where !== active.where ||
      doc.priority !== active.priority
    ) {
      writeFileSync(file, JSON.stringify(active, null, 2) + "\n");
      updated.push(doc.id);
    }
  }
  return { removed, updated };
}

function defaultRunner(bin, args, { cwd, env, timeoutMs }) {
  return runSyncInProcessGroup(bin, args, {
    cwd,
    env,
    timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
}

export function renderDeepsecBriefMarkdown({ settings, repoResults, findings, candidates, skippedRepos }) {
  const okRepos = repoResults.filter((r) => r.status === "ok" || r.status === "clean_no_diff");
  const incompleteInstrRepos = repoResults.filter((r) => r.status === "incomplete" || (r.incompleteAgentFiles?.length ?? 0) > 0);
  const sweptRepos = repoResults.filter((r) => r.status === "ok" || r.status === "clean_no_diff" || r.status === "incomplete");
  const failedRepos = repoResults.filter((r) => r.status === "failed");
  const unavailableRepos = repoResults.filter((r) => r.status === "diff_unavailable");
  const durationSkipped = (skippedRepos ?? []).filter((s) => s.reason === "max_duration_reached");
  const deferredRepos = repoResults.filter((r) => (r.excludedByLimitCount ?? 0) > 0);
  const deferredFilesTotal = deferredRepos.reduce((sum, r) => sum + (r.excludedByLimitCount ?? 0), 0);

  let verdict;
  if (failedRepos.length > 0) {
    verdict = `deepsec (${settings.mode}, ${settings.agent}/local) failed on ${failedRepos.length}/${repoResults.length} repo(s) (${okRepos.length} ok, ${findings.length} finding(s))`;
  } else if (sweptRepos.length === 0) {
    verdict = `deepsec (${settings.mode}, ${settings.agent}/local) incomplete — 0 repo(s) swept (${skippedRepos.length} skipped)`;
  } else if (unavailableRepos.length > 0 || durationSkipped.length > 0 || incompleteInstrRepos.length > 0) {
    const incompleteParts = [];
    if (unavailableRepos.length > 0) incompleteParts.push(`${unavailableRepos.length} diff-unavailable`);
    if (durationSkipped.length > 0) incompleteParts.push(`${durationSkipped.length} duration-skipped`);
    if (incompleteInstrRepos.length > 0) incompleteParts.push(`${incompleteInstrRepos.length} instruction-incomplete`);
    verdict = `deepsec (${settings.mode}, ${settings.agent}/local) incomplete — ${findings.length} finding(s) across ${sweptRepos.length} repo(s) (${incompleteParts.join(", ")})`;
  } else if (deferredFilesTotal > 0) {
    verdict = `deepsec (${settings.mode}, ${settings.agent}/local) partial — ${findings.length} finding(s) across ${okRepos.length} repo(s) (${deferredFilesTotal} changed file(s) deferred by --limit ${settings.limit})`;
  } else if (findings.length > 0) {
    verdict = `deepsec (${settings.mode}, ${settings.agent}/local) surfaced ${findings.length} finding(s) across ${okRepos.length} repo(s)`;
  } else {
    verdict = `deepsec (${settings.mode}, ${settings.agent}/local) clean across ${okRepos.length} repo(s)`;
  }

  const findingLines = [];
  for (const f of findings.slice(0, 12)) {
    findingLines.push(`- [${f.normalizedSeverity}] ${f.repo}:${f.location} — ${f.title}`);
  }
  for (const r of failedRepos) {
    findingLines.push(`- [high] ${r.repo} — sweep failed: ${r.error}. Next: rerun \`oracle deepsec --repo ${r.repo} --mode ${settings.mode}\``);
  }
  if (!findingLines.length) findingLines.push("- none");

  const candidateLines = candidates.length
    ? candidates.map((c) => `- ${c.id} (${c.priority}, ${c.repos[0]}): ${c.where}`)
    : ["- none"];

  const skippedDetails = [
    ...skippedRepos.map((s) => `${s.repo} (${s.reason})`),
    ...incompleteInstrRepos.map((r) => `${r.repo} (omitted/refused instructions: ${(r.incompleteAgentFiles ?? []).join(", ")})`),
    ...deferredRepos.map((d) => `${d.repo} (${d.excludedByLimitCount} changed file(s) deferred by --limit ${settings.limit})`),
  ];
  const skippedText = skippedDetails.length ? skippedDetails.join(", ") : "nothing";

  const lines = [
    `VERDICT: ${verdict}`,
    "",
    "FINDINGS:",
    ...findingLines,
    "",
    `CANDIDATES (${candidates.length}):`,
    ...candidateLines,
  ];
  if (failedRepos.length > 0) {
    lines.push("", `FAILED (${failedRepos.length}):`);
    for (const r of failedRepos) {
      lines.push(`- ${r.repo}: ${r.error} (next: oracle deepsec --repo ${r.repo} --mode ${settings.mode})`);
    }
  }
  lines.push("", `SKIPPED: ${skippedText}`, "");
  return lines.join("\n");
}

export function deepsecStatus({
  cfg = loadConfig(),
  stateFile = DEEPSEC_STATE_FILE,
  findingsFile = DEEPSEC_FINDINGS_FILE,
  env = process.env,
} = {}) {
  const settings = deepsecSettings(cfg, { enforceExecutionCaps: false }, new Date());
  const last = readJsonOr(stateFile, null);
  const store = readJsonOr(findingsFile, null);
  const reposRoot = resolveReposRoot(cfg);
  const targets = resolveDeepsecTargets({ repos: settings.repos, reposRoot });
  const binCheck = resolveDeepsecBin({ workspaceDir: settings.workspaceDir, env });
  const pkgCheck = checkDeepsecWorkspacePackage(settings.workspaceDir);
  return {
    enabled: settings.enabled,
    modelAuth: settings.modelAuth,
    agent: settings.agent,
    thinkingLevel: settings.thinkingLevel,
    concurrency: settings.concurrency,
    minSeverity: settings.minSeverity,
    diffRef: settings.diffRef,
    weeklyFullDayUtc: settings.weeklyFullDayUtc,
    workspaceDir: settings.workspaceDir,
    binaryAvailable: binCheck.ok,
    binaryPath: binCheck.bin,
    workspacePackageAvailable: pkgCheck.ok,
    targetsCount: targets.length,
    availableTargetsCount: targets.filter((t) => t.exists).length,
    missingTargets: targets.filter((t) => !t.exists).map((t) => t.repo),
    storedFindingsCount: Array.isArray(store?.findings) ? store.findings.length : 0,
    latest: last
      ? {
          at: last.at,
          date: last.date,
          mode: last.mode,
          agent: last.agent,
          ok: last.ok,
          status: last.status,
          reposSwept: last.reposSwept ?? 0,
          findingsCount: last.findingsCount ?? 0,
          candidatesCount: last.candidatesCount ?? 0,
          briefDir: last.briefDir ?? null,
        }
      : null,
  };
}

function isExistingRegularCheckoutFile(repoDir, rawRelPath) {
  if (!repoDir || !existsSync(repoDir)) return false;
  if (!isSafeCheckoutFilePath(repoDir, rawRelPath)) return false;
  const rel = String(rawRelPath ?? "").trim().replace(/^\.\//, "");
  const lst = lstatSafe(join(repoDir, rel));
  return Boolean(lst && !lst.isSymbolicLink() && lst.isFile());
}

function isSafeCheckoutFilePath(repoDir, rawRelPath) {
  if (!rawRelPath || /[\r\n\0\\]/.test(String(rawRelPath))) return false;
  if (!repoDir || !existsSync(repoDir)) return true;
  const rel = String(rawRelPath ?? "").trim().replace(/^\.\//, "");
  if (!rel || isAbsolute(rel)) return false;
  const realRepoRoot = resolveRealPathWithAncestors(repoDir);
  const parts = rel.split("/").filter(Boolean);
  let cur = repoDir;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    const lst = lstatSafe(cur);
    if (!lst) return true;
    if (lst.isSymbolicLink()) return false;
    if (i < parts.length - 1) {
      if (!lst.isDirectory()) return false;
    } else {
      if (!lst.isFile()) return false;
    }
  }
  try {
    return isInsideDir(realRepoRoot, realpathSync(cur));
  } catch {
    return false;
  }
}

function planDiffSelection(target, diffCheck, { settings, scope, cleanWorkspaceDir, date, spawnFn = runSyncInProcessGroup, env = cleanDeepsecEnv() }) {
  const safeDiffFiles = Array.isArray(diffCheck?.files)
    ? diffCheck.files.filter((f) => isExactCheckoutRelPath(f) && isExistingRegularCheckoutFile(target.repoDir, f) && !isInsideNestedGitRepo(target.repoDir, f))
    : [];
  const baseEligible = filterDeepsecEligiblePaths(safeDiffFiles);
  const scopedRaw = filterDeepsecEligiblePaths(safeDiffFiles, { ignoreGlobs: scope.ignore });
  const ignoredByScopeCount = Math.max(0, baseEligible.length - scopedRaw.length);
  const instrCandidates = scopedRaw.filter(isAgentInstructionPath);
  const instrProbe = probeGitEligibleFiles(target.repoDir, instrCandidates, { spawnFn, env });
  const allowedAgentSet = new Set(instrProbe.files);
  const incompleteAgentFiles = [...instrProbe.failedFiles];
  const scopedEligible = scopedRaw.filter((f) => !isAgentInstructionPath(f) || allowedAgentSet.has(f));
  const literalPrefixes = Array.isArray(scope.operatorPriorityPrefixes) ? scope.operatorPriorityPrefixes : [];
  const literalPrefixSet = new Set(literalPrefixes);
  const sortedDiffFiles = sortFilesByPriority(scopedEligible, scope.priority, { literalPrefixes });
  const effectiveHasChanges = Boolean(diffCheck?.hasChanges && sortedDiffFiles.length > 0);
  const effectiveReason = diffCheck?.hasChanges && sortedDiffFiles.length === 0
    ? (incompleteAgentFiles.length > 0 ? "agent_instructions_incomplete" : "no_eligible_diff")
    : diffCheck?.reason;
  const selectedDiffFiles = settings.limit !== null
    ? sortedDiffFiles.slice(0, settings.limit)
    : sortedDiffFiles;
  const excludedByLimitCount = Math.max(0, sortedDiffFiles.length - selectedDiffFiles.length);
  const priorityMatchedCount = selectedDiffFiles.filter((f) =>
    scope.priority.some((p) => matchesPriorityPattern(f, p, { literalPrefix: literalPrefixSet.has(p) })),
  ).length;
  const rawCount = Array.isArray(diffCheck?.rawFiles)
    ? diffCheck.rawFiles.length
    : (typeof diffCheck?.rawChangedCount === "number" ? diffCheck.rawChangedCount : baseEligible.length);
  const excludedFromRaw = rawCount > selectedDiffFiles.length;
  const diffMainFiles = selectedDiffFiles.filter((f) => !isAgentInstructionPath(f));
  const diffAgentFiles = selectedDiffFiles.filter(isAgentInstructionPath);
  const onlyAgentInstructions = diffMainFiles.length === 0 && diffAgentFiles.length > 0;
  const manifestFiles = diffMainFiles.length > 0 ? diffMainFiles : selectedDiffFiles;
  const hasQuotableDiffPath = selectedDiffFiles.some((f) => /[^\x20-\x7e]|["\\]/.test(f));
  const hasTypeChangedDiff = Array.isArray(diffCheck?.typeChangedFiles)
    ? diffCheck.typeChangedFiles.some((f) => selectedDiffFiles.includes(f))
    : Boolean(diffCheck?.hasTypeChanges);
  const priorityReorderedDiff = priorityMatchedCount > 0 && sortedDiffFiles.some((f, idx) => f !== scopedEligible[idx]);
  const useFilesFrom = effectiveHasChanges && (
    settings.limit !== null ||
    excludedFromRaw ||
    ignoredByScopeCount > 0 ||
    diffAgentFiles.length > 0 ||
    hasQuotableDiffPath ||
    hasTypeChangedDiff ||
    priorityReorderedDiff
  );
  const filesFrom = useFilesFrom
    ? join(cleanWorkspaceDir, "exports", `${target.id}-${date}-diff-files.txt`)
    : null;
  const revalidateManifest = effectiveHasChanges && settings.revalidate
    ? join(cleanWorkspaceDir, "exports", `${target.id}-${date}-revalidate-files.json`)
    : null;
  return {
    sortedDiffFiles,
    selectedDiffFiles,
    diffMainFiles,
    diffAgentFiles,
    incompleteAgentFiles,
    manifestFiles,
    excludedByLimitCount,
    ignoredByScopeCount,
    priorityMatchedCount,
    effectiveHasChanges,
    effectiveReason,
    filesFrom,
    noIgnore: onlyAgentInstructions,
    revalidateManifest,
  };
}

export function checkDeepsecSetup({
  cfg = loadConfig(),
  repos = null,
  bundled = false,
  templatesDir = join(ROOT, "templates", "deepsec"),
} = {}) {
  const settings = deepsecSettings(cfg, { repos, enforceExecutionCaps: false }, new Date());
  const checkRepos = Array.isArray(repos) && repos.length > 0
    ? repos
    : (bundled ? [...DEFAULT_DEEPSEC_REPOS] : settings.repos);
  return checkDeepsecTemplates({
    repos: checkRepos,
    templatesDir,
    cfgScopes: bundled ? null : (cfg?.deepsec?.scopes ?? null),
    defaultOrg: bundled ? "example-org" : settings.defaultOrg,
    includeSharedMatchers: true,
  });
}

function readRepoGitHeadSha(repoDir, { spawnFn = runSyncInProcessGroup, env = cleanDeepsecEnv() } = {}) {
  const dotGit = join(repoDir, ".git");
  const dotGitLst = lstatSafe(dotGit);
  const isRealGitCheckout = Boolean(
    dotGitLst && (dotGitLst.isFile() || (dotGitLst.isDirectory() && existsSync(join(dotGit, "HEAD")))),
  );
  if (!isRealGitCheckout) return null;
  try {
    const headRes = spawnFn("git", ["-C", repoDir, "rev-parse", "--verify", "HEAD"], {
      encoding: "utf8",
      env,
      timeout: 5000,
    });
    const sha = String(headRes?.stdout ?? "").trim();
    return headRes?.status === 0 && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function writeWorkspaceMetaSection(workspaceDir, updateFn) {
  const wsMetaPath = join(workspaceDir, "workspace-meta.json");
  assertWorkspaceWriteTarget(workspaceDir, wsMetaPath);
  const wsMeta = existsSync(wsMetaPath) ? readJsonOr(wsMetaPath, {}) : {};
  const next = updateFn(wsMeta);
  if (next === undefined) return;
  writeJsonAtomic(wsMetaPath, next);
}

function readAuditedGitRevisions(workspaceDir, projectId) {
  const wsMeta = readJsonOr(join(workspaceDir, "workspace-meta.json"), {});
  const arr = wsMeta?.auditedRevisions?.[projectId];
  return Array.isArray(arr) ? arr.filter((x) => typeof x === "string" && /^[0-9a-f]{7,64}$/i.test(x)) : [];
}

function recordAuditedGitRevision(workspaceDir, projectId, headSha) {
  if (!workspaceDir || !projectId || !headSha || !/^[0-9a-f]{7,64}$/i.test(headSha)) return;
  writeWorkspaceMetaSection(workspaceDir, (wsMeta) => {
    const map = wsMeta?.auditedRevisions && typeof wsMeta.auditedRevisions === "object"
      ? { ...wsMeta.auditedRevisions }
      : {};
    const prior = Array.isArray(map[projectId]) ? map[projectId].filter((x) => typeof x === "string" && x !== headSha) : [];
    map[projectId] = [...prior, headSha].slice(-16);
    return { ...wsMeta, auditedRevisions: map };
  });
}

function readFindingRevisions(workspaceDir, projectId) {
  const wsMeta = readJsonOr(join(workspaceDir, "workspace-meta.json"), {});
  const map = wsMeta?.findingRevisions?.[projectId];
  const out = new Map();
  if (!map || typeof map !== "object" || Array.isArray(map)) return out;
  for (const [k, v] of Object.entries(map)) {
    if (!k) continue;
    const revs = Array.isArray(v)
      ? v.filter((sha) => typeof sha === "string" && /^[0-9a-f]{7,64}$/i.test(sha))
      : [];
    if (revs.length > 0) out.set(k, revs);
  }
  return out;
}

function recordFindingRevisions(workspaceDir, projectId, keys, headSha) {
  if (!workspaceDir || !projectId || !headSha || !/^[0-9a-f]{7,64}$/i.test(headSha)) return;
  const uniqueKeys = [...new Set((Array.isArray(keys) ? keys : []).filter((k) => typeof k === "string" && k.length > 0))];
  if (uniqueKeys.length === 0) return;
  writeWorkspaceMetaSection(workspaceDir, (wsMeta) => {
    const all = wsMeta?.findingRevisions && typeof wsMeta.findingRevisions === "object"
      ? { ...wsMeta.findingRevisions }
      : {};
    const projMap = all[projectId] && typeof all[projectId] === "object" && !Array.isArray(all[projectId])
      ? { ...all[projectId] }
      : {};
    let changed = false;
    for (const key of uniqueKeys) {
      const prior = Array.isArray(projMap[key])
        ? projMap[key].filter((x) => typeof x === "string" && /^[0-9a-f]{7,64}$/i.test(x))
        : [];
      if (prior[prior.length - 1] === headSha) continue;
      projMap[key] = [...prior.filter((x) => x !== headSha), headSha].slice(-8);
      changed = true;
    }
    if (!changed) return undefined;
    all[projectId] = projMap;
    return { ...wsMeta, findingRevisions: all };
  });
}

function readConfirmedDeletionMap(workspaceDir, projectId) {
  const wsMeta = readJsonOr(join(workspaceDir, "workspace-meta.json"), {});
  const map = wsMeta?.confirmedDeletions?.[projectId];
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    if (typeof k !== "string" || !k.trim()) continue;
    const rawList = Array.isArray(v) ? v : (typeof v === "string" ? [v] : []);
    const shas = [...new Set(rawList.filter((sha) => typeof sha === "string" && /^[0-9a-f]{7,64}$/i.test(sha)))].slice(-8);
    if (shas.length > 0) out[k] = shas;
  }
  return out;
}

function writeConfirmedDeletionMap(workspaceDir, projectId, deletionMap) {
  if (!workspaceDir || !projectId) return;
  writeWorkspaceMetaSection(workspaceDir, (wsMeta) => {
    const all = wsMeta?.confirmedDeletions && typeof wsMeta.confirmedDeletions === "object"
      ? { ...wsMeta.confirmedDeletions }
      : {};
    if (Object.keys(deletionMap).length > 0) {
      all[projectId] = deletionMap;
    } else {
      delete all[projectId];
    }
    return { ...wsMeta, confirmedDeletions: all };
  });
}

function readConfirmedRenameMap(workspaceDir, projectId) {
  const wsMeta = readJsonOr(join(workspaceDir, "workspace-meta.json"), {});
  const map = wsMeta?.confirmedRenames?.[projectId];
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    if (typeof k !== "string" || !k.trim()) continue;
    const rawList = Array.isArray(v) ? v : (v && typeof v === "object" ? [v] : []);
    const seen = new Map();
    for (const item of rawList) {
      const renameSha = typeof item?.renameSha === "string" ? item.renameSha.trim() : "";
      const dest = typeof item?.dest === "string" ? item.dest.trim().replace(/^\.\//, "") : "";
      if (!/^[0-9a-f]{7,64}$/i.test(renameSha) || !dest || dest === k) continue;
      seen.set(`${renameSha}\0${dest}`, { renameSha, dest });
    }
    const entries = [...seen.values()].slice(-8);
    if (entries.length > 0) out[k] = entries;
  }
  return out;
}

function writeConfirmedRenameMap(workspaceDir, projectId, renameMap) {
  if (!workspaceDir || !projectId) return;
  writeWorkspaceMetaSection(workspaceDir, (wsMeta) => {
    const all = wsMeta?.confirmedRenames && typeof wsMeta.confirmedRenames === "object"
      ? { ...wsMeta.confirmedRenames }
      : {};
    if (Object.keys(renameMap).length > 0) {
      all[projectId] = renameMap;
    } else {
      delete all[projectId];
    }
    return { ...wsMeta, confirmedRenames: all };
  });
}

function isCommitAncestor(repoDir, sha, currentHead, { spawnFn, env, cache = null } = {}) {
  if (!sha || !currentHead) return false;
  if (sha === currentHead) return true;
  const cacheKey = `${repoDir}\0${sha}\0${currentHead}`;
  if (cache?.has(cacheKey)) return cache.get(cacheKey);
  let ok = false;
  try {
    const res = spawnFn("git", ["-C", repoDir, "merge-base", "--is-ancestor", sha, currentHead], {
      encoding: "utf8",
      env,
      timeout: 5000,
    });
    ok = res?.status === 0;
  } catch {
    ok = false;
  }
  cache?.set(cacheKey, ok);
  return ok;
}

function collectDueFullAgentInstructionFiles(
  workspaceDir,
  projectId,
  { fullAgentFiles, repoDir, agent, reinvestigateWave, excludedPaths = null } = {},
) {
  if (!Array.isArray(fullAgentFiles) || fullAgentFiles.length === 0) return [];
  const { verified: recordedWaveSet, stale: staleWaveSet } = readRecordedAgentInstructionFiles(workspaceDir, projectId, {
    agent,
    reinvestigateWave,
    repoDir,
  });
  const recordsByPath = new Map(
    walkDeepsecFileRecords(workspaceDir, projectId).map((rec) => [String(rec.filePath ?? "").trim(), rec]),
  );
  return fullAgentFiles.filter((relPath) =>
    !(excludedPaths?.has(relPath)) &&
    !recordedWaveSet.has(relPath) &&
    (staleWaveSet.has(relPath) || isAgentInstructionFileDue(recordsByPath.get(relPath), {
      agent,
      reinvestigateWave,
    })),
  );
}

function collectFindingBaselineRevsByPath(findings, findingRevMap, repo) {
  const byPath = new Map();
  if (!(findingRevMap instanceof Map) || findingRevMap.size === 0) return byPath;
  for (const f of findings ?? []) {
    if (!f || (repo && f.repo && f.repo !== repo)) continue;
    const normPath = f.filePath ? String(f.filePath).trim().replace(/^\.\//, "") : "";
    if (!normPath) continue;
    const revs = findingRevMap.get(f.id) ??
      (f.vulnSlug && f.title ? findingRevMap.get(findingIdentityKey({ ...f, filePath: normPath })) : null);
    if (!Array.isArray(revs) || revs.length === 0) continue;
    let bucket = byPath.get(normPath);
    if (!bucket) {
      bucket = [];
      byPath.set(normPath, bucket);
    }
    for (const r of revs) {
      if (!bucket.includes(r)) bucket.push(r);
    }
  }
  return byPath;
}

function readDiffTreeStatusMap(repoDir, commitSha, { spawnFn, env, diffTreeCache = null } = {}) {
  if (!repoDir || !commitSha) return null;
  const cacheKey = `${repoDir}\0${commitSha}`;
  if (diffTreeCache?.has(cacheKey)) return diffTreeCache.get(cacheKey);
  try {
    const res = spawnFn(
      "git",
      ["-C", repoDir, "diff-tree", "--root", "--no-commit-id", "-m", "-r", "-M", "-z", "--name-status", commitSha],
      { encoding: "utf8", env, timeout: 5000 },
    );
    if (res?.status !== 0) {
      diffTreeCache?.set(cacheKey, null);
      return null;
    }
    const statusMap = new Map();
    const tokens = String(res.stdout ?? "").split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const st = tokens[i];
      if (!st) continue;
      if (st.startsWith("R") || st.startsWith("C")) {
        const oldPath = tokens[++i]?.trim().replace(/^\.\//, "");
        const newPath = tokens[++i]?.trim().replace(/^\.\//, "");
        if (oldPath && (st[0] === "R" || !statusMap.has(oldPath))) {
          statusMap.set(oldPath, { status: st[0], dest: st[0] === "R" && newPath ? newPath : null });
        }
        if (newPath && !statusMap.has(newPath)) statusMap.set(newPath, { status: "A", dest: null });
      } else {
        const p = tokens[++i]?.trim().replace(/^\.\//, "");
        if (p && !statusMap.has(p)) statusMap.set(p, { status: st[0], dest: null });
      }
    }
    diffTreeCache?.set(cacheKey, statusMap);
    return statusMap;
  } catch {
    diffTreeCache?.set(cacheKey, null);
    return null;
  }
}

function wasPathDeletedInCommit(repoDir, rel, delSha, opts = {}) {
  if (!repoDir || !rel || !delSha) return false;
  return readDiffTreeStatusMap(repoDir, delSha, opts)?.get(rel)?.status === "D";
}

function findPathRenameInCommit(repoDir, rel, renameSha, opts = {}) {
  if (!repoDir || !rel || !renameSha) return null;
  const entry = readDiffTreeStatusMap(repoDir, renameSha, opts)?.get(rel);
  return entry?.status === "R" ? entry.dest : null;
}

function findConfirmedGitHeadRemovals(
  repoDir,
  missingPaths,
  { workspaceDir = null, projectId = null, headSha = null, confirmedOnly = false, discoverRenames = true, baselineRevsByPath = null, deadlineMs = null, nowMsFn = Date.now, spawnFn = runSyncInProcessGroup, env = cleanDeepsecEnv(), cache = null, diffTreeCache = null } = {},
) {
  const confirmed = new Map();
  const confirmedRenames = new Map();
  if (deadlineMs !== null && nowMsFn() >= deadlineMs) {
    return { deletions: confirmed, renames: confirmedRenames };
  }
  const currentHead = headSha ?? readRepoGitHeadSha(repoDir, { spawnFn, env });
  const priorDeletions = workspaceDir && projectId ? readConfirmedDeletionMap(workspaceDir, projectId) : {};
  const priorRenames = workspaceDir && projectId ? readConfirmedRenameMap(workspaceDir, projectId) : {};
  const nextDeletions = { ...priorDeletions };
  const nextRenames = { ...priorRenames };
  let deletionsChanged = false;
  let renamesChanged = false;

  const queue = [];
  const queuedHops = new Map();
  const inheritedBaselines = new Map();
  for (const p of Array.isArray(missingPaths) ? missingPaths : []) {
    if (!p || queuedHops.has(p)) continue;
    queuedHops.set(p, 0);
    queue.push(p);
  }
  if (!currentHead || queue.length === 0) {
    return { deletions: confirmed, renames: confirmedRenames };
  }

  // Pick the most recent previously-audited revision on the SAME ancestry as currentHead,
  // so switching branches (e.g. feat -> main or diverged main) never treats another branch's
  // deletion or un-audited history as confirming removal of stored findings.
  const recordedHeads = workspaceDir && projectId ? readAuditedGitRevisions(workspaceDir, projectId) : [];
  let ancestorHead = null;
  for (let i = recordedHeads.length - 1; i >= 0; i--) {
    if (deadlineMs !== null && nowMsFn() >= deadlineMs) break;
    if (isCommitAncestor(repoDir, recordedHeads[i], currentHead, { spawnFn, env, cache })) {
      ancestorHead = recordedHeads[i];
      break;
    }
  }

  for (let qIdx = 0; qIdx < queue.length; qIdx++) {
    const rel = queue[qIdx];
    const hop = queuedHops.get(rel) ?? 0;
    if (deadlineMs !== null && nowMsFn() >= deadlineMs) break;
    const probeTimeout = deadlineMs !== null ? Math.max(100, Math.min(5000, deadlineMs - nowMsFn())) : 5000;
    try {
      const lsRes = spawnFn("git", ["-C", repoDir, "ls-tree", "--full-tree", "--name-only", "HEAD", "--", rel], {
        encoding: "utf8",
        env,
        timeout: probeTimeout,
      });
      if (lsRes?.status !== 0) {
        // Keep cached deletions and renames intact on git lookup failure.
        continue;
      }
      if (String(lsRes.stdout ?? "").trim() !== "") {
        if (!confirmedOnly && Array.isArray(nextDeletions[rel])) {
          // Only drop deletion SHAs on the branch lineage that actually re-added the file;
          // retain confirmation SHAs belonging to other divergent branches.
          const kept = nextDeletions[rel].filter(
            (sha) => !isCommitAncestor(repoDir, sha, currentHead, { spawnFn, env, cache }),
          );
          if (kept.length !== nextDeletions[rel].length) {
            if (kept.length > 0) nextDeletions[rel] = kept;
            else delete nextDeletions[rel];
            deletionsChanged = true;
          }
        }
        if ((!confirmedOnly || discoverRenames) && Array.isArray(nextRenames[rel])) {
          const keptRen = nextRenames[rel].filter(
            (r) => !isCommitAncestor(repoDir, r.renameSha, currentHead, { spawnFn, env, cache }),
          );
          if (keptRen.length !== nextRenames[rel].length) {
            if (keptRen.length > 0) nextRenames[rel] = keptRen;
            else delete nextRenames[rel];
            renamesChanged = true;
          }
        }
        continue;
      }
      const recordedDelShas = Array.isArray(nextDeletions[rel]) ? nextDeletions[rel] : [];
      const recordedRenames = Array.isArray(nextRenames[rel]) ? nextRenames[rel] : [];
      if (!confirmedOnly || discoverRenames) {
        const findingBaselines = baselineRevsByPath instanceof Map ? (baselineRevsByPath.get(rel) ?? []) : [];
        const chainedBaselines = inheritedBaselines.get(rel) ?? [];
        const pathBaselines = [
          ...new Set([
            ...findingBaselines.slice().reverse(),
            ...chainedBaselines,
            ...(ancestorHead ? [ancestorHead] : []),
          ]),
        ].filter((sha) => sha && sha !== currentHead && isCommitAncestor(repoDir, sha, currentHead, { spawnFn, env, cache }));
        // Always include D with -M in candidate discovery because pathspec-filtered
        // `git log -- <oldPath>` can surface renames as deletions before `-M` sees `<newPath>`.
        // In `confirmedOnly` mode only `findPathRenameInCommit` (using unrestricted diff-tree) records renames.
        const diffFilter = "DR";
        let resolvedInHistory = false;
        for (const baseSha of pathBaselines) {
          if (deadlineMs !== null && nowMsFn() >= deadlineMs) break;
          const logTimeout = deadlineMs !== null ? Math.max(100, Math.min(5000, deadlineMs - nowMsFn())) : 5000;
          const delRes = spawnFn(
            "git",
            ["-C", repoDir, "log", "-n", "16", "--full-history", "--topo-order", "-m", "-M", `--diff-filter=${diffFilter}`, "--format=%H", `${baseSha}..HEAD`, "--", rel],
            {
              encoding: "utf8",
              env,
              timeout: logTimeout,
            },
          );
          const candidates = delRes?.status === 0
            ? [...new Set(String(delRes.stdout ?? "").trim().split(/\r?\n/).map((s) => s.trim()).filter((s) => /^[0-9a-f]{7,64}$/i.test(s)))]
            : [];
          for (const candSha of candidates) {
            if (deadlineMs !== null && nowMsFn() >= deadlineMs) break;
            if (!isCommitAncestor(repoDir, baseSha, candSha, { spawnFn, env, cache })) continue;
            if (!confirmedOnly && wasPathDeletedInCommit(repoDir, rel, candSha, { spawnFn, env, diffTreeCache })) {
              // Supersede any older ancestor deletion on this lineage so a restored-and-redeleted
              // path uses its latest deletion commit, while keeping divergent branch confirmations.
              const merged = [
                ...recordedDelShas.filter((s) => s !== candSha && !isCommitAncestor(repoDir, s, candSha, { spawnFn, env, cache })),
                candSha,
              ].slice(-8);
              confirmed.set(rel, { delSha: candSha, allDelShas: merged });
              if (merged.length !== recordedDelShas.length || recordedDelShas[recordedDelShas.length - 1] !== candSha) {
                nextDeletions[rel] = merged;
                deletionsChanged = true;
              }
              resolvedInHistory = true;
              break;
            }
            const renameDest = findPathRenameInCommit(repoDir, rel, candSha, { spawnFn, env, diffTreeCache });
            if (renameDest && renameDest !== rel) {
              const mergedRenames = [
                ...recordedRenames.filter((r) => !(r.renameSha === candSha && r.dest === renameDest) && !isCommitAncestor(repoDir, r.renameSha, candSha, { spawnFn, env, cache })),
                { renameSha: candSha, dest: renameDest },
              ].slice(-8);
              confirmedRenames.set(rel, { renameSha: candSha, dest: renameDest, allRenames: mergedRenames });
              const changed = mergedRenames.length !== recordedRenames.length ||
                recordedRenames[recordedRenames.length - 1]?.renameSha !== candSha ||
                recordedRenames[recordedRenames.length - 1]?.dest !== renameDest;
              if (changed) {
                nextRenames[rel] = mergedRenames;
                renamesChanged = true;
              }
              if (hop < 8 && !queuedHops.has(renameDest)) {
                queuedHops.set(renameDest, hop + 1);
                const prevInherited = inheritedBaselines.get(renameDest) ?? [];
                if (!prevInherited.includes(candSha)) inheritedBaselines.set(renameDest, [...prevInherited, candSha]);
                queue.push(renameDest);
              }
              resolvedInHistory = true;
              break;
            }
          }
          if (resolvedInHistory) break;
        }
        if (resolvedInHistory) continue;
      }
      if (!confirmedOnly || recordedDelShas.length > 0) {
        const matchingDelSha = recordedDelShas.find((sha) => isCommitAncestor(repoDir, sha, currentHead, { spawnFn, env, cache }));
        if (matchingDelSha) {
          confirmed.set(rel, { delSha: matchingDelSha, allDelShas: recordedDelShas });
        }
      }
      const matchingRename = recordedRenames.find((r) => isCommitAncestor(repoDir, r.renameSha, currentHead, { spawnFn, env, cache }));
      if (matchingRename) {
        confirmedRenames.set(rel, { renameSha: matchingRename.renameSha, dest: matchingRename.dest, allRenames: recordedRenames });
        if (hop < 8 && !queuedHops.has(matchingRename.dest)) {
          queuedHops.set(matchingRename.dest, hop + 1);
          const prevInherited = inheritedBaselines.get(matchingRename.dest) ?? [];
          if (!prevInherited.includes(matchingRename.renameSha)) inheritedBaselines.set(matchingRename.dest, [...prevInherited, matchingRename.renameSha]);
          queue.push(matchingRename.dest);
        }
      }
    } catch {
      // Fail closed when Git cannot verify deletion or rename along the same branch history.
    }
  }
  if (!confirmedOnly && deletionsChanged && workspaceDir && projectId) {
    writeConfirmedDeletionMap(workspaceDir, projectId, nextDeletions);
  }
  if ((!confirmedOnly || discoverRenames) && renamesChanged && workspaceDir && projectId) {
    writeConfirmedRenameMap(workspaceDir, projectId, nextRenames);
  }
  return { deletions: confirmed, renames: confirmedRenames };
}

function hasLiveBranchContaining(repoDir, sha, { spawnFn, env, cache = null } = {}) {
  if (!repoDir || !sha) return true;
  const cacheKey = `branch:${repoDir}\0${sha}`;
  if (cache?.has(cacheKey)) return cache.get(cacheKey);
  let has = true;
  try {
    const res = spawnFn(
      "git",
      ["-C", repoDir, "for-each-ref", "--count=1", `--contains=${sha}`, "refs/heads", "refs/remotes"],
      { encoding: "utf8", env, timeout: 5000 },
    );
    has = res?.status !== 0 ? true : String(res.stdout ?? "").trim().length > 0;
  } catch {
    has = true;
  }
  cache?.set(cacheKey, has);
  return has;
}

function isPathCoveredByFullScope(fullScope, normPath) {
  if (!fullScope || !normPath) return false;
  return Boolean(
    isDeepsecEligiblePath(normPath) &&
    !matchesAnyGlob(normPath, fullScope.ignore) &&
    !isInsideNestedGitRepo(fullScope.repoDir, normPath) &&
    isExistingRegularCheckoutFile(fullScope.repoDir, normPath) &&
    (!isAgentInstructionPath(normPath) || fullScope.allowedAgentFiles?.has(normPath)),
  );
}

function findingSignatureKey(f) {
  const slug = String(f?.vulnSlug ?? "").trim().toLowerCase();
  const title = String(f?.title ?? "").trim().toLowerCase();
  if (!slug || !title) return "";
  return `${slug}::${title}`;
}

function addSignatureToPathMap(map, filePath, finding, { findingRevMap = null, freshIds = null } = {}) {
  const normPath = String(filePath ?? "").trim().replace(/^\.\//, "");
  const sig = findingSignatureKey(finding);
  if (!normPath || !sig) return;
  let bySig = map.get(normPath);
  if (!bySig) {
    bySig = new Map();
    map.set(normPath, bySig);
  }
  const revs = findingRevMap instanceof Map
    ? (findingRevMap.get(finding.id) ?? (finding.vulnSlug && finding.title ? findingRevMap.get(findingIdentityKey({ ...finding, filePath: normPath })) : null) ?? [])
    : [];
  const freshInRun = Boolean(freshIds && finding.id && freshIds.has(finding.id));
  const prev = bySig.get(sig);
  bySig.set(sig, {
    freshInRun: Boolean(prev?.freshInRun || freshInRun),
    revs: [...new Set([...(prev?.revs ?? []), ...revs])],
  });
}

function carryForwardRenamedFindings({
  workspaceDir,
  projectId,
  repo,
  repoDir,
  scope,
  confirmedRenameMap,
  deletedCommitMap,
  initialFindings = [],
  now = new Date(),
  findingRevMap = null,
  carriedKeys = null,
  currentHead = null,
  spawnFn = runSyncInProcessGroup,
  env = cleanDeepsecEnv(),
  cache = null,
} = {}) {
  const carriedDestPaths = new Set();
  if (!workspaceDir || !projectId || !repoDir || !(confirmedRenameMap instanceof Map) || confirmedRenameMap.size === 0) {
    return carriedDestPaths;
  }
  const existingRecs = walkDeepsecFileRecords(workspaceDir, projectId);
  const recsByPath = new Map();
  for (const rec of existingRecs) {
    const norm = String(rec?.filePath ?? "").trim().replace(/^\.\//, "");
    if (norm) recsByPath.set(norm, rec);
  }
  const storedByPath = new Map();
  for (const f of initialFindings ?? []) {
    if (!f || (repo && f.repo && f.repo !== repo)) continue;
    const norm = String(f.filePath ?? "").trim().replace(/^\.\//, "");
    if (!norm) continue;
    let bucket = storedByPath.get(norm);
    if (!bucket) {
      bucket = [];
      storedByPath.set(norm, bucket);
    }
    bucket.push(f);
  }
  for (const [oldPath, initialRename] of confirmedRenameMap.entries()) {
    let currPath = initialRename?.dest;
    let lastRenameSha = initialRename?.renameSha;
    const visited = new Set([oldPath]);
    let deletedChain = false;
    for (let hop = 0; hop < 8 && currPath && !visited.has(currPath); hop++) {
      visited.add(currPath);
      const delEntry = deletedCommitMap?.get(currPath);
      if (delEntry) {
        deletedChain = true;
        break;
      }
      const nextRename = confirmedRenameMap.get(currPath);
      if (nextRename && lastRenameSha && isCommitAncestor(repoDir, lastRenameSha, nextRename.renameSha, { spawnFn, env, cache })) {
        currPath = nextRename.dest;
        lastRenameSha = nextRename.renameSha;
        continue;
      }
      break;
    }
    if (deletedChain || !currPath) continue;
    if (
      !isSafeCheckoutFilePath(repoDir, currPath) ||
      !isExistingRegularCheckoutFile(repoDir, currPath) ||
      !isDeepsecEligiblePath(currPath) ||
      matchesAnyGlob(currPath, scope?.ignore ?? []) ||
      isInsideNestedGitRepo(repoDir, currPath)
    ) {
      continue;
    }
    const isSourceFindingCoveredByRename = (item) => {
      if (!initialRename?.renameSha || !(findingRevMap instanceof Map)) return false;
      const normId = item?.id;
      const idKey = findingIdentityKey({ ...item, filePath: oldPath });
      const revs = (normId ? findingRevMap.get(normId) : null) ?? (idKey ? findingRevMap.get(idKey) : null) ?? [];
      return revs.some((rev) => isCommitAncestor(repoDir, rev, initialRename.renameSha, { spawnFn, env, cache }));
    };
    const sourceRec = recsByPath.get(oldPath);
    const sourceFindings = [];
    if (sourceRec && Array.isArray(sourceRec.findings)) {
      for (const rawF of sourceRec.findings) {
        if (!rawF || typeof rawF !== "object") continue;
        const { active } = partitionDeepsecFindings([{ ...rawF, filePath: oldPath }], { repo, projectId });
        if (active.length === 0) continue;
        if (!isSourceFindingCoveredByRename(active[0])) continue;
        sourceFindings.push({
          severity: String(rawF.severity ?? active[0].severity ?? "MEDIUM").toUpperCase(),
          vulnSlug: String(rawF.vulnSlug ?? active[0].vulnSlug),
          title: String(rawF.title ?? active[0].title),
          description: String(rawF.description ?? active[0].summary ?? ""),
          lineNumbers: Array.isArray(rawF.lineNumbers) ? rawF.lineNumbers : (active[0].lineNumbers ?? []),
          recommendation: String(rawF.recommendation ?? active[0].recommendation ?? "Verify and fix issue at renamed path."),
          confidence: String(rawF.confidence ?? active[0].confidence ?? "medium").toLowerCase(),
          ...(typeof rawF.producedByRunId === "string" && rawF.producedByRunId ? { producedByRunId: rawF.producedByRunId } : {}),
        });
      }
    }
    for (const sf of storedByPath.get(oldPath) ?? []) {
      if (!isSourceFindingCoveredByRename(sf)) continue;
      sourceFindings.push({
        severity: String(sf.severity ?? "MEDIUM").toUpperCase(),
        vulnSlug: String(sf.vulnSlug ?? "invariant-violation"),
        title: String(sf.title ?? `${sf.vulnSlug} in ${currPath}`),
        description: String(sf.summary ?? sf.description ?? sf.title ?? ""),
        lineNumbers: Array.isArray(sf.lineNumbers) ? sf.lineNumbers : [],
        recommendation: String(sf.recommendation || "Verify and fix issue at renamed path."),
        confidence: String(sf.confidence ?? "medium").toLowerCase(),
      });
    }
    if (sourceFindings.length === 0) continue;

    // Clear any stale pre-rename resolved verdict at destination so relocated vulnerable code is revalidated cleanly.
    const existingDestRec = recsByPath.get(currPath);
    const destFindings = Array.isArray(existingDestRec?.findings) ? existingDestRec.findings.map((df) => ({ ...df })) : [];
    const destBySig = new Map();
    for (const df of destFindings) {
      const s = findingSignatureKey(df);
      if (s && !destBySig.has(s)) destBySig.set(s, df);
    }
    const isDestFindingVerifiedAtOrAfterRename = (df) => {
      if (!lastRenameSha || !(findingRevMap instanceof Map)) return false;
      const partitioned = partitionDeepsecFindings([{ ...df, filePath: currPath }], { repo, projectId });
      const normItem = partitioned.active[0] ?? partitioned.resolved[0];
      if (!normItem) return false;
      const revs = findingRevMap.get(normItem.id) ?? findingRevMap.get(findingIdentityKey(normItem)) ?? [];
      return revs.some((rev) =>
        isCommitAncestor(repoDir, lastRenameSha, rev, { spawnFn, env, cache }) &&
        (!currentHead || isCommitAncestor(repoDir, rev, currentHead, { spawnFn, env, cache })),
      );
    };
    let added = 0;
    const trackCarriedCandidate = (candidate) => {
      if (!(carriedKeys instanceof Set)) return;
      const part = partitionDeepsecFindings([{ ...candidate, filePath: currPath }], { repo, projectId });
      const norm = part.active[0] ?? part.resolved[0];
      if (!norm) return;
      if (norm.id) carriedKeys.add(norm.id);
      const key = findingIdentityKey(norm);
      if (key) carriedKeys.add(key);
    };
    for (const candidate of sourceFindings) {
      const sig = findingSignatureKey(candidate);
      if (!sig) continue;
      const existingMatch = destBySig.get(sig);
      if (!existingMatch) {
        destBySig.set(sig, candidate);
        destFindings.push(candidate);
        trackCarriedCandidate(candidate);
        added++;
      } else if (existingMatch.revalidation && existingMatch.revalidation.verdict !== "true-positive" && !isDestFindingVerifiedAtOrAfterRename(existingMatch)) {
        delete existingMatch.revalidation;
        trackCarriedCandidate(existingMatch);
        added++;
      }
    }
    if (added > 0) {
      let fileHash = existingDestRec?.fileHash ?? "";
      try {
        fileHash = createHash("sha256").update(readFileSync(join(repoDir, currPath))).digest("hex");
      } catch { /* keep existing or empty */ }
      const nextDestRec = existingDestRec
        ? { ...existingDestRec, filePath: currPath, projectId, fileHash, findings: destFindings }
        : {
            filePath: currPath,
            projectId,
            candidates: [],
            lastScannedAt: now.toISOString(),
            lastScannedRunId: "rename-carry-forward",
            fileHash,
            findings: destFindings,
            analysisHistory: [],
            status: "pending",
          };
      const destRecordPath = join(workspaceDir, "data", projectId, "files", `${currPath}.json`);
      assertWorkspaceWriteTarget(workspaceDir, destRecordPath);
      writeJsonAtomic(destRecordPath, nextDestRec);
      recsByPath.set(currPath, nextDestRec);
    }
    // Include destination in revalidation if any carried finding at destination is still unrevalidated.
    const hasUnrevalidated = (added > 0 ? destFindings : (existingDestRec?.findings ?? []))
      .some((df) => df && !df.revalidation && sourceFindings.some((sf) => findingSignatureKey(sf) === findingSignatureKey(df)));
    if (hasUnrevalidated) carriedDestPaths.add(currPath);
  }
  return carriedDestPaths;
}

function finalizeCappedFullRevalidateManifest({
  scopeCappedFullRevalidate,
  cleanWorkspaceDir,
  projectId,
  beforeProcessSnapshot,
  combinedStdout,
  commands,
  fullAllowedRevalManifest,
  date,
} = {}) {
  if (!scopeCappedFullRevalidate) return;
  const processedFiles = detectProcessedFilesForRun(cleanWorkspaceDir, projectId, beforeProcessSnapshot, combinedStdout);
  const revalCmd = commands.find((c) => c.step === "revalidate");
  if (revalCmd && processedFiles.length > 0) {
    const fullRevalManifest = join(cleanWorkspaceDir, "exports", `${projectId}-${date}-revalidate-files.json`);
    assertWorkspaceWriteTarget(cleanWorkspaceDir, fullRevalManifest);
    writeJsonAtomic(fullRevalManifest, processedFiles);
    if (!revalCmd.args.includes("--force")) revalCmd.args.push("--force");
    if (!revalCmd.args.includes("--manifest")) revalCmd.args.push("--manifest", fullRevalManifest);
  } else if (revalCmd && fullAllowedRevalManifest && !revalCmd.args.includes("--manifest")) {
    revalCmd.args.push("--manifest", fullAllowedRevalManifest);
  }
}

function isFindingRetiredByDeletion(
  finding,
  { repoDir, deletedCommits, confirmedRenames = null, activeSignaturesByPath = null, resolvedSignaturesByPath = null, findingRevMap, currentHead, spawnFn, env, cache = null } = {},
) {
  if (!finding || !repoDir || !currentHead) return false;
  const hasDeletions = deletedCommits instanceof Map && deletedCommits.size > 0;
  const hasRenames = confirmedRenames instanceof Map && confirmedRenames.size > 0;
  if (!hasDeletions && !hasRenames) return false;
  const normPath = finding.filePath ? String(finding.filePath).trim().replace(/^\.\//, "") : "";
  if (!normPath) return false;
  const idRevs = findingRevMap instanceof Map
    ? (findingRevMap.get(finding.id) ?? (finding.filePath && finding.vulnSlug && finding.title ? findingRevMap.get(findingIdentityKey(finding)) : null))
    : null;
  const allIdRevsCoveredBy = (targetSha, branchRevs) => {
    if (!Array.isArray(idRevs) || idRevs.length === 0) return false;
    if (!idRevs.some((rev) => isCommitAncestor(repoDir, rev, targetSha, { spawnFn, env, cache }))) return false;
    return idRevs.every((rev) =>
      branchRevs.some((d) => isCommitAncestor(repoDir, rev, d, { spawnFn, env, cache })) ||
      !hasLiveBranchContaining(repoDir, rev, { spawnFn, env, cache }),
    );
  };
  const delEntry = hasDeletions ? deletedCommits.get(normPath) : null;
  const delSha = typeof delEntry === "string" ? delEntry : delEntry?.delSha;
  if (delSha && isCommitAncestor(repoDir, delSha, currentHead, { spawnFn, env, cache })) {
    const allDelShas = Array.isArray(delEntry?.allDelShas) && delEntry.allDelShas.length > 0 ? delEntry.allDelShas : [delSha];
    if (allIdRevsCoveredBy(delSha, allDelShas)) return true;
  }
  if (!hasRenames) return false;
  const initialRename = confirmedRenames.get(normPath);
  if (!initialRename || !isCommitAncestor(repoDir, initialRename.renameSha, currentHead, { spawnFn, env, cache })) return false;
  const initialRenameShas = Array.isArray(initialRename.allRenames) && initialRename.allRenames.length > 0
    ? initialRename.allRenames.map((r) => r.renameSha)
    : [initialRename.renameSha];
  if (!allIdRevsCoveredBy(initialRename.renameSha, initialRenameShas)) return false;

  let currPath = initialRename.dest;
  let lastRenameSha = initialRename.renameSha;
  const visited = new Set([normPath]);
  for (let hop = 0; hop < 8 && currPath && !visited.has(currPath); hop++) {
    visited.add(currPath);
    const destDelEntry = hasDeletions ? deletedCommits.get(currPath) : null;
    const destDelSha = typeof destDelEntry === "string" ? destDelEntry : destDelEntry?.delSha;
    if (destDelSha &&
      isCommitAncestor(repoDir, lastRenameSha, destDelSha, { spawnFn, env, cache }) &&
      isCommitAncestor(repoDir, destDelSha, currentHead, { spawnFn, env, cache })) {
      return true;
    }
    const nextRename = confirmedRenames.get(currPath);
    if (nextRename &&
      isCommitAncestor(repoDir, lastRenameSha, nextRename.renameSha, { spawnFn, env, cache }) &&
      isCommitAncestor(repoDir, nextRename.renameSha, currentHead, { spawnFn, env, cache })) {
      currPath = nextRename.dest;
      lastRenameSha = nextRename.renameSha;
      continue;
    }
    break;
  }
  if (!currPath || !isExistingRegularCheckoutFile(repoDir, currPath)) return false;
  const sig = findingSignatureKey(finding);
  if (!sig) return false;
  const isEntryVerifiedForRename = (entry) => {
    if (!entry) return false;
    if (entry.freshInRun) return true;
    return Array.isArray(entry.revs) && entry.revs.some((rev) =>
      isCommitAncestor(repoDir, lastRenameSha, rev, { spawnFn, env, cache }) &&
      isCommitAncestor(repoDir, rev, currentHead, { spawnFn, env, cache }),
    );
  };
  if (resolvedSignaturesByPath instanceof Map && isEntryVerifiedForRename(resolvedSignaturesByPath.get(currPath)?.get(sig))) return true;
  if (activeSignaturesByPath instanceof Map && isEntryVerifiedForRename(activeSignaturesByPath.get(currPath)?.get(sig))) return true;
  return false;
}

function findCleanHeadMatchingPaths(repoDir, paths, { spawnFn = runSyncInProcessGroup, env = cleanDeepsecEnv() } = {}) {
  const uniquePaths = [...new Set((Array.isArray(paths) ? paths : []).filter((p) => typeof p === "string" && p.trim()))];
  if (!repoDir || uniquePaths.length === 0) return new Set();
  try {
    const res = spawnFn(
      "git",
      ["-C", repoDir, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...uniquePaths],
      { encoding: "utf8", env, timeout: 5000 },
    );
    if (res?.status !== 0) return new Set();
    const dirtySet = new Set();
    const tokens = String(res.stdout ?? "").split("\0").filter(Boolean);
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const pathA = entry.slice(3).trim().replace(/^\.\//, "");
      if (pathA) dirtySet.add(pathA);
      if ((xy[0] === "R" || xy[0] === "C") && i + 1 < tokens.length) {
        const pathB = tokens[++i]?.trim().replace(/^\.\//, "");
        if (pathB) dirtySet.add(pathB);
      }
    }
    return new Set(uniquePaths.filter((p) => !dirtySet.has(p)));
  } catch {
    return new Set();
  }
}

function findRepoAgentInstructionFiles(repoDir, ignoreGlobs = [], priorityPatterns = [], gitOpts = {}) {
  try {
    const discovered = listFilesInRepo(repoDir);
    const filtered = filterDeepsecEligiblePaths(discovered, { ignoreGlobs })
      .filter(isAgentInstructionPath)
      .filter((f) => isSafeCheckoutFilePath(repoDir, f) && !isInsideNestedGitRepo(repoDir, f));
    const probe = probeGitEligibleFiles(repoDir, filtered, gitOpts);
    const literalPrefixes = Array.isArray(gitOpts?.literalPrefixes) ? gitOpts.literalPrefixes : [];
    return {
      files: sortFilesByPriority(
        probe.files,
        [...(Array.isArray(priorityPatterns) ? priorityPatterns : []), "AGENTS.md", "CLAUDE.md"],
        { literalPrefixes },
      ),
      failedFiles: probe.failedFiles,
      probeError: probe.probeError,
    };
  } catch (err) {
    return { files: [], failedFiles: [], probeError: err instanceof Error ? err.message : "discovery failed" };
  }
}

function isFileRefused(refusal, relPath) {
  if (refusal?.refused !== true) return false;
  const skipped = refusal.skipped;
  if (!Array.isArray(skipped) || skipped.length === 0) return true;
  const normTarget = String(relPath ?? "").trim().replace(/^\.\//, "");
  return skipped.some((s) => {
    const normSkipped = typeof s?.filePath === "string" ? s.filePath.trim().replace(/^\.\//, "") : "";
    return !normSkipped || normSkipped === normTarget;
  });
}

function isNonRefusedProductiveEntry(entry, relPath) {
  if (!entry || entry.phase === "revalidate") return false;
  if (entry.usage && (entry.usage.outputTokens ?? 0) <= 0) return false;
  if (isFileRefused(entry.refusal, relPath)) return false;
  return true;
}

function isDeepsecMainFileDue(record, { agent, reinvestigateWave }) {
  if (!record) return true;
  const history = Array.isArray(record.analysisHistory) ? record.analysisHistory : [];
  const expectedAgentTypes = agent === "claude"
    ? new Set(["claude", "claude-agent-sdk"])
    : new Set(["codex"]);
  if (typeof reinvestigateWave === "number") {
    return !history.some(
      (h) =>
        h &&
        h.phase !== "revalidate" &&
        (h.usage?.outputTokens ?? 0) > 0 &&
        expectedAgentTypes.has(h.agentType) &&
        h.reinvestigateMarker === reinvestigateWave,
    );
  }
  return ["pending", "error", "processing"].includes(record.status);
}

function resolveCompletedAgentFilesForPass(workspaceDir, projectId, { beforeSnapshot, requestedFiles = [], stdout = "" }) {
  const freshlyRecorded = new Set(detectProcessedFilesForRun(workspaceDir, projectId, beforeSnapshot, stdout));
  if (freshlyRecorded.size === 0) return [];
  const recordsByPath = new Map(
    walkDeepsecFileRecords(workspaceDir, projectId).map((rec) => [String(rec.filePath ?? "").trim(), rec]),
  );
  return requestedFiles.filter((relPath) => {
    if (!freshlyRecorded.has(relPath)) return false;
    const history = Array.isArray(recordsByPath.get(relPath)?.analysisHistory)
      ? recordsByPath.get(relPath).analysisHistory
      : [];
    const processEntries = history.filter((h) => h && h.phase !== "revalidate");
    const latest = processEntries[processEntries.length - 1];
    return isNonRefusedProductiveEntry(latest, relPath);
  });
}

function instructionContentSha256(repoDir, relPath) {
  if (!repoDir || !relPath || !isExistingRegularCheckoutFile(repoDir, relPath)) return null;
  try {
    return sha256File(join(repoDir, relPath));
  } catch {
    return null;
  }
}

function agentInstructionWaveKey(agent, reinvestigateWave) {
  return typeof reinvestigateWave === "number" ? `${agent}:${reinvestigateWave}` : `${agent}:base`;
}

function readRecordedAgentInstructionFiles(workspaceDir, projectId, { agent, reinvestigateWave, repoDir = null }) {
  const waveKey = agentInstructionWaveKey(agent, reinvestigateWave);
  const verified = new Set();
  const stale = new Set();
  const wsMeta = readJsonOr(join(workspaceDir, "workspace-meta.json"), {});
  const arr = wsMeta?.agentInstructionWaves?.[projectId]?.[waveKey];
  if (!Array.isArray(arr)) return { verified, stale };
  for (const item of arr) {
    const relPath = typeof item === "string"
      ? item.trim()
      : (item && typeof item === "object" && typeof item.path === "string" ? item.path.trim() : "");
    if (!relPath) continue;
    const recordedSha = item && typeof item === "object" && typeof item.sha256 === "string" ? item.sha256 : null;
    const currentSha = repoDir ? instructionContentSha256(repoDir, relPath) : null;
    if (recordedSha && currentSha && recordedSha === currentSha) {
      verified.add(relPath);
    } else if (!recordedSha || (currentSha && recordedSha !== currentSha)) {
      stale.add(relPath);
    }
  }
  return { verified, stale };
}

function readFailedAgentInstructionAttempts(workspaceDir, projectId, { agent, reinvestigateWave, repoDir = null }) {
  const waveKey = agentInstructionWaveKey(agent, reinvestigateWave);
  const failed = new Set();
  const wsMeta = readJsonOr(join(workspaceDir, "workspace-meta.json"), {});
  const arr = wsMeta?.agentInstructionFailedAttempts?.[projectId]?.[waveKey];
  if (!Array.isArray(arr)) return failed;
  for (const item of arr) {
    const relPath = typeof item === "string"
      ? item.trim()
      : (item && typeof item === "object" && typeof item.path === "string" ? item.path.trim() : "");
    if (!relPath) continue;
    const recordedSha = item && typeof item === "object" && typeof item.sha256 === "string" ? item.sha256 : null;
    const currentSha = repoDir ? instructionContentSha256(repoDir, relPath) : null;
    if (recordedSha && currentSha && recordedSha === currentSha) {
      failed.add(relPath);
    }
  }
  return failed;
}

function recordAgentInstructionAttemptOutcomes(workspaceDir, projectId, { agent, reinvestigateWave, completedFiles = [], failedFiles = [], repoDir = null }) {
  const waveKey = agentInstructionWaveKey(agent, reinvestigateWave);
  if (!waveKey || (completedFiles.length === 0 && failedFiles.length === 0)) return;
  writeWorkspaceMetaSection(workspaceDir, (wsMeta) => {
    const attempts = wsMeta?.agentInstructionFailedAttempts && typeof wsMeta.agentInstructionFailedAttempts === "object"
      ? { ...wsMeta.agentInstructionFailedAttempts }
      : {};
    const perProject = attempts[projectId] && typeof attempts[projectId] === "object" ? { ...attempts[projectId] } : {};
    const byPath = new Map();
    for (const item of Array.isArray(perProject[waveKey]) ? perProject[waveKey] : []) {
      if (item && typeof item === "object" && typeof item.path === "string" && item.path.trim()) {
        byPath.set(item.path.trim(), item);
      }
    }
    for (const relPath of completedFiles) {
      if (typeof relPath === "string" && relPath.trim()) byPath.delete(relPath.trim());
    }
    for (const relPath of failedFiles) {
      if (typeof relPath !== "string" || !relPath.trim()) continue;
      const cleanPath = relPath.trim();
      const sha256 = instructionContentSha256(repoDir, cleanPath);
      if (sha256) byPath.set(cleanPath, { path: cleanPath, sha256 });
    }
    if (byPath.size > 0) {
      perProject[waveKey] = [...byPath.values()];
    } else {
      delete perProject[waveKey];
    }
    if (Object.keys(perProject).length > 0) {
      attempts[projectId] = perProject;
    } else {
      delete attempts[projectId];
    }
    return {
      ...wsMeta,
      agentInstructionFailedAttempts: attempts,
    };
  });
}

function recordCompletedAgentInstructionWave(workspaceDir, projectId, { agent, reinvestigateWave, files = [], repoDir = null }) {
  const waveKey = agentInstructionWaveKey(agent, reinvestigateWave);
  if (!waveKey || !Array.isArray(files) || files.length === 0) return;
  writeWorkspaceMetaSection(workspaceDir, (wsMeta) => {
    const waves = wsMeta?.agentInstructionWaves && typeof wsMeta.agentInstructionWaves === "object"
      ? { ...wsMeta.agentInstructionWaves }
      : {};
    const perProject = waves[projectId] && typeof waves[projectId] === "object" ? { ...waves[projectId] } : {};
    const byPath = new Map();
    for (const item of Array.isArray(perProject[waveKey]) ? perProject[waveKey] : []) {
      if (item && typeof item === "object" && typeof item.path === "string" && item.path.trim()) {
        byPath.set(item.path.trim(), item);
      } else if (typeof item === "string" && item.trim()) {
        byPath.set(item.trim(), { path: item.trim(), sha256: null });
      }
    }
    for (const relPath of files) {
      const cleanPath = String(relPath ?? "").trim();
      if (!cleanPath) continue;
      byPath.set(cleanPath, {
        path: cleanPath,
        sha256: instructionContentSha256(repoDir, cleanPath),
      });
    }
    perProject[waveKey] = [...byPath.values()];
    waves[projectId] = perProject;
    return { ...wsMeta, agentInstructionWaves: waves };
  });
}

function isAgentInstructionFileDue(record, { agent, reinvestigateWave }) {
  if (!record) return true;
  const history = Array.isArray(record.analysisHistory) ? record.analysisHistory : [];
  const expectedAgentTypes = agent === "claude"
    ? new Set(["claude", "claude-agent-sdk"])
    : new Set(["codex"]);
  if (typeof reinvestigateWave === "number") {
    return !history.some(
      (h) =>
        isNonRefusedProductiveEntry(h, record.filePath) &&
        (h.usage?.outputTokens ?? 0) > 0 &&
        expectedAgentTypes.has(h.agentType) &&
        h.reinvestigateMarker === reinvestigateWave,
    );
  }
  const hasProductivePriorProcess = history.some((h) => isNonRefusedProductiveEntry(h, record.filePath));
  if (hasProductivePriorProcess && !["pending", "error", "processing"].includes(record.status)) {
    return false;
  }
  return true;
}

function resolveSharedMatchersForPreflight({ templatesDir, workspaceDir }) {
  const bundledPath = join(templatesDir, "generated-matchers.ts");
  const hasBundled = existsSync(bundledPath);
  const dstPath = workspaceDir ? join(workspaceDir, "generated-matchers.ts") : null;
  if (dstPath && existsSync(dstPath)) {
    const wsMetaPath = join(workspaceDir, "workspace-meta.json");
    const wsMeta = existsSync(wsMetaPath) ? readJsonOr(wsMetaPath, {}) : {};
    const bundledSha = hasBundled ? sha256File(bundledPath) : null;
    const dstSha = sha256File(dstPath);
    const isManagedOrKnown = Boolean(
      (bundledSha && dstSha === bundledSha) ||
      (wsMeta?.managedMatchersSha256 && dstSha === wsMeta.managedMatchersSha256) ||
      KNOWN_MANAGED_MATCHERS_SHA256.has(dstSha),
    );
    if (!isManagedOrKnown) {
      try {
        return { sharedSpecs: parseSharedMatchersTs(dstPath), sharedSource: "workspace_custom", warning: null };
      } catch {
        return {
          sharedSpecs: [],
          sharedSource: "workspace_custom_unparseable",
          warning: `${dstPath} is operator-customized without declarative \`const specs = [...];\`; offline preflight cannot evaluate custom TS matchers`,
        };
      }
    }
  }
  return {
    sharedSpecs: hasBundled ? parseSharedMatchersTs(bundledPath) : [],
    sharedSource: "bundled",
    warning: null,
  };
}

export function runDeepsecPreflight({
  cfg = loadConfig(),
  now = new Date(),
  mode = "full",
  diffRef = null,
  repos = null,
  limit = null,
  workspaceDir = null,
  templatesDir = join(ROOT, "templates", "deepsec"),
  deps = {},
} = {}) {
  const settings = deepsecSettings(cfg, {
    mode: mode === "diff" ? "diff" : "full",
    diffRef,
    repos,
    limit,
    enforceExecutionCaps: false,
  }, now);
  const reposRoot = deps.reposRoot ?? resolveReposRoot(cfg);
  const effectiveWorkspaceDir = resolve(deps.workspaceDir ?? workspaceDir ?? defaultWorkspaceDir(cfg));
  const targets = resolveDeepsecTargets({ repos: settings.repos, reposRoot });
  const cfgScopes = deps.cfgScopes ?? cfg?.deepsec?.scopes ?? null;
  const spawnFn = deps.spawnFn ?? runSyncInProcessGroup;
  const env = deps.cleanEnv ?? cleanDeepsecEnv(deps.env ?? process.env);

  const { sharedSpecs, sharedSource, warning: customSharedMatchersWarning } = resolveSharedMatchersForPreflight({
    templatesDir,
    workspaceDir: effectiveWorkspaceDir,
  });
  const sharedSlugs = new Set();
  for (let i = 0; i < sharedSpecs.length; i++) {
    const spec = sharedSpecs[i];
    const specErrs = validateDeclarativeMatcherSpec(spec, {
      existingSlugs: sharedSlugs,
      sourceLabel: `generated-matchers.ts[${i}] (${spec?.slug ?? "unknown"})`,
    });
    if (specErrs.length) throw new Error(specErrs.join("; "));
    if (typeof spec?.slug === "string" && spec.slug.trim()) sharedSlugs.add(spec.slug.trim());
  }
  const missingRepos = [];
  const results = [];

  for (const t of targets) {
    if (!t.exists) {
      missingRepos.push({ repo: t.repo, id: t.id, reason: "missing_local_checkout" });
      continue;
    }
    const scope = loadEffectiveRepoScope(t, effectiveWorkspaceDir, { templatesDir, cfgScopes, defaultOrg: settings.defaultOrg });
    const repoSpecs = loadRepoMatchers(t, { templatesDir, defaultOrg: settings.defaultOrg });
    const repoSlugs = new Set(sharedSlugs);
    for (let i = 0; i < repoSpecs.length; i++) {
      const spec = repoSpecs[i];
      const specErrs = validateDeclarativeMatcherSpec(spec, {
        existingSlugs: repoSlugs,
        sourceLabel: `${t.repo} matchers.json[${i}] (${spec?.slug ?? "unknown"})`,
      });
      if (specErrs.length) throw new Error(specErrs.join("; "));
      if (typeof spec?.slug === "string" && spec.slug.trim()) repoSlugs.add(spec.slug.trim());
    }
    const allSpecs = [...sharedSpecs, ...repoSpecs];

    let files = null;
    if (settings.mode === "diff") {
      const diffCheck = (deps.changedFilesForDiff ?? changedFilesForDiff)({
        repoDir: t.repoDir,
        diffRef: settings.diffRef,
        spawnFn,
        env,
      });
      if (!diffCheck.available) {
        missingRepos.push({ repo: t.repo, id: t.id, reason: diffCheck.reason });
        continue;
      }
      files = (diffCheck.files ?? []).filter((f) => isExistingRegularCheckoutFile(t.repoDir, f));
    }

    const r = preflightRepoMatches({
      repo: t.repo,
      id: t.id,
      repoDir: t.repoDir,
      files,
      scope,
      matchers: allSpecs,
      limit: settings.limit,
      isEligiblePath: isDeepsecEligiblePath,
      spawnFn,
      env,
    });
    results.push({
      ...r,
      hasCustomScope: scope.hasCustomScope,
      repoMatchersCount: repoSpecs.length,
    });
  }

  const totals = {
    reposChecked: results.length,
    missingReposCount: missingRepos.length,
    filesDiscovered: results.reduce((s, r) => s + r.filesDiscovered, 0),
    filesEligible: results.reduce((s, r) => s + r.filesEligible, 0),
    filesIgnoredByScope: results.reduce((s, r) => s + r.filesIgnoredByScope, 0),
    filesSelected: results.reduce((s, r) => s + (r.filesSelected ?? r.filesScanned), 0),
    filesScanned: results.reduce((s, r) => s + r.filesScanned, 0),
    priorityMatchedFiles: results.reduce((s, r) => s + r.priorityMatchedFiles, 0),
    matchedFilesCount: results.reduce((s, r) => s + r.matchedFilesCount, 0),
    totalCandidateHits: results.reduce((s, r) => s + r.totalCandidateHits, 0),
  };
  const gitProbeFailedRepos = results.filter((r) => (r.gitProbeIncompleteFiles?.length ?? 0) > 0);
  return {
    ok: missingRepos.length === 0 && gitProbeFailedRepos.length === 0,
    preflight: true,
    costUsd: 0,
    date: utcDateString(now),
    mode: settings.mode,
    sharedMatchersCount: sharedSpecs.length,
    sharedMatchersSource: sharedSource,
    ...(customSharedMatchersWarning ? { customSharedMatchersWarning } : {}),
    totals,
    results,
    missingRepos,
  };
}

export async function runDeepsecSweep({
  cfg = loadConfig(),
  now = new Date(),
  mode = null,
  diffRef = null,
  repos = null,
  agent = null,
  model = null,
  thinkingLevel = null,
  concurrency = null,
  limit = null,
  reinvestigate = null,
  maxCostUsd = null,
  maxDuration = null,
  minSeverity = null,
  modelAuth = ALLOWED_MODEL_AUTH,
  revalidate = true,
  report = true,
  emitCandidates = true,
  maxCandidates = 10,
  syncMatchers = false,
  workspaceDir = null,
  dryRun = false,
  deps = {},
} = {}) {
  const date = utcDateString(now);
  const settings = deepsecSettings(cfg, {
    mode,
    diffRef,
    repos,
    agent,
    model,
    thinkingLevel,
    concurrency,
    limit,
    reinvestigate,
    maxCostUsd,
    maxDuration,
    minSeverity,
    modelAuth,
    revalidate,
    report,
    workspaceDir,
  }, now);

  const reposRoot = deps.reposRoot ?? resolveReposRoot(cfg);
  const targets = resolveDeepsecTargets({ repos: settings.repos, reposRoot });
  const cleanWorkspaceDir = assertCleanWorkspaceDir(settings.workspaceDir, { reposRoot, targets });
  assertNoWorkspaceDotenv(cleanWorkspaceDir);

  const stateFile = deps.stateFile ?? DEEPSEC_STATE_FILE;
  const findingsFile = deps.findingsFile ?? DEEPSEC_FINDINGS_FILE;
  const lockFile = deps.lockFile ?? DEEPSEC_LOCK_FILE;
  const candidatesDir = deps.candidatesDir ?? CANDIDATES_DIR;
  const templatesDir = deps.templatesDir ?? join(ROOT, "templates", "deepsec");
  const cfgScopes = deps.cfgScopes ?? cfg?.deepsec?.scopes ?? null;
  const spawnFn = deps.spawnFn ?? runSyncInProcessGroup;
  const runnerFn = deps.runnerFn ?? defaultRunner;
  const writeBriefFn = deps.writeBrief ?? writeBrief;
  const newIdFn = deps.newId ?? newId;
  const rawEnv = deps.env ?? process.env;
  const env = deps.cleanEnv ?? cleanDeepsecEnv(rawEnv);

  const missingTargets = targets.filter((t) => !t.exists).map((t) => ({ repo: t.repo, id: t.id, reason: "missing_local_checkout" }));
  const availableTargets = targets.filter((t) => t.exists);
  const verifyAuthOpts = {
    agent: settings.agent,
    workspaceDir: cleanWorkspaceDir,
    repoDirs: availableTargets.map((t) => t.repoDir),
    env: rawEnv,
    cleanEnv: env,
    spawnFn,
    claudeBin: deps.claudeBin ?? null,
    codexBin: deps.codexBin ?? null,
  };
  const checkAuthFn = deps.verifyAgentAuth
    ?? (settings.agent === "codex" && deps.verifyCodexAuth ? deps.verifyCodexAuth : checkLocalAgentSubscriptionAuth);

  if (dryRun) {
    const wsPlan = ensureDeepsecWorkspace({
      workspaceDir: cleanWorkspaceDir,
      reposRoot,
      targets,
      agent: settings.agent,
      model: settings.model,
      thinkingLevel: settings.thinkingLevel,
      templatesDir,
      cfgScopes,
      defaultOrg: settings.defaultOrg,
      syncMatchers,
      dryRun: true,
    });
    const agentAuth = checkAuthFn(verifyAuthOpts);
    if (["api_key", "settings_override", "third_party"].includes(agentAuth?.mode)) {
      throw new Error(agentAuth.reason);
    }
    const binRes = (deps.resolveBin ?? resolveDeepsecBin)({ workspaceDir: cleanWorkspaceDir, env: rawEnv, spawnFn });
    const pkgRes = (deps.checkWorkspacePackage ?? checkDeepsecWorkspacePackage)(cleanWorkspaceDir);
    const plan = availableTargets.map((t) => {
      const exportFile = join(cleanWorkspaceDir, "exports", `${t.id}-${date}.json`);
      const scope = loadEffectiveRepoScope(t, cleanWorkspaceDir, { templatesDir, cfgScopes, defaultOrg: settings.defaultOrg });
      const diffCheck = settings.mode === "diff"
        ? (deps.changedFilesForDiff ?? changedFilesForDiff)({ repoDir: t.repoDir, diffRef: settings.diffRef, spawnFn, env })
        : { available: true, hasChanges: true, files: null, refUsed: null, reason: "full_sweep" };
      const diffPlan = settings.mode === "diff"
        ? planDiffSelection(t, diffCheck, { settings, scope, cleanWorkspaceDir, date, spawnFn, env })
        : null;
      const effectiveHasChanges = settings.mode === "diff" ? diffPlan.effectiveHasChanges : Boolean(diffCheck.hasChanges);
      const effectiveReason = settings.mode === "diff" ? diffPlan.effectiveReason : diffCheck.reason;
      const commands = effectiveHasChanges
        ? buildDeepsecCommands({
            mode: settings.mode,
            projectId: t.id,
            repoDir: t.repoDir,
            agent: settings.agent,
            model: settings.model,
            thinkingLevel: settings.thinkingLevel,
            concurrency: settings.concurrency,
            limit: settings.limit,
            reinvestigateWave: settings.reinvestigateWave,
            maxCostUsd: settings.maxCostUsd,
            maxDuration: settings.maxDuration,
            diffRef: diffCheck.refUsed ?? settings.diffRef,
            filesFrom: diffPlan?.filesFrom ?? null,
            noIgnore: Boolean(diffPlan?.noIgnore),
            revalidateManifest: diffPlan?.revalidateManifest ?? null,
            minSeverity: settings.minSeverity,
            revalidate: settings.revalidate,
            report: settings.report,
            exportFile,
          })
        : [];
      let dryFullAgentDiscovery = null;
      if (effectiveHasChanges && settings.mode === "diff" && diffPlan?.diffMainFiles?.length > 0 && diffPlan?.diffAgentFiles?.length > 0) {
        const procIdx = commands.findIndex((c) => c.step === "process");
        const agentFilesManifest = join(cleanWorkspaceDir, "exports", `${t.id}-${date}-agent-instructions.txt`);
        commands.splice(
          procIdx >= 0 ? procIdx + 1 : 0,
          0,
          buildAgentInstructionsProcessCmd({
            projectId: t.id,
            repoDir: t.repoDir,
            settings,
            agentInstructionFiles: diffPlan.diffAgentFiles,
            agentFilesManifest,
          }),
        );
      } else if (effectiveHasChanges && settings.mode === "full") {
        dryFullAgentDiscovery = findRepoAgentInstructionFiles(t.repoDir, scope.ignore, scope.priority, {
          spawnFn,
          env,
          literalPrefixes: scope.operatorPriorityPrefixes,
        });
        const dueFullAgentFiles = collectDueFullAgentInstructionFiles(cleanWorkspaceDir, t.id, {
          fullAgentFiles: dryFullAgentDiscovery.files,
          repoDir: t.repoDir,
          agent: settings.agent,
          reinvestigateWave: settings.reinvestigateWave,
        });
        if (dueFullAgentFiles.length > 0) {
          const procIdx = commands.findIndex((c) => c.step === "process");
          const agentFilesManifest = join(cleanWorkspaceDir, "exports", `${t.id}-${date}-agent-instructions.txt`);
          commands.splice(
            procIdx >= 0 ? procIdx + 1 : 0,
            0,
            buildAgentInstructionsProcessCmd({
              projectId: t.id,
              repoDir: t.repoDir,
              settings,
              agentInstructionFiles: dueFullAgentFiles,
              agentFilesManifest,
              conditional: true,
              conditionalReason: "depends on full scan discovery and remaining limit/duration budget",
            }),
          );
        }
      }
      const dryIncompleteAgentFiles = settings.mode === "diff"
        ? (diffPlan?.incompleteAgentFiles ?? [])
        : (dryFullAgentDiscovery?.failedFiles ?? []);
      return {
        repo: t.repo,
        id: t.id,
        repoDir: t.repoDir,
        wouldRun: effectiveHasChanges,
        reason: effectiveReason,
        refUsed: diffCheck.refUsed ?? null,
        changedFilesCount: diffPlan ? diffPlan.sortedDiffFiles.length : null,
        ...(diffPlan && diffPlan.ignoredByScopeCount > 0 ? { ignoredByScopeCount: diffPlan.ignoredByScopeCount } : {}),
        ...(diffPlan && diffPlan.priorityMatchedCount > 0 ? { priorityMatchedCount: diffPlan.priorityMatchedCount } : {}),
        ...(diffPlan && settings.limit !== null ? { selectedFilesCount: diffPlan.selectedDiffFiles.length, excludedByLimitCount: diffPlan.excludedByLimitCount } : {}),
        ...(dryIncompleteAgentFiles.length ? { incompleteAgentFiles: dryIncompleteAgentFiles } : {}),
        commands,
      };
    });
    return {
      at: now.toISOString(),
      date,
      dryRun: true,
      ok: true,
      status: "dry",
      mode: settings.mode,
      agent: settings.agent,
      modelAuth: settings.modelAuth,
      agentAuth,
      ...(settings.agent === "codex" ? { codexAuth: agentAuth } : {}),
      reinvestigateWave: settings.reinvestigateWave,
      maxCostUsd: settings.maxCostUsd,
      maxDuration: settings.maxDuration,
      workspaceDir: cleanWorkspaceDir,
      binaryAvailable: binRes.ok,
      binaryPath: binRes.bin,
      binaryReason: binRes.reason ?? null,
      workspacePackageAvailable: pkgRes.ok,
      workspacePackageReason: pkgRes.reason ?? null,
      workspacePlan: wsPlan,
      targets: plan,
      skippedRepos: missingTargets,
    };
  }

  // Acquire the exclusive sweep lock BEFORE mutating any shared workspace files.
  const lock = (deps.acquireLock ?? acquireLock)({ file: lockFile });
  if (!lock.release) {
    return { ok: false, locked: true, date, why: `another deepsec sweep holds the lock (pid ${lock.held?.pid ?? "?"})` };
  }

  try {
    assertNoWorkspaceDotenv(cleanWorkspaceDir);
    const agentAuth = checkAuthFn(verifyAuthOpts);
    if (!agentAuth?.ok) {
      throw new Error(agentAuth?.reason || `refusing local-only deepsec ${settings.agent} sweep: subscription auth verification failed`);
    }
    if (!availableTargets.length) {
      const res = {
        at: now.toISOString(),
        date,
        dryRun: false,
        ok: false,
        status: "no_local_checkouts",
        why: `none of the target repos are checked out under ${reposRoot}`,
        mode: settings.mode,
        agent: settings.agent,
        modelAuth: settings.modelAuth,
        workspaceDir: cleanWorkspaceDir,
        reposSwept: 0,
        findingsCount: 0,
        candidatesCount: 0,
        skippedRepos: missingTargets,
      };
      writeJsonAtomic(stateFile, res);
      return res;
    }

    const binRes = (deps.resolveBin ?? resolveDeepsecBin)({ workspaceDir: cleanWorkspaceDir, env: rawEnv, spawnFn });
    if (!binRes.ok) {
      const res = {
        at: now.toISOString(),
        date,
        dryRun: false,
        ok: false,
        status: "deepsec_binary_missing",
        why: binRes.reason,
        mode: settings.mode,
        agent: settings.agent,
        modelAuth: settings.modelAuth,
        workspaceDir: cleanWorkspaceDir,
        reposSwept: 0,
        findingsCount: 0,
        candidatesCount: 0,
        skippedRepos: missingTargets,
      };
      writeJsonAtomic(stateFile, res);
      return res;
    }

    const pkgRes = (deps.checkWorkspacePackage ?? checkDeepsecWorkspacePackage)(cleanWorkspaceDir);
    if (!pkgRes.ok) {
      const res = {
        at: now.toISOString(),
        date,
        dryRun: false,
        ok: false,
        status: "deepsec_package_missing",
        why: pkgRes.reason,
        mode: settings.mode,
        agent: settings.agent,
        modelAuth: settings.modelAuth,
        workspaceDir: cleanWorkspaceDir,
        reposSwept: 0,
        findingsCount: 0,
        candidatesCount: 0,
        skippedRepos: missingTargets,
      };
      writeJsonAtomic(stateFile, res);
      return res;
    }

    ensureDeepsecWorkspace({
      workspaceDir: cleanWorkspaceDir,
      reposRoot,
      targets,
      agent: settings.agent,
      model: settings.model,
      thinkingLevel: settings.thinkingLevel,
      templatesDir,
      cfgScopes,
      defaultOrg: settings.defaultOrg,
      syncMatchers,
      dryRun: false,
    });

    const nowMsFn = typeof deps.nowMs === "function" ? deps.nowMs : Date.now;
    const deadlineMs = nowMsFn() + settings.maxDurationMs;
    const ancestorCache = new Map();
    const diffTreeCache = new Map();
    const initialStore = readJsonOr(findingsFile, { findings: [] });
    const priorKeysByRepo = new Map();
    for (const pf of Array.isArray(initialStore?.findings) ? initialStore.findings : []) {
      if (!pf?.repo) continue;
      let entry = priorKeysByRepo.get(pf.repo);
      if (!entry) {
        entry = { ids: new Set(), identities: new Set() };
        priorKeysByRepo.set(pf.repo, entry);
      }
      if (pf.id) entry.ids.add(pf.id);
      if (pf.filePath && pf.vulnSlug && pf.title) entry.identities.add(findingIdentityKey(pf));
    }
    const repoResults = [];
    const sweptFindings = [];
    const resolvedFindingIds = new Set();
    const reconciledIdentityKeys = new Set();
    const fullReplacedRepos = new Set();
    const fullScopeByRepo = new Map();
    const diffFilesByRepo = new Map();
    const deletedInfoByRepo = new Map();
    const skippedRepos = [...missingTargets];

    for (const t of availableTargets) {
      const remainingMs = deadlineMs - nowMsFn();
      if (remainingMs <= 1000) {
        skippedRepos.push({ repo: t.repo, id: t.id, reason: "max_duration_reached" });
        continue;
      }

      const scope = loadEffectiveRepoScope(t, cleanWorkspaceDir, { templatesDir, cfgScopes, defaultOrg: settings.defaultOrg });
      let diffCheck = null;
      let diffPlan = null;
      if (settings.mode === "diff") {
        diffCheck = (deps.changedFilesForDiff ?? changedFilesForDiff)({ repoDir: t.repoDir, diffRef: settings.diffRef, spawnFn, env });
        const diffAvailable = diffCheck.available !== undefined
          ? Boolean(diffCheck.available)
          : !["no_base_ref", "git_diff_failed"].includes(diffCheck.reason);
        if (!diffAvailable) {
          repoResults.push({ repo: t.repo, id: t.id, status: "diff_unavailable", reason: diffCheck.reason, refUsed: diffCheck.refUsed ?? null, findingsCount: 0 });
          skippedRepos.push({ repo: t.repo, id: t.id, reason: diffCheck.reason });
          continue;
        }
        diffPlan = planDiffSelection(t, diffCheck, { settings, scope, cleanWorkspaceDir, date, spawnFn, env });
        if (!diffPlan.effectiveHasChanges) {
          if (diffPlan.incompleteAgentFiles?.length > 0) {
            repoResults.push({
              repo: t.repo,
              id: t.id,
              status: "incomplete",
              reason: "agent_instructions_incomplete",
              incompleteAgentFiles: [...diffPlan.incompleteAgentFiles],
              ...(diffCheck?.refUsed ? { refUsed: diffCheck.refUsed } : {}),
              findingsCount: 0,
            });
            continue;
          }
          // Do NOT add to fullReplacedRepos or diffFilesByRepo: skipped no-diff or
          // ignored-only repos preserve existing unresolved findings from prior sweeps.
          repoResults.push({ repo: t.repo, id: t.id, status: "clean_no_diff", reason: diffPlan.effectiveReason ?? "no_diff", refUsed: diffCheck.refUsed ?? null, findingsCount: 0 });
          continue;
        }
      }

      const effectiveDiffRef = diffCheck?.refUsed ?? settings.diffRef;
      const selectedDiffFiles = diffPlan ? diffPlan.selectedDiffFiles : null;
      const diffMainFiles = diffPlan ? diffPlan.diffMainFiles : [];
      const diffAgentFiles = diffPlan ? diffPlan.diffAgentFiles : [];
      const diffManifestFiles = diffPlan ? diffPlan.manifestFiles : selectedDiffFiles;
      const hasMixedDiffAgentPass = settings.mode === "diff" && diffMainFiles.length > 0 && diffAgentFiles.length > 0;
      const shouldVerifyDiffAgentsOnSinglePass = settings.mode === "diff" && diffAgentFiles.length > 0 && !hasMixedDiffAgentPass;
      const excludedByLimitCount = diffPlan ? diffPlan.excludedByLimitCount : 0;
      const filesFrom = diffPlan?.filesFrom ?? null;
      if (filesFrom && diffManifestFiles !== null) {
        assertWorkspaceWriteTarget(cleanWorkspaceDir, filesFrom);
        writeFileSync(filesFrom, diffManifestFiles.join("\n") + "\n");
      }
      const revalidateManifest = diffPlan?.revalidateManifest ?? null;
      if (revalidateManifest && selectedDiffFiles !== null) {
        assertWorkspaceWriteTarget(cleanWorkspaceDir, revalidateManifest);
        writeFileSync(revalidateManifest, JSON.stringify(selectedDiffFiles, null, 2) + "\n");
      }

      const exportFile = join(cleanWorkspaceDir, "exports", `${t.id}-${date}.json`);
      assertWorkspaceWriteTarget(cleanWorkspaceDir, exportFile);
      if (existsSync(exportFile)) unlinkSync(exportFile);
      const commands = buildDeepsecCommands({
        mode: settings.mode,
        projectId: t.id,
        repoDir: t.repoDir,
        agent: settings.agent,
        model: settings.model,
        thinkingLevel: settings.thinkingLevel,
        concurrency: settings.concurrency,
        limit: settings.limit,
        reinvestigateWave: settings.reinvestigateWave,
        maxCostUsd: settings.maxCostUsd,
        maxDuration: settings.maxDuration,
        diffRef: effectiveDiffRef,
        filesFrom,
        noIgnore: Boolean(diffPlan?.noIgnore),
        revalidateManifest,
        minSeverity: settings.minSeverity,
        revalidate: settings.revalidate,
        report: settings.report,
        exportFile,
      });

      assertNoWorkspaceDotenv(cleanWorkspaceDir);
      assertCleanWorkspaceSubtree(cleanWorkspaceDir);
      let repoFailed = null;
      const fullAgentDiscovery = settings.mode === "full"
        ? findRepoAgentInstructionFiles(t.repoDir, scope.ignore, scope.priority, {
          spawnFn,
          env,
          literalPrefixes: scope.operatorPriorityPrefixes,
        })
        : { files: [], failedFiles: [], probeError: null };
      const fullAgentFiles = fullAgentDiscovery.files;
      const incompleteAgentFiles = settings.mode === "diff"
        ? [...(diffPlan?.incompleteAgentFiles ?? [])]
        : [...fullAgentDiscovery.failedFiles];
      let agentDeferredByDeadline = false;
      let revalDeferredByDeadline = false;
      let processDeferredByDeadline = false;
      let allocatedAgentFiles = [];
      const deletedCommitMap = new Map();
      const confirmedRenameMap = new Map();
      const carriedRenameDestPaths = new Set();
      let renamesCarriedForward = false;
      const carriedRenameKeys = new Set();
      const stepStatuses = [];
      const beforeAllProcessSnap = snapshotDeepsecProcessedFiles(cleanWorkspaceDir, t.id);
      let combinedAllProcessStdout = "";
      const ensureRenamesCarriedForward = () => {
        if (renamesCarriedForward) return;
        renamesCarriedForward = true;
        const missingPaths = new Set();
        for (const rec of walkDeepsecFileRecords(cleanWorkspaceDir, t.id)) {
          const norm = String(rec?.filePath ?? "").trim().replace(/^\.\//, "");
          if (norm && isSafeCheckoutFilePath(t.repoDir, norm) && lstatSafe(join(t.repoDir, norm)) === null) {
            missingPaths.add(norm);
          }
        }
        for (const sf of initialStore?.findings ?? []) {
          if (!sf || sf.repo !== t.repo) continue;
          const norm = String(sf.filePath ?? "").trim().replace(/^\.\//, "");
          if (norm && isSafeCheckoutFilePath(t.repoDir, norm) && lstatSafe(join(t.repoDir, norm)) === null) {
            missingPaths.add(norm);
          }
        }
        const headShaNow = (missingPaths.size > 0 || confirmedRenameMap.size > 0)
          ? readRepoGitHeadSha(t.repoDir, { spawnFn, env })
          : null;
        if (missingPaths.size > 0) {
          const revMap = readFindingRevisions(cleanWorkspaceDir, t.id);
          const baselines = collectFindingBaselineRevsByPath(initialStore?.findings, revMap, t.repo);
          const removals = findConfirmedGitHeadRemovals(t.repoDir, [...missingPaths], {
            workspaceDir: cleanWorkspaceDir,
            projectId: t.id,
            headSha: headShaNow,
            confirmedOnly: settings.mode === "diff",
            discoverRenames: true,
            baselineRevsByPath: baselines,
            deadlineMs,
            nowMsFn,
            spawnFn,
            env,
            cache: ancestorCache,
            diffTreeCache,
          });
          for (const [removedPath, delSha] of removals.deletions) deletedCommitMap.set(removedPath, delSha);
          for (const [renamedPath, renInfo] of removals.renames) confirmedRenameMap.set(renamedPath, renInfo);
        }
        for (const destPath of carryForwardRenamedFindings({
          workspaceDir: cleanWorkspaceDir,
          projectId: t.id,
          repo: t.repo,
          repoDir: t.repoDir,
          scope,
          confirmedRenameMap,
          deletedCommitMap,
          initialFindings: initialStore?.findings,
          now,
          findingRevMap: readFindingRevisions(cleanWorkspaceDir, t.id),
          carriedKeys: carriedRenameKeys,
          currentHead: headShaNow,
          spawnFn,
          env,
          cache: ancestorCache,
        })) {
          carriedRenameDestPaths.add(destPath);
        }
      };
      const scopeCappedFullRevalidate = settings.mode === "full" && settings.limit !== null && settings.revalidate;
      const needsProcessSnapshot = scopeCappedFullRevalidate || (settings.mode === "full" && settings.limit !== null && fullAgentFiles.length > 0);
      let fullAllowedRevalManifest = null;
      const startHeadSha = readRepoGitHeadSha(t.repoDir, { spawnFn, env });
      const beforeRecordFindingsSnap = snapshotDeepsecFileRecordFindings(cleanWorkspaceDir, t.id, { repo: t.repo });
      let beforeProcessSnapshot = null;
      let beforeMainAttemptedCount = 0;
      let beforeAgentSnapshot = null;
      const runProcessIdsInRun = new Set();
      let lastProcessStdout = "";
      const skipIfModelDeadlineExpired = (cmd) => {
        if (!cmd?.usesModel || deadlineMs - nowMsFn() > 1000) return false;
        if (cmd.isAgentInstructionsPass && Array.isArray(cmd.agentInstructionFiles)) {
          for (const relPath of cmd.agentInstructionFiles) {
            if (!incompleteAgentFiles.includes(relPath)) incompleteAgentFiles.push(relPath);
          }
          agentDeferredByDeadline = true;
          finalizeCappedFullRevalidateManifest({
            scopeCappedFullRevalidate,
            cleanWorkspaceDir,
            projectId: t.id,
            beforeProcessSnapshot,
            combinedStdout: lastProcessStdout,
            commands,
            fullAllowedRevalManifest,
            date,
          });
        } else if (cmd.step === "revalidate") {
          revalDeferredByDeadline = true;
        } else {
          processDeferredByDeadline = true;
        }
        stepStatuses.push({ step: cmd.step, status: 0, ok: true, skipped: "max_duration_reached" });
        return true;
      };
      for (let cmdIdx = 0; cmdIdx < commands.length; cmdIdx++) {
        const cmd = commands[cmdIdx];
        if (cmd.step === "revalidate") {
          ensureRenamesCarriedForward();
        }
        if (skipIfModelDeadlineExpired(cmd)) continue;
        if (cmd.step === "revalidate") {
          const incompleteSet = new Set(incompleteAgentFiles);
          const hasUncappedFullRevalManifest = settings.mode === "full" && settings.limit === null && carriedRenameDestPaths.size > 0 && cmd.args.includes("--manifest");
          if (incompleteSet.size > 0 || hasUncappedFullRevalManifest || (settings.mode === "diff" && revalidateManifest && Array.isArray(selectedDiffFiles))) {
            const manifestFlagIdx = cmd.args.indexOf("--manifest");
            const activeManifest = manifestFlagIdx >= 0 ? cmd.args[manifestFlagIdx + 1] : null;
            if (activeManifest && existsSync(activeManifest)) {
              const rawList = readJsonOr(activeManifest, []);
              const filteredList = (Array.isArray(rawList) ? rawList : []).filter((f) => !incompleteSet.has(f));
              const fullAllowedAgentSet = new Set(fullAgentFiles);
              const extraUncappedCarried = settings.mode === "full" && settings.limit === null
                ? [...carriedRenameDestPaths].filter((f) =>
                    !incompleteSet.has(f) &&
                    isExistingRegularCheckoutFile(t.repoDir, f) &&
                    isDeepsecEligiblePath(f) &&
                    !matchesAnyGlob(f, scope.ignore) &&
                    !isInsideNestedGitRepo(t.repoDir, f) &&
                    (!isAgentInstructionPath(f) || fullAllowedAgentSet.has(f)),
                  )
                : [];
              const nextList = extraUncappedCarried.length > 0
                ? sortFilesByPriority([...new Set([...filteredList, ...extraUncappedCarried])], scope.priority, { literalPrefixes: scope.operatorPriorityPrefixes })
                : filteredList;
              if (nextList.length === 0) {
                stepStatuses.push({ step: "revalidate", status: 0, ok: true, skipped: "no_covered_files" });
                continue;
              }
              if (nextList.length !== rawList.length || nextList.some((v, idx) => v !== rawList[idx])) {
                assertWorkspaceWriteTarget(cleanWorkspaceDir, activeManifest);
                writeJsonAtomic(activeManifest, nextList);
              }
            } else if (settings.mode === "full" && incompleteSet.size > 0) {
              const allRecs = walkDeepsecFileRecords(cleanWorkspaceDir, t.id);
              const fullAllowedAgentSet = new Set(fullAgentFiles);
              const coveredReval = sortFilesByPriority(
                filterDeepsecEligiblePaths(allRecs.map((rec) => rec.filePath), { ignoreGlobs: scope.ignore })
                  .filter((f) =>
                    isExistingRegularCheckoutFile(t.repoDir, f) &&
                    !isInsideNestedGitRepo(t.repoDir, f) &&
                    (!isAgentInstructionPath(f) || (fullAllowedAgentSet.has(f) && !incompleteSet.has(f))),
                  ),
                scope.priority,
                { literalPrefixes: scope.operatorPriorityPrefixes },
              );
              if (coveredReval.length === 0) {
                stepStatuses.push({ step: "revalidate", status: 0, ok: true, skipped: "no_covered_files" });
                continue;
              }
              const excludeInstrManifest = fullAllowedRevalManifest ?? join(cleanWorkspaceDir, "exports", `${t.id}-${date}-full-revalidate-allow.json`);
              assertWorkspaceWriteTarget(cleanWorkspaceDir, excludeInstrManifest);
              writeJsonAtomic(excludeInstrManifest, coveredReval);
              cmd.args.push("--manifest", excludeInstrManifest);
            }
          }
        }
        if (cmd.usesModel) {
          // Re-verify subscription auth, absence of workspace dotenv files, and
          // clean state subtrees immediately before EVERY model-calling subprocess
          // so credential changes between admission/scan/process/revalidate fail
          // closed before model I/O.
          assertNoWorkspaceDotenv(cleanWorkspaceDir);
          assertCleanWorkspaceSubtree(cleanWorkspaceDir);
          const stepAuth = checkAuthFn(verifyAuthOpts);
          if (!stepAuth?.ok) {
            throw new Error(stepAuth?.reason || `refusing local-only deepsec ${settings.agent} ${cmd.step}: subscription auth verification failed`);
          }
        }
        if (cmd.step === "process" && !cmd.isAgentInstructionsPass && needsProcessSnapshot) {
          beforeProcessSnapshot = snapshotDeepsecProcessedFiles(cleanWorkspaceDir, t.id);
          if (settings.limit !== null) {
            const manifestIdx = cmd.args.indexOf("--manifest");
            const manifestPaths = manifestIdx >= 0 && existsSync(cmd.args[manifestIdx + 1])
              ? new Set(readJsonOr(cmd.args[manifestIdx + 1], []))
              : null;
            const dueMainRecords = walkDeepsecFileRecords(cleanWorkspaceDir, t.id).filter((rec) => {
              const p = String(rec.filePath ?? "").trim();
              if (!p) return false;
              if (manifestPaths && !manifestPaths.has(p)) return false;
              if (!isExistingRegularCheckoutFile(t.repoDir, p) || isInsideNestedGitRepo(t.repoDir, p)) return false;
              return isDeepsecMainFileDue(rec, {
                agent: settings.agent,
                reinvestigateWave: settings.reinvestigateWave,
              });
            });
            const limitFlagIdx = cmd.args.indexOf("--limit");
            const cmdLimit = limitFlagIdx >= 0 && Number.isFinite(Number(cmd.args[limitFlagIdx + 1]))
              ? Number(cmd.args[limitFlagIdx + 1])
              : settings.limit;
            beforeMainAttemptedCount = Math.min(cmdLimit, dueMainRecords.length);
          }
        }
        if (cmd.step === "process" && (cmd.isAgentInstructionsPass || shouldVerifyDiffAgentsOnSinglePass)) {
          beforeAgentSnapshot = snapshotDeepsecProcessedFiles(cleanWorkspaceDir, t.id);
        }
        if (skipIfModelDeadlineExpired(cmd)) continue;
        const stepTimeout = Math.max(2000, deadlineMs - nowMsFn());
        const r = runnerFn(binRes.bin, cmd.args, { cwd: cleanWorkspaceDir, env, timeoutMs: stepTimeout });
        const status = r.status ?? (r.error || r.signal ? -1 : 0);
        const directFindingsExit = Boolean(cmd.allowDirectFindingsExitOne && status === 1 && isDirectFindingsExit(r));
        const acceptable = status === 0 || directFindingsExit;
        stepStatuses.push({ step: cmd.step, status, ok: acceptable });
        const reconcileAgentPass = (targetFiles, beforeSnap, stdoutText) => {
          const completedAgentFiles = resolveCompletedAgentFilesForPass(cleanWorkspaceDir, t.id, {
            beforeSnapshot: beforeSnap ?? new Map(),
            requestedFiles: targetFiles,
            stdout: stdoutText,
          });
          recordCompletedAgentInstructionWave(cleanWorkspaceDir, t.id, {
            agent: settings.agent,
            reinvestigateWave: settings.reinvestigateWave,
            files: completedAgentFiles,
            repoDir: t.repoDir,
          });
          const completedSet = new Set(completedAgentFiles);
          const failedAgentFiles = targetFiles.filter((relPath) => !completedSet.has(relPath));
          if (settings.mode === "full") {
            recordAgentInstructionAttemptOutcomes(cleanWorkspaceDir, t.id, {
              agent: settings.agent,
              reinvestigateWave: settings.reinvestigateWave,
              completedFiles: completedAgentFiles,
              failedFiles: failedAgentFiles,
              repoDir: t.repoDir,
            });
          }
          for (const relPath of failedAgentFiles) {
            if (!incompleteAgentFiles.includes(relPath)) {
              incompleteAgentFiles.push(relPath);
            }
          }
          return { completedAgentFiles, failedAgentFiles };
        };
        if (!acceptable) {
          const detail = (r.stderr || r.stdout || r.error?.message || `exit ${status}`).trim().split("\n")[0].slice(0, 200);
          if (cmd.isAgentInstructionsPass && Array.isArray(cmd.agentInstructionFiles) && cmd.agentInstructionFiles.length > 0) {
            reconcileAgentPass(cmd.agentInstructionFiles, beforeAgentSnapshot, r.stdout ?? "");
            ensureRenamesCarriedForward();
            finalizeCappedFullRevalidateManifest({
              scopeCappedFullRevalidate,
              cleanWorkspaceDir,
              projectId: t.id,
              beforeProcessSnapshot,
              combinedStdout: lastProcessStdout,
              commands,
              fullAllowedRevalManifest,
              date,
            });
            continue;
          }
          repoFailed = `${cmd.step} failed (${detail})`;
          break;
        }
        if (cmd.step === "process") {
          combinedAllProcessStdout = `${combinedAllProcessStdout}\n${r.stdout ?? ""}`;
          const runMatch = /^Processing complete\.\s+Run:\s+(\S+)/im.exec(stripAnsi(r.stdout ?? ""));
          if (runMatch?.[1]?.trim()) runProcessIdsInRun.add(runMatch[1].trim());
          const checkedAgentFiles = cmd.isAgentInstructionsPass && Array.isArray(cmd.agentInstructionFiles)
            ? cmd.agentInstructionFiles
            : (shouldVerifyDiffAgentsOnSinglePass ? diffAgentFiles : null);
          if (checkedAgentFiles?.length) {
            reconcileAgentPass(checkedAgentFiles, beforeAgentSnapshot, r.stdout ?? "");
          }
        }
        if (cmd.step === "scan" && settings.mode === "full") {
          // Enforce current existence, eligibility, ignore globs, AND completed
          // instruction-wave records over persisted FileRecords so deleted files or
          // files excluded/already-audited cannot consume --limit or trigger revalidation.
          const allRecords = walkDeepsecFileRecords(cleanWorkspaceDir, t.id);
          const scanHeadSha = readRepoGitHeadSha(t.repoDir, { spawnFn, env });
          const missingSafePaths = [];
          for (const rec of allRecords) {
            const norm = String(rec?.filePath ?? "").trim().replace(/^\.\//, "");
            if (!norm) continue;
            if (isSafeCheckoutFilePath(t.repoDir, norm) && lstatSafe(join(t.repoDir, norm)) === null) {
              missingSafePaths.push(norm);
            }
          }
          const scanFindingRevMap = readFindingRevisions(cleanWorkspaceDir, t.id);
          const scanBaselineRevsByPath = collectFindingBaselineRevsByPath(
            initialStore?.findings,
            scanFindingRevMap,
            t.repo,
          );
          const scanRemovals = findConfirmedGitHeadRemovals(t.repoDir, [...new Set(missingSafePaths)], {
            workspaceDir: cleanWorkspaceDir,
            projectId: t.id,
            headSha: scanHeadSha,
            baselineRevsByPath: scanBaselineRevsByPath,
            deadlineMs,
            nowMsFn,
            spawnFn,
            env,
            cache: ancestorCache,
            diffTreeCache,
          });
          for (const [removedPath, delSha] of scanRemovals.deletions) {
            deletedCommitMap.set(removedPath, delSha);
          }
          for (const [renamedPath, renInfo] of scanRemovals.renames) {
            confirmedRenameMap.set(renamedPath, renInfo);
          }
          const { verified: recordedWaveSet, stale: staleWaveSet } = readRecordedAgentInstructionFiles(cleanWorkspaceDir, t.id, {
            agent: settings.agent,
            reinvestigateWave: settings.reinvestigateWave,
            repoDir: t.repoDir,
          });
          const failedWaveSet = readFailedAgentInstructionAttempts(cleanWorkspaceDir, t.id, {
            agent: settings.agent,
            reinvestigateWave: settings.reinvestigateWave,
            repoDir: t.repoDir,
          });
          if (allRecords.length > 0) {
            const eligibleFiles = filterDeepsecEligiblePaths(
              allRecords.map((rec) => rec.filePath),
              { ignoreGlobs: scope.ignore },
            ).filter((f) => isExistingRegularCheckoutFile(t.repoDir, f) && !isInsideNestedGitRepo(t.repoDir, f));
            let eligibleForMainProcess = eligibleFiles.filter((f) => !recordedWaveSet.has(f) && !isAgentInstructionPath(f));
            const recordsByPath = new Map(
              allRecords.map((rec) => [String(rec.filePath ?? "").trim(), rec]),
            );
            const dueAgentForBudget = settings.limit !== null
              ? fullAgentFiles.filter((relPath) =>
                !recordedWaveSet.has(relPath) &&
                (staleWaveSet.has(relPath) || isAgentInstructionFileDue(recordsByPath.get(relPath), {
                  agent: settings.agent,
                  reinvestigateWave: settings.reinvestigateWave,
                })))
              : [];
            if (settings.limit !== null && dueAgentForBudget.length > 0) {
              const dueMainForBudget = eligibleForMainProcess.filter((p) =>
                isExistingRegularCheckoutFile(t.repoDir, p) &&
                isDeepsecMainFileDue(recordsByPath.get(p), {
                  agent: settings.agent,
                  reinvestigateWave: settings.reinvestigateWave,
                }),
              );
              const freshDueAgent = dueAgentForBudget.filter((f) => !failedWaveSet.has(f));
              const deferredDueAgent = dueAgentForBudget.filter((f) => failedWaveSet.has(f));
              const prioritizedTop = [
                ...sortFilesByPriority(
                  [...dueMainForBudget, ...freshDueAgent],
                  scope.priority,
                  { literalPrefixes: scope.operatorPriorityPrefixes },
                ),
                ...sortFilesByPriority(
                  deferredDueAgent,
                  scope.priority,
                  { literalPrefixes: scope.operatorPriorityPrefixes },
                ),
              ].slice(0, settings.limit);
              const allocatedMain = prioritizedTop.filter((p) => !isAgentInstructionPath(p));
              allocatedAgentFiles = prioritizedTop.filter(isAgentInstructionPath);
              const allocatedSet = new Set(allocatedAgentFiles);
              for (const relPath of deferredDueAgent) {
                if (!allocatedSet.has(relPath) && !incompleteAgentFiles.includes(relPath)) {
                  incompleteAgentFiles.push(relPath);
                }
              }
              if (allocatedAgentFiles.length > 0 && allocatedMain.length < dueMainForBudget.length) {
                if (allocatedMain.length === 0) {
                  eligibleForMainProcess = [];
                } else {
                  // Keep all eligible main files through the boundary scope-priority tier so DeepSec
                  // preserves its own matcher-hit ranking over tied candidates with the remaining limit.
                  const maxAllocatedRank = Math.max(
                    ...allocatedMain.map((f) =>
                      priorityRankOf(f, scope.priority, { literalPrefixes: scope.operatorPriorityPrefixes }),
                    ),
                  );
                  eligibleForMainProcess = eligibleForMainProcess.filter(
                    (f) => priorityRankOf(f, scope.priority, { literalPrefixes: scope.operatorPriorityPrefixes }) <= maxAllocatedRank,
                  );
                  const remainingMainLimit = Math.max(1, settings.limit - allocatedAgentFiles.length);
                  const procCmd = commands.find((c) => c.step === "process" && !c.isAgentInstructionsPass);
                  const limitIdx = procCmd ? procCmd.args.indexOf("--limit") : -1;
                  if (procCmd && limitIdx >= 0 && limitIdx + 1 < procCmd.args.length) {
                    procCmd.args[limitIdx + 1] = String(remainingMainLimit);
                  }
                }
              }
            }
            if (eligibleForMainProcess.length < allRecords.length) {
              const orderedEligible = sortFilesByPriority(eligibleForMainProcess, scope.priority);
              const fullManifest = join(cleanWorkspaceDir, "exports", `${t.id}-${date}-full-manifest.json`);
              assertWorkspaceWriteTarget(cleanWorkspaceDir, fullManifest);
              writeFileSync(fullManifest, JSON.stringify(orderedEligible, null, 2) + "\n");
              const procCmd = commands.find((c) => c.step === "process" && !c.isAgentInstructionsPass);
              if (procCmd && !procCmd.args.includes("--manifest")) {
                procCmd.args.push("--manifest", fullManifest);
              }
            }
            const allowedRevalFiles = sortFilesByPriority(
              [...new Set([...eligibleFiles.filter((f) => !isAgentInstructionPath(f)), ...fullAgentFiles])],
              scope.priority,
            );
            const fullAgentSet = new Set(fullAgentFiles);
            const hasDisallowedRecord = eligibleFiles.length < allRecords.length ||
              allRecords.some((rec) => isAgentInstructionPath(rec.filePath) && !fullAgentSet.has(String(rec.filePath ?? "").trim()));
            if (hasDisallowedRecord) {
              fullAllowedRevalManifest = join(cleanWorkspaceDir, "exports", `${t.id}-${date}-full-revalidate-allow.json`);
              assertWorkspaceWriteTarget(cleanWorkspaceDir, fullAllowedRevalManifest);
              writeFileSync(fullAllowedRevalManifest, JSON.stringify(allowedRevalFiles, null, 2) + "\n");
              if (settings.limit === null && settings.revalidate) {
                const revalCmd = commands.find((c) => c.step === "revalidate");
                if (revalCmd && !revalCmd.args.includes("--manifest")) {
                  revalCmd.args.push("--manifest", fullAllowedRevalManifest);
                }
              }
            }
          }
        }
        if (cmd.step === "process" && !cmd.isAgentInstructionsPass) {
          lastProcessStdout = r.stdout ?? "";
          let queuedInstructionFiles = [];
          if (settings.mode === "full" && fullAgentFiles.length > 0) {
            const mainProcessed = needsProcessSnapshot
              ? detectProcessedFilesForRun(cleanWorkspaceDir, t.id, beforeProcessSnapshot, lastProcessStdout)
              : [];
            const mainProcessedSet = new Set(mainProcessed);
            const { verified: recordedWaveSet, stale: staleWaveSet } = readRecordedAgentInstructionFiles(cleanWorkspaceDir, t.id, {
              agent: settings.agent,
              reinvestigateWave: settings.reinvestigateWave,
              repoDir: t.repoDir,
            });
            const failedWaveSet = readFailedAgentInstructionAttempts(cleanWorkspaceDir, t.id, {
              agent: settings.agent,
              reinvestigateWave: settings.reinvestigateWave,
              repoDir: t.repoDir,
            });
            const dueAgentFiles = collectDueFullAgentInstructionFiles(cleanWorkspaceDir, t.id, {
              fullAgentFiles,
              repoDir: t.repoDir,
              agent: settings.agent,
              reinvestigateWave: settings.reinvestigateWave,
              excludedPaths: mainProcessedSet,
            });
            const dueAgentSet = new Set(dueAgentFiles);
            const allocatedSet = new Set(allocatedAgentFiles);
            const orderedDueAgentFiles = allocatedAgentFiles.length > 0
              ? [...allocatedAgentFiles.filter((f) => dueAgentSet.has(f)), ...dueAgentFiles.filter((f) => !allocatedSet.has(f))]
              : [
                  ...dueAgentFiles.filter((f) => !failedWaveSet.has(f)),
                  ...dueAgentFiles.filter((f) => failedWaveSet.has(f)),
                ];
            const mainConsumedCount = Math.max(mainProcessed.length, beforeMainAttemptedCount);
            const remainingBudget = settings.limit !== null ? Math.max(0, settings.limit - mainConsumedCount) : orderedDueAgentFiles.length;
            queuedInstructionFiles = orderedDueAgentFiles.slice(0, remainingBudget);
          } else if (hasMixedDiffAgentPass) {
            queuedInstructionFiles = diffAgentFiles;
          }
          if (queuedInstructionFiles.length > 0) {
            if (deadlineMs - nowMsFn() <= 1000) {
              for (const relPath of queuedInstructionFiles) {
                if (!incompleteAgentFiles.includes(relPath)) incompleteAgentFiles.push(relPath);
              }
              agentDeferredByDeadline = true;
            } else {
              const agentFilesManifest = join(cleanWorkspaceDir, "exports", `${t.id}-${date}-agent-instructions.txt`);
              assertWorkspaceWriteTarget(cleanWorkspaceDir, agentFilesManifest);
              writeFileSync(agentFilesManifest, queuedInstructionFiles.join("\n") + "\n");
              const agentCmd = buildAgentInstructionsProcessCmd({
                projectId: t.id,
                repoDir: t.repoDir,
                settings,
                agentInstructionFiles: queuedInstructionFiles,
                agentFilesManifest,
              });
              commands.splice(cmdIdx + 1, 0, agentCmd);
              continue;
            }
          }
        }
        if (cmd.step === "process" && scopeCappedFullRevalidate) {
          ensureRenamesCarriedForward();
          // Scope forced revalidation in capped `--full --limit N` sweeps strictly
          // to the files actually processed in this pass so older highest-severity
          // findings never starve newly processed files across repeated capped runs.
          // When 0 files were processed, keep non-forced drainage filtered to
          // currently eligible files if excluded FileRecords exist.
          const combinedStdout = cmd.isAgentInstructionsPass ? `${lastProcessStdout}\n${r.stdout ?? ""}` : (r.stdout ?? "");
          finalizeCappedFullRevalidateManifest({
            scopeCappedFullRevalidate,
            cleanWorkspaceDir,
            projectId: t.id,
            beforeProcessSnapshot,
            combinedStdout,
            commands,
            fullAllowedRevalManifest,
            date,
          });
        }
      }

      if (repoFailed) {
        repoResults.push({ repo: t.repo, id: t.id, status: "failed", error: repoFailed, steps: stepStatuses, findingsCount: 0 });
        continue;
      }

      let rawExport = [];
      if (existsSync(exportFile)) {
        try {
          rawExport = JSON.parse(readFileSync(exportFile, "utf8"));
        } catch (e) {
          repoResults.push({ repo: t.repo, id: t.id, status: "failed", error: `invalid export JSON: ${e.message}`, steps: stepStatuses, findingsCount: 0 });
          continue;
        }
      }

      const sweepHeadSha = readRepoGitHeadSha(t.repoDir, { spawnFn, env });
      const { active: partitionedActive, resolved } = partitionDeepsecFindings(rawExport, { repo: t.repo, projectId: t.id, mode: settings.mode, agent: settings.agent, now });
      const storedMissingPaths = Array.isArray(initialStore?.findings)
        ? initialStore.findings
          .filter((f) => f && f.repo === t.repo)
          .map((f) => String(f.filePath ?? "").trim().replace(/^\.\//, ""))
        : [];
      const exportMissingPaths = [
        ...new Set(
          [
            ...partitionedActive.map((a) => String(a.filePath ?? "").trim().replace(/^\.\//, "")),
            ...storedMissingPaths,
          ].filter((norm) => norm && !deletedCommitMap.has(norm) && isSafeCheckoutFilePath(t.repoDir, norm) && lstatSafe(join(t.repoDir, norm)) === null),
        ),
      ];
      if (exportMissingPaths.length > 0) {
        const exportFindingRevMap = readFindingRevisions(cleanWorkspaceDir, t.id);
        const exportBaselineRevsByPath = collectFindingBaselineRevsByPath(
          [...(Array.isArray(initialStore?.findings) ? initialStore.findings : []), ...partitionedActive],
          exportFindingRevMap,
          t.repo,
        );
        const exportRemovals = findConfirmedGitHeadRemovals(t.repoDir, exportMissingPaths, {
          workspaceDir: cleanWorkspaceDir,
          projectId: t.id,
          headSha: sweepHeadSha,
          confirmedOnly: settings.mode === "diff",
          discoverRenames: true,
          baselineRevsByPath: exportBaselineRevsByPath,
          deadlineMs,
          nowMsFn,
          spawnFn,
          env,
          cache: ancestorCache,
          diffTreeCache,
        });
        for (const [removedPath, delSha] of exportRemovals.deletions) {
          deletedCommitMap.set(removedPath, delSha);
        }
        for (const [renamedPath, renInfo] of exportRemovals.renames) {
          confirmedRenameMap.set(renamedPath, renInfo);
        }
        if (!renamesCarriedForward && confirmedRenameMap.size > 0) {
          renamesCarriedForward = true;
          for (const destPath of carryForwardRenamedFindings({
            workspaceDir: cleanWorkspaceDir,
            projectId: t.id,
            repo: t.repo,
            repoDir: t.repoDir,
            scope,
            confirmedRenameMap,
            deletedCommitMap,
            initialFindings: [...(Array.isArray(initialStore?.findings) ? initialStore.findings : []), ...partitionedActive],
            now,
            findingRevMap: exportFindingRevMap,
            carriedKeys: carriedRenameKeys,
            currentHead: sweepHeadSha,
            spawnFn,
            env,
            cache: ancestorCache,
          })) {
            carriedRenameDestPaths.add(destPath);
          }
        }
      }
      let afterRecordFindingsSnap = null;
      const freshVerifiedDestIds = new Set();
      if ((sweepHeadSha && (!startHeadSha || startHeadSha === sweepHeadSha) && (partitionedActive.length > 0 || resolved.length > 0)) || confirmedRenameMap.size > 0) {
        afterRecordFindingsSnap = snapshotDeepsecFileRecordFindings(cleanWorkspaceDir, t.id, { repo: t.repo });
      }
      if (sweepHeadSha && (!startHeadSha || startHeadSha === sweepHeadSha) && (partitionedActive.length > 0 || resolved.length > 0)) {
        const priorRepoKeys = priorKeysByRepo.get(t.repo);
        const existingFindingRevMap = readFindingRevisions(cleanWorkspaceDir, t.id);
        const currentSha256ByPath = new Map();
        const currentFileSha256 = (normPath) => {
          if (currentSha256ByPath.has(normPath)) return currentSha256ByPath.get(normPath);
          let hash = null;
          if (isSafeCheckoutFilePath(t.repoDir, normPath) && isExistingRegularCheckoutFile(t.repoDir, normPath)) {
            try {
              hash = sha256File(join(t.repoDir, normPath)).toLowerCase();
            } catch {
              hash = null;
            }
          }
          currentSha256ByPath.set(normPath, hash);
          return hash;
        };

        const candidateRevFindings = [];
        for (const a of partitionedActive) {
          const normPath = String(a.filePath ?? "").trim().replace(/^\.\//, "");
          if (!normPath || !isExistingRegularCheckoutFile(t.repoDir, normPath)) continue;
          const idKey = findingIdentityKey(a);
          const beforeEntry = beforeRecordFindingsSnap.get(a.id) ?? beforeRecordFindingsSnap.get(idKey);
          const afterEntry = afterRecordFindingsSnap.get(a.id) ?? afterRecordFindingsSnap.get(idKey);
          const isCarriedInSweep = carriedRenameKeys.has(a.id) || carriedRenameKeys.has(idKey);
          const isNewInRun = !isCarriedInSweep && !(priorRepoKeys?.ids.has(a.id) || priorRepoKeys?.identities.has(idKey) || beforeEntry);
          const isRevalidationConfirmed = Boolean(
            afterEntry &&
            afterEntry.isActive &&
            afterEntry.isConfirmedVerdict &&
            (!beforeEntry || beforeEntry.revalDigest !== afterEntry.revalDigest),
          );
          const isProducedInCurrentRun = Boolean(
            afterEntry?.isActive &&
            afterEntry.producedByRunId &&
            afterEntry.producedByRunId !== beforeEntry?.producedByRunId &&
            runProcessIdsInRun.has(afterEntry.producedByRunId),
          );
          const existingIdRevs = existingFindingRevMap.get(a.id) ?? existingFindingRevMap.get(idKey);
          const hasExistingRevs = Array.isArray(existingIdRevs) && existingIdRevs.length > 0;
          const hasConfirmedVerdictBaseline = Boolean(
            !hasExistingRevs &&
            !isCarriedInSweep &&
            afterEntry?.isActive &&
            afterEntry?.isConfirmedVerdict &&
            (!beforeEntry?.fileHash || currentFileSha256(normPath) === beforeEntry.fileHash),
          );
          if (isNewInRun || isProducedInCurrentRun || isRevalidationConfirmed || hasConfirmedVerdictBaseline) {
            candidateRevFindings.push({ a, normPath, idKey });
          }
        }
        for (const r of resolved) {
          const normPath = String(r.filePath ?? "").trim().replace(/^\.\//, "");
          if (!normPath || !isExistingRegularCheckoutFile(t.repoDir, normPath)) continue;
          const idKey = findingIdentityKey(r);
          const beforeEntry = beforeRecordFindingsSnap.get(r.id) ?? beforeRecordFindingsSnap.get(idKey);
          const afterEntry = afterRecordFindingsSnap.get(r.id) ?? afterRecordFindingsSnap.get(idKey);
          const isFreshlyResolved = Boolean(
            afterEntry &&
            !afterEntry.isActive &&
            afterEntry.revalDigest !== "null" &&
            (!beforeEntry || beforeEntry.revalDigest !== afterEntry.revalDigest),
          );
          if (isFreshlyResolved) {
            candidateRevFindings.push({ a: r, normPath, idKey });
          }
        }
        const cleanAtHeadPaths = findCleanHeadMatchingPaths(
          t.repoDir,
          candidateRevFindings.map((c) => c.normPath),
          { spawnFn, env },
        );
        const revKeys = [];
        for (const { a, normPath, idKey } of candidateRevFindings) {
          if (cleanAtHeadPaths.has(normPath)) {
            freshVerifiedDestIds.add(a.id);
            revKeys.push(a.id, idKey);
          }
        }
        recordFindingRevisions(cleanWorkspaceDir, t.id, revKeys, sweepHeadSha);
      }
      const hasIncompleteCoverage = incompleteAgentFiles.length > 0 || revalDeferredByDeadline || processDeferredByDeadline;
      const repoFullScope = settings.mode === "full" && settings.limit === null && !hasIncompleteCoverage
        ? { repoDir: t.repoDir, ignore: scope.ignore, allowedAgentFiles: new Set(fullAgentFiles) }
        : null;
      const incompleteSetForExamine = new Set(incompleteAgentFiles);
      const repoDiffExamined = settings.mode === "diff" && Array.isArray(selectedDiffFiles) && !processDeferredByDeadline
        ? new Set(selectedDiffFiles.filter((f) => !incompleteSetForExamine.has(f)))
        : null;
      const findingRevMap = readFindingRevisions(cleanWorkspaceDir, t.id);
      const activeSignaturesByPath = new Map();
      const resolvedSignaturesByPath = new Map();
      for (const a of partitionedActive) addSignatureToPathMap(activeSignaturesByPath, a.filePath, a, { findingRevMap, freshIds: freshVerifiedDestIds });
      for (const r of resolved) addSignatureToPathMap(resolvedSignaturesByPath, r.filePath, r, { findingRevMap, freshIds: freshVerifiedDestIds });
      const normalized = [];
      let deletedRetiredCount = 0;
      const retirementContext = {
        repoDir: t.repoDir,
        deletedCommits: deletedCommitMap,
        confirmedRenames: confirmedRenameMap,
        activeSignaturesByPath,
        resolvedSignaturesByPath,
        findingRevMap,
        currentHead: sweepHeadSha,
        spawnFn,
        env,
        cache: ancestorCache,
      };
      for (const a of partitionedActive) {
        if (isFindingRetiredByDeletion(a, retirementContext)) {
          resolvedFindingIds.add(a.id);
          reconciledIdentityKeys.add(findingIdentityKey(a));
          deletedRetiredCount++;
          continue;
        }
        normalized.push(a);
        reconciledIdentityKeys.add(findingIdentityKey(a));
      }
      for (const r of resolved) {
        resolvedFindingIds.add(r.id);
        reconciledIdentityKeys.add(findingIdentityKey(r));
      }
      if ((deletedCommitMap.size > 0 || confirmedRenameMap.size > 0) && sweepHeadSha) {
        deletedInfoByRepo.set(t.repo, {
          repoDir: t.repoDir,
          deletedCommits: deletedCommitMap,
          confirmedRenames: confirmedRenameMap,
          activeSignaturesByPath,
          resolvedSignaturesByPath,
          findingRevMap,
          currentHead: sweepHeadSha,
        });
      }
      if (settings.mode === "full" && sweepHeadSha) {
        recordAuditedGitRevision(cleanWorkspaceDir, t.id, sweepHeadSha);
      }
      if (repoFullScope) {
        fullReplacedRepos.add(t.repo);
        fullScopeByRepo.set(t.repo, repoFullScope);
      } else if (repoDiffExamined) {
        diffFilesByRepo.set(t.repo, repoDiffExamined);
      }
      sweptFindings.push(...normalized);
      repoResults.push({
        repo: t.repo,
        id: t.id,
        status: hasIncompleteCoverage ? "incomplete" : "ok",
        ...(hasIncompleteCoverage ? {
          reason: (agentDeferredByDeadline || revalDeferredByDeadline || processDeferredByDeadline)
            ? "max_duration_reached"
            : "agent_instructions_incomplete",
          incompleteAgentFiles,
        } : {}),
        ...(diffCheck?.refUsed ? { refUsed: diffCheck.refUsed } : {}),
        ...(excludedByLimitCount > 0 ? { selectedFilesCount: selectedDiffFiles.length, excludedByLimitCount } : {}),
        steps: stepStatuses,
        exportFile,
        findingsCount: normalized.length,
        ...(resolved.length + deletedRetiredCount > 0 ? { resolvedCount: resolved.length + deletedRetiredCount } : {}),
      });
    }

    const priorStore = readJsonOr(findingsFile, { findings: [] });
    const sweptById = new Map(sweptFindings.map((f) => [f.id, f]));
    const retained = (Array.isArray(priorStore?.findings) ? priorStore.findings : []).filter((f) => {
      if (!f || !f.repo) return false;
      if (sweptById.has(f.id)) return false;
      if (resolvedFindingIds.has(f.id)) return false;
      if (f.filePath && f.vulnSlug && f.title && reconciledIdentityKeys.has(findingIdentityKey(f))) return false;
      const normFilePath = f.filePath ? String(f.filePath).trim().replace(/^\.\//, "") : "";
      const repoDelInfo = deletedInfoByRepo.get(f.repo);
      if (repoDelInfo && isFindingRetiredByDeletion(f, { ...repoDelInfo, spawnFn, env, cache: ancestorCache })) return false;
      if (fullReplacedRepos.has(f.repo)) {
        const fullScope = fullScopeByRepo.get(f.repo);
        const isUncoveredByScope = Boolean(
          fullScope &&
          normFilePath &&
          !isPathCoveredByFullScope(fullScope, normFilePath),
        );
        if (!isUncoveredByScope) return false;
      }
      const sweptFiles = diffFilesByRepo.get(f.repo);
      if (sweptFiles && f.filePath && sweptFiles.has(f.filePath)) return false;
      return true;
    });
    const mergedFindings = [...retained, ...sweptFindings].sort(
      (a, b) => (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0) || String(a.id).localeCompare(String(b.id)),
    );

    const bySeverity = {};
    const byRepo = {};
    for (const f of mergedFindings) {
      bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
      byRepo[f.repo] = (byRepo[f.repo] ?? 0) + 1;
    }

    writeJsonAtomic(findingsFile, {
      version: 1,
      updatedAt: now.toISOString(),
      mode: settings.mode,
      agent: settings.agent,
      modelAuth: settings.modelAuth,
      workspaceDir: cleanWorkspaceDir,
      counts: { total: mergedFindings.length, swept: sweptFindings.length, bySeverity, byRepo },
      findings: mergedFindings,
    });

    const candidates = buildDeepsecGuardCandidates(sweptFindings, { date, maxCandidates, minSeverity: settings.minSeverity });
    const writtenCandidates = [];
    let removedCandidates = [];
    if (emitCandidates) {
      mkdirSync(candidatesDir, { recursive: true });
      for (const c of candidates) {
        const file = join(candidatesDir, `${c.id}.json`);
        writeFileSync(file, JSON.stringify(c, null, 2) + "\n");
        writtenCandidates.push({ id: c.id, file, priority: c.priority, repo: c.repos[0], where: c.where });
      }
      const examinedRepos = new Set(repoResults.filter((r) => r.status === "ok").map((r) => r.repo));
      const reconciled = reconcileDeepsecCandidates({
        candidatesDir,
        examinedRepos,
        mergedFindings,
        date,
      });
      removedCandidates = reconciled.removed;
    }

    const failedRepos = repoResults.filter((r) => r.status === "failed");
    const unavailableRepos = repoResults.filter((r) => r.status === "diff_unavailable");
    const incompleteInstructionRepos = repoResults.filter((r) => r.status === "incomplete" || (r.incompleteAgentFiles?.length ?? 0) > 0);
    const durationSkippedRepos = skippedRepos.filter((s) => s.reason === "max_duration_reached");
    const completedRepos = repoResults.filter((r) => r.status === "ok" || r.status === "clean_no_diff");
    const briefText = renderDeepsecBriefMarkdown({ settings, repoResults, findings: sweptFindings, candidates, skippedRepos });
    const brief = writeBriefFn({
      ticket: { id: newIdFn(), lane: "deepsec", repo: ROOT, date },
      decision: { provider: null, primary: "local", reasons: ["machine-local CLI allotment (--model-auth local); zero API gateway billing"] },
      model: `local-cli/${settings.agent}${settings.model ? `:${settings.model}` : ""}`,
      usage: { input: 0, cachedInput: 0, output: 0 },
      costUsd: 0,
      text: briefText,
      extra: {
        deterministic: false,
        localCli: true,
        mode: settings.mode,
        agent: settings.agent,
        reposSwept: completedRepos.length,
        failedReposCount: failedRepos.length,
        unavailableReposCount: unavailableRepos.length,
        incompleteInstructionReposCount: incompleteInstructionRepos.length,
        durationSkippedCount: durationSkippedRepos.length,
        findingsCount: sweptFindings.length,
      },
      ...(deps.runsDir ? { runsDir: deps.runsDir } : {}),
    });

    const hasIncomplete = unavailableRepos.length > 0 || durationSkippedRepos.length > 0 || incompleteInstructionRepos.length > 0 || completedRepos.length === 0;
    const ok = failedRepos.length === 0 && !hasIncomplete;
    const status = failedRepos.length > 0
      ? "partial_failure"
      : (hasIncomplete ? "incomplete" : (sweptFindings.length ? "findings" : "clean"));
    const whyParts = [];
    if (failedRepos.length) whyParts.push(`${failedRepos.length} repo sweep(s) failed: ${failedRepos.map((r) => r.repo).join(", ")}`);
    if (unavailableRepos.length) whyParts.push(`${unavailableRepos.length} repo(s) had unavailable git diff: ${unavailableRepos.map((r) => `${r.repo} (${r.reason})`).join(", ")}`);
    if (incompleteInstructionRepos.length) whyParts.push(`${incompleteInstructionRepos.length} repo(s) had omitted/refused instruction audits: ${incompleteInstructionRepos.map((r) => `${r.repo} (${(r.incompleteAgentFiles ?? []).join(", ")}${r.reason === "max_duration_reached" ? "; max_duration_reached" : ""})`).join(", ")}`);
    if (durationSkippedRepos.length) whyParts.push(`${durationSkippedRepos.length} repo(s) skipped due to max_duration_reached: ${durationSkippedRepos.map((r) => r.repo).join(", ")}`);
    if (!whyParts.length && completedRepos.length === 0) whyParts.push("0 repo(s) completed");
    const result = {
      at: now.toISOString(),
      date,
      dryRun: false,
      ok,
      status,
      why: whyParts.length ? whyParts.join("; ") : null,
      mode: settings.mode,
      agent: settings.agent,
      modelAuth: settings.modelAuth,
      reinvestigateWave: settings.reinvestigateWave,
      maxCostUsd: settings.maxCostUsd,
      maxDuration: settings.maxDuration,
      workspaceDir: cleanWorkspaceDir,
      reposSwept: completedRepos.length,
      findingsCount: sweptFindings.length,
      totalStoredFindingsCount: mergedFindings.length,
      candidatesCount: writtenCandidates.length,
      candidates: writtenCandidates,
      removedCandidatesCount: removedCandidates.length,
      removedCandidates,
      briefDir: brief.dir,
      verdict: brief.verdictLine,
      repoResults,
      skippedRepos,
    };
    writeJsonAtomic(stateFile, result);
    return result;
  } finally {
    lock.release();
  }
}
