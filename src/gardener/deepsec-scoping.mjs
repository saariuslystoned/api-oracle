// Scoping, template linting, custom-matcher compilation checks, and zero-cost
// regex-only preflight for DeepSec.
import { runSyncInProcessGroup } from "../process-group.mjs";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const REQUIRED_INFO_SECTIONS = [
  "What this codebase does",
  "Auth shape",
  "Threat model",
  "Project-specific patterns to flag",
  "Known false-positives",
];

export const DEFAULT_DEEPSEC_IGNORE_GLOBS = [
  "test/**",
  "tests/**",
  "**/__tests__/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/fixtures/**",
  "**/testserver/**",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/bun.lock",
  "**/bun.lockb",
  "proof/**",
  "docs/proof/**",
  "docs/research/**",
  ".grilltrack/**",
  ".changeset/**",
  "dist/**",
  "build/**",
  "coverage/**",
];

export const DEFAULT_DEEPSEC_PRIORITY_PATTERNS = [
  "src/**/auth*",
  "src/**/session*",
  "src/**/checkout*",
  "src/**/webhook*",
  "src/plugin.ts",
  "src/worker.ts",
  "src/entry.ts",
  ".github/workflows/*.yml",
  ".github/workflows/*.yaml",
  "bin/*.mjs",
];

// Complete built-in matcher slug inventory from deepsec@2.3.16 (`createDefaultRegistry().slugs()`)
// so custom declarative matchers can never silently shadow built-in scanners.
const KNOWN_BUILTIN_DEEPSEC_SLUGS = new Set([
  "auth-bypass", "missing-auth", "xss", "rce", "sql-injection", "ssrf", "path-traversal",
  "secrets-exposure", "insecure-crypto", "open-redirect", "public-endpoint", "service-entry-point",
  "webhook-handler", "iam-permissions", "server-action", "unsafe-redirect", "dangerous-html",
  "jwt-handling", "env-exposure", "rate-limit-bypass", "cross-tenant-id", "secret-in-fallback",
  "secret-in-log", "url-regex-validation", "git-provider-url-injection", "cron-secret-check",
  "use-server-export", "nextjs-middleware-only-auth", "lua-string-concat-url", "lua-ngx-exec",
  "lua-shared-dict-poisoning", "lua-regex-bypass", "lua-crypto-weakness", "go-http-handler",
  "go-ssrf", "go-command-injection", "cache-key-poisoning", "secret-env-var", "unverified-lookup",
  "catch-all-route-auth", "server-action-no-auth", "oauth-flow", "security-behind-flag",
  "page-data-fetch", "spread-operator-injection", "non-atomic-operation", "debug-endpoint",
  "postmessage-origin", "algorithm-confusion", "object-injection", "env-var-as-bool",
  "response-header-leak", "cors-wildcard", "unsafe-deserialization", "page-without-auth-fetch",
  "unsafe-json-in-html", "all-route-handlers", "all-server-actions", "nextjs-middleware",
  "catchall-router", "agent-tool-definition", "dev-auth-bypass", "streaming-endpoint",
  "expensive-api-abuse", "process-env-access", "missing-await", "sensitive-data-in-traces",
  "cache-key-scope", "non-atomic-read-delete", "test-header-bypass", "event-handler-mismatch",
  "error-message-leak", "dockerfile-from-mutable-tag", "dockerfile-curl-pipe-unverified",
  "dockerfile-run-as-root", "crypto-usage", "secrets-plaintext-exposure", "k8s-secret-reference",
  "k8s-secrets-init-container", "proto-rpc-surface", "connectrpc-handler-impl",
  "unix-socket-listener", "sandbox-runtime-script", "go-embed-asset", "github-workflow-security",
  "tf-iam-wildcard", "tf-public-ingress", "tf-encryption-missing", "tf-secret-in-data",
  "tf-module-unpinned", "tf-iac-surface", "framework-untrusted-fetch", "framework-internal-header",
  "framework-server-action", "framework-image-optimizer", "framework-edge-sandbox",
  "agentic-untrusted-prompt-input", "drizzle-raw-sql", "soql-injection", "snowflake-bigquery-sql",
  "mcp-tool-handler", "slack-signing-verification", "drizzle-mass-assignment",
  "session-cookie-config", "zod-passthrough-mass-assignment", "untrusted-redirect-following",
  "agent-loop-no-cap", "prompt-leaks-system-prompt", "fs-write-symlink-boundary", "prisma-raw-sql",
  "trpc-public-procedure", "js-express-route", "js-fastify-route", "js-nestjs-controller",
  "js-hono-route", "js-koa-route", "js-hapi-route", "js-remix-route", "js-sveltekit-route",
  "js-nuxt-route", "js-astro-endpoint", "js-solidstart-action", "js-graphql-resolver",
  "js-socketio-handler", "js-bullmq-processor", "js-bun-serve", "js-deno-route",
  "js-workers-fetch", "php-laravel-route", "php-symfony-controller", "php-slim-route",
  "php-yii-controller", "php-cakephp-controller", "php-codeigniter-controller",
  "php-wordpress-rest", "php-drupal-controller", "php-magento-controller", "py-django-view",
  "py-fastapi-route", "py-flask-route", "py-starlette-route", "py-aiohttp-route",
  "py-tornado-handler", "py-sanic-route", "py-bottle-route", "py-falcon-resource",
  "py-celery-task", "py-airflow-dag", "rb-rails-controller", "rb-sinatra-route",
  "rb-grape-endpoint", "rb-hanami-action", "rb-roda-route", "go-gin-route", "go-echo-route",
  "go-fiber-route", "go-chi-route", "go-gorilla-route", "go-buffalo-route", "go-cobra-command",
  "rs-actix-route", "rs-axum-route", "rs-rocket-route", "rs-warp-filter", "rs-tide-route",
  "rs-poem-route", "rs-tonic-grpc", "rs-lambda-runtime", "jvm-spring-controller",
  "jvm-ktor-route", "jvm-micronaut-controller", "jvm-jaxrs-resource", "dotnet-aspnet-controller",
  "dotnet-minimal-api", "dotnet-razor-pages", "dotnet-azure-function", "ex-phoenix-controller",
  "cr-kemal-route", "clj-ring-handler", "erl-cowboy-handler", "swift-vapor-route",
  "dart-shelf-handler", "apex-rest-resource", "lambda-aws-handler", "gcp-cloud-function",
  "azure-function-handler", "android-manifest-export", "ios-url-scheme", "js-sql-raw",
  "js-nosql-injection", "py-sql-raw", "py-nosql-injection", "jvm-sql-raw", "php-sql-raw",
  "rb-sql-raw", "go-sql-raw", "rs-sql-raw", "dotnet-sql-raw",
]);
const ALLOWED_MATCHER_NOISE_TIERS = new Set(["precise", "normal", "noisy"]);
const ALLOWED_MATCHER_FLAGS = new Set(["i", "m", "im"]);
const KEBAB_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_REGEX_LENGTH = 500;
const MAX_GLOB_LENGTH = 240;
const MAX_EXAMPLE_LENGTH = 10_000;
const MAX_PREFLIGHT_FILE_BYTES = 512 * 1024;
const PREFLIGHT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  "coverage",
  ".turbo",
  "vendor",
]);

function normalizeRelPath(raw) {
  let rel = String(raw ?? "").trim().replaceAll("\\", "/");
  if (rel.startsWith("./")) rel = rel.slice(2);
  return rel;
}

function normalizeGlobPattern(raw) {
  let pat = String(raw ?? "").trim();
  if (pat.startsWith("./")) pat = pat.slice(2);
  return pat;
}

function expandBraces(pattern) {
  let open = -1;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "\\" && i + 1 < pattern.length) {
      i++;
      continue;
    }
    if (pattern[i] === "{") {
      open = i;
      break;
    }
  }
  if (open === -1) return [pattern];
  let depth = 0;
  let close = -1;
  for (let i = open; i < pattern.length; i++) {
    if (pattern[i] === "\\" && i + 1 < pattern.length) {
      i++;
      continue;
    }
    if (pattern[i] === "{") depth++;
    else if (pattern[i] === "}") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return [pattern];
  const prefix = pattern.slice(0, open);
  const inner = pattern.slice(open + 1, close);
  const suffix = pattern.slice(close + 1);
  // Split top-level alternatives only, or expand numeric/alpha `{start..end}` ranges (matching minimatch).
  const parts = [];
  let cur = "";
  let subDepth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      cur += ch + inner[++i];
      continue;
    }
    if (ch === "{") subDepth++;
    else if (ch === "}") subDepth--;
    if (ch === "," && subDepth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  if (parts.length === 1 && !inner.includes("{")) {
    const numRange = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(inner);
    const charRange = !numRange ? /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(inner) : null;
    if (numRange) {
      const start = Number(numRange[1]);
      const end = Number(numRange[2]);
      const stepAbs = numRange[3] !== undefined ? Math.abs(Number(numRange[3])) : 1;
      if (stepAbs > 0) {
        const dir = end >= start ? 1 : -1;
        const zeroPad = /^0\d+$/.test(numRange[1]) || /^0\d+$/.test(numRange[2])
          ? Math.max(numRange[1].length, numRange[2].length)
          : 0;
        const expandedRange = [];
        for (let v = start; dir > 0 ? v <= end : v >= end; v += dir * stepAbs) {
          expandedRange.push(zeroPad ? String(v).padStart(zeroPad, "0") : String(v));
          if (expandedRange.length > 128) throw new Error(`brace expansion exceeds limit for glob: ${pattern}`);
        }
        parts.splice(0, 1, ...expandedRange);
      }
    } else if (charRange) {
      const start = charRange[1].charCodeAt(0);
      const end = charRange[2].charCodeAt(0);
      const stepAbs = charRange[3] !== undefined ? Math.abs(Number(charRange[3])) : 1;
      if (stepAbs > 0 && (charRange[1] <= "Z") === (charRange[2] <= "Z")) {
        const dir = end >= start ? 1 : -1;
        const expandedRange = [];
        for (let c = start; dir > 0 ? c <= end : c >= end; c += dir * stepAbs) {
          expandedRange.push(String.fromCharCode(c));
          if (expandedRange.length > 128) throw new Error(`brace expansion exceeds limit for glob: ${pattern}`);
        }
        parts.splice(0, 1, ...expandedRange);
      }
    }
  }
  const out = [];
  for (const rawPart of parts) {
    for (const part of expandBraces(rawPart)) {
      for (const tail of expandBraces(suffix)) {
        out.push(`${prefix}${part}${tail}`);
        if (out.length > 128) {
          throw new Error(`brace expansion exceeds limit for glob: ${pattern}`);
        }
      }
    }
  }
  return out;
}

