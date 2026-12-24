// One idempotent install: background drainer (launchd on macOS, systemd user
// unit on Linux), plus opt-in Claude Code, Codex, and Antigravity hooks.
// installCodexNotify remains for the legacy wrapper and its tests. setup()
// does not call it and does not execute a notify command.
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync as writeFileUnchecked, mkdirSync, chmodSync } from "node:fs";

function assertNoSymlink(path) {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error("refusing to write through a symlink");
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
}

function openNoFollow(path, flags, mode) {
  try {
    return openSync(path, flags | (constants.O_NOFOLLOW ?? 0), mode);
  } catch (e) {
    if (e.code === "ELOOP" || e.code === "EMLINK") throw new Error("refusing to write through a symlink");
    throw e;
  }
}

function writeFileSync(path, data, options) {
  assertNoSymlink(path);
  const mode = typeof options === "object" && options?.mode != null ? options.mode : 0o666;
  const fd = openNoFollow(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, mode);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("refusing to write to a non-regular file");
    if (options !== undefined) writeFileUnchecked(fd, data, options);
    else writeFileUnchecked(fd, data);
  } finally {
    closeSync(fd);
  }
}

function copyFileSync(src, dest) {
  assertNoSymlink(src);
  assertNoSymlink(dest);
  const srcFd = openNoFollow(src, constants.O_RDONLY);
  let data;
  let mode;
  try {
    const st = fstatSync(srcFd);
    if (!st.isFile()) throw new Error("refusing to copy a non-regular file");
    mode = st.mode & 0o777;
    data = readFileSync(srcFd);
  } finally {
    closeSync(srcFd);
  }
  const destFd = openNoFollow(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, mode);
  try {
    if (!fstatSync(destFd).isFile()) throw new Error("refusing to write to a non-regular file");
    writeFileUnchecked(destFd, data);
  } finally {
    closeSync(destFd);
  }
}
import { dirname, join, resolve } from "node:path";
import { homedir, platform } from "node:os";
import { execFileSync } from "node:child_process";
import { ROOT, STATE_DIR, ensureStateDirs, dataRootEnv } from "./config.mjs";

