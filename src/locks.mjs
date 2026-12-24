// Shared file locks for detached passes and JSON stores.
//
// Moved verbatim from the retired fix lane (src/fix/auto.mjs and
// src/fix/guards.mjs, tombstoned 2026-12-17) because the Gardener, nightly
// research, burn-useful, quota, credits, threads and roundtable state all
// serialize through them. Nothing here calls a provider or the network.
//
// - `acquireLock` / `readLock` / `lockHeld`: one detached pass at a time per
//   lock file, across the daemon and a shell. Every caller names its own file.
// - `withApprovalsLock`: short exclusive critical sections over one JSON store
//   (guard approvals, quotas, credits, thread imports).
// - `acquireReclaimGuard`: serializes stale-lock takeover for both.
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// Pass locks keep their original liveness probe; `lockHeld` checks the pid is
// an integer before calling it.
function passPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function readJsonSafe(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

const ts = (s) => (s ? Date.parse(s) : NaN);

function requireFile(file, fn) {
  if (typeof file !== "string" || !file) throw new Error(`${fn}: a lock file path is required`);
}

// Exclusive reclamation guard backed by per-token files inside `reclaimDir`
// (`enter-<guardToken>.json` -> `lock-<guardToken>.json`). Dead/abandoned
// guard cleanup unlinks only the exact dead `<name>` it inspected, never a
// shared path, so concurrent dead-guard recovery can never remove a newly
// acquired replacement holder's guard.
export function acquireReclaimGuard(reclaimDir, { pid = process.pid, isAlive = pidAlive, now = () => Date.now(), staleMs = 30_000, waitMs = 500, onDeadGuardObserved = null } = {}) {
  mkdirSync(reclaimDir, { recursive: true });
  const guardToken = `${String(now()).padStart(15, "0")}-${String(pid).padStart(8, "0")}-${randomUUID()}`;
  const tmpFile = join(reclaimDir, `tmp-${guardToken}.json`);
  const enterFile = join(reclaimDir, `enter-${guardToken}.json`);
  const lockFile = join(reclaimDir, `lock-${guardToken}.json`);
  const cleanupOwn = () => {
    for (const f of [tmpFile, enterFile, lockFile]) {
      try { unlinkSync(f); } catch { /* gone */ }
    }
  };
  const isLiveGuard = (rec) => Boolean(rec && typeof rec.token === "string" && (rec.token === guardToken || isAlive(rec.pid)) && Number.isFinite(rec.at) && now() - rec.at <= staleMs);
  const scan = ({ notifyDead = false } = {}) => {
    for (;;) {
      let names;
      try { names = readdirSync(reclaimDir); } catch { return { enters: [], locks: [] }; }
      let changed = false;
      const enters = [];
      const locks = [];
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const full = join(reclaimDir, name);
        if (name.startsWith("tmp-")) {
          const m = /^tmp-\d+-0*(\d+)-/.exec(name);
          const tmpPid = m ? Number(m[1]) : 0;
          try {
            const aged = Date.now() - statSync(full).mtimeMs > 30_000;
            if ((!tmpPid || !isAlive(tmpPid)) && aged) unlinkSync(full);
          } catch { /* gone */ }
          continue;
        }
        const isEnter = name.startsWith("enter-");
        const isLock = name.startsWith("lock-");
        if (!isEnter && !isLock) continue;
        let rec;
        try {
          rec = JSON.parse(readFileSync(full, "utf8"));
        } catch (e) {
          if (e.code === "ENOENT") { changed = true; break; }
          rec = null;
        }
        if (!isLiveGuard(rec)) {
          if (notifyDead && rec) onDeadGuardObserved?.(rec, name);
          try { unlinkSync(full); } catch { /* another contender already removed this dead token */ }
          changed = true;
          break;
        }
        if (isEnter) enters.push(rec);
        else locks.push(rec);
      }
      if (!changed) return { enters, locks };
    }
  };

  const deadline = Date.now() + waitMs;
  for (;;) {
    const pre = scan({ notifyDead: true });
    if (pre.locks.length === 0) {
      writeFileSync(tmpFile, JSON.stringify({ pid, token: guardToken, at: now() }) + "\n");
      renameSync(tmpFile, enterFile);
      const door = scan();
      if (door.locks.some((l) => l.token !== guardToken)) {
        cleanupOwn();
      } else {
        let promoted = false;
        try { renameSync(enterFile, lockFile); promoted = true; } catch { cleanupOwn(); }
        let won = false;
        while (promoted && existsSync(lockFile)) {
          const cur = scan();
          if (!cur.locks.some((l) => l.token === guardToken)) break;
          if (cur.locks.some((l) => l.token < guardToken)) {
            cleanupOwn();
            break;
          }
          const othersPending = cur.enters.some((e) => e.token !== guardToken) || cur.locks.some((l) => l.token !== guardToken);
          if (!othersPending) {
            won = true;
            break;
          }
          if (Date.now() >= deadline) {
            cleanupOwn();
            break;
          }
          sleepSync(2);
        }
        if (won) {
          return {
            token: guardToken,
            ownsGuard: () => {
              const cur = scan();
              return cur.locks.length === 1 && cur.locks[0].token === guardToken;
            },
            releaseGuard: () => cleanupOwn(),
          };
        }
      }
    }
    if (Date.now() >= deadline) return null;
    sleepSync(5);
  }
}