function findMatchingParen(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === "(") depth++;
    else if (str[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const POSIX_CHAR_CLASSES = Object.freeze({
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  ascii: "\\x00-\\x7F",
  blank: " \\t",
  cntrl: "\\x00-\\x1F\\x7F",
  digit: "0-9",
  graph: "\\x21-\\x7E",
  lower: "a-z",
  print: "\\x20-\\x7E",
  punct: "!\"#$%&'()*+,\\-./:;<=>?@\\[\\\\\\]^_`{|}~",
  space: " \\t\\r\\n\\v\\f",
  upper: "A-Z",
  word: "0-9A-Za-z_",
  xdigit: "0-9A-Fa-f",
});

function splitExtglobAlternatives(inner) {
  const parts = [];
  let cur = "";
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    if (ch === "|" && depth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

function singleGlobToRegexSource(glob, extDepth = 0) {
  if (extDepth > 4) {
    throw new Error(`extglob nesting exceeds limit for glob: ${glob}`);
  }
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "\\" && i + 1 < glob.length) {
      const next = glob[++i];
      out += "^$.*+?()[]\\{}|".includes(next) ? `\\${next}` : next;
      continue;
    }
    if ("@?*+!".includes(ch) && glob[i + 1] === "(") {
      const closeIdx = findMatchingParen(glob, i + 1);
      if (closeIdx > i + 1) {
        const inner = glob.slice(i + 2, closeIdx);
        const alts = splitExtglobAlternatives(inner).map((alt) => singleGlobToRegexSource(alt, extDepth + 1));
        const union = `(?:${alts.join("|")})`;
        if (ch === "!") {
          const nextSlash = glob.indexOf("/", closeIdx + 1);
          const segTail = nextSlash === -1 ? glob.slice(closeIdx + 1) : glob.slice(closeIdx + 1, nextSlash);
          const tailRe = segTail ? singleGlobToRegexSource(segTail, extDepth + 1) : "";
          out += `(?:(?!${union}${tailRe}(?:/|$))[^/]*${tailRe})`;
          i = closeIdx + segTail.length;
        } else {
          if (ch === "@") out += union;
          else if (ch === "?") out += `${union}?`;
          else if (ch === "*") out += `${union}*`;
          else if (ch === "+") out += `${union}+`;
          i = closeIdx;
        }
        continue;
      }
    }
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        const prevIsBoundary = i === 0 || glob[i - 1] === "/";
        const nextCh = glob[i + 2];
        const nextIsBoundary = nextCh === undefined || nextCh === "/";
        if (prevIsBoundary && nextIsBoundary) {
          if (nextCh === "/") {
            out += "(?:.*/)?";
            i += 2;
          } else {
            out += ".*";
            i += 1;
          }
        } else {
          // Embedded `**` (e.g. `src/**.json`) is single-segment only, matching minimatch/DeepSec.
          out += "[^/]*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[") {
      let j = i + 1;
      let negated = false;
      if (glob[j] === "!" || glob[j] === "^") {
        negated = true;
        j++;
      }
      if (glob[j] === "]") {
        j++;
      }
      let closeIdx = -1;
      while (j < glob.length) {
        if (glob[j] === "[" && glob[j + 1] === ":") {
          const posixEnd = glob.indexOf(":]", j + 2);
          if (posixEnd !== -1) {
            j = posixEnd + 2;
            continue;
          }
        }
        if (glob[j] === "\\" && j + 1 < glob.length) {
          j += 2;
          continue;
        }
        if (glob[j] === "]") {
          closeIdx = j;
          break;
        }
        j++;
      }
      if (closeIdx <= i + 1) {
        throw new Error(`unclosed or empty character class in glob: ${glob}`);
      }
      const rawInner = glob.slice(i + 1 + (negated ? 1 : 0), closeIdx);
      if (!rawInner) {
        throw new Error(`unclosed or empty character class in glob: ${glob}`);
      }
      let compiledClass = "";
      for (let k = 0; k < rawInner.length; k++) {
        if (rawInner[k] === "[" && rawInner[k + 1] === ":") {
          const posixEnd = rawInner.indexOf(":]", k + 2);
          if (posixEnd !== -1) {
            const clsName = rawInner.slice(k + 2, posixEnd);
            const clsChars = POSIX_CHAR_CLASSES[clsName];
            if (!clsChars) {
              throw new Error(`unsupported POSIX character class [:${clsName}:] in glob: ${glob}`);
            }
            compiledClass += clsChars;
            k = posixEnd + 1;
            continue;
          }
        }
        const c = rawInner[k];
        if (c === "\\") {
          if (k + 1 < rawInner.length) {
            compiledClass += `\\${rawInner[++k]}`;
          } else {
            compiledClass += "\\\\";
          }
        } else if (c === "]") {
          compiledClass += "\\]";
        } else if (c === "[") {
          compiledClass += "\\[";
        } else if (negated && c === "/") {
          // Negated glob bracket classes must not match path separators (`/`).
        } else {
          compiledClass += c;
        }
      }
      if (negated) {
        out += compiledClass ? `[^/${compiledClass}]` : `[^/]`;
      } else {
        out += `(?!/)[${compiledClass}]`;
      }
      i = closeIdx;
    } else if ("^$.|+()\\{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return extDepth === 0 ? `^${out}$` : out;
}

export function compileGlobToRegExp(pattern) {
  const norm = normalizeGlobPattern(pattern);
  const expanded = expandBraces(norm);
  if (expanded.length === 1) {
    return new RegExp(singleGlobToRegexSource(expanded[0]));
  }
  return new RegExp(`(?:${expanded.map((g) => singleGlobToRegexSource(g)).join("|")})`);
}

export function matchesGlob(relPath, pattern) {
  const normPath = normalizeRelPath(relPath);
  if (!normPath) return false;
  return compileGlobToRegExp(pattern).test(normPath);
}

export function matchesAnyGlob(relPath, patterns = []) {
  const normPath = normalizeRelPath(relPath);
  if (!normPath) return false;
  for (const p of patterns ?? []) {
    if (matchesGlob(normPath, p)) return true;
  }
  return false;
}

function validateGlobSafety(rawPattern, { allowEscapes = false, requireAlnum = true } = {}) {
  if (typeof rawPattern !== "string") return "must be a string";
  const pattern = rawPattern.trim();
  if (!pattern) return "must be a non-empty string";
  if (pattern.length > MAX_GLOB_LENGTH) return `must be at most ${MAX_GLOB_LENGTH} characters`;
  if (/[\x00-\x1f\x7f]/.test(pattern)) return "must not contain control characters";
  if (!allowEscapes && pattern.includes("\\")) return "must use forward slashes";
  if (allowEscapes && /(?:^|[^\\])(?:\\\\)*\\$/.test(pattern)) return "must not end with a dangling backslash";
  if (pattern.startsWith("!") || pattern.startsWith("#")) return "negated and comment globs are not supported";
  if (pattern.startsWith("/") || /^[A-Za-z]:[/\\]/.test(pattern)) return "must be relative to the repository root";
  if (pattern.split("/").some((part) => part === ".." || part === ".")) {
    return "must not contain traversal segments";
  }
  const braceGroups = pattern.match(/\{/g)?.length ?? 0;
  const braceAlternatives = pattern.match(/,/g)?.length ?? 0;
  const stars = pattern.match(/\*/g)?.length ?? 0;
  if (braceGroups > 3 || braceAlternatives > 16 || stars > 12) {
    return "is too complex to compile safely";
  }
  if (/^(?:\*|\*\*|\*\*\/\*+\/?|\*\*\/\*\*\/?)$/.test(pattern)) {
    return "is too broad; constrain it by directory, filename, or extension";
  }
  if (requireAlnum ? !/[A-Za-z0-9]/.test(pattern) : !/[^\s*?/{}()[\],\\!]/.test(pattern)) {
    return "is too broad; include a literal directory, filename, or extension";
  }
  let regex;
  try {
    regex = compileGlobToRegExp(pattern);
  } catch (error) {
    return error instanceof Error ? `is not a valid glob: ${error.message}` : "is not a valid glob";
  }
  const breadthProbes = ["README.md", "src/index.ts", ".env", "deep/a/config.yaml"];
  if (breadthProbes.every((file) => regex.test(file))) {
    return "is too broad; constrain it by directory, filename, or extension";
  }
  return null;
}

// Mirrors deepsec@2.3.16 `globSafetyError` so offline checks catch anything
// `compileDeclarativeMatchers` or path scoping would reject.
export function globSafetyError(rawPattern) {
  return validateGlobSafety(rawPattern, { allowEscapes: false, requireAlnum: true });
}

// Persisted DeepSec project `ignorePaths` / `priorityPaths` support escaped glob
// characters (e.g. `src/app/\[id\]/**`) and non-alphanumeric project config
// globs accepted by DeepSec itself (e.g. `**/.*`).
export function persistedGlobSafetyError(rawPattern) {
  return validateGlobSafety(rawPattern, { allowEscapes: true, requireAlnum: false });
}

export function regexSafetyError(source) {
  if (typeof source !== "string" || source.length === 0) return "must be a non-empty string";
  if (source.length > MAX_REGEX_LENGTH) return `must be at most ${MAX_REGEX_LENGTH} characters`;
  if (source.includes("\0")) return "must not contain NUL bytes";
  if (/\\[1-9]/.test(source) || /\\k[<{]/.test(source)) return "backreferences are not supported";
  if (/\(\?<([=!])/.test(source)) return "lookbehind assertions are not supported";
  const atom = String.raw`(?:\\.|\[[^\]]*\]|[^()[\]\\])`;
  const nestedQuantifier = new RegExp(
    String.raw`\((?:${atom})*(?:[*+]|\{\d+(?:,\d*)?\})(?:${atom})*\)\s*(?:[*+]|\{\d+(?:,\d*)?\})`,
  );
  if (nestedQuantifier.test(source)) return "nested quantifiers are not supported";
  const quantifiedAlternation = new RegExp(
    String.raw`\((?:${atom})*\|(?:${atom})*\)\s*(?:[*+]|\{\d+(?:,\d*)?\})`,
  );
  if (quantifiedAlternation.test(source)) return "quantified alternations are not supported";
  if (/(?:\.\*|\.\+)[^|\n]{0,80}(?:\.\*|\.\+)/.test(source)) {
    return "multiple wildcard repetitions are not supported";
  }
  for (const match of source.matchAll(/\{(\d+)(?:,(\d*))?\}/g)) {
    const upper = match[2] === undefined ? Number(match[1]) : Number(match[2] || match[1]);
    if (upper > 1000) return "repeat counts greater than 1000 are not supported";
  }
  try {
    const regex = new RegExp(source);
    if (regex.test("")) return "must not match an empty string";
  } catch (error) {
    return error instanceof Error ? `is not a valid regular expression: ${error.message}` : "is invalid";
  }
  return null;
}

const GLOB_META_RE = /[*?{[\]]|[@+!]\(/;

export function hasPriorityGlobSyntax(rawPattern) {
  return GLOB_META_RE.test(normalizeRelPath(rawPattern));
}

export function matchesPriorityPattern(relPath, rawPattern, { literalPrefix = false } = {}) {
  const normPath = normalizeRelPath(relPath);
  const pattern = normalizeGlobPattern(rawPattern);
  if (!normPath || !pattern) return false;
  if (pattern.endsWith("/")) return normPath.startsWith(pattern);
  if (literalPrefix) return normPath.startsWith(pattern);
  if (!GLOB_META_RE.test(pattern)) {
    return normPath === pattern || normPath.startsWith(`${pattern}/`);
  }
  return compileGlobToRegExp(pattern).test(normPath);
}

export function priorityRankOf(file, priorityPatterns = [], { literalPrefixes = [] } = {}) {
  const patterns = Array.isArray(priorityPatterns) ? priorityPatterns.filter(Boolean) : [];
  if (!patterns.length) return 0;
  const prefixSet = new Set((literalPrefixes ?? []).map(normalizeGlobPattern).filter(Boolean));
  const idx = patterns.findIndex((p) =>
    matchesPriorityPattern(file, p, { literalPrefix: prefixSet.has(normalizeGlobPattern(p)) }),
  );
  return idx === -1 ? patterns.length : idx;
}

export function sortFilesByPriority(files, priorityPatterns = [], { literalPrefixes = [] } = {}) {
  const patterns = Array.isArray(priorityPatterns) ? priorityPatterns.filter(Boolean) : [];
  const list = [...(files ?? [])];
  if (!patterns.length) return list.sort((a, b) => a.localeCompare(b));
  const opts = { literalPrefixes };
  return list.sort((a, b) => priorityRankOf(a, patterns, opts) - priorityRankOf(b, patterns, opts) || a.localeCompare(b));
}

// DeepSec's ProjectDeclaration.priorityPaths uses literal `filePath.startsWith(p)`
// matching at process/revalidate time. Convert priority patterns into literal
// prefixes without collapsing `src/**/auth*` into broad `src/`.
export function toDeepsecPriorityPrefixes(priorityPatterns = []) {
  const out = [];
  const seen = new Set();
  for (const raw of priorityPatterns ?? []) {
    const pattern = normalizeRelPath(raw);
    if (!pattern) continue;
    const metaIdx = pattern.search(GLOB_META_RE);
    let prefix;
    if (metaIdx === -1) {
      prefix = pattern;
    } else {
      const beforeMeta = pattern.slice(0, metaIdx);
      if (!beforeMeta || beforeMeta.startsWith("*")) continue;
      const lastSlash = beforeMeta.lastIndexOf("/");
      if (lastSlash === -1) continue;
      prefix = beforeMeta.slice(0, lastSlash + 1);
      // Avoid promoting a single top-level directory when the pattern had `**`
      // beneath it (e.g. `src/**/auth*` -> skip rather than prioritizing all `src/`).
      if (pattern.slice(metaIdx).startsWith("**") && !prefix.slice(0, -1).includes("/")) {
        continue;
      }
    }
    if (prefix && !seen.has(prefix)) {
      seen.add(prefix);
      out.push(prefix);
    }
  }
  return out;
}

export function resolveRepoTemplateDir(target, templatesDir, { defaultOrg = "example-org" } = {}) {
  const repo = typeof target === "string" ? target : target?.repo;
  const [ownerFromRepo, nameFromRepo] = String(repo ?? "").split("/", 2);
  const owner = (typeof target === "object" ? target?.owner : null) ?? ownerFromRepo;
  const name = (typeof target === "object" ? target?.name : null) ?? nameFromRepo ?? (typeof target === "object" ? target?.id : repo);
  const id = (typeof target === "object" ? target?.id : null) ?? (owner && name ? `${owner}--${name}` : name);

  const candidates = [
    ...(id ? [join(templatesDir, "info", id)] : []),
    ...(owner === defaultOrg && name ? [join(templatesDir, "info", name)] : []),
  ];
  const firstFile = (filename) => candidates.map((d) => join(d, filename)).find((p) => existsSync(p)) ?? null;
  const dir = candidates.find((d) => existsSync(d)) ?? candidates[0] ?? null;
  return {
    dir,
    candidates,
    infoPath: firstFile("INFO.md") ?? (dir ? join(dir, "INFO.md") : null),
    scopePath: firstFile("scope.json") ?? (dir ? join(dir, "scope.json") : null),
    matchersPath: firstFile("matchers.json") ?? (dir ? join(dir, "matchers.json") : null),
  };
}

export function validateScopeConfig(doc, sourceLabel = "scope.json") {
  const errors = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return [`${sourceLabel}: must be a JSON object`];
  }
  const allowedKeys = new Set(["version", "priority", "ignore"]);
  for (const key of Object.keys(doc)) {
    if (!allowedKeys.has(key)) errors.push(`${sourceLabel}: unknown key "${key}"`);
  }
  if (doc.version !== undefined && doc.version !== 1) {
    errors.push(`${sourceLabel}: version must be 1`);
  }
  for (const field of ["priority", "ignore"]) {
    if (doc[field] === undefined) continue;
    if (!Array.isArray(doc[field])) {
      errors.push(`${sourceLabel}: "${field}" must be an array of relative path/glob strings`);
      continue;
    }
    for (let i = 0; i < doc[field].length; i++) {
      const entry = doc[field][i];
      if (typeof entry !== "string") {
        errors.push(`${sourceLabel}: ${field}[${i}] must be a string`);
        continue;
      }
      // Directory prefix entries like `src/hosted/` are valid for priority; test
      // glob safety without trailing slash if needed when the entry is a literal dir.
      const checkPattern = field === "priority" && entry.endsWith("/") && !GLOB_META_RE.test(entry)
        ? `${entry}*`
        : entry;
      const err = globSafetyError(checkPattern);
      if (err) errors.push(`${sourceLabel}: ${field}[${i}] (${JSON.stringify(entry)}) ${err}`);
    }
  }
  return errors;
}

function lookupScopeOverride(cfgScopes, { repo, id = null, name = null } = {}) {
  if (!cfgScopes || typeof cfgScopes !== "object") return undefined;
  return cfgScopes[repo] ?? (id ? cfgScopes[id] : undefined) ?? (name ? cfgScopes[name] : undefined);
}

export function loadRepoScope(target, { templatesDir, cfgScopes = null, defaultOrg = "example-org" } = {}) {
  const repoKey = typeof target === "string" ? target : target?.repo;
  const tpl = resolveRepoTemplateDir(target, templatesDir, { defaultOrg });
  let fileScope = { priority: [], ignore: [] };
  if (tpl.scopePath && existsSync(tpl.scopePath)) {
    const parsed = JSON.parse(readFileSync(tpl.scopePath, "utf8"));
    const errs = validateScopeConfig(parsed, tpl.scopePath);
    if (errs.length) throw new Error(errs.join("; "));
    fileScope = {
      priority: Array.isArray(parsed.priority) ? parsed.priority.map(normalizeRelPath).filter(Boolean) : [],
      ignore: Array.isArray(parsed.ignore) ? parsed.ignore.map(normalizeRelPath).filter(Boolean) : [],
    };
  }
  const override = lookupScopeOverride(cfgScopes, { repo: repoKey, id: target?.id ?? null, name: target?.name ?? null });
  if (override !== null && override !== undefined) {
    const errs = validateScopeConfig(override, `cfg.deepsec.scopes[${repoKey}]`);
    if (errs.length) throw new Error(errs.join("; "));
  }
  const priority = override && Array.isArray(override.priority)
    ? override.priority.map(normalizeRelPath).filter(Boolean)
    : (fileScope.priority.length ? fileScope.priority : [...DEFAULT_DEEPSEC_PRIORITY_PATTERNS]);
  const repoIgnore = override && Array.isArray(override.ignore)
    ? override.ignore.map(normalizeRelPath).filter(Boolean)
    : fileScope.ignore;
  const ignore = [...new Set([...DEFAULT_DEEPSEC_IGNORE_GLOBS, ...repoIgnore])];
  return {
    priority,
    ignore,
    repoIgnore,
    deepsecPriorityPaths: toDeepsecPriorityPrefixes(priority),
    hasCustomScope: Boolean((tpl.scopePath && existsSync(tpl.scopePath)) || override),
  };
}

export function validateDeclarativeMatcherSpec(spec, { existingSlugs = new Set(), sourceLabel = "matcher" } = {}) {
  const errors = [];
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    return [`${sourceLabel}: must be an object`];
  }
  const allowedKeys = new Set([
    "version",
    "slug",
    "description",
    "noiseTier",
    "filePatterns",
    "requires",
    "patterns",
    "excludeFilePatterns",
    "examples",
    "closesSurfaceIds",
  ]);
  for (const key of Object.keys(spec)) {
    if (!allowedKeys.has(key)) errors.push(`${sourceLabel}: unknown key "${key}"`);
  }
  if (spec.version !== 1) errors.push(`${sourceLabel}: version must be 1`);
  if (typeof spec.slug !== "string" || !KEBAB_SLUG_RE.test(spec.slug.trim()) || spec.slug.trim().length > 80) {
    errors.push(`${sourceLabel}: slug must be a lowercase kebab-case string (1..80 chars)`);
  } else {
    const slug = spec.slug.trim();
    if (KNOWN_BUILTIN_DEEPSEC_SLUGS.has(slug)) {
      errors.push(`${sourceLabel}: slug "${slug}" collides with built-in deepsec matcher`);
    }
    if (existingSlugs.has(slug)) {
      errors.push(`${sourceLabel}: duplicate matcher slug "${slug}"`);
    }
  }
  if (typeof spec.description !== "string" || !spec.description.trim() || spec.description.trim().length > 500) {
    errors.push(`${sourceLabel}: description must be a non-empty string (<= 500 chars)`);
  }
  if (!ALLOWED_MATCHER_NOISE_TIERS.has(spec.noiseTier)) {
    errors.push(`${sourceLabel}: noiseTier must be precise, normal, or noisy`);
  }
  if (!Array.isArray(spec.filePatterns) || spec.filePatterns.length === 0 || spec.filePatterns.length > 32) {
    errors.push(`${sourceLabel}: filePatterns must have 1..32 globs`);
  } else {
    for (let i = 0; i < spec.filePatterns.length; i++) {
      const err = globSafetyError(spec.filePatterns[i]);
      if (err) errors.push(`${sourceLabel}: filePatterns[${i}] ${err}`);
    }
  }
  if (spec.excludeFilePatterns !== undefined) {
    if (!Array.isArray(spec.excludeFilePatterns) || spec.excludeFilePatterns.length === 0 || spec.excludeFilePatterns.length > 32) {
      errors.push(`${sourceLabel}: excludeFilePatterns must have 1..32 globs when present`);
    } else {
      for (let i = 0; i < spec.excludeFilePatterns.length; i++) {
        const err = globSafetyError(spec.excludeFilePatterns[i]);
        if (err) errors.push(`${sourceLabel}: excludeFilePatterns[${i}] ${err}`);
      }
    }
  }
  if (spec.requires !== undefined) {
    if (!spec.requires || typeof spec.requires !== "object" || Array.isArray(spec.requires)) {
      errors.push(`${sourceLabel}: requires must be an object`);
    } else {
      for (const k of Object.keys(spec.requires)) {
        if (k !== "tech" && k !== "sentinelFiles") errors.push(`${sourceLabel}: requires has unknown key "${k}"`);
      }
      if (spec.requires.tech === undefined && spec.requires.sentinelFiles === undefined) {
        errors.push(`${sourceLabel}: requires must include tech or sentinelFiles`);
      }
      if (spec.requires.tech !== undefined) {
        if (!Array.isArray(spec.requires.tech) || spec.requires.tech.length === 0 || spec.requires.tech.length > 32 ||
            spec.requires.tech.some((t) => typeof t !== "string" || !t.trim() || t.trim().length > 80)) {
          errors.push(`${sourceLabel}: requires.tech must have 1..32 non-empty strings`);
        }
      }
      if (spec.requires.sentinelFiles !== undefined) {
        if (!Array.isArray(spec.requires.sentinelFiles) || spec.requires.sentinelFiles.length === 0 || spec.requires.sentinelFiles.length > 32) {
          errors.push(`${sourceLabel}: requires.sentinelFiles must have 1..32 globs`);
        } else {
          for (let i = 0; i < spec.requires.sentinelFiles.length; i++) {
            const err = globSafetyError(spec.requires.sentinelFiles[i]);
            if (err) errors.push(`${sourceLabel}: requires.sentinelFiles[${i}] ${err}`);
          }
        }
      }
    }
  }
  const compiledRegexes = [];
  if (!Array.isArray(spec.patterns) || spec.patterns.length === 0 || spec.patterns.length > 32) {
    errors.push(`${sourceLabel}: patterns must have 1..32 entries`);
  } else {
    for (let i = 0; i < spec.patterns.length; i++) {
      const p = spec.patterns[i];
      if (!p || typeof p !== "object" || Array.isArray(p)) {
        errors.push(`${sourceLabel}: patterns[${i}] must be an object`);
        continue;
      }
      for (const k of Object.keys(p)) {
        if (!["source", "flags", "label"].includes(k)) {
          errors.push(`${sourceLabel}: patterns[${i}] has unknown key "${k}"`);
        }
      }
      if (typeof p.label !== "string" || !p.label.trim() || p.label.trim().length > 240) {
        errors.push(`${sourceLabel}: patterns[${i}].label must be 1..240 chars`);
      }
      if (p.flags !== undefined && !ALLOWED_MATCHER_FLAGS.has(p.flags)) {
        errors.push(`${sourceLabel}: patterns[${i}].flags must be "i", "m", or "im"`);
      }
      const rErr = regexSafetyError(p.source);
      if (rErr) {
        errors.push(`${sourceLabel}: patterns[${i}].source ${rErr}`);
      } else {
        try {
          compiledRegexes.push(new RegExp(p.source, p.flags));
        } catch (error) {
          errors.push(`${sourceLabel}: patterns[${i}] failed to compile: ${error.message}`);
        }
      }
    }
  }
  if (!Array.isArray(spec.examples) || spec.examples.length === 0 || spec.examples.length > 64) {
    errors.push(`${sourceLabel}: examples must have 1..64 strings`);
  } else {
    for (let i = 0; i < spec.examples.length; i++) {
      const ex = spec.examples[i];
      if (typeof ex !== "string" || ex.length === 0 || ex.length > MAX_EXAMPLE_LENGTH) {
        errors.push(`${sourceLabel}: examples[${i}] must be a non-empty string`);
      } else if (compiledRegexes.length > 0 && !compiledRegexes.some((rx) => rx.test(ex))) {
        errors.push(`${sourceLabel}: examples[${i}] is not matched by any declared pattern`);
      }
    }
  }
  if (!Array.isArray(spec.closesSurfaceIds) || spec.closesSurfaceIds.length === 0 || spec.closesSurfaceIds.length > 64) {
    errors.push(`${sourceLabel}: closesSurfaceIds must have 1..64 kebab-case IDs`);
  } else {
    const seenIds = new Set();
    for (let i = 0; i < spec.closesSurfaceIds.length; i++) {
      const id = spec.closesSurfaceIds[i];
      if (typeof id !== "string" || !KEBAB_SLUG_RE.test(id.trim()) || id.trim().length > 120) {
        errors.push(`${sourceLabel}: closesSurfaceIds[${i}] must be a lowercase kebab-case identifier`);
      } else if (seenIds.has(id.trim())) {
        errors.push(`${sourceLabel}: closesSurfaceIds contains duplicate "${id.trim()}"`);
      } else {
        seenIds.add(id.trim());
      }
    }
  }
  return errors;
}

export function parseSharedMatchersTs(tsPath) {
  if (!existsSync(tsPath)) return [];
  const raw = readFileSync(tsPath, "utf8");
  const decl = /\bconst\s+specs\s*=\s*\[/.exec(raw);
  if (!decl) throw new Error(`${tsPath}: could not locate \`const specs = [...];\` declarative matcher array`);
  const start = decl.index + decl[0].length - 1;
  let depth = 0;
  let inQuote = null;
  let escaped = false;
  let end = -1;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuote) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      inQuote = ch;
    } else if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) throw new Error(`${tsPath}: unterminated \`const specs = [...];\` declarative matcher array`);
  const parsed = JSON.parse(raw.slice(start, end + 1));
  if (!Array.isArray(parsed)) throw new Error(`${tsPath}: parsed specs is not an array`);
  return parsed;
}

export function loadRepoMatchers(target, { templatesDir, defaultOrg = "example-org" } = {}) {
  const tpl = resolveRepoTemplateDir(target, templatesDir, { defaultOrg });
  if (!tpl.matchersPath || !existsSync(tpl.matchersPath)) return [];
  const parsed = JSON.parse(readFileSync(tpl.matchersPath, "utf8"));
  if (!Array.isArray(parsed)) {
    throw new Error(`${tpl.matchersPath}: must be a JSON array of declarative matcher specs`);
  }
  return parsed;
}

export function loadAllRepoMatchers(targets, { templatesDir, existingSlugs = new Set(), defaultOrg = "example-org" } = {}) {
  const entries = [];
  const seenSlugs = new Set(existingSlugs);
  const seenFiles = new Set();
  for (const t of targets ?? []) {
    const tpl = resolveRepoTemplateDir(t, templatesDir, { defaultOrg });
    if (!tpl.matchersPath || !existsSync(tpl.matchersPath)) continue;
    const realFile = realpathSync(tpl.matchersPath);
    if (seenFiles.has(realFile)) continue;
    seenFiles.add(realFile);
    const parsed = JSON.parse(readFileSync(realFile, "utf8"));
    if (!Array.isArray(parsed)) {
      throw new Error(`${tpl.matchersPath}: must be a JSON array of declarative matcher specs`);
    }
    for (let i = 0; i < parsed.length; i++) {
      const spec = parsed[i];
      const errs = validateDeclarativeMatcherSpec(spec, {
        existingSlugs: seenSlugs,
        sourceLabel: `${tpl.matchersPath}[${i}]`,
      });
      if (errs.length) throw new Error(errs.join("; "));
      seenSlugs.add(spec.slug.trim());
      entries.push({ projectId: t.id, repo: t.repo, spec });
    }
  }
  return entries;
}

export function renderRepoMatchersTs(entries) {
  const normalized = (entries ?? []).map((e) => (
    e && typeof e === "object" && "spec" in e
      ? { projectId: e.projectId, repo: e.repo, spec: e.spec }
      : { projectId: null, repo: null, spec: e }
  ));
  return [
    `import { compileDeclarativeMatcher, type DeepsecPlugin } from "deepsec/config";`,
    ``,
    `const entries = ${JSON.stringify(normalized, null, 2)};`,
    `const projectFlagIdx = process.argv.indexOf("--project-id");`,
    `const activeProjectId = projectFlagIdx >= 0 ? (process.argv[projectFlagIdx + 1] ?? null) : null;`,
    `const scopedEntries = activeProjectId`,
    `  ? entries.filter((entry) => !entry.projectId || entry.projectId === activeProjectId)`,
    `  : entries;`,
    ``,
    `export const repoMatchersPlugin: DeepsecPlugin = {`,
    `  name: "deepsec-repo-matchers",`,
    `  matchers: scopedEntries.map((entry) => {`,
    `    const compiled = compileDeclarativeMatcher(entry.spec);`,
    `    if (activeProjectId || !entry.repo) return compiled;`,
    `    const expectedPkgName = \`@\${entry.repo}\`;`,
    `    const origContains = compiled.requires?.sentinelContains;`,
    `    return {`,
    `      ...compiled,`,
    `      requires: {`,
    `        ...compiled.requires,`,
    `        sentinelFiles: ["package.json"],`,
    `        sentinelContains: (relPath: string, content: string) => {`,
    `          if (relPath === "package.json") {`,
    `            try {`,
    `              const pkg = JSON.parse(content);`,
    `              if (typeof pkg?.name === "string" && pkg.name !== expectedPkgName) return false;`,
    `            } catch {`,
    `              return false;`,
    `            }`,
    `          }`,
    `          return origContains ? origContains(relPath, content) : true;`,
    `        },`,
    `      },`,
    `    };`,
    `  }),`,
    `};`,
    ``,
  ].join("\n");
}

export function validateInfoMarkdown(markdown, { label = "INFO.md" } = {}) {
  const errors = [];
  const text = String(markdown ?? "");
  const nonEmptyLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (nonEmptyLines.length < 15) {
    errors.push(`${label}: looks like a stub (${nonEmptyLines.length} non-empty lines; expected >= 15)`);
  }
  const totalNonWs = text.replace(/\s+/g, "").length;
  if (totalNonWs < 500) {
    errors.push(`${label}: body too short (${totalNonWs} non-whitespace chars; expected >= 500)`);
  }
  const headingMatches = [...text.matchAll(/^##\s+(.+?)\s*$/gm)];
  const sections = new Map();
  for (let i = 0; i < headingMatches.length; i++) {
    const title = headingMatches[i][1].trim();
    const start = headingMatches[i].index + headingMatches[i][0].length;
    const end = i + 1 < headingMatches.length ? headingMatches[i + 1].index : text.length;
    const body = text.slice(start, end).trim();
    if (sections.has(title)) {
      errors.push(`${label}: duplicate section "## ${title}"`);
    } else {
      sections.set(title, body);
    }
  }
  for (const required of REQUIRED_INFO_SECTIONS) {
    if (!sections.has(required)) {
      errors.push(`${label}: missing required section "## ${required}"`);
      continue;
    }
    const body = sections.get(required);
    const bodyNonWs = body.replace(/\s+/g, "").length;
    if (bodyNonWs < 60) {
      errors.push(`${label}: section "## ${required}" is a stub (${bodyNonWs} non-whitespace chars; expected >= 60)`);
    }
    if (/^(?:tbd|todo|placeholder|stub|coming soon)\b/i.test(body)) {
      errors.push(`${label}: section "## ${required}" contains placeholder text`);
    }
  }
  return errors;
}

export function checkDeepsecTemplates({
  repos,
  templatesDir,
  cfgScopes = null,
  includeSharedMatchers = true,
  defaultOrg = "example-org",
} = {}) {
  const errors = [];
  const existingSlugs = new Set();
  let sharedMatchersCount = 0;

  if (includeSharedMatchers) {
    const sharedPath = join(templatesDir, "generated-matchers.ts");
    if (!existsSync(sharedPath)) {
      errors.push(`${sharedPath}: missing shared generated-matchers.ts`);
    } else {
      try {
        const specs = parseSharedMatchersTs(sharedPath);
        sharedMatchersCount = specs.length;
        for (let i = 0; i < specs.length; i++) {
          const spec = specs[i];
          const specErrs = validateDeclarativeMatcherSpec(spec, {
            existingSlugs,
            sourceLabel: `generated-matchers.ts[${i}] (${spec?.slug ?? "unknown"})`,
          });
          errors.push(...specErrs);
          if (typeof spec?.slug === "string" && spec.slug.trim()) {
            existingSlugs.add(spec.slug.trim());
          }
        }
      } catch (error) {
        errors.push(`${sharedPath}: ${error.message}`);
      }
    }
  }

  const summaryByRepo = [];
  let repoMatchersCount = 0;
  for (const repo of repos ?? []) {
    const [owner, name] = String(repo).split("/", 2);
    const id = owner && name ? `${owner}--${name}` : String(repo);
    const target = { repo, owner, name, id };
    const tpl = resolveRepoTemplateDir(target, templatesDir, { defaultOrg });
    const repoErrors = [];

    if (!tpl.infoPath || !existsSync(tpl.infoPath)) {
      repoErrors.push(`${repo}: missing INFO.md (checked ${tpl.candidates.join(", ")})`);
    } else {
      const md = readFileSync(tpl.infoPath, "utf8");
      repoErrors.push(...validateInfoMarkdown(md, { label: `${repo} INFO.md` }));
    }

    if (!tpl.scopePath || !existsSync(tpl.scopePath)) {
      repoErrors.push(`${repo}: missing scope.json`);
    } else {
      try {
        const scopeDoc = JSON.parse(readFileSync(tpl.scopePath, "utf8"));
        repoErrors.push(...validateScopeConfig(scopeDoc, `${repo} scope.json`));
      } catch (error) {
        repoErrors.push(`${repo} scope.json: invalid JSON (${error.message})`);
      }
    }

    const override = lookupScopeOverride(cfgScopes, { repo, id, name });
    if (override !== null && override !== undefined) {
      repoErrors.push(...validateScopeConfig(override, `${repo} cfg.deepsec.scopes`));
    }

    let customMatcherSlugs = [];
    if (tpl.matchersPath && existsSync(tpl.matchersPath)) {
      try {
        const specs = JSON.parse(readFileSync(tpl.matchersPath, "utf8"));
        if (!Array.isArray(specs)) {
          repoErrors.push(`${repo} matchers.json: must be a JSON array`);
        } else {
          for (let i = 0; i < specs.length; i++) {
            const spec = specs[i];
            const mErrs = validateDeclarativeMatcherSpec(spec, {
              existingSlugs,
              sourceLabel: `${repo} matchers.json[${i}] (${spec?.slug ?? "unknown"})`,
            });
            repoErrors.push(...mErrs);
            if (typeof spec?.slug === "string" && spec.slug.trim()) {
              existingSlugs.add(spec.slug.trim());
              customMatcherSlugs.push(spec.slug.trim());
            }
          }
          repoMatchersCount += specs.length;
        }
      } catch (error) {
        repoErrors.push(`${repo} matchers.json: invalid JSON (${error.message})`);
      }
    }

    errors.push(...repoErrors);
    summaryByRepo.push({
      repo,
      ok: repoErrors.length === 0,
      infoPath: tpl.infoPath,
      scopePath: tpl.scopePath,
      matchersPath: tpl.matchersPath && existsSync(tpl.matchersPath) ? tpl.matchersPath : null,
      customMatcherSlugs,
      errorCount: repoErrors.length,
    });
  }

  return {
    ok: errors.length === 0,
    reposChecked: (repos ?? []).length,
    sharedMatchersCount,
    repoMatchersCount,
    matchersChecked: sharedMatchersCount + repoMatchersCount,
    errors,
    summaryByRepo,
  };
}

export function listFilesInRepo(repoDir) {
  const realRoot = realpathSync(repoDir);
  const files = [];
  const stack = [realRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (PREFLIGHT_SKIP_DIRS.has(entry.name) || entry.name.includes("\\")) continue;
      const full = join(dir, entry.name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      const rel = relative(realRoot, full);
      if (!rel || rel.includes("\\") || rel.startsWith("../") || isAbsolute(rel)) continue;
      if (st.isDirectory()) {
        // Never descend into submodules or nested git checkouts.
        if (lstatSafe(join(full, ".git")) === null) {
          stack.push(full);
        }
      } else if (st.isFile()) {
        files.push(rel);
      }
    }
  }
  return files;
}

function readBoundedRegularCheckoutFile(realRoot, relPath, maxBytes = MAX_PREFLIGHT_FILE_BYTES) {
  const full = join(realRoot, relPath);
  let st;
  try {
    st = lstatSync(full);
  } catch {
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) return null;
  let realFile;
  try {
    realFile = realpathSync(full);
  } catch {
    return null;
  }
  const checkRel = relative(realRoot, realFile);
  if (!checkRel || checkRel.startsWith(`..${sep}`) || checkRel === ".." || isAbsolute(checkRel)) return null;
  let content;
  try {
    content = readFileSync(realFile, "utf8");
  } catch {
    return null;
  }
  if (!content || content.includes("\0")) return null;
  return content;
}

function detectTechTagsForPreflight(realRoot, checkoutFiles) {
  const tags = new Set();
  const hasAnyFile = (names) => names.some((n) => checkoutFiles.includes(n));
  const pkgRaw = readBoundedRegularCheckoutFile(realRoot, "package.json");
  if (pkgRaw !== null) {
    tags.add("node");
    try {
      const pkg = JSON.parse(pkgRaw);
      const deps = { ...pkg?.dependencies, ...pkg?.devDependencies, ...pkg?.peerDependencies };
      const has = (name) => Object.hasOwn(deps, name);
      const startsWith = (prefix) => Object.keys(deps).some((k) => k.startsWith(prefix));
      if (has("next")) tags.add("nextjs");
      if (has("react") || has("react-dom")) tags.add("react");
      if (has("express")) tags.add("express");
      if (has("fastify")) tags.add("fastify");
      if (startsWith("@nestjs/")) tags.add("nestjs");
      if (has("hono")) tags.add("hono");
      if (has("koa") || has("@koa/router")) tags.add("koa");
      if (has("@hapi/hapi")) tags.add("hapi");
      if (has("@remix-run/server-runtime") || has("@remix-run/node")) tags.add("remix");
      if (has("@sveltejs/kit")) tags.add("sveltekit");
      if (has("nuxt") || has("nuxt3") || has("h3")) tags.add("nuxt");
      if (has("astro")) tags.add("astro");
      if (has("@solidjs/start")) tags.add("solidstart");
      if (has("@trpc/server")) tags.add("trpc");
      if (has("@modelcontextprotocol/sdk")) tags.add("mcp");
      if (has("@connectrpc/connect")) tags.add("connectrpc");
      if (has("graphql") || has("apollo-server") || startsWith("@apollo/")) tags.add("graphql");
      if (has("socket.io")) tags.add("socketio");
      if (has("bullmq")) tags.add("bullmq");
      if (has("drizzle-orm")) tags.add("drizzle");
      if (has("@prisma/client") || has("prisma")) tags.add("prisma");
      if (has("@google-cloud/functions-framework")) tags.add("gcp-cloud-functions");
    } catch { /* keep node tag */ }
  } else if (hasAnyFile(["package.json"])) {
    // Package manifest exists inside repo (e.g. >512KB) as regular discovered file.
    tags.add("node");
  }
  if (hasAnyFile(["bun.lockb", "bun.lock"])) tags.add("bun");
  if (hasAnyFile(["deno.json", "deno.jsonc", "deno.lock"])) tags.add("deno");
  if (hasAnyFile(["wrangler.toml", "wrangler.jsonc", "wrangler.json"])) {
    tags.add("workers");
    tags.add("cloudflare-workers");
  }
  if (hasAnyFile(["composer.json", "artisan"])) {
    tags.add("php");
    const composerRaw = readBoundedRegularCheckoutFile(realRoot, "composer.json");
    if (composerRaw) {
      try {
        const comp = JSON.parse(composerRaw);
        const compKeys = Object.keys({ ...comp?.require, ...comp?.["require-dev"] });
        if (hasAnyFile(["artisan"]) || compKeys.some((k) => k.startsWith("laravel/"))) tags.add("laravel");
        if (compKeys.some((k) => k.startsWith("symfony/"))) tags.add("symfony");
        if (compKeys.includes("slim/slim")) tags.add("slim");
        if (compKeys.some((k) => k === "yiisoft/yii2" || k.startsWith("yiisoft/"))) tags.add("yii");
        if (compKeys.includes("cakephp/cakephp")) tags.add("cakephp");
        if (compKeys.includes("codeigniter4/framework")) tags.add("codeigniter");
        if (compKeys.some((k) => k.startsWith("wordpress/")) || hasAnyFile(["wp-config.php"])) tags.add("wordpress");
        if (compKeys.some((k) => k.startsWith("drupal/"))) tags.add("drupal");
        if (compKeys.some((k) => k.startsWith("magento/"))) tags.add("magento");
      } catch { /* keep php tag */ }
    } else if (hasAnyFile(["artisan"])) {
      tags.add("laravel");
    }
  }
  if (hasAnyFile(["pyproject.toml", "requirements.txt", "setup.py", "manage.py", "Pipfile"])) {
    tags.add("python");
    const pyHaystack = [
      readBoundedRegularCheckoutFile(realRoot, "pyproject.toml") ?? "",
      readBoundedRegularCheckoutFile(realRoot, "requirements.txt") ?? "",
      readBoundedRegularCheckoutFile(realRoot, "setup.py") ?? "",
    ].join("\n").toLowerCase();
    if (hasAnyFile(["manage.py"]) || /\bdjango\b/.test(pyHaystack)) tags.add("django");
    if (/\bdjangorestframework\b|\brest_framework\b/.test(pyHaystack)) tags.add("djangorestframework");
    if (/\bflask\b/.test(pyHaystack)) tags.add("flask");
    if (/\bfastapi\b/.test(pyHaystack)) tags.add("fastapi");
    if (/\bstarlette\b/.test(pyHaystack)) tags.add("starlette");
    if (/\baiohttp\b/.test(pyHaystack)) tags.add("aiohttp");
    if (/\btornado\b/.test(pyHaystack)) tags.add("tornado");
    if (/\bsanic\b/.test(pyHaystack)) tags.add("sanic");
    if (/\bbottle\b/.test(pyHaystack)) tags.add("bottle");
    if (/\bfalcon\b/.test(pyHaystack)) tags.add("falcon");
    if (/\bcelery\b/.test(pyHaystack)) tags.add("celery");
    if (/\bairflow\b|\bapache-airflow\b/.test(pyHaystack)) tags.add("airflow");
    if (/\bfunctions-framework\b/.test(pyHaystack)) tags.add("gcp-cloud-functions");
  }
  if (hasAnyFile(["Gemfile", "Gemfile.lock", "config/routes.rb", "bin/rails"])) {
    if (hasAnyFile(["Gemfile", "Gemfile.lock"])) tags.add("ruby");
    const rbHaystack = [
      readBoundedRegularCheckoutFile(realRoot, "Gemfile") ?? "",
      readBoundedRegularCheckoutFile(realRoot, "Gemfile.lock") ?? "",
    ].join("\n").toLowerCase();
    if (/[\s'"]rails[\s'"]/.test(rbHaystack) || hasAnyFile(["config/routes.rb", "bin/rails"])) tags.add("rails");
    if (/\bsinatra\b/.test(rbHaystack)) tags.add("sinatra");
    if (/\bgrape\b/.test(rbHaystack)) tags.add("grape");
    if (/\bhanami\b/.test(rbHaystack)) tags.add("hanami");
    if (/\broda\b/.test(rbHaystack)) tags.add("roda");
  }
  if (hasAnyFile(["go.mod"])) {
    tags.add("go");
    const gomod = (readBoundedRegularCheckoutFile(realRoot, "go.mod") ?? "").toLowerCase();
    if (/github\.com\/gin-gonic\/gin\b/.test(gomod)) tags.add("gin");
    if (/github\.com\/labstack\/echo\b/.test(gomod)) tags.add("echo");
    if (/github\.com\/gofiber\/fiber\b/.test(gomod)) tags.add("fiber");
    if (/github\.com\/go-chi\/chi\b/.test(gomod)) tags.add("chi");
    if (/github\.com\/gorilla\/mux\b/.test(gomod)) tags.add("gorilla");
    if (/github\.com\/gobuffalo\/buffalo\b/.test(gomod)) tags.add("buffalo");
    if (/google\.golang\.org\/grpc\b/.test(gomod)) tags.add("grpc");
    if (/connectrpc\.com\/connect\b/.test(gomod)) tags.add("connectrpc");
    if (/github\.com\/spf13\/cobra\b/.test(gomod)) tags.add("cobra");
  }
  if (hasAnyFile(["Cargo.toml"])) {
    tags.add("rust");
    const cargo = (readBoundedRegularCheckoutFile(realRoot, "Cargo.toml") ?? "").toLowerCase();
    if (/\bactix-web\b/.test(cargo)) tags.add("actix");
    if (/\baxum\b/.test(cargo)) tags.add("axum");
    if (/\brocket\b/.test(cargo)) tags.add("rocket");
    if (/\bwarp\b/.test(cargo)) tags.add("warp");
    if (/\btide\b/.test(cargo)) tags.add("tide");
    if (/\bpoem\b/.test(cargo)) tags.add("poem");
    if (/\btonic\b/.test(cargo)) tags.add("tonic");
    if (/\blambda_runtime\b/.test(cargo)) tags.add("lambda-rs");
  }
  if (hasAnyFile(["pom.xml", "build.gradle", "build.gradle.kts"])) {
    tags.add("jvm");
    const jvm = [
      readBoundedRegularCheckoutFile(realRoot, "pom.xml") ?? "",
      readBoundedRegularCheckoutFile(realRoot, "build.gradle") ?? "",
      readBoundedRegularCheckoutFile(realRoot, "build.gradle.kts") ?? "",
    ].join("\n").toLowerCase();
    if (/\borg\.springframework\b|\bspring-boot\b/.test(jvm)) tags.add("spring");
    if (/\bktor\b/.test(jvm)) tags.add("ktor");
    if (/\bmicronaut\b/.test(jvm)) tags.add("micronaut");
    if (/\bjavax\.ws\.rs\b|\bjakarta\.ws\.rs\b/.test(jvm)) tags.add("jaxrs");
  }
  if (hasAnyFile(["global.json"]) || checkoutFiles.some((f) => !f.includes("/") && f.endsWith(".csproj"))) tags.add("dotnet");
  if (hasAnyFile(["mix.exs"])) {
    tags.add("elixir");
    const mix = (readBoundedRegularCheckoutFile(realRoot, "mix.exs") ?? "").toLowerCase();
    if (/:phoenix\b|"phoenix"|phoenix,/.test(mix)) tags.add("phoenix");
  }
  if (hasAnyFile(["rebar.config"]) || checkoutFiles.some((f) => f.startsWith("src/") && !f.slice(4).includes("/") && f.endsWith(".erl"))) {
    tags.add("erlang");
    const rebar = (readBoundedRegularCheckoutFile(realRoot, "rebar.config") ?? "").toLowerCase();
    if (/\bcowboy\b/.test(rebar)) tags.add("cowboy");
  }
  if (hasAnyFile(["shard.yml"])) {
    tags.add("crystal");
    const shard = readBoundedRegularCheckoutFile(realRoot, "shard.yml") ?? "";
    if (/\bkemal\b/i.test(shard)) tags.add("kemal");
  }
  if (hasAnyFile(["project.clj", "deps.edn"])) tags.add("clojure");
  if (hasAnyFile(["Package.swift", "Info.plist"]) || checkoutFiles.some((f) => !f.includes("/") && (f.endsWith(".xcodeproj") || f.endsWith(".xcworkspace")))) {
    tags.add("swift");
    if (hasAnyFile(["Info.plist"]) || checkoutFiles.some((f) => !f.includes("/") && (f.endsWith(".xcodeproj") || f.endsWith(".xcworkspace")))) tags.add("ios");
    const swiftPkg = readBoundedRegularCheckoutFile(realRoot, "Package.swift") ?? "";
    if (/\bvapor\b/i.test(swiftPkg)) tags.add("vapor");
  }
  if (hasAnyFile(["pubspec.yaml"])) {
    tags.add("dart");
    const pubspec = readBoundedRegularCheckoutFile(realRoot, "pubspec.yaml") ?? "";
    if (/^\s*flutter\s*:\s*$/m.test(pubspec) || /\bsdk:\s*flutter\b/.test(pubspec)) tags.add("flutter");
    if (/\bshelf\s*:/i.test(pubspec) || /\bshelf_router\s*:/i.test(pubspec)) tags.add("shelf");
  }
  if (hasAnyFile(["sfdx-project.json"]) || checkoutFiles.some((f) => f === "force-app" || f.startsWith("force-app/"))) {
    tags.add("apex");
    tags.add("salesforce");
  }
  if (hasAnyFile(["AndroidManifest.xml", "app/AndroidManifest.xml", "app/src/main/AndroidManifest.xml"])) tags.add("android");
  if (hasAnyFile(["serverless.yml", "serverless.yaml", "samconfig.toml"]) || hasAnyFile(["template.yaml", "template.yml"])) tags.add("aws-lambda");
  if (hasAnyFile(["cloudbuild.yaml", "cloudbuild.yml"])) tags.add("gcp-cloud-functions");
  if (hasAnyFile(["host.json"])) tags.add("azure-functions");
  if (hasAnyFile(["Dockerfile"])) tags.add("docker");
  if (checkoutFiles.some((f) => f.endsWith(".tf") || f.startsWith("terraform/"))) tags.add("terraform");
  if (checkoutFiles.some((f) => f.startsWith(".github/workflows/"))) {
    tags.add("github-actions");
  }
  return tags;
}

function sentinelGatePasses(spec, repoDir, checkoutFiles, detectedTech = new Set()) {
  const gate = spec?.requires;
  if (!gate) return true;
  const requiredTech = Array.isArray(gate.tech) ? gate.tech : [];
  const sentinelFiles = Array.isArray(gate.sentinelFiles) ? gate.sentinelFiles : [];
  if (requiredTech.length === 0 && sentinelFiles.length === 0) return true;
  if (requiredTech.some((t) => detectedTech.has(t))) return true;
  return sentinelFiles.some((glob) => {
    if (glob.includes("*")) {
      const rx = compileGlobToRegExp(glob);
      return checkoutFiles.some((f) => rx.test(f));
    }
    const norm = normalizeRelPath(glob);
    return Boolean(norm) && (checkoutFiles.includes(norm) || existsSync(join(repoDir, norm)));
  });
}

const WORKFLOW_EVENT_EXPR_RE = /\bgithub\.event(?:\.[A-Za-z0-9_.-]+|\[\s*['"][A-Za-z0-9_.-]+['"]\s*\])/;
const WORKFLOW_MULTILINE_RUN_RE = /^([ \t]*(?:-[ \t]+)?)(?:run|"run"|'run')[ \t]*:[ \t]*(?:\||>)[+-]?(?:[ \t]*(?:#.*)?)?$/;
const WORKFLOW_INLINE_RUN_RE = /^[ \t]*(?:-[ \t]*)?(?:run|"run"|'run')[ \t]*:(.*)$/;

function lineHasUntrustedWorkflowEventExpr(text) {
  let idx = 0;
  while (idx < text.length) {
    const open = text.indexOf("${{", idx);
    if (open < 0) return false;
    const close = text.indexOf("}}", open + 3);
    if (close < 0) return false;
    if (WORKFLOW_EVENT_EXPR_RE.test(text.slice(open + 3, close))) return true;
    idx = close + 2;
  }
  return false;
}

function collectWorkflowRunEventExprLines(lines) {
  const hitLines = [];
  let activeRunIndent = null;
  let bodyIndent = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (activeRunIndent !== null) {
      if (!line.trim()) continue;
      const indent = line.search(/\S/);
      if (indent > activeRunIndent && (bodyIndent === null || indent >= bodyIndent)) {
        if (bodyIndent === null) bodyIndent = indent;
        if (lineHasUntrustedWorkflowEventExpr(line)) hitLines.push(i + 1);
        continue;
      }
      activeRunIndent = null;
      bodyIndent = null;
    }
    const header = WORKFLOW_MULTILINE_RUN_RE.exec(line);
    if (header) {
      activeRunIndent = header[1].includes("-") ? header[1].indexOf("-") : header[1].length;
      bodyIndent = null;
      continue;
    }
    const inline = WORKFLOW_INLINE_RUN_RE.exec(line);
    if (inline && lineHasUntrustedWorkflowEventExpr(inline[1])) {
      hitLines.push(i + 1);
    }
  }
  return hitLines;
}

export function isInsideNestedGitRepo(repoDir, relPath) {
  const parts = normalizeRelPath(relPath).split("/").filter(Boolean);
  for (let k = 1; k < parts.length; k++) {
    if (lstatSafe(join(repoDir, ...parts.slice(0, k), ".git")) !== null) {
      return true;
    }
  }
  return false;
}

function countPatternMatchesInContent(content, regexSpecs) {
  const lines = content.split("\n");
  let hits = 0;
  for (const { source, flags } of regexSpecs) {
    if (flags !== undefined && !ALLOWED_MATCHER_FLAGS.has(flags)) {
      throw new Error(`unsupported matcher regex flags ${JSON.stringify(flags)}`);
    }
    const safetyErr = regexSafetyError(source);
    if (safetyErr) throw new Error(`unsafe matcher regex ${safetyErr}`);
    const rx = new RegExp(source, flags);
    for (let i = 0; i < lines.length; i++) {
      if (rx.test(lines[i])) {
        hits += 1;
      }
    }
  }
  return { hits, lines };
}

function lstatSafe(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

export function isAgentInstructionPath(relPath) {
  const base = String(relPath ?? "").split("/").pop() ?? "";
  return /^(?:AGENTS|CLAUDE)\.md$/i.test(base);
}

function defaultGitProbeEnv() {
  const out = { CI: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const k of ["PATH", "HOME", "USER", "TMPDIR", "LANG", "TERM"]) {
    if (process.env[k]) out[k] = process.env[k];
  }
  return out;
}

export function probeGitEligibleFiles(repoDir, relPaths, { spawnFn = runSyncInProcessGroup, env = undefined } = {}) {
  if (!Array.isArray(relPaths) || relPaths.length === 0) {
    return { files: [], failedFiles: [], probeError: null };
  }
  const effectiveEnv = env ?? defaultGitProbeEnv();
  const dotGit = join(repoDir, ".git");
  const dotGitLst = lstatSafe(dotGit);
  let inWorkTree = false;
  let wtError = null;
  let isOutsideGitTree = false;
  try {
    const wt = spawnFn("git", ["-C", repoDir, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      env: effectiveEnv,
      timeout: 5000,
    });
    inWorkTree = wt?.status === 0 && String(wt.stdout ?? "").trim() === "true";
    if (!inWorkTree) {
      const stderrText = String(wt?.stderr ?? "");
      isOutsideGitTree = dotGitLst === null && !wt?.error && wt?.status === 128 && /not a git repository/i.test(stderrText);
      wtError = (stderrText || wt?.stdout || wt?.error?.message || `git rev-parse exited ${wt?.status ?? "unknown"}`).trim();
    }
  } catch (err) {
    inWorkTree = false;
    wtError = err instanceof Error ? err.message : "git rev-parse threw";
  }
  if (!inWorkTree) {
    // Only confirmed non-git directories (no `.git` entry AND rev-parse reports "not a git repository")
    // have no `.gitignore` / `.git/info/exclude`; any `.git` checkout failure withholds files and reports incomplete.
    return isOutsideGitTree
      ? { files: [...relPaths], failedFiles: [], probeError: null }
      : { files: [], failedFiles: [...relPaths], probeError: wtError };
  }

  const kept = [];
  const failedFiles = [];
  let probeError = null;
  for (const rel of relPaths) {
    try {
      const res = spawnFn("git", ["-C", repoDir, "check-ignore", "--quiet", "--", rel], {
        encoding: "utf8",
        env: effectiveEnv,
        timeout: 5000,
      });
      // Exit 1 = explicitly not ignored by git (includes unignored working-tree instructions
      // intentionally matching DeepSec's working-tree scan + `.gitignore`/`.git/info/exclude` model);
      // exit 0 = ignored; anything else fails closed.
      if (res?.status === 1) {
        kept.push(rel);
      } else if (res?.status !== 0) {
        failedFiles.push(rel);
        if (!probeError) {
          probeError = (res?.stderr || res?.stdout || `git check-ignore exited ${res?.status ?? "unknown"}`).trim();
        }
      }
    } catch (err) {
      // Fail closed on fatal git errors rather than risking local ignored file exposure.
      failedFiles.push(rel);
      if (!probeError) probeError = err instanceof Error ? err.message : "git check-ignore threw";
    }
  }
  return { files: kept, failedFiles, probeError };
}

export function filterOutGitIgnoredFiles(repoDir, relPaths, opts = {}) {
  return probeGitEligibleFiles(repoDir, relPaths, opts).files;
}

export function preflightRepoMatches({
  repo,
  id,
  repoDir,
  files = null,
  scope,
  matchers = [],
  limit = null,
  isEligiblePath = () => true,
  spawnFn = runSyncInProcessGroup,
  env = undefined,
} = {}) {
  const checkoutFilesRaw = listFilesInRepo(repoDir);
  const candInstructionFiles = [
    ...new Set([
      ...checkoutFilesRaw.filter(isAgentInstructionPath),
      ...(Array.isArray(files) ? files.map(normalizeRelPath).filter(isAgentInstructionPath) : []),
    ]),
  ].filter((rel) => !isInsideNestedGitRepo(repoDir, rel));
  const instrProbe = probeGitEligibleFiles(repoDir, candInstructionFiles, { spawnFn, env });
  const allowedInstructionSet = new Set(instrProbe.files);
  const checkoutFiles = checkoutFilesRaw.filter(
    (rel) => !isAgentInstructionPath(rel) || allowedInstructionSet.has(rel),
  );
  const allRepoFiles = (files ?? checkoutFiles).filter((raw) => {
    const rel = normalizeRelPath(raw);
    return !isAgentInstructionPath(rel) || allowedInstructionSet.has(rel);
  });
  const eligible = [];
  let ignoredByScopeCount = 0;
  for (const raw of allRepoFiles) {
    const rel = normalizeRelPath(raw);
    if (!isEligiblePath(rel)) continue;
    if (matchesAnyGlob(rel, scope?.ignore ?? [])) {
      ignoredByScopeCount++;
      continue;
    }
    eligible.push(rel);
  }
  const literalPrefixes = Array.isArray(scope?.operatorPriorityPrefixes) ? scope.operatorPriorityPrefixes : [];
  const prefixSet = new Set(literalPrefixes.map(normalizeRelPath).filter(Boolean));
  const ordered = sortFilesByPriority(eligible, scope?.priority ?? [], { literalPrefixes });
  const selected = limit ? ordered.slice(0, limit) : ordered;
  const priorityMatchedFiles = selected.filter((f) =>
    (scope?.priority ?? []).some((p) =>
      matchesPriorityPattern(f, p, { literalPrefix: prefixSet.has(normalizeRelPath(p)) }),
    ),
  ).length;

  const realRoot = realpathSync(repoDir);
  const detectedTech = detectTechTagsForPreflight(realRoot, checkoutFiles);
  const activeMatchers = matchers
    .map((spec) => {
      for (let i = 0; i < (spec.filePatterns ?? []).length; i++) {
        const gErr = globSafetyError(spec.filePatterns[i]);
        if (gErr) throw new Error(`${spec.slug ?? "matcher"}: filePatterns[${i}] ${gErr}`);
      }
      for (let i = 0; i < (spec.excludeFilePatterns ?? []).length; i++) {
        const gErr = globSafetyError(spec.excludeFilePatterns[i]);
        if (gErr) throw new Error(`${spec.slug ?? "matcher"}: excludeFilePatterns[${i}] ${gErr}`);
      }
      for (let i = 0; i < (spec.patterns ?? []).length; i++) {
        const p = spec.patterns[i];
        if (p?.flags !== undefined && !ALLOWED_MATCHER_FLAGS.has(p.flags)) {
          throw new Error(`${spec.slug ?? "matcher"}: patterns[${i}].flags must be "i", "m", or "im"`);
        }
        const rErr = regexSafetyError(p?.source);
        if (rErr) throw new Error(`${spec.slug ?? "matcher"}: patterns[${i}].source ${rErr}`);
      }
      return spec;
    })
    .filter((spec) => sentinelGatePasses(spec, repoDir, checkoutFiles, detectedTech))
    .map((spec) => ({
      spec,
      includeRegexes: (spec.filePatterns ?? []).map((g) => compileGlobToRegExp(g)),
      excludeRegexes: (spec.excludeFilePatterns ?? []).map((g) => compileGlobToRegExp(g)),
    }));

  const matcherStats = new Map();
  const matchedFiles = new Set();
  let filesScanned = 0;
  let totalCandidateHits = 0;

  for (const rel of selected) {
    const applicable = activeMatchers.filter((m) =>
      m.includeRegexes.some((rx) => rx.test(rel)) &&
      !m.excludeRegexes.some((rx) => rx.test(rel)),
    );
    if (applicable.length === 0) continue;

    const content = readBoundedRegularCheckoutFile(realRoot, rel);
    if (content === null) continue;
    filesScanned += 1;
    const normalized = content.replaceAll("\r\n", "\n");

    for (const m of applicable) {
      const { hits: baseHits, lines } = countPatternMatchesInContent(normalized, m.spec.patterns ?? []);
      const extraHits = (m.spec.slug === "github-workflow-guard" || m.spec.slug.endsWith("-github-workflow-guard"))
        ? collectWorkflowRunEventExprLines(lines).length
        : 0;
      const hits = baseHits + extraHits;
      if (hits <= 0) continue;
      matchedFiles.add(rel);
      totalCandidateHits += hits;
      let stat = matcherStats.get(m.spec.slug);
      if (!stat) {
        stat = {
          slug: m.spec.slug,
          noiseTier: m.spec.noiseTier,
          filesMatched: 0,
          hits: 0,
          sampleFiles: [],
        };
        matcherStats.set(m.spec.slug, stat);
      }
      stat.filesMatched += 1;
      stat.hits += hits;
      if (stat.sampleFiles.length < 5) stat.sampleFiles.push(rel);
    }
  }

  const byMatcher = [...matcherStats.values()].sort(
    (a, b) => b.hits - a.hits || b.filesMatched - a.filesMatched || a.slug.localeCompare(b.slug),
  );
  return {
    repo,
    id,
    repoDir,
    filesDiscovered: allRepoFiles.length,
    filesEligible: eligible.length,
    filesIgnoredByScope: ignoredByScopeCount,
    filesSelected: selected.length,
    filesScanned,
    excludedByLimitCount: Math.max(0, ordered.length - selected.length),
    priorityMatchedFiles,
    matchedFilesCount: matchedFiles.size,
    totalCandidateHits,
    ...(instrProbe.failedFiles.length > 0 ? { gitProbeIncompleteFiles: instrProbe.failedFiles, gitProbeError: instrProbe.probeError } : {}),
    byMatcher,
  };
}
