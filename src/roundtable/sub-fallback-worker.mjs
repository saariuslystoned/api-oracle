// Isolated child worker for local subscription CLI fallback (`src/roundtable/sub-fallback.mjs`).
// Mirrors `src/worker.mjs` with an independent child-side deadline and process-tree
// termination so a parent crash/kill cannot leave a subscription CLI or its temp
// working directory behind.
import { spawn } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

const IS_POSIX = process.platform !== "win32";
const DEFAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 256 * 1024;
const KILL_GRACE_MS = 500;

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

function cleanupIsolatedCwd(dir) {
  if (!isSafeIsolatedCwd(dir)) return;
  try {
    const cur = realpathSync(process.cwd());
    const target = existsSync(dir) ? realpathSync(dir) : resolve(dir);
    if (cur === target) process.chdir(tmpdir());
  } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

const GROUP_POLL_MS = 25;
const POST_KILL_WAIT_MS = 250;

function groupAlive(pgid) {
  if (!IS_POSIX || !Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

function sendToChildTree(child, sig) {
  let sentGroup = false;
  if (IS_POSIX && Number.isInteger(child?.pid) && child.pid > 0) {
    try {
      process.kill(-child.pid, sig);
      sentGroup = true;
    } catch {
      // Fall through to direct child.kill when not a process group leader.
    }
  }
  if (!sentGroup && child) {
    try { child.kill(sig); } catch { /* ignore */ }
  }
}

let activeChild = null;
let isolatedDir = isSafeIsolatedCwd(process.cwd()) ? process.cwd() : null;
let interruptedSignal = null;
let killTimer = null;
let terminating = false;
let killSentAt = 0;

function startTermination() {
  if (terminating || !activeChild) return;
  terminating = true;
  const target = activeChild;
  sendToChildTree(target, "SIGTERM");
  killTimer = setTimeout(() => {
    killSentAt = Date.now();
    sendToChildTree(target, "SIGKILL");
  }, KILL_GRACE_MS);
}

function drainGroupAndFinish(pgid, envelope) {
  if (!terminating || !IS_POSIX || !Number.isInteger(pgid) || pgid <= 0 || !groupAlive(pgid)) {
    clearTimeout(killTimer);
    killTimer = null;
    activeChild = null;
    finish(envelope, 0);
    return;
  }
  const poll = setInterval(() => {
    if (!groupAlive(pgid)) {
      clearInterval(poll);
      clearTimeout(killTimer);
      killTimer = null;
      activeChild = null;
      finish(envelope, 0);
      return;
    }
    if (killSentAt > 0) {
      const sinceKill = Date.now() - killSentAt;
      if (sinceKill >= POST_KILL_WAIT_MS) {
        try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
        clearInterval(poll);
        clearTimeout(killTimer);
        killTimer = null;
        activeChild = null;
        finish(envelope, 0);
      }
    }
  }, GROUP_POLL_MS);
}

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    if (!interruptedSignal) interruptedSignal = sig;
    if (activeChild) {
      startTermination();
      return;
    }
    cleanupIsolatedCwd(isolatedDir);
    process.exit(1);
  });
}

function finish(envelope, exitCode = 0) {
  cleanupIsolatedCwd(isolatedDir);
  process.stdout.write(JSON.stringify(envelope), () => process.exit(exitCode));
}

function runPayload(payload) {
  const {
    bin,
    args,
    stdin = "",
    cwd = process.cwd(),
    timeoutMs = 300_000,
    maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
    maxStderrBytes = DEFAULT_MAX_STDERR_BYTES,
  } = payload ?? {};
  if (isSafeIsolatedCwd(cwd)) isolatedDir = cwd;
  if (typeof bin !== "string" || !bin.trim() || !Array.isArray(args) || !args.every(a => typeof a === "string")) {
    return finish({ ok: false, errorCode: "worker_invalid_input", error: "invalid sub-fallback worker payload" }, 0);
  }
  const stdoutCap = Number.isSafeInteger(maxStdoutBytes) && maxStdoutBytes > 0 ? maxStdoutBytes : DEFAULT_MAX_STDOUT_BYTES;
  const stderrCap = Number.isSafeInteger(maxStderrBytes) && maxStderrBytes > 0 ? maxStderrBytes : DEFAULT_MAX_STDERR_BYTES;
  const deadlineMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : 0;

  let child;
  try {
    child = spawn(bin, args, {
      env: process.env,
      cwd,
      detached: IS_POSIX,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (e) {
    return finish({
      ok: false,
      unavailable: true,
      errorCode: e?.code || "spawn_failed",
      error: `harness spawn failed: ${e?.message || "unknown"}`,
    }, 0);
  }

  activeChild = child;
  let out = "", err = "";
  let outBytes = 0, errBytes = 0;
  let outOverflow = false;
  let timedOut = false;
  let spawnError = null;
  let settled = false;

  const done = (envelope) => {
    if (settled) return;
    settled = true;
    clearTimeout(deadlineTimer);
    drainGroupAndFinish(child?.pid ?? 0, envelope);
  };

  const deadlineTimer = deadlineMs > 0
    ? setTimeout(() => {
      if (settled) return;
      timedOut = true;
      startTermination();
    }, deadlineMs)
    : null;

  child.stdout?.setEncoding?.("utf8");
  child.stdout?.on?.("data", (d) => {
    const chunk = String(d);
    const bytes = Buffer.byteLength(chunk);
    if (outBytes + bytes <= stdoutCap) {
      out += chunk;
      outBytes += bytes;
    } else {
      outOverflow = true;
    }
  });
  child.stderr?.on?.("data", (d) => {
    const chunk = String(d);
    const bytes = Buffer.byteLength(chunk);
    if (errBytes + bytes <= stderrCap) {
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
    if (spawnError && !child.pid) {
      return done({
        ok: false,
        unavailable: true,
        errorCode: spawnError?.code || "spawn_error",
        error: `harness unavailable: ${spawnError?.code || spawnError?.message || "spawn error"}`,
      });
    }
    if (interruptedSignal) {
      return done({
        ok: false,
        aborted: true,
        errorCode: "worker_terminated",
        error: `subscription fallback worker terminated (${interruptedSignal})`,
      });
    }
    if (timedOut) {
      return done({
        ok: false,
        timeout: true,
        errorCode: "timeout",
        error: `subscription fallback timed out after ${deadlineMs}ms`,
      });
    }
    if (outOverflow) {
      return done({
        ok: false,
        outOverflow: true,
        errorCode: "output_overflow",
        error: "subscription fallback output exceeded limit",
      });
    }
    if (code !== 0) {
      return done({
        ok: false,
        status: code ?? 1,
        errorCode: "exit_nonzero",
        error: `harness exited ${code}`,
      });
    }
    done({ ok: true, code: 0, stdout: out });
  });

  if (child.pid) {
    if (interruptedSignal) {
      startTermination();
      return;
    }
    try {
      child.stdin?.end?.(typeof stdin === "string" ? stdin : String(stdin ?? ""));
    } catch { /* close will handle */ }
  }
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  if (!input.trim()) {
    return finish({ ok: false, errorCode: "worker_no_input", error: "sub-fallback worker received empty stdin" }, 1);
  }
  let payload;
  try {
    payload = JSON.parse(input);
  } catch {
    return finish({ ok: false, errorCode: "worker_invalid_input", error: "sub-fallback worker received invalid JSON" }, 1);
  }
  runPayload(payload);
});