const ORACLE = join(ROOT, "bin", "oracle");
const LABEL = "dev.api-oracle.daemon";
const ORACLE_CLAUDE_HOOK_RE = /\boracle(?:'|")?\s+hook\s+(?:stop|session-start|prompt)\b/;
const ORACLE_CODEX_HOOK_RE = /\boracle(?:'|")?\s+hook\s+codex-stop\b/;

function installClaudeHooks(settingsPath) {
  assertNoSymlink(settingsPath);
  const s = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
  s.hooks ??= {};
  const want = {
    Stop: { hooks: [{ type: "command", command: hookCommand(`${ORACLE} hook stop`), timeout: 20 }] },
    SessionStart: { hooks: [{ type: "command", command: hookCommand(`${ORACLE} hook session-start`), timeout: 10 }] },
    UserPromptSubmit: { hooks: [{ type: "command", command: hookCommand(`${ORACLE} hook prompt`), timeout: 10 }] },
  };
  let changed = false;
  for (const [ev, entry] of Object.entries(want)) {
    const list = (s.hooks[ev] ??= []);
    const has = list.some((h) => JSON.stringify(h).includes(`oracle hook ${ev === "Stop" ? "stop" : ev === "SessionStart" ? "session-start" : "prompt"}`));
    if (!has) { list.push(entry); changed = true; }
  }
  if (changed) {
    if (existsSync(settingsPath)) copyFileSync(settingsPath, `${settingsPath}.bak-oracle-${Date.now()}`);
    writeFileSync(settingsPath, JSON.stringify(s, null, 2) + "\n");
  }
  return { settingsPath, changed };
}

// Codex may wrap notify as `--previous-notify <json argv>`, including a chain
// that points back at this wrapper. Nested links are inspected only to this
// depth; a self-reference, a malformed link, or a deeper chain is not a
// forward target.
export const NOTIFY_CHAIN_MAX_DEPTH = 8;

function sameNotifyArg(part, wrapper) {
  if (part === wrapper) return true;
  return resolve(part) === resolve(wrapper);
}

function inspectNotifyWalk(argv, wrapper, maxDepth, depth, stack) {
  if (depth > maxDepth) return { ok: false, reason: "too-deep" };
  if (!Array.isArray(argv) || argv.some((part) => typeof part !== "string")) {
    return { ok: false, reason: "malformed" };
  }
  const key = JSON.stringify(argv);
  if (stack.includes(key)) return { ok: true, self: true };
  stack.push(key);
  try {
    let self = false;
    for (let i = 0; i < argv.length; i++) {
      const part = argv[i];
      if (sameNotifyArg(part, wrapper)) self = true;
      let encoded = null;
      if (part === "--previous-notify") {
        if (i + 1 >= argv.length) return { ok: false, reason: "malformed" };
        encoded = argv[++i];
      } else if (part.startsWith("--previous-notify=")) {
        encoded = part.slice("--previous-notify=".length);
      }
      if (encoded === null) continue;
      let parsed;
      try {
        parsed = JSON.parse(encoded);
      } catch {
        return { ok: false, reason: "malformed" };
      }
      const nested = typeof parsed === "string" ? [parsed] : parsed;
      const inner = inspectNotifyWalk(nested, wrapper, maxDepth, depth + 1, stack);
      if (!inner.ok) return inner;
      if (inner.self) self = true;
    }
    return { ok: true, self };
  } finally {
    stack.pop();
  }
}

export function inspectNotifyCommand(argv, wrapper, options = {}) {
  const maxDepth = options.maxDepth ?? NOTIFY_CHAIN_MAX_DEPTH;
  return inspectNotifyWalk(argv, wrapper, maxDepth, 0, []);
}

// Codex's own bound for a Stop command. Omitted, the product default is 600s.
export const CODEX_STOP_TIMEOUT_SEC = 20;

// POSIX single quotes. A checkout path can contain a space or a single quote,
// and Codex runs a Stop command through a shell.
function shellQuote(part) {
  return `'${String(part).replaceAll("'", `'\\''`)}'`;
}

function hookCommand(command) {
  const prefix = Object.entries(dataRootEnv()).map(([k, v]) => `${k}=${shellQuote(v)}`).join(" ");
  return prefix ? `${prefix} ${command}` : command;
}

export function codexStopCommand(oracleBin = ORACLE) {
  return hookCommand(`${shellQuote(oracleBin)} hook codex-stop`);
}

function legacyUnquotedStopCommand(oracleBin) {
  return `${oracleBin} hook codex-stop`;
}

function tomlKeyPath(source) {
  const text = String(source);
  const parts = [];
  let index = 0;
  while (index < text.length) {
    while (/\s/.test(text[index] ?? "")) index += 1;
    const quote = text[index];
    let part = "";
    if (quote === '"' || quote === "'") {
      index += 1;
      const start = index;
      while (index < text.length && text[index] !== quote) {
        if (quote === '"' && text[index] === "\\") index += 1;
        index += 1;
      }
      if (index >= text.length) return null;
      part = text.slice(start, index);
      index += 1;
    } else {
      const start = index;
      while (/[A-Za-z0-9_-]/.test(text[index] ?? "")) index += 1;
      if (start === index) return null;
      part = text.slice(start, index);
    }
    parts.push(part);
    while (/\s/.test(text[index] ?? "")) index += 1;
    if (index === text.length) return parts;
    if (text[index] !== ".") return null;
    index += 1;
  }
  return parts.length ? parts : null;
}

function tomlHeaderPath(line) {
  const trimmed = stripTomlComment(line).trim();
  const array = trimmed.startsWith("[[") && trimmed.endsWith("]]");
  const table = !array && trimmed.startsWith("[") && trimmed.endsWith("]");
  if (!array && !table) return null;
  return tomlKeyPath(trimmed.slice(array ? 2 : 1, array ? -2 : -1));
}

export function configHasInlineHooks(text) {
  return String(text).split(/\r?\n/).some((line) => {
    const path = tomlHeaderPath(line);
    // Codex records native hook trust under [hooks.state], which is metadata,
    // not an inline hook definition. Keep refusing every other hooks table.
    if (path) return !(path[0] === "hooks" && path[1] === "state") && path.includes("hooks");
    const trimmed = stripTomlComment(line).trim();
    return trimmed.startsWith("[") && /\bhooks\b/.test(trimmed);
  });
}

function stripTomlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quote === '"' && char === "\\") {
      i += 1;
      continue;
    }
    if ((char === '"' || char === "'") && (quote === null || quote === char)) {
      quote = quote === null ? char : null;
    } else if (char === "#" && quote === null) {
      return line.slice(0, i);
    }
  }
  return line;
}

function tomlHeaderName(line) {
  return tomlHeaderPath(line)?.join(".") ?? null;
}

function configHasDisabledNativeHooks(text) {
  let section = null;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      section = tomlHeaderName(line);
      continue;
    }
    const assignment = line.match(/^(.+?)\s*=\s*(.*)$/);
    if (!assignment) continue;
    const key = tomlKeyPath(assignment[1]);
    const value = assignment[2].trim();
    if (!key) continue;
    const nativeKey = key.length === 1 && (key[0] === "hooks" || key[0] === "codex_hooks");
    const featureKey = key.length === 2 && key[0] === "features"
      && (key[1] === "hooks" || key[1] === "codex_hooks");
    if ((section === null && nativeKey) || (section === "features" && nativeKey) || featureKey) {
      if (value === "false") return true;
    }
    if (section === "features" && nativeKey) {
      if (value !== "true") return true;
    }
    if (key.length === 1 && key[0] === "features" && value.startsWith("{")
      && /(?:^|[,{]\s*)(?:"(?:hooks|codex_hooks)"|'(?:hooks|codex_hooks)'|(?:hooks|codex_hooks))\s*=/.test(value)) {
      const nativeFlags = /(?:^|[,{]\s*)(?:"(?:hooks|codex_hooks)"|'(?:hooks|codex_hooks)'|(?:hooks|codex_hooks))\s*=\s*([^,}]*)/g;
      let mentioned = false;
      let match;
      while ((match = nativeFlags.exec(value)) !== null) {
        mentioned = true;
        if (match[1].trim() !== "true") return true;
      }
      if (!mentioned) return true;
    }
  }
  return false;
}

function replaceOnce(text, match, replacement) {
  const idx = text.indexOf(match);
  if (idx < 0 || text.indexOf(match, idx + match.length) !== -1) return null;
  return text.slice(0, idx) + replacement + text.slice(idx + match.length);
}

function removeNotifyAssignment(text, match) {
  const idx = text.indexOf(match);
  if (idx < 0 || text.indexOf(match, idx + match.length) !== -1) return null;
  let end = idx + match.length;
  if (text[end] === "\r") end += 1;
  if (text[end] === "\n") end += 1;
  else if (idx > 0 && text[idx - 1] === "\n") {
    const drop = idx > 1 && text[idx - 2] === "\r" ? 2 : 1;
    return text.slice(0, idx - drop) + text.slice(end);
  }
  return text.slice(0, idx) + text.slice(end);
}

function argvOnlyWrapper(argv, wrapper, maxDepth, depth = 0) {
  if (depth > maxDepth) return { ok: false, reason: "too-deep" };
  if (!Array.isArray(argv) || argv.some((part) => typeof part !== "string")) {
    return { ok: false, reason: "malformed" };
  }
  let sawWrapper = false;
  let foreign = false;
  for (let i = 0; i < argv.length; i++) {
    const part = argv[i];
    if (sameNotifyArg(part, wrapper)) {
      sawWrapper = true;
      continue;
    }
    let encoded = null;
    if (part === "--previous-notify") {
      if (i + 1 >= argv.length) return { ok: false, reason: "malformed" };
      encoded = argv[++i];
    } else if (part.startsWith("--previous-notify=")) {
      encoded = part.slice("--previous-notify=".length);
    } else {
      foreign = true;
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(encoded);
    } catch {
      return { ok: false, reason: "malformed" };
    }
    const nested = typeof parsed === "string" ? [parsed] : parsed;
    const inner = argvOnlyWrapper(nested, wrapper, maxDepth, depth + 1);
    if (!inner.ok) return inner;
    if (inner.only) sawWrapper = true;
    else foreign = true;
  }
  return { ok: true, only: sawWrapper && !foreign };
}

function stripOwnedNotify(argv, wrapper, maxDepth, depth = 0) {
  if (depth > maxDepth) return { ok: false, reason: "too-deep" };
  if (!Array.isArray(argv) || argv.some((part) => typeof part !== "string")) {
    return { ok: false, reason: "malformed" };
  }
  const out = [];
  let removed = false;
  for (let i = 0; i < argv.length; i++) {
    const part = argv[i];
    let encoded = null;
    let inline = false;
    if (part === "--previous-notify") {
      if (i + 1 >= argv.length) return { ok: false, reason: "malformed" };
      encoded = argv[++i];
    } else if (part.startsWith("--previous-notify=")) {
      encoded = part.slice("--previous-notify=".length);
      inline = true;
    }
    if (encoded === null) {
      out.push(part);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(encoded);
    } catch {
      return { ok: false, reason: "malformed" };
    }
    const nested = typeof parsed === "string" ? [parsed] : parsed;
    const only = argvOnlyWrapper(nested, wrapper, maxDepth, depth + 1);
    if (!only.ok) return only;
    if (only.only) {
      removed = true;
      continue;
    }
    const inner = inspectNotifyCommand(nested, wrapper, { maxDepth });
    if (!inner.ok) return { ok: false, reason: inner.reason === "too-deep" ? "too-deep" : "malformed" };
    if (!inner.self) {
      if (inline) out.push(part);
      else {
        out.push("--previous-notify");
        out.push(encoded);
      }
      continue;
    }
    const stripped = stripOwnedNotify(nested, wrapper, maxDepth, depth + 1);
    if (!stripped.ok || !stripped.removed) return { ok: false, reason: "ambiguous" };
    removed = true;
    const next = JSON.stringify(stripped.argv);
    if (inline) out.push(`--previous-notify=${next}`);
    else {
      out.push("--previous-notify");
      out.push(next);
    }
  }
  return { ok: true, argv: out, removed };
}

function readForwardArgv(forwardPath, wrapper, maxDepth) {
  if (!existsSync(forwardPath)) return { present: false };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(forwardPath, "utf8"));
  } catch {
    return { present: true, ok: false, reason: "malformed" };
  }
  const argv = parsed?.forward;
  if (!Array.isArray(argv) || argv.some((part) => typeof part !== "string")) {
    return { present: true, ok: false, reason: "malformed" };
  }
  if (argv.length === 0) return { present: true, ok: true, argv, self: false };
  const inspected = inspectNotifyCommand(argv, wrapper, { maxDepth });
  if (!inspected.ok) return { present: true, ok: false, reason: inspected.reason, argv };
  return { present: true, ok: true, argv, self: Boolean(inspected.self) };
}

function cleanSaved(saved) {
  return Boolean(saved?.present && saved.ok && !saved.self && saved.argv?.length);
}

// Decide what to do with a legacy notify line. Never executes the command.
export function planCodexNotifyMigration({ present = false, argv = [], saved = { present: false }, wrapper, maxDepth = NOTIFY_CHAIN_MAX_DEPTH } = {}) {
  if (!present) return { action: "absent" };
  const inspected = inspectNotifyCommand(argv, wrapper, { maxDepth });
  if (!inspected.ok) {
    return { action: "refuse", why: inspected.reason === "too-deep" ? "notify chain too deep" : "malformed notify" };
  }
  if (!inspected.self) return { action: "preserve", why: "unrelated notify" };
  const only = argvOnlyWrapper(argv, wrapper, maxDepth);
  if (!only.ok) {
    return { action: "refuse", why: only.reason === "too-deep" ? "notify chain too deep" : "malformed notify" };
  }
  if (only.only) {
    if (saved?.present && !saved.ok) return { action: "refuse", why: "ambiguous notify chain" };
    if (cleanSaved(saved)) return { action: "restore", argv: saved.argv, why: "restored prior notifier" };
    return { action: "remove", why: "removed oracle notify wrapper" };
  }
  if (saved?.present && !saved.ok) return { action: "refuse", why: "ambiguous notify chain" };
  const stripped = stripOwnedNotify(argv, wrapper, maxDepth);
  if (!stripped.ok || !stripped.removed || stripped.argv.length === 0) {
    return { action: "refuse", why: "ambiguous notify chain" };
  }
  const still = inspectNotifyCommand(stripped.argv, wrapper, { maxDepth });
  if (!still.ok || still.self) return { action: "refuse", why: "ambiguous notify chain" };
  if (cleanSaved(saved) && JSON.stringify(saved.argv) !== JSON.stringify(stripped.argv)) {
    return { action: "refuse", why: "ambiguous notify chain" };
  }
  return { action: "restore", argv: stripped.argv, why: "unwound oracle notify wrapper" };
}

function handlerList(group) {
  return group && typeof group === "object" && !Array.isArray(group) && Array.isArray(group.hooks)
    ? group.hooks
    : null;
}

export function addCodexStopHook(doc, { command, timeout = CODEX_STOP_TIMEOUT_SEC, aliases = [] } = {}) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { ok: false, why: "malformed hooks" };
  const next = structuredClone(doc);
  if (next.hooks == null) next.hooks = {};
  if (typeof next.hooks !== "object" || Array.isArray(next.hooks)) return { ok: false, why: "malformed hooks" };
  if (next.hooks.Stop == null) next.hooks.Stop = [];
  if (!Array.isArray(next.hooks.Stop)) return { ok: false, why: "malformed hooks" };
  const owned = new Set([command, ...aliases]);
  let changed = false;
  for (const group of next.hooks.Stop) {
    const hooks = handlerList(group);
    if (!hooks) return { ok: false, why: "malformed hooks" };
    for (const handler of hooks) {
      if (!handler || typeof handler !== "object" || Array.isArray(handler)) return { ok: false, why: "malformed hooks" };
      if (handler.type === "command" && owned.has(handler.command)) {
        if (handler.command !== command) {
          handler.command = command;
          changed = true;
        }
        if (handler.timeout !== timeout) {
          handler.timeout = timeout;
          changed = true;
        }
        return { ok: true, doc: next, changed };
      }
    }
  }
  next.hooks.Stop.push({ hooks: [{ type: "command", command, timeout }] });
  return { ok: true, doc: next, changed: true };
}

function refuseCodex(configPath, hooksPath, why) {
  return { configPath, hooksPath, changed: false, why, notify: "preserved", hook: "refused" };
}

function hasStagedCodexStopHook(doc, command, timeout) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || !doc.hooks || typeof doc.hooks !== "object") {
    return false;
  }
  for (const group of doc.hooks.Stop ?? []) {
    for (const handler of handlerList(group) ?? []) {
      if (handler?.type === "command" && handler.command === command && handler.timeout === timeout) return true;
    }
  }
  return false;
}

// Install the native Stop hook. Migrates a known Oracle notify registration
// without executing it. Ambiguous config is left byte-for-byte.
export function installCodexStop(configPath, {
  hooksPath = join(dirname(configPath), "hooks.json"),
  stateDir = STATE_DIR,
  wrapper = join(ROOT, "bin", "oracle-codex-notify"),
  oracleBin = ORACLE,
  maxDepth = NOTIFY_CHAIN_MAX_DEPTH,
  timeout = CODEX_STOP_TIMEOUT_SEC,
  cutover = false,
} = {}) {
  assertNoSymlink(configPath);
  assertNoSymlink(hooksPath);
  if (!existsSync(configPath)) return { configPath, hooksPath, changed: false, why: "no codex config" };
  const text = readFileSync(configPath, "utf8");
  if (configHasDisabledNativeHooks(text)) return refuseCodex(configPath, hooksPath, "native hooks disabled");
  const originalHooks = existsSync(hooksPath) ? readFileSync(hooksPath, "utf8") : null;
  if (configHasInlineHooks(text)) return refuseCodex(configPath, hooksPath, "inline hooks present");
  let hooksDoc = {};
  if (originalHooks != null) {
    try {
      hooksDoc = JSON.parse(originalHooks);
    } catch {
      return refuseCodex(configPath, hooksPath, "malformed hooks");
    }
  }
  const command = codexStopCommand(oracleBin);
  const legacy = legacyUnquotedStopCommand(oracleBin);
  if (cutover && !hasStagedCodexStopHook(hooksDoc, command, timeout)) {
    return refuseCodex(configPath, hooksPath, "codex stop hook not staged unchanged");
  }
  let parsed = { present: false };
  let plan = { action: "absent" };
  if (cutover) {
    if ([...text.matchAll(/^notify\s*=/gm)].length > 1) return refuseCodex(configPath, hooksPath, "ambiguous notify");
    parsed = parseNotifyAssignment(text);
    if (parsed.present && !parsed.ok) return refuseCodex(configPath, hooksPath, "malformed notify");
    const saved = readForwardArgv(join(stateDir, "codex-notify-forward.json"), wrapper, maxDepth);
    if (saved.present && !saved.ok) return refuseCodex(configPath, hooksPath, "ambiguous notify chain");
    plan = planCodexNotifyMigration({
      present: parsed.present,
      argv: parsed.argv,
      saved,
      wrapper,
      maxDepth,
    });
    if (plan.action === "refuse") return refuseCodex(configPath, hooksPath, plan.why);
  }
  const hookPlan = addCodexStopHook(hooksDoc, {
    command,
    timeout,
    aliases: legacy === command ? [] : [legacy],
  });
  if (!hookPlan.ok) return refuseCodex(configPath, hooksPath, hookPlan.why);
  let nextConfig = text;
  if (plan.action === "remove") {
    nextConfig = removeNotifyAssignment(text, parsed.match);
    if (nextConfig == null) return refuseCodex(configPath, hooksPath, "ambiguous notify");
  } else if (plan.action === "restore") {
    nextConfig = replaceOnce(text, parsed.match, `notify = ${JSON.stringify(plan.argv)}`);
    if (nextConfig == null) return refuseCodex(configPath, hooksPath, "ambiguous notify");
  }
  const nextHooks = `${JSON.stringify(hookPlan.doc, null, 2)}\n`;
  const hooksChanged = originalHooks !== nextHooks;
  const configChanged = nextConfig !== text;
  if (!hooksChanged && !configChanged) {
    return {
      configPath,
      hooksPath,
      changed: false,
      why: "already installed",
      notify: /^notify\s*=/m.test(text) ? "preserved" : "absent",
      hook: "present",
    };
  }
  if (hooksChanged) {
    mkdirSync(dirname(hooksPath), { recursive: true });
    if (originalHooks != null) copyFileSync(hooksPath, `${hooksPath}.bak-oracle-${Date.now()}`);
    writeFileSync(hooksPath, nextHooks);
  }
  if (configChanged) {
    copyFileSync(configPath, `${configPath}.bak-oracle-${Date.now()}`);
    writeFileSync(configPath, nextConfig);
  }
  const keptNotify = plan.action === "preserve" || plan.action === "absent";
  return {
    configPath,
    hooksPath,
    changed: true,
    why: keptNotify ? "installed codex stop hook" : plan.why,
    notify: /^notify\s*=/m.test(text)
      ? (plan.action === "preserve" || plan.action === "absent" ? "preserved" : plan.action)
      : "absent",
    hook: hooksChanged ? "installed" : "present",
  };
}

export function parseNotifyAssignment(text) {
  const loose = String(text).match(/^notify\s*=\s*(.*)$/m);
  if (!loose) return { present: false };
  const body = loose[1].trim();
  if (!body.startsWith("[") || !body.endsWith("]")) {
    return { present: true, ok: false, reason: "malformed", match: loose[0] };
  }
  try {
    const argv = JSON.parse(body);
    if (!Array.isArray(argv) || argv.some((part) => typeof part !== "string")) {
      return { present: true, ok: false, reason: "malformed", match: loose[0] };
    }
    return { present: true, ok: true, argv, match: loose[0] };
  } catch {
    return { present: true, ok: false, reason: "malformed", match: loose[0] };
  }
}

export function renderCodexNotifyWrapper(forward = []) {
  const lines = [
    "#!/usr/bin/env bash",
    "# Codex notify wrapper (generated by oracle setup): enqueue a diff-audit on",
    "# turn end, then forward once to the notify command that was configured before.",
    "# Re-entry exits without forwarding and without printing the turn payload.",
    "set -u",
    'if [ "${ORACLE_CODEX_NOTIFY_DEPTH:-0}" != "0" ]; then',
    "  exit 0",
    "fi",
    "export ORACLE_CODEX_NOTIFY_DEPTH=1",
    'ORACLE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/oracle"',
    'ARG="${1:-}"',
    "if printf '%s' \"$ARG\" | grep -q 'agent-turn-complete\\|turn-ended'; then",
    "  printf '%s' \"$ARG\" | \"$ORACLE\" hook codex >/dev/null 2>&1 || true",
    "fi",
    forward.length ? `exec ${forward.map(shellQuote).join(" ")} "$@"` : "exit 0",
    "",
  ];
  return lines.join("\n");
}

function writeIfChanged(path, body) {
  if (existsSync(path) && readFileSync(path, "utf8") === body) return false;
  writeFileSync(path, body);
  return true;
}

function readSavedForward(forwardPath, wrapper, maxDepth) {
  if (!existsSync(forwardPath)) return { forward: [], kept: false };
  try {
    const parsed = JSON.parse(readFileSync(forwardPath, "utf8"));
    const inspected = inspectNotifyCommand(parsed?.forward, wrapper, { maxDepth });
    if (!inspected.ok || inspected.self) return { forward: [], kept: false };
    return { forward: parsed.forward, kept: true };
  } catch {
    return { forward: [], kept: false };
  }
}

export function installCodexNotify(configPath, {
  wrapper = join(ROOT, "bin", "oracle-codex-notify"),
  stateDir = STATE_DIR,
  maxDepth = NOTIFY_CHAIN_MAX_DEPTH,
} = {}) {
  assertNoSymlink(configPath);
  assertNoSymlink(wrapper);
  if (!existsSync(configPath)) return { configPath, changed: false, why: "no codex config" };
  const text = readFileSync(configPath, "utf8");
  const parsed = parseNotifyAssignment(text);
  if (parsed.present && !parsed.ok) {
    return { configPath, changed: false, why: "malformed notify" };
  }
  let self = false;
  if (parsed.present) {
    const inspected = inspectNotifyCommand(parsed.argv, wrapper, { maxDepth });
    if (!inspected.ok) {
      return {
        configPath,
        changed: false,
        why: inspected.reason === "too-deep" ? "notify chain too deep" : "malformed notify",
      };
    }
    self = inspected.self;
  }
  const forwardPath = join(stateDir, "codex-notify-forward.json");
  assertNoSymlink(forwardPath);
  const saved = self ? readSavedForward(forwardPath, wrapper, maxDepth) : null;
  const forward = self ? saved.forward : (parsed.argv ?? []);
  if (stateDir === STATE_DIR) ensureStateDirs();
  else mkdirSync(stateDir, { recursive: true });
  mkdirSync(dirname(wrapper), { recursive: true });
  const forwardChanged = writeIfChanged(forwardPath, `${JSON.stringify({ forward }, null, 2)}\n`);
  const wrapperChanged = writeIfChanged(wrapper, renderCodexNotifyWrapper(forward));
  if (wrapperChanged) chmodSync(wrapper, 0o755);
  let configChanged = false;
  if (!self) {
    const line = `notify = ${JSON.stringify([wrapper])}`;
    const next = parsed.present ? text.replace(parsed.match, line) : `${line}\n${text}`;
    if (next !== text) {
      copyFileSync(configPath, `${configPath}.bak-oracle-${Date.now()}`);
      writeFileSync(configPath, next);
      configChanged = true;
    }
  }
  const changed = forwardChanged || wrapperChanged || configChanged;
  const result = { configPath, changed, forwards: forward };
  if (!changed) result.why = "already installed";
  else if (self && saved.kept) result.why = "preserved prior notifier";
  else if (self) result.why = "removed self-reference";
  return result;
}

// Antigravity App, CLI and IDE all read ~/.gemini/config/hooks.json.
function installAntigravityHooks(hooksPath) {
  const dir = dirname(hooksPath);
  if (!existsSync(dir)) return { hooksPath, changed: false, why: "no ~/.gemini/config (Antigravity not set up)" };
  assertNoSymlink(hooksPath);
  const s = existsSync(hooksPath) ? JSON.parse(readFileSync(hooksPath, "utf8")) : {};
  const want = {
    SessionStart: [{ type: "command", command: hookCommand(`${ORACLE} hook antigravity-session-start`), timeout: 10 }],
    PreInvocation: [{ type: "command", command: hookCommand(`${ORACLE} hook antigravity-pre-invocation`), timeout: 10 }],
    Stop: [{ type: "command", command: hookCommand(`${ORACLE} hook antigravity-stop`), timeout: 20 }],
  };
  const changed = JSON.stringify(s["api-oracle"]) !== JSON.stringify(want);
  if (changed) {
    if (existsSync(hooksPath)) copyFileSync(hooksPath, `${hooksPath}.bak-oracle-${Date.now()}`);
    s["api-oracle"] = want;
    writeFileSync(hooksPath, JSON.stringify(s, null, 2) + "\n");
  }
  return { hooksPath, changed };
}

const REQUIRED_DAEMON_PATHS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];

function xmlEscape(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function daemonPathFor(rawPath = process.env.PATH ?? "") {
  const parts = String(rawPath).split(":").map((p) => p.trim()).filter(Boolean);
  for (const req of REQUIRED_DAEMON_PATHS) {
    if (!parts.includes(req)) parts.push(req);
  }
  return parts.join(":");
}

export function daemonEnvVars({ pathEnv, home, serviceAccountOnly = false, noWatch = false, env = process.env }) {
  // Never embed OP_SERVICE_ACCOUNT_TOKEN or provider keys in LaunchAgent plists
  // or systemd units; headless hosts read the 0400 token file at op invocation time.
  const vars = {
    PATH: daemonPathFor(pathEnv),
    HOME: home,
    ORACLE_NO_PROMPT: "1",
    ...dataRootEnv(env, home),
  };
  if (serviceAccountOnly) vars.ORACLE_SERVICE_ACCOUNT_ONLY = "1";
  if (noWatch) vars.ORACLE_NO_WATCH = "1";
  return vars;
}

export function buildLaunchAgentPlist({ label = LABEL, execPath = process.execPath, oracleBin = ORACLE, root = ROOT, logOut, pathEnv = process.env.PATH ?? "", home = homedir(), serviceAccountOnly = false, noWatch = false, env: procEnv = process.env }) {
  const env = daemonEnvVars({ pathEnv, home, serviceAccountOnly, noWatch, env: procEnv });
  const envXml = Object.entries(env)
    .map(([k, v]) => `<key>${xmlEscape(k)}</key><string>${xmlEscape(v)}</string>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key><array><string>${xmlEscape(execPath)}</string><string>${xmlEscape(oracleBin)}</string><string>daemon</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>WorkingDirectory</key><string>${xmlEscape(root)}</string>
  <key>StandardOutPath</key><string>${xmlEscape(logOut)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(logOut)}</string>
  <key>EnvironmentVariables</key><dict>${envXml}</dict>
</dict></plist>
`;
}

export function buildSystemdUnit({ execPath = process.execPath, oracleBin = ORACLE, root = ROOT, pathEnv = process.env.PATH ?? "", home = homedir(), serviceAccountOnly = false, noWatch = false, env: procEnv = process.env }) {
  const env = daemonEnvVars({ pathEnv, home, serviceAccountOnly, noWatch, env: procEnv });
  const envLines = Object.entries(env)
    .filter(([k]) => k !== "HOME")
    .map(([k, v]) => ["ORACLE_STATE_DIR", "ORACLE_RUNS_DIR", "ORACLE_CONFIG_DIR", "XDG_CONFIG_HOME"].includes(k)
      ? `Environment="${k}=${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`
      : `Environment=${k}=${v}`)
    .join("\n");
  return `[Unit]
Description=api-oracle queue drainer
[Service]
ExecStart=${execPath} ${oracleBin} daemon
WorkingDirectory=${root}
Restart=always
${envLines}
[Install]
WantedBy=default.target
`;
}

// Retires any previously installed daemon service (e.g., from a prior service
// label) that targets this installation's bin/oracle daemon or matches an
// explicitly configured legacy label so upgrades never run duplicate daemons.
export function retireLegacyDaemons({
  home = homedir(),
  osPlatform = platform(),
  exec = execFileSync,
  uid = process.getuid?.(),
  oracleBin = ORACLE,
  root = ROOT,
  label = LABEL,
  legacyLabels = [],
} = {}) {
  const retired = [];
  const explicitSet = new Set(Array.isArray(legacyLabels) ? legacyLabels.filter((x) => typeof x === "string" && x.trim()) : []);
  if (osPlatform === "darwin") {
    const dir = join(home, "Library", "LaunchAgents");
    if (!existsSync(dir)) return retired;
    let names = [];
    try { names = readdirSync(dir).filter((f) => f.endsWith(".plist") && f !== `${label}.plist`).sort(); } catch { return retired; }
    for (const name of names) {
      const plistPath = join(dir, name);
      const stem = name.slice(0, -".plist".length);
      let st;
      try { st = lstatSync(plistPath); } catch { continue; }
      if (!st.isFile() || st.isSymbolicLink()) continue;
      let match = explicitSet.has(stem);
      if (!match) {
        let body = "";
        try { body = readFileSync(plistPath, "utf8"); } catch { continue; }
        const mentionsOracleDaemon = body.includes(`<string>${xmlEscape(oracleBin)}</string>`) && body.includes("<string>daemon</string>");
        const mentionsRootDaemon = body.includes(`<string>${xmlEscape(root)}</string>`) && body.includes("/bin/oracle</string>") && body.includes("<string>daemon</string>");
        match = mentionsOracleDaemon || mentionsRootDaemon;
      }
      if (!match) continue;
      try { exec("launchctl", ["bootout", `gui/${uid}`, plistPath], { stdio: "ignore" }); } catch {}
      try { unlinkSync(plistPath); } catch {}
      retired.push({ kind: "launchd", label: stem, path: plistPath });
    }
    return retired;
  }
  const dir = join(home, ".config", "systemd", "user");
  if (!existsSync(dir)) return retired;
  let names = [];
  try { names = readdirSync(dir).filter((f) => f.endsWith(".service") && f !== `${label}.service`).sort(); } catch { return retired; }
  let removedAny = false;
  for (const name of names) {
    const unitPath = join(dir, name);
    const stem = name.slice(0, -".service".length);
    let st;
    try { st = lstatSync(unitPath); } catch { continue; }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    let match = explicitSet.has(stem);
    if (!match) {
      let body = "";
      try { body = readFileSync(unitPath, "utf8"); } catch { continue; }
      const mentionsOracleDaemon = body.includes(`${oracleBin} daemon`);
      const mentionsRootDaemon = body.includes(`WorkingDirectory=${root}`) && /ExecStart=.*\/bin\/oracle\s+daemon\b/.test(body);
      match = mentionsOracleDaemon || mentionsRootDaemon;
    }
    if (!match) continue;
    try { exec("systemctl", ["--user", "disable", "--now", name], { stdio: "ignore" }); } catch {}
    try { unlinkSync(unitPath); removedAny = true; } catch {}
    retired.push({ kind: "systemd", label: stem, path: unitPath });
  }
  if (removedAny) {
    try { exec("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" }); } catch {}
  }
  return retired;
}

