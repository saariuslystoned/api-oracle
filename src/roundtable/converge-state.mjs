import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, ftruncateSync, linkSync, lstatSync, mkdirSync,
  openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LEDGER_FILE, RUNS_DIR } from "../config.mjs";
import { acquireReclaimGuard } from "../locks.mjs";
import { appendLedgerRow, processStart as ledgerProcessStart, withLedgerWriter } from "../ledger.mjs";
import { newId } from "../queue.mjs";

export const hash = value => createHash("sha256")
  .update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");

function withFd(file, flags, fn) {
  const fd = openSync(file, flags, 0o600);
  try { return fn(fd); } finally { closeSync(fd); }
}

function syncParent(file) {
  withFd(dirname(file), "r", fsyncSync);
}

function durableWrite(file, flags, text) {
  withFd(file, flags, fd => {
    writeFileSync(fd, text);
    fsyncSync(fd);
  });
}

function publish(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    durableWrite(tmp, "wx", typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
    renameSync(tmp, file);
    syncParent(file);
  } finally { rmSync(tmp, { force: true }); }
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch { throw new Error("converge: missing or corrupt run state"); }
}

export function processStart(pid) {
  try { return ledgerProcessStart(pid); }
  catch (e) { throw new Error(e.message === "could not verify process identity" ? "converge: could not verify process identity" : e.message); }
}

function guardReclamation(path, fn) {
  const guard = acquireReclaimGuard(`${path}.guard`, { staleMs: Infinity });
  if (!guard) throw new Error("converge: lock busy");
  try { return fn(); } finally { guard.releaseGuard(); }
}

export function acquireRunLock(dir, unlock = false) {
  const file = join(dir, "run.lock");
  const token = randomUUID();
  const tmp = `${file}.${token}.tmp`;
  const owner = { pid: process.pid, token, startedAt: processStart(process.pid) };
  try {
    durableWrite(tmp, "wx", JSON.stringify(owner));
    try { linkSync(tmp, file); }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (!unlock) throw new Error("converge: locked; use --unlock-stale-lock only after owner exit");
      // rename alone is not compare-and-swap: a delayed second reclaimer
      // could otherwise rename the first winner's newly linked lock.
      guardReclamation(file, () => {
        if (!lstatSync(file).isFile()) throw new Error("converge: invalid lock");
        const raw = readFileSync(file, "utf8");
        if (raw.trim()) {
          let held;
          try { held = JSON.parse(raw); } catch { throw new Error("converge: corrupt lock"); }
          const live = processStart(held.pid);
          if (live && (!held.startedAt || live === held.startedAt)) throw new Error("converge: live lock");
        }
        const claimed = `${file}.reclaimed.${token}`;
        renameSync(file, claimed);
        try { linkSync(tmp, file); } finally { unlinkSync(claimed); }
      });
    }
    syncParent(file);
  } finally { rmSync(tmp, { force: true }); }
  return () => {
    if (readJson(file).token !== token) throw new Error("converge: lost run lock");
    unlinkSync(file);
    syncParent(file);
  };
}

// Only the last record can be torn. Use byte offsets, including when the
// final UTF-8 code point itself was interrupted. An intact ledger row lacking
// just its newline is already a booking; seal it instead of duplicating it.
export function recoverLines(file, ledger = false) {
  if (!existsSync(file)) return [];
  const data = readFileSync(file);
  const rows = [];
  let start = 0;
  while (start < data.length) {
    const end = data.indexOf(10, start);
    const final = end < 0 || end === data.length - 1;
    let row;
    try {
      row = JSON.parse(data.toString("utf8", start, end < 0 ? undefined : end));
    } catch {
      if (!final) throw new Error("converge: mid-file JSONL corruption");
    }
    if (row === undefined || (end < 0 && !ledger)) {
      withFd(file, "r+", fd => { ftruncateSync(fd, start); fsyncSync(fd); });
      break;
    }
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("converge: invalid JSONL record");
    rows.push(row);
    if (end < 0) { durableWrite(file, "a", "\n"); break; }
    start = end + 1;
  }
  return rows;
}

async function clearOrphan({ childPid, childStartedAt }) {
  if (!childStartedAt || childPid === process.pid || childPid <= 1) throw new Error("unsafe child identity");
  const running = () => processStart(childPid) === childStartedAt;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (!running()) return;
    try { process.kill(childPid, signal); } catch (e) { if (e.code !== "ESRCH") throw e; }
    for (let i = 0; i < 20; i++) {
      if (!running()) return;
      await delay(25);
    }
  }
  if (running()) throw new Error("converge: orphan exit unconfirmed");
}

