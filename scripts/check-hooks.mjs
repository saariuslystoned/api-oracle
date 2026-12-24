// Exercises every harness hook handler on sample stdin and checks the answer
// against its documented contract, offline. A line of `bin/verify-oracle quick`.
//
// The handlers run against a throwaway git repository on `main` with no
// briefs, so the turn-end hooks must decline to enqueue and the brief hooks
// must find nothing. The repository is made with no operator git config at
// all (no signing key, no hooks, no prompt), so `quick` stays offline and
// unattended on any machine. The child environment carries no provider key,
// ORACLE_NO_PROMPT=1 (1Password is never consulted) and every provider marked
// unavailable, so a handler that ever reached for a key would fail here
// instead of calling out. Hooks append to state/hooks.log as they do in
// normal use; state/ is machine-local and gitignored.
//
// Contracts (src/hooks.mjs, README.md, decisions/2026-10-29-spend-lanes-lock.md):
// - Claude Code Stop (`hook stop`) and legacy Codex notify (`hook codex`):
//   exit 0, empty stdout; a turn-end on main is declined.
// - Native Codex Stop (`hook codex-stop`): exit 0, stdout exactly
//   {"continue":true}; no assistant text; a turn-end on main is declined.
//   stop_hook_active does not enqueue.
// - Claude Code SessionStart / UserPromptSubmit (`hook session-start`,
//   `hook prompt`): exit 0; stdout empty or one JSON object whose
//   hookSpecificOutput.hookEventName names the event.
// - Antigravity Stop (`hook antigravity-stop`): stdout exactly
//   {"decision":"stop"}; the turn end is evaluated only when fullyIdle is not false.
// - Antigravity SessionStart / PreInvocation: stdout one JSON object, {} or
//   injectSteps carrying a systemMessage / ephemeralMessage string.
// - An unknown hook name exits non-zero.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const ORACLE = join(repositoryRoot, "bin", "oracle");
const ENQUEUE_DECLINED = /"enqueued":false/;

/** No operator git config reaches the throwaway repository: no signing, no hooks, no prompt. */
const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "verify-oracle",
  GIT_AUTHOR_EMAIL: "verify-oracle@localhost",
  GIT_COMMITTER_NAME: "verify-oracle",
  GIT_COMMITTER_EMAIL: "verify-oracle@localhost",
};

/** A git repository on `main` with one empty commit, in an existing empty directory. */
function initRepo(repo) {
  const git = (...args) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, env: GIT_ENV, stdio: "ignore", timeout: 30_000 });
  git("init", "-q");
  git("symbolic-ref", "HEAD", "refs/heads/main");
  git("commit", "-q", "--allow-empty", "-m", "init");
}

const firstLine = (error) => String(error?.message ?? error).split("\n")[0];

function run(kind, payload) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ORACLE_NO_PROMPT: "1", ORACLE_HOOK_DEBUG: "1", ORACLE_UNAVAILABLE_PROVIDERS: "openai,anthropic,gemini" };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  const result = spawnSync(process.execPath, [ORACLE, "hook", kind], { input: JSON.stringify(payload), encoding: "utf8", env, timeout: 30_000 });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error };
}

const parse = (text) => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};

