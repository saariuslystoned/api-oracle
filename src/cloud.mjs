// Status: Withdrawn (2026-10-29 amendment).
// Kept in-tree as a tested record of the withdrawn Claude Code cloud-session
// shim; not installed in any repository and cloud sessions are not a hook
// target. Do not install or copy into product repositories.
//
// Cloud-session bootstrap. A Claude Code cloud sandbox is ephemeral: no user
// settings, no Keychain, no launchd. The repo's own SessionStart hook calls
// `oracle cloud-bootstrap`, which checks keys by name, exports the cloud
// flags into the session, and starts one background drainer. Idempotent.
import { existsSync, readFileSync, writeFileSync, appendFileSync, openSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { ROOT, STATE_DIR, ensureStateDirs } from "./config.mjs";

export const CLOUD_ENV = { ORACLE_KEYS_FROM_ENV: "1", ORACLE_NO_PROMPT: "1", ORACLE_NO_WATCH: "1", ORACLE_PR_COMMENTS: "1" };
const KEY_FIELDS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"];

// Pure planner: what bootstrap would do given the environment. Tested.
export function planBootstrap({ env, pidAlive }) {
  const remote = env.CLAUDE_CODE_REMOTE === "true";
  const keys = Object.fromEntries(KEY_FIELDS.map((k) => [k, Boolean(env[k])]));
  const anyKey = Object.values(keys).some(Boolean);
  const exportsNeeded = Object.entries(CLOUD_ENV).filter(([k, v]) => env[k] !== v).map(([k]) => k);
  return {
    remote,
    keys,
    startDaemon: remote && anyKey && !pidAlive,
    exportsNeeded: remote ? exportsNeeded : [],
    message: !remote
      ? "not a cloud session; nothing to do"
      : !anyKey
        ? "cloud session but no provider keys in the environment; set OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY on the cloud environment"
        : pidAlive
          ? "drainer already running"
          : "starting drainer",
  };
}

function pidFile() {
  return join(STATE_DIR, "daemon.pid");
}

export function daemonAlive() {
  try {
    const pid = Number(readFileSync(pidFile(), "utf8").trim());
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function cloudBootstrap(env = process.env) {
  ensureStateDirs();
  const plan = planBootstrap({ env, pidAlive: daemonAlive() });
  if (!plan.remote) return { ...plan, started: false };
  // Carry the cloud flags into the rest of the session so hooks and the
  // agent's own `oracle` calls see them.
  if (env.CLAUDE_ENV_FILE && plan.exportsNeeded.length) {
    appendFileSync(env.CLAUDE_ENV_FILE, plan.exportsNeeded.map((k) => `export ${k}=${CLOUD_ENV[k]}\n`).join(""));
  }
  if (!plan.startDaemon) return { ...plan, started: false };
  const log = openSync(join(STATE_DIR, "daemon.log"), "a");
  const child = spawn(process.execPath, [join(ROOT, "bin", "oracle"), "daemon"], {
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...env, ...CLOUD_ENV },
  });
  child.unref();
  writeFileSync(pidFile(), String(child.pid));
  return { ...plan, started: true, pid: child.pid };
}

export function formatBootstrapContext(result) {
  const keys = Object.entries(result.keys).map(([k, v]) => `${k.replace("_API_KEY", "").toLowerCase()}=${v ? "set" : "missing"}`).join(" ");
  return `api-oracle cloud: ${result.message} (${keys}). Use \`oracle ask <lane>\` for delegated audits; briefs are announced here and posted to this branch's PR.`;
}