function settlementRows(rows, entry) {
  // Older committed responses have only an attemptId. A hold is never a
  // settlement, even though both rows identify the same attempt.
  const id = entry.reconcilesReservationId;
  const existing = rows.filter(r => !r.reservation &&
    (r.attemptId === entry.attemptId || (id && r.reconcilesReservationId === id)));
  if (existing.length > 1 || (existing.length && hash(existing[0]) !== hash(entry))) {
    throw new Error("converge: conflicting ledger settlement");
  }
  return existing.length ? [] : [entry];
}

// The journal, not the phase cursor, is authoritative. Rebuilding the FSM
// from committed responses makes a crash between any two checkpoints safe.
class RunState {
  constructor(dir, checkpoint, deps) {
    this.dir = dir;
    this.checkpoint = checkpoint;
    this.journal = join(dir, "journal.jsonl");
    this.ledger = deps.ledgerFile ?? LEDGER_FILE;
    this.now = deps.now ?? Date.now;
    this.after = deps.afterDurableWrite;
    this.attempts = new Map();
    this.digest = checkpoint.evidenceHash;
  }

  save(name, value) { publish(join(this.dir, name), value); }
  checkpointPhase(fields) {
    Object.assign(this.checkpoint, fields, { journalDigest: this.digest });
    this.save("checkpoint.json", this.checkpoint);
  }

  apply(event) {
    const { type, attemptId } = event;
    const a = this.attempts.get(attemptId);
    if (type === "DISPATCH_INTENT" && !a && this.checkpoint.inputs[event.slot] === event.inputHash) {
      this.attempts.set(attemptId, { intent: event });
    } else if (a && !a.abandoned && !a.settled) {
      if (type === "WORKER_SPAWNED" && !a.spawn && !a.response) a.spawn = event;
      else if (type === "DISPATCH_CANCELLED" && !a.spawn) this.attempts.delete(attemptId);
      else if (type === "RESPONSE_COMMITTED" && a.spawn && !a.response && event.entry.attemptId === attemptId) a.response = event;
      else if (type === "LEDGER_SETTLED" && a.response) a.settled = true;
      else if (type === "ABANDONED_UNCERTAIN_COST" && !a.response) a.abandoned = event;
      else throw new Error("converge: invalid attempt transition");
    } else throw new Error("converge: corrupt journal or input hash mismatch");
  }

  record(type, attemptId, fields = {}) {
    const event = { type, attemptId, createdAt: this.now(), ...fields };
    event.digest = hash([this.digest, event]);
    this.apply(event);
    durableWrite(this.journal, "a", JSON.stringify(event) + "\n");
    this.digest = event.digest;
    this.after?.(type, event);
    return event;
  }

  ledgerRows() {
    return withLedgerWriter(this.ledger, () => recoverLines(this.ledger, true));
  }

  // Keep the read/decision/append in one critical section. Even an already
  // present settlement needs an fsync on replay before LEDGER_SETTLED.
  updateLedger(decide) {
    withLedgerWriter(this.ledger, () => {
      const entries = decide(recoverLines(this.ledger, true));
      withFd(this.ledger, "a", fd => {
        for (const entry of entries) appendLedgerRow(fd, entry);
        fsyncSync(fd);
      });
      syncParent(this.ledger);
    });
  }

  cancelUnspawned({ attemptId, reservationId }) {
    // callWorkerChild cannot send stdin before a durable WORKER_SPAWNED.
    if (this.attempts.get(attemptId).spawn) throw new Error("converge: worker already spawned");
    this.updateLedger(rows => {
      const hold = rows.find(r => r.reservation && r.reservationId === reservationId);
      if (!hold) return []; // interrupted before the wave was published
      const { reservation, reservationId: id, ...base } = hold;
      return settlementRows(rows, {
        ...base, reconcilesReservationId: id, costUsd: 0, ok: false, error: "skipped_before_submit",
      });
    });
    this.record("DISPATCH_CANCELLED", attemptId);
  }

  settle({ attemptId, entry, output }) {
    this.updateLedger(rows => settlementRows(rows, entry));
    this.after?.("LEDGER_FSYNC", entry);
    this.save(`raw-${entry.phase}-${entry.provider}-${attemptId}.json`, { entry, output });
    this.record("LEDGER_SETTLED", attemptId);
  }

