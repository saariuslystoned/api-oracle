import { constants, openSync, closeSync, fstatSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { ROOT, STATE_DIR, QUEUE_DIR } from "../config.mjs";
import { enqueue } from "../queue.mjs";
import { collectMac } from "./collect.mjs";
import { detect, safePacket, LIMITS } from "./detect.mjs";

export const POLICY = Object.freeze({ sampleIntervalMs: 10_000, notifyCooldownMs: 3600_000, enqueueCooldownMs: 3600_000, maxEnqueuesPerDay: 4, maxStateBytes: 64 * 1024 });

function readState(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > POLICY.maxStateBytes) throw new Error("invalid state");
    const s = JSON.parse(readFileSync(fd, "utf8"));
    if (s.version !== 1 || !Number.isFinite(s.sampledAt) || !Array.isArray(s.history?.groups) || s.history.groups.length > LIMITS.maxGroups) throw new Error("invalid state");
    if (!s.history.groups.every((g) => /^[a-f0-9]{64}$/.test(g.identity) && Number.isInteger(g.count) && g.count >= 0 && g.count <= 20_000)) throw new Error("invalid state");
    safePacket(s.report);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s.queueDay) || !Number.isInteger(s.queueCount) || s.queueCount < 0 || s.queueCount > POLICY.maxEnqueuesPerDay || !Number.isFinite(s.queuedAt) || !Number.isFinite(s.notifiedAt) || !/^[a-f0-9]{64}$/.test(s.signature)) throw new Error("invalid state");
    if (!Number.isFinite(Date.parse(s.history.observedAt)) || ![s.history.processCount, s.history.summedRssMiB].every(Number.isFinite) || (s.history.swapMiB !== null && !Number.isFinite(s.history.swapMiB))) throw new Error("invalid state");
    return s;
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw new Error("machine-health: state unreadable or invalid; preserve it for inspection");
  } finally { if (fd !== undefined) closeSync(fd); }
}

function saveState(file, value) {
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data) > POLICY.maxStateBytes) throw new Error("machine-health: state exceeds limit");
  const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  } finally { try { unlinkSync(temp); } catch (e) { if (e.code !== "ENOENT") throw e; } }
}

// Look at names only. Do not parse other lanes' potentially sensitive tickets.
// Refuse intake rather than scan an unbounded shared queue.
export function hasPendingMachineHealth(queueDir = QUEUE_DIR) {
  for (const path of [queueDir, join(queueDir, "running")]) {
    let dir;
    try { dir = opendirSync(path); } catch (e) { if (e.code === "ENOENT") continue; throw e; }
    try {
      for (let count = 0; ; count++) {
        const entry = dir.readSync();
        if (!entry) break;
        if (count >= 512 || /^machine-health-.*\.json$/.test(entry.name)) return true;
      }
    } finally { dir.closeSync(); }
  }
  return false;
}

export function sampleHealth(options = {}, deps = {}) {
  const stateDir = deps.stateDir ?? join(STATE_DIR, "machine-health");
  const now = (deps.now ?? Date.now)();
  const collect = deps.collect ?? collectMac;
  const queue = deps.enqueue ?? enqueue;
  const pending = deps.pending ?? hasPendingMachineHealth;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  if (!lstatSync(stateDir).isDirectory() || lstatSync(stateDir).isSymbolicLink()) throw new Error("machine-health: state directory must be a real directory");
  const lock = join(stateDir, "sample.lock");
  let fd;
  try { fd = openSync(lock, "wx", 0o600); }
  catch (e) { if (e.code === "EEXIST") return { status: "busy", reason: "collector lock exists; no second collector started" }; throw e; }
  try {
    writeFileSync(fd, `${process.pid}\n`);
    const stateFile = join(stateDir, "latest.json");
    const before = readState(stateFile);
    if (before && now - before.sampledAt < POLICY.sampleIntervalMs) return { status: "throttled", reason: "sample interval not reached" };
    const report = detect(collect(), before?.history);
    const packet = safePacket(report);
    const signature = createHash("sha256").update(JSON.stringify(packet.issues.map(({ kind, class: c, severity }) => [kind, c, severity]).sort())).digest("hex");
    const issue = packet.issues.length > 0;
    const notify = issue && (!before || signature !== before.signature || now - before.notifiedAt >= POLICY.notifyCooldownMs);
    const day = new Date(now).toISOString().slice(0, 10);
    const state = { version: 1, sampledAt: now, history: report.history, report: packet, signature,
      notifiedAt: notify ? now : before?.notifiedAt ?? 0, queueDay: day,
      queueCount: before?.queueDay === day ? before.queueCount : 0, queuedAt: before?.queuedAt ?? 0 };
    let queueStatus = "not-requested";
    let ticketId = null;
    if (options.enqueue) {
      if (!issue) queueStatus = "healthy";
      else if (state.queueCount >= POLICY.maxEnqueuesPerDay) queueStatus = "daily-limit";
      else if (state.queuedAt && now - state.queuedAt < POLICY.enqueueCooldownMs) queueStatus = "cooldown";
      else if (pending()) queueStatus = "pending-or-queue-limit";
      else {
        // Reserve before enqueue: a crash may miss one investigation, but cannot
        // multiply paid work. The local report remains available in latest.json.
        state.queueCount++;
        state.queuedAt = now;
        saveState(stateFile, state);
        ticketId = `machine-health-${Math.floor(now / POLICY.enqueueCooldownMs)}`;
        queue({ id: ticketId, lane: "machine-health", repo: ROOT, machineHealth: packet });
        queueStatus = "queued";
      }
    }
    saveState(stateFile, state);
    return { status: issue ? "attention" : "healthy", notify, queueStatus, ticketId, report: packet };
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

export function machineHealthMain(rest, options, deps = {}) {
  if (rest.length !== 1 || rest[0] !== "sample" || Object.keys(options).some((k) => !["_", "json", "enqueue"].includes(k)) || [options.json, options.enqueue].some((v) => v !== undefined && v !== true)) {
    throw new Error("usage: oracle machine-health sample [--json] [--enqueue]");
  }
  const result = sampleHealth({ enqueue: options.enqueue === true }, deps);
  const print = deps.print ?? console.log;
  if (options.json) print(JSON.stringify(result, null, 2));
  else if (result.notify) print(`machine-health: ${result.report.issues.map((i) => `${i.kind} (${i.class}${i.count === undefined ? "" : `, count=${i.count}`})`).join(", ")} · Oracle intake: ${result.queueStatus}`);
  else if (result.queueStatus === "queued") print(`machine-health: queued ${result.ticketId}`);
  else if (result.status === "busy") print(`machine-health: ${result.reason}`);
  return result.status === "busy" ? 2 : result.status === "attention" ? 1 : 0;
}