// Shared synchronization for one JSON store (guard approvals, quotas, credits,
// thread imports) so timestamp checks and mutations operate on current state
// and readers never see truncated JSON. Stale-lock takeover is serialized
// through `acquireReclaimGuard("${lockPath}.reclaim.d")` so neither competing
// reclaimers nor concurrent dead-guard recoveries can displace a live winner.
export function withApprovalsLock(file, fn, { staleMs = 30_000, timeoutMs = 5_000, reclaimWaitMs = 250, pid = process.pid, isAlive = pidAlive, now = () => Date.now(), onStaleObserved = null, onDeadGuardObserved = null } = {}) {
  requireFile(file, "withApprovalsLock");
  mkdirSync(dirname(file), { recursive: true });
  const lockPath = `${file}.lock`;
  const token = `${pid}-${now()}-${Math.random().toString(16).slice(2, 10)}`;
  const isStale = (held) => !held || !isAlive(held.pid) || !Number.isFinite(held.at) || now() - held.at > staleMs;
  const deadline = now() + timeoutMs;
  let acquired = false;
  while (!acquired) {
    const tmp = `${lockPath}.${token}.tmp`;
    try {
      const fd = openSync(tmp, "wx");
      writeFileSync(fd, JSON.stringify({ pid, token, at: now() }) + "\n");
      closeSync(fd);
      linkSync(tmp, lockPath);
      acquired = true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    } finally {
      try { unlinkSync(tmp); } catch { /* gone */ }
    }
    if (acquired) break;
    const held = readJsonSafe(lockPath);
    if (!held && !existsSync(lockPath)) continue;
    if (isStale(held)) {
      onStaleObserved?.(held);
      const guard = acquireReclaimGuard(`${lockPath}.reclaim.d`, { pid, isAlive, now, staleMs, waitMs: reclaimWaitMs, onDeadGuardObserved });
      if (guard) {
        try {
          const current = readJsonSafe(lockPath);
          if ((!current || isStale(current)) && guard.ownsGuard()) {
            const replaceTmp = `${lockPath}.${token}.replace.tmp`;
            writeFileSync(replaceTmp, JSON.stringify({ pid, token, at: now() }) + "\n");
            if (guard.ownsGuard()) {
              renameSync(replaceTmp, lockPath);
              acquired = true;
            } else {
              try { unlinkSync(replaceTmp); } catch { /* gone */ }
            }
          }
        } finally {
          guard.releaseGuard();
        }
        if (acquired) break;
      }
    }
    if (now() >= deadline) throw new Error(`timed out waiting for approvals lock ${lockPath}`);
    sleepSync(10);
  }
  try {
    return fn();
  } finally {
    try {
      const cur = readJsonSafe(lockPath);
      if (cur?.token === token) unlinkSync(lockPath);
    } catch { /* gone */ }
  }
}