function installDaemon({ serviceAccountOnly = false, noWatch = false, home = homedir(), osPlatform = platform(), stateDir = STATE_DIR, exec = execFileSync, uid = process.getuid?.(), envPath = process.env.PATH ?? "", legacyLabels = [] } = {}) {
  if (stateDir === STATE_DIR) ensureStateDirs();
  else mkdirSync(stateDir, { recursive: true });
  const retired = retireLegacyDaemons({ home, osPlatform, exec, uid, legacyLabels });
  const logOut = join(stateDir, "daemon.log");
  if (osPlatform === "darwin") {
    const dir = join(home, "Library", "LaunchAgents");
    mkdirSync(dir, { recursive: true });
    const plist = join(dir, `${LABEL}.plist`);
    assertNoSymlink(plist);
    const body = buildLaunchAgentPlist({ logOut, pathEnv: envPath, home, serviceAccountOnly, noWatch });
    const changed = !existsSync(plist) || readFileSync(plist, "utf8") !== body;
    if (changed) writeFileSync(plist, body);
    try { exec("launchctl", ["bootout", `gui/${uid}`, plist], { stdio: "ignore" }); } catch {}
    exec("launchctl", ["bootstrap", `gui/${uid}`, plist], { stdio: "ignore" });
    return { kind: "launchd", path: plist, changed, log: logOut, serviceAccountOnly, noWatch, ...(retired.length ? { retired } : {}) };
  }
  const dir = join(home, ".config", "systemd", "user");
  mkdirSync(dir, { recursive: true });
  const unit = join(dir, `${LABEL}.service`);
  assertNoSymlink(unit);
  const existed = existsSync(unit);
  const body = buildSystemdUnit({ pathEnv: envPath, home, serviceAccountOnly, noWatch });
  const changed = !existed || readFileSync(unit, "utf8") !== body;
  if (changed) writeFileSync(unit, body);
  exec("systemctl", ["--user", "daemon-reload"]);
  exec("systemctl", ["--user", "enable", "--now", `${LABEL}.service`]);
  const restarted = existed && changed;
  if (restarted) exec("systemctl", ["--user", "restart", `${LABEL}.service`]);
  return { kind: "systemd", path: unit, changed, restarted, log: "journalctl --user -u " + LABEL, serviceAccountOnly, noWatch, ...(retired.length ? { retired } : {}) };
}

