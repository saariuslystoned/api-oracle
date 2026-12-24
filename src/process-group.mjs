import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const POSIX = process.platform !== "win32";
const DEFAULT_BUFFER = 1024 * 1024;
const DEFAULT_GRACE = 2000;

// Share handlers across concurrent runs. Preserve the default signal disposition
// after the last group is reaped, or leave shutdown to the caller's own handler.
const active = new Set();
const signals = ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"];
let pendingSignal;
function terminateAll(signal) {
  if (process.listenerCount(signal) === 1) pendingSignal ??= signal;
  for (const stop of active) stop(signal);
}
function killOnExit() {
  // Explicit process.exit() cannot wait for a grace timer.
  for (const stop of active) stop("exit");
}
function watchParent(stop) {
  if (!active.size) {
    for (const signal of signals) process.on(signal, terminateAll);
    process.on("exit", killOnExit);
  }
  active.add(stop);
  return () => {
    active.delete(stop);
    if (active.size) return;
    for (const signal of signals) process.off(signal, terminateAll);
    process.off("exit", killOnExit);
    if (pendingSignal) {
      const signal = pendingSignal;
      pendingSignal = undefined;
      process.kill(process.pid, signal);
    }
  };
}

function failure(error, signal = null) {
  return { status: null, signal, stdout: "", stderr: "", error };
}

export async function runInProcessGroup(bin, args, {
  cwd, env, timeoutMs, maxBuffer = DEFAULT_BUFFER, killGraceMs = DEFAULT_GRACE,
} = {}) {
  let child;
  try {
    child = spawn(bin, args, { cwd, env, detached: POSIX, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    return { ...failure(error), timedOut: false, killedGroup: false };
  }

  let error, escalation;
  let timedOut = false, killedGroup = false;
  const target = POSIX ? -child.pid : child.pid;
  function send(signal) {
    if (!child.pid) return false;
    try {
      process.kill(target, signal);
      return true;
    } catch (err) {
      if (err.code !== "ESRCH") error ??= err;
      return false;
    }
  }

  function stop(reason) {
    if (reason === "exit") return send("SIGKILL");
    if (escalation) return;
    clearTimeout(deadline);
    timedOut = reason === "timeout";
    error ??= timedOut
      ? Object.assign(new Error(`process timed out after ${timeoutMs}ms`), { code: "ETIMEDOUT" })
      : Object.assign(new Error(`process interrupted by ${reason}`), { code: "EINTR" });
    killedGroup = send("SIGTERM") && POSIX;
    // The leader may exit and all pipes may close while a descendant that
    // ignored TERM is still alive. Keep this timer referenced independently.
    escalation = new Promise((resolve) => {
      const timer = setTimeout(() => {
        send("SIGKILL");
        resolve();
      }, killGraceMs);
      child.once("close", () => {
        if (POSIX && send(0)) return;
        clearTimeout(timer);
        resolve();
      });
    });
  }

  function capture(stream) {
    const chunks = [];
    let remaining = maxBuffer;
    stream.on("data", (chunk) => {
      if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
      remaining -= chunk.length;
      if (remaining < 0 && !error) {
        error = Object.assign(new Error("process output exceeded maxBuffer"), { code: "ENOBUFS" });
        stop("maxBuffer");
      }
    });
    return () => Buffer.concat(chunks).toString("utf8");
  }

  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);
  const deadline = timeoutMs > 0 ? setTimeout(() => stop("timeout"), timeoutMs) : null;
  const unwatch = watchParent(stop);
  child.once("error", (err) => { error ??= err; });
  const [status, signal] = await new Promise((resolve) => {
    child.once("close", (code, signal) => resolve([code, signal]));
  });
  clearTimeout(deadline);
  await escalation;
  unwatch();
  return { status: error ? null : status, signal, stdout: stdout(), stderr: stderr(), error, timedOut, killedGroup };
}

// spawnSync blocks the caller's event loop. Only the helper owns the deadline,
// pipes and detached group. Keep arguments off its command line and pass the
// caller's restricted environment through unchanged. Existing spawnFn hooks use
// the native `timeout` spelling.
export function runSyncInProcessGroup(bin, args, {
  cwd, env, timeout, timeoutMs = timeout, maxBuffer = DEFAULT_BUFFER, killGraceMs = DEFAULT_GRACE,
} = {}) {
  const helper = spawnSync(process.execPath, [import.meta.filename], {
    env, encoding: "utf8",
    input: JSON.stringify({ parentPid: process.pid, bin, args, cwd, timeoutMs, maxBuffer, killGraceMs }),
    timeout: timeoutMs > 0 ? timeoutMs + killGraceMs + 30_000 : undefined,
    // Both capped streams can expand to six bytes per byte in escaped JSON.
    maxBuffer: 12 * maxBuffer + 65536,
  });
  if (helper.error || helper.status !== 0) {
    return failure(helper.error ?? new Error("process group helper failed"), helper.signal);
  }
  try {
    const { status, signal, stdout, stderr, error } = JSON.parse(helper.stdout);
    return { status, signal, stdout, stderr, error: error && Object.assign(new Error(error.message), { code: error.code }) };
  } catch {
    return failure(new Error("invalid process group helper response"));
  }
}

if (process.argv[1] === import.meta.filename) {
  const { parentPid, bin, args, ...options } = JSON.parse(readFileSync(0, "utf8"));
  // A signal sent only to the blocked caller need not reach this helper.
  const monitor = setInterval(() => {
    if (process.ppid !== parentPid) terminateAll("SIGTERM");
  }, 100);
  const { status, signal, stdout, stderr, error } = await runInProcessGroup(bin, args, options);
  clearInterval(monitor);
  process.stdout.write(JSON.stringify({ status, signal, stdout, stderr, error: error && { message: error.message, code: error.code } }));
}