/** Each case: what to send and what the contract says comes back. Returns the findings. */
export function cases(repo) {
  const claude = (event) => ({ cwd: repo, hook_event_name: event, session_id: "verify-oracle" });
  const antigravity = (extra = {}) => ({ workspacePaths: [repo], ...extra });
  const silent = (name) => (r) => {
    const findings = [];
    if (r.status !== 0) findings.push(`${name}: exit ${r.status}, expected 0`);
    if (r.stdout !== "") findings.push(`${name}: stdout must be empty, got ${JSON.stringify(r.stdout)}`);
    if (!ENQUEUE_DECLINED.test(r.stderr)) findings.push(`${name}: a turn end on main must decline to enqueue (debug line missing or enqueued)`);
    return findings;
  };
  const claudeContext = (name, event) => (r) => {
    const findings = [];
    if (r.status !== 0) findings.push(`${name}: exit ${r.status}, expected 0`);
    if (r.stdout !== "") {
      const out = parse(r.stdout);
      if (!out) findings.push(`${name}: stdout must be empty or one JSON object, got ${JSON.stringify(r.stdout)}`);
      else if (out.hookSpecificOutput?.hookEventName !== event) findings.push(`${name}: hookSpecificOutput.hookEventName must be ${event}`);
      else if (typeof out.hookSpecificOutput.additionalContext !== "string") findings.push(`${name}: additionalContext must be a string`);
    }
    return findings;
  };
  const antigravityInject = (name, field) => (r) => {
    const findings = [];
    if (r.status !== 0) findings.push(`${name}: exit ${r.status}, expected 0`);
    const out = parse(r.stdout);
    if (!out) findings.push(`${name}: stdout must be one JSON object, got ${JSON.stringify(r.stdout)}`);
    else if (Object.keys(out).length && !(Array.isArray(out.injectSteps) && out.injectSteps.length && out.injectSteps.every((step) => typeof (field === "systemMessage" ? step.systemMessage?.systemMessage : step[field]) === "string"))) {
      findings.push(`${name}: stdout must be {} or injectSteps carrying a ${field} string, got ${r.stdout}`);
    }
    return findings;
  };
  return [
    { name: "claude-stop", kind: "stop", payload: claude("Stop"), check: silent("claude-stop") },
    { name: "claude-session-start", kind: "session-start", payload: { ...claude("SessionStart"), source: "startup" }, check: claudeContext("claude-session-start", "SessionStart") },
    { name: "claude-prompt", kind: "prompt", payload: { ...claude("UserPromptSubmit"), prompt: "hello" }, check: claudeContext("claude-prompt", "UserPromptSubmit") },
    { name: "codex-notify", kind: "codex", payload: { type: "agent-turn-complete", cwd: repo, "turn-id": "verify-oracle" }, check: silent("codex-notify") },
    {
      name: "codex-stop",
      kind: "codex-stop",
      payload: {
        hook_event_name: "Stop",
        session_id: "verify-oracle",
        cwd: repo,
        turn_id: "verify-oracle",
        stop_hook_active: false,
        last_assistant_message: "verify-oracle-stop-marker",
      },
      check: (r) => {
        const findings = [];
        if (r.status !== 0) findings.push(`codex-stop: exit ${r.status}, expected 0`);
        if (r.stdout !== '{"continue":true}') findings.push(`codex-stop: stdout must be exactly {"continue":true}, got ${JSON.stringify(r.stdout)}`);
        if (r.stdout.includes("verify-oracle-stop-marker") || r.stderr.includes("verify-oracle-stop-marker")) findings.push("codex-stop: assistant text must not be printed");
        if (r.stdout.includes('"decision"')) findings.push("codex-stop: stdout must not request a continuation");
        if (!ENQUEUE_DECLINED.test(r.stderr)) findings.push("codex-stop: a turn end on main must decline to enqueue");
        return findings;
      },
    },
    {
      name: "codex-stop-reentry",
      kind: "codex-stop",
      payload: {
        hook_event_name: "Stop",
        session_id: "verify-oracle",
        cwd: repo,
        turn_id: "verify-oracle",
        stop_hook_active: true,
        last_assistant_message: "verify-oracle-stop-marker",
      },
      check: (r) => {
        const findings = [];
        if (r.status !== 0) findings.push(`codex-stop-reentry: exit ${r.status}, expected 0`);
        if (r.stdout !== '{"continue":true}') findings.push(`codex-stop-reentry: stdout must be exactly {"continue":true}, got ${JSON.stringify(r.stdout)}`);
        if (r.stdout.includes("verify-oracle-stop-marker") || r.stderr.includes("verify-oracle-stop-marker")) findings.push("codex-stop-reentry: assistant text must not be printed");
        if (/"enqueued":true/.test(r.stderr)) findings.push("codex-stop-reentry: stop_hook_active must not enqueue");
        if (!r.stderr.includes("stop hook already active")) findings.push("codex-stop-reentry: reentry must be reported");
        return findings;
      },
    },
    {
      name: "antigravity-stop",
      kind: "antigravity-stop",
      payload: antigravity({ fullyIdle: true }),
      check: (r) => {
        const findings = [];
        if (r.status !== 0) findings.push(`antigravity-stop: exit ${r.status}, expected 0`);
        if (r.stdout !== '{"decision":"stop"}') findings.push(`antigravity-stop: stdout must be exactly {"decision":"stop"}, got ${JSON.stringify(r.stdout)}`);
        if (!ENQUEUE_DECLINED.test(r.stderr)) findings.push("antigravity-stop: with fullyIdle true the turn end must be evaluated and declined on main");
        if (/"enqueued":true/.test(r.stderr)) findings.push("antigravity-stop: a turn end on main must never enqueue");
        return findings;
      },
    },
    {
      name: "antigravity-stop-busy",
      kind: "antigravity-stop",
      payload: antigravity({ fullyIdle: false }),
      check: (r) => {
        const findings = [];
        if (r.status !== 0) findings.push(`antigravity-stop-busy: exit ${r.status}, expected 0`);
        if (r.stdout !== '{"decision":"stop"}') findings.push(`antigravity-stop-busy: stdout must be exactly {"decision":"stop"}, got ${JSON.stringify(r.stdout)}`);
        if (/"enqueued":/.test(r.stderr)) findings.push("antigravity-stop-busy: with fullyIdle false the turn end must not be evaluated (a turn-end result was reported)");
        return findings;
      },
    },
    { name: "antigravity-session-start", kind: "antigravity-session-start", payload: antigravity(), check: antigravityInject("antigravity-session-start", "systemMessage") },
    { name: "antigravity-pre-invocation", kind: "antigravity-pre-invocation", payload: antigravity(), check: antigravityInject("antigravity-pre-invocation", "ephemeralMessage") },
    {
      name: "unknown-hook",
      kind: "no-such-hook",
      payload: claude("Stop"),
      check: (r) => (r.status === 0 ? ["unknown-hook: an unknown hook name must exit non-zero"] : []),
    },
  ];
}

export function auditHooks() {
  const repo = mkdtempSync(join(tmpdir(), "oracle-hook-check-"));
  const findings = [];
  const list = cases(repo);
  try {
    try {
      initRepo(repo);
    } catch (error) {
      return [`could not create the throwaway repository for the hook check: ${firstLine(error)}`];
    }
    for (const c of list) {
      const r = run(c.kind, c.payload);
      if (r.error) findings.push(`${c.name}: could not run bin/oracle (${firstLine(r.error)})`);
      else findings.push(...c.check(r));
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
  return findings.length ? findings : Object.assign([], { handlers: new Set(list.map((c) => c.kind)).size - 1, cases: list.length });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const findings = auditHooks();
  if (findings.length) {
    for (const finding of findings) console.error(`hooks: ${finding}`);
    console.error(`hooks=drift findings=${findings.length}`);
    process.exitCode = 1;
  } else {
    console.log(`hooks=clean handlers=${findings.handlers} cases=${findings.cases}`);
  }
}