  async replay(reconcile) {
    const [pin, ...events] = recoverLines(this.journal);
    if (pin?.type !== "R0_PIN" || pin.evidenceHash !== this.checkpoint.evidenceHash) {
      throw new Error("converge: R0 journal mismatch");
    }
    // A checkpoint may lag a durable append, but cannot be ahead of it.
    let anchored = this.digest === this.checkpoint.journalDigest;
    for (const { digest, ...event } of events) {
      if (digest !== hash([this.digest, event])) throw new Error("converge: corrupt journal digest");
      this.digest = digest;
      anchored ||= digest === this.checkpoint.journalDigest;
      this.apply(event);
    }
    if (!anchored) throw new Error("converge: journal shorter than checkpoint");
    for (const a of this.attempts.values()) {
      if (a.response && !a.settled) this.settle(a.response);
    }
    for (const { intent, response, abandoned, spawn } of this.attempts.values()) {
      if (response || abandoned) continue;
      if (!reconcile) throw new Error("converge: unresolved dispatch; use --reconcile-ambiguous");
      if (spawn) await clearOrphan(spawn);
      else if (!(this.now() >= intent.createdAt + intent.providerTimeoutMs)) {
        throw new Error("converge: wait for provider timeout before reconciliation");
      } else if (intent.reservationId) {
        this.cancelUnspawned(intent);
        continue;
      }
      this.record("ABANDONED_UNCERTAIN_COST", intent.attemptId, { reason: "reconciled" });
    }
  }

  spend() {
    let actual = 0, uncertain = 0, reserved = 0;
    for (const { intent, response, abandoned } of this.attempts.values()) {
      if (response) actual += response.entry.costUsd;
      else if (abandoned) uncertain += intent.worstCaseUsd;
      else reserved += intent.worstCaseUsd;
    }
    return {
      actualSpentUsd: +actual.toFixed(9), uncertainSpentUsd: +uncertain.toFixed(9),
      reservedUsd: +reserved.toFixed(9),
    };
  }
}

export async function withRun(options, pinned, validateEvidence, execute) {
  const { resume, maxUsd, unlockStaleLock, reconcileAmbiguous, deps = {} } = options;
  const runId = resume ?? (deps.newId ?? newId)();
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(runId)) throw new Error("invalid --resume run ID");
  const root = join(deps.runsDir ?? RUNS_DIR, "roundtable-converge");
  const dir = join(root, runId);
  if (!resume) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!lstatSync(root).isDirectory()) throw new Error("invalid run root");
    mkdirSync(dir, { mode: 0o700 });
    syncParent(dir);
  }
  if (!lstatSync(root).isDirectory() || !lstatSync(dir).isDirectory()) throw new Error("invalid run directory");
  const release = acquireRunLock(dir, unlockStaleLock);
  try {
    const evidence = resume ? readJson(join(dir, "evidence.json")) : pinned;
    const checkpoint = resume ? readJson(join(dir, "checkpoint.json")) : {
      runId, startedAt: (deps.now ?? Date.now)(), evidenceHash: hash(evidence), maxUsd,
      inputs: {}, editors: {}, shuffle: {}, editorProse: true,
    };
    if (checkpoint.runId !== runId || checkpoint.evidenceHash !== hash(evidence) || !validateEvidence(evidence)) {
      throw new Error("converge: pinned R0 hash mismatch");
    }
    if (!Number.isFinite(checkpoint.maxUsd) || checkpoint.maxUsd <= 0 ||
        (resume && maxUsd !== undefined && maxUsd <= checkpoint.maxUsd)) {
      throw new Error("converge: --max-usd can only increase on resume");
    }
    const state = new RunState(dir, checkpoint, deps);
    if (!resume) {
      state.save("evidence.json", evidence);
      state.checkpointPhase({ phase: "R0_PIN" });
      durableWrite(state.journal, "wx", JSON.stringify({ type: "R0_PIN", evidenceHash: checkpoint.evidenceHash }) + "\n");
      syncParent(state.journal);
    } else {
      await state.replay(reconcileAmbiguous);
      if (maxUsd !== undefined) state.checkpointPhase({ maxUsd });
    }
    options.onReady?.(runId);
    return await execute(state, evidence);
  } finally { release(); }
}