function linuxSecretHint({ osPlatform = platform(), serviceAccountOnly = false, exec = execFileSync } = {}) {
  if (osPlatform === "darwin" || serviceAccountOnly) return null;
  const has = (cmd) => { try { exec("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }); return true; } catch { return false; } };
  const secretTool = has("secret-tool");
  const keyringDaemon = has("gnome-keyring-daemon");
  if (secretTool && keyringDaemon) return { backend: "secret-service", ok: true };
  return {
    backend: secretTool && keyringDaemon ? "secret-service" : "file",
    ok: false,
    hint: `install libsecret and gnome-keyring so keys rest in the keyring instead of a 0600 file (Omarchy/Arch: omarchy-pkg-add libsecret gnome-keyring); then run: oracle keys sync`,
  };
}

function pruneClaudeHooks(settingsPath) {
  assertNoSymlink(settingsPath);
  if (!existsSync(settingsPath)) return { path: settingsPath, changed: false };
  const s = JSON.parse(readFileSync(settingsPath, "utf8"));
  if (!s || typeof s !== "object" || Array.isArray(s) || !s.hooks || typeof s.hooks !== "object" || Array.isArray(s.hooks)) {
    return { path: settingsPath, changed: false };
  }
  let changed = false;
  for (const [ev, list] of Object.entries(s.hooks)) {
    if (!Array.isArray(list)) continue;
    const nextList = [];
    for (const entry of list) {
      if (entry && typeof entry === "object" && Array.isArray(entry.hooks)) {
        const kept = entry.hooks.filter((h) => !ORACLE_CLAUDE_HOOK_RE.test(String(h?.command ?? "")));
        if (kept.length !== entry.hooks.length) changed = true;
        if (kept.length > 0) nextList.push({ ...entry, hooks: kept });
      } else if (entry && typeof entry === "object" && typeof entry.command === "string" && ORACLE_CLAUDE_HOOK_RE.test(entry.command)) {
        changed = true;
      } else {
        nextList.push(entry);
      }
    }
    if (nextList.length !== list.length) changed = true;
    if (nextList.length === 0) delete s.hooks[ev];
    else s.hooks[ev] = nextList;
  }
  if (Object.keys(s.hooks).length === 0) delete s.hooks;
  if (changed) {
    copyFileSync(settingsPath, `${settingsPath}.bak-oracle-${Date.now()}`);
    writeFileSync(settingsPath, JSON.stringify(s, null, 2) + "\n");
  }
  return { path: settingsPath, changed };
}

function pruneAntigravityHooks(hooksPath) {
  assertNoSymlink(hooksPath);
  if (!existsSync(hooksPath)) return { path: hooksPath, changed: false };
  const s = JSON.parse(readFileSync(hooksPath, "utf8"));
  if (!s || typeof s !== "object" || Array.isArray(s) || !Object.hasOwn(s, "api-oracle")) {
    return { path: hooksPath, changed: false };
  }
  delete s["api-oracle"];
  copyFileSync(hooksPath, `${hooksPath}.bak-oracle-${Date.now()}`);
  writeFileSync(hooksPath, JSON.stringify(s, null, 2) + "\n");
  return { path: hooksPath, changed: true };
}

function pruneCodexHooks(hooksPath) {
  assertNoSymlink(hooksPath);
  if (!existsSync(hooksPath)) return { path: hooksPath, changed: false };
  const s = JSON.parse(readFileSync(hooksPath, "utf8"));
  if (!s || typeof s !== "object" || Array.isArray(s) || !s.hooks || typeof s.hooks !== "object" || !Array.isArray(s.hooks.Stop)) {
    return { path: hooksPath, changed: false };
  }
  let changed = false;
  const nextStop = [];
  for (const group of s.hooks.Stop) {
    if (group && typeof group === "object" && Array.isArray(group.hooks)) {
      const kept = group.hooks.filter((h) => !ORACLE_CODEX_HOOK_RE.test(String(h?.command ?? "")));
      if (kept.length !== group.hooks.length) changed = true;
      if (kept.length > 0) nextStop.push({ ...group, hooks: kept });
    } else if (group && typeof group === "object" && typeof group.command === "string" && ORACLE_CODEX_HOOK_RE.test(group.command)) {
      changed = true;
    } else {
      nextStop.push(group);
    }
  }
  if (nextStop.length !== s.hooks.Stop.length) changed = true;
  if (changed) {
    if (nextStop.length === 0) delete s.hooks.Stop;
    else s.hooks.Stop = nextStop;
    copyFileSync(hooksPath, `${hooksPath}.bak-oracle-${Date.now()}`);
    writeFileSync(hooksPath, JSON.stringify(s, null, 2) + "\n");
  }
  return { path: hooksPath, changed };
}

export function pruneHooks({ home = homedir() } = {}) {
  return {
    claude: pruneClaudeHooks(join(home, ".claude", "settings.json")),
    antigravity: pruneAntigravityHooks(join(home, ".gemini", "config", "hooks.json")),
    codex: pruneCodexHooks(join(home, ".codex", "hooks.json")),
  };
}

export function setup({
  hooks = false,
  codex = undefined,
  antigravity = false,
  daemon = true,
  pruneHooks: shouldPruneHooks = false,
  serviceAccountOnly = false,
  noWatch = false,
  codexCutover = false,
  home = homedir(),
  osPlatform = platform(),
  stateDir = STATE_DIR,
  exec = execFileSync,
  uid = process.getuid?.(),
  envPath = process.env.PATH ?? "",
  legacyLabels = [],
} = {}) {
  if (serviceAccountOnly && noWatch) throw new Error("--service-account-only and --no-watch are mutually exclusive: the headless host owns scheduled watching");
  if (serviceAccountOnly && codexCutover) throw new Error("--codex-cutover cannot be combined with --service-account-only");
  if (codexCutover) {
    if (codex === false) throw new Error("--codex-cutover cannot be combined with --no-codex");
    hooks = false;
    codex = true;
    antigravity = false;
    daemon = false;
  } else {
    codex = Boolean(codex);
  }
  if (serviceAccountOnly) {
    hooks = false;
    codex = false;
    antigravity = false;
  }
  const out = {};
  const hint = linuxSecretHint({ osPlatform, serviceAccountOnly, exec });
  if (hint) out.secretStore = hint;
  if (shouldPruneHooks) out.prunedHooks = pruneHooks({ home });
  if (hooks) out.claude = installClaudeHooks(join(home, ".claude", "settings.json"));
  if (codex) out.codex = installCodexStop(join(home, ".codex", "config.toml"), { stateDir, cutover: codexCutover });
  if (antigravity) out.antigravity = installAntigravityHooks(join(home, ".gemini", "config", "hooks.json"));
  if (daemon) out.daemon = installDaemon({ serviceAccountOnly, noWatch, home, osPlatform, stateDir, exec, uid, envPath, legacyLabels });
  return out;
}

export function uninstallDaemon({ home = homedir(), osPlatform = platform(), exec = execFileSync, uid = process.getuid?.(), legacyLabels = [] } = {}) {
  const retired = retireLegacyDaemons({ home, osPlatform, exec, uid, legacyLabels });
  if (osPlatform === "darwin") {
    const plist = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    try { exec("launchctl", ["bootout", `gui/${uid}`, plist], { stdio: "ignore" }); } catch {}
    return { stopped: true, path: plist, ...(retired.length ? { retired } : {}) };
  }
  try { exec("systemctl", ["--user", "disable", "--now", `${LABEL}.service`], { stdio: "ignore" }); } catch {}
  return { stopped: true, ...(retired.length ? { retired } : {}) };
}