export function readLock(file) {
  requireFile(file, "readLock");
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

// A lock is held while its process lives and it is younger than the longest a
// pass can run; anything else is stale and may be taken over.
export function lockHeld(lock, { isAlive = passPidAlive, now = Date.now(), maxAgeMs = 6 * 3_600_000 } = {}) {
  if (!lock || !Number.isInteger(lock.pid)) return false;
  if (!isAlive(lock.pid)) return false;
  if (lock.at && now - ts(lock.at) > maxAgeMs) return false;
  return true;
}

// Creation is exclusive (`linkSync`). Stale-lock takeover is serialized through
// `acquireReclaimGuard("${file}.reclaim.d")` so neither competing reclaimers
// nor concurrent dead-guard recoveries can displace a newly installed winner.
export function acquireLock({ file, pid = process.pid, isAlive = passPidAlive, now = Date.now(), maxAgeMs = 6 * 3_600_000, reclaimWaitMs = 500, onStaleObserved = null, onDeadGuardObserved = null } = {}) {
  requireFile(file, "acquireLock");
  mkdirSync(dirname(file), { recursive: true });
  const token = `${pid}-${now}-${Math.random().toString(16).slice(2, 10)}`;
  const owns = () => { const cur = readLock(file); return cur?.token ? cur.token === token : cur?.pid === pid; };
  const writeBody = (tsMs) => {
    const tmp = `${file}.${token}.renew.tmp`;
    writeFileSync(tmp, JSON.stringify({ pid, token, at: new Date(tsMs).toISOString() }) + "\n");
    if (!owns()) { try { unlinkSync(tmp); } catch {} return; }
    renameSync(tmp, file);
  };
  const handle = () => ({
    token,
    owns,
    renew: (tsMs = Date.now()) => { if (owns()) writeBody(tsMs); },
    release: () => { if (owns()) { try { unlinkSync(file); } catch {} } },
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    const tmp = `${file}.${token}.${attempt}.tmp`;
    try {
      const fd = openSync(tmp, "wx");
      writeFileSync(fd, JSON.stringify({ pid, token, at: new Date(now).toISOString() }) + "\n");
      closeSync(fd);
      linkSync(tmp, file);
      return handle();
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    } finally {
      try { unlinkSync(tmp); } catch {}
    }
    const existing = readLock(file);
    if (!existing && !existsSync(file)) continue;
    if (lockHeld(existing, { isAlive, now, maxAgeMs })) return { held: existing };
    onStaleObserved?.(existing);
    const guard = acquireReclaimGuard(`${file}.reclaim.d`, { pid, isAlive, now: () => now, staleMs: maxAgeMs, waitMs: reclaimWaitMs, onDeadGuardObserved });
    if (!guard) continue;
    try {
      const current = readLock(file);
      if (!current && !existsSync(file)) continue;
      if (lockHeld(current, { isAlive, now, maxAgeMs })) return { held: current };
      if (!guard.ownsGuard()) continue;
      const replaceTmp = `${file}.${token}.replace.tmp`;
      writeFileSync(replaceTmp, JSON.stringify({ pid, token, at: new Date(now).toISOString() }) + "\n");
      if (!guard.ownsGuard()) { try { unlinkSync(replaceTmp); } catch {} continue; }
      renameSync(replaceTmp, file);
      return handle();
    } finally {
      guard.releaseGuard();
    }
  }
  return { held: readLock(file) };
}
