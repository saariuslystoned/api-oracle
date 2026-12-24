// Atomic daily GitHub write-quota reservations shared across CLI invocations,
// background daemons, and concurrent async repairs.
//
// Counting completed ledger lines alone allows concurrent writers (two CLI
// drains at 19/20 comments) to observe room before either network write
// finishes. Reservations live in `state/quotas.json` behind `withApprovalsLock`. Every reservation with
// a live holder PID stays active across arbitrary network/agent delays and UTC
// midnight rollovers until settled via `commit()` or `release()` (or until its
// holder process exits), and callers revalidate right before the final external
// write so rollover can never exceed the new UTC day's cap.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { STATE_DIR } from "./config.mjs";
import { dayStartIso } from "./ledger.mjs";
import { withApprovalsLock } from "./locks.mjs";

export const QUOTAS_FILE = join(STATE_DIR, "quotas.json");

const MEMORY_STORES = new WeakMap();

export function memoryQuotaStoreFor(keyObj) {
  if (!keyObj || (typeof keyObj !== "object" && typeof keyObj !== "function")) {
    return { comments: [], fixPrs: [], lessonFixPrs: [] };
  }
  let store = MEMORY_STORES.get(keyObj);
  if (!store) {
    store = { comments: [], fixPrs: [], lessonFixPrs: [] };
    MEMORY_STORES.set(keyObj, store);
  }
  return store;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function resolveNow(now) {
  const d = typeof now === "function" ? now() : (now ?? new Date());
  return d instanceof Date ? d : new Date(d);
}

export function utcDayKey(now = new Date()) {
  return dayStartIso(resolveNow(now)).slice(0, 10);
}

export function readQuotas(file = QUOTAS_FILE) {
  if (!file || !existsSync(file)) return { comments: [], fixPrs: [], lessonFixPrs: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return {
      comments: Array.isArray(parsed?.comments) ? parsed.comments : [],
      fixPrs: Array.isArray(parsed?.fixPrs) ? parsed.fixPrs : [],
      lessonFixPrs: Array.isArray(parsed?.lessonFixPrs) ? parsed.lessonFixPrs : [],
    };
  } catch {
    return { comments: [], fixPrs: [], lessonFixPrs: [] };
  }
}

function writeQuotasAtomic(data, file = QUOTAS_FILE) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}-${Math.random().toString(16).slice(2, 10)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, file);
}

// Retain every reservation whose holder process is still alive, regardless of
// UTC day rollover or elapsed wall-clock time: while the holder is alive it can
// still complete its pending GitHub write and consume capacity in the current
// UTC day. Only dead-holder entries are reclaimed automatically.
function pruneKindList(list, { isAlive }) {
  return (Array.isArray(list) ? list : []).filter(
    (r) =>
      r &&
      typeof r.token === "string" &&
      Number.isInteger(r.pid) &&
      r.pid > 0 &&
      isAlive(r.pid),
  );
}

function runLocked(quotasFile, memoryStore, fn) {
  if (quotasFile) {
    return withApprovalsLock(quotasFile, () => {
      const state = readQuotas(quotasFile);
      const res = fn(state, (next) => writeQuotasAtomic(next, quotasFile));
      return res;
    });
  }
  const store = memoryStore ?? { comments: [], fixPrs: [], lessonFixPrs: [] };
  return fn(store, (next) => {
    store.comments = next.comments;
    store.fixPrs = next.fixPrs;
    store.lessonFixPrs = next.lessonFixPrs;
  });
}

export function countReservedSlots({
  kind,
  quotasFile = QUOTAS_FILE,
  memoryStore = null,
  isAlive = pidAlive,
} = {}) {
  if (quotasFile && !existsSync(quotasFile)) return 0;
  const state = quotasFile ? readQuotas(quotasFile) : (memoryStore ?? { comments: [], fixPrs: [], lessonFixPrs: [] });
  return pruneKindList(state[kind], { isAlive }).length;
}

export function reserveDailyQuota({
  kind,
  cap,
  id = null,
  label = kind,
  countCompleted = () => 0,
  now = () => new Date(),
  quotasFile = QUOTAS_FILE,
  memoryStore = null,
  pid = process.pid,
  isAlive = pidAlive,
} = {}) {
  if (!Number.isFinite(cap)) {
    return {
      ok: true,
      token: null,
      used: 0,
      revalidate() {
        return { ok: true, used: 0 };
      },
      commit(onCommit) {
        return onCommit?.();
      },
      release() {},
    };
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`reserveDailyQuota requires a positive integer pid, got ${JSON.stringify(pid)}`);
  }
  const initialNow = resolveNow(now);
  const day = utcDayKey(initialNow);
  const nowMs = initialNow.getTime();

  const outcome = runLocked(quotasFile, memoryStore, (state, save) => {
    const active = pruneKindList(state[kind], { isAlive });
    const existing = id ? active.find((r) => r.id === id && r.pid === pid) : null;
    const completed = countCompleted(initialNow);
    if (existing) {
      const others = active.filter((r) => !(r.token === existing.token || (id && r.id === id && r.pid === pid)));
      if (completed + others.length + 1 > cap) {
        save({ ...state, [kind]: others });
        return { ok: false, token: null, used: completed + others.length, completed, inflight: others.length };
      }
      const nextList = active.map((r) => (r.token === existing.token ? { ...r, day, at: nowMs } : r));
      save({ ...state, [kind]: nextList });
      return { ok: true, reused: true, token: existing.token, used: completed + nextList.length, completed, inflight: nextList.length };
    }
    const used = completed + active.length;
    if (used >= cap) {
      if (active.length !== (state[kind]?.length ?? 0)) save({ ...state, [kind]: active });
      return { ok: false, token: null, used, completed, inflight: active.length };
    }
    const token = randomUUID();
    const nextList = [...active, { token, id: id ?? token, pid, day, at: nowMs }];
    save({ ...state, [kind]: nextList });
    return { ok: true, reused: false, token, used: used + 1, completed, inflight: nextList.length };
  });

  if (!outcome.ok) {
    return {
      ok: false,
      token: null,
      used: outcome.used,
      completed: outcome.completed,
      inflight: outcome.inflight,
      reason: `${label}: ${outcome.used} of ${cap} used or reserved today`,
      revalidate() {
        return { ok: false, used: outcome.used, reason: `${label}: ${outcome.used} of ${cap} used or reserved today` };
      },
      commit() {},
      release() {},
    };
  }

  let settled = false;
  const matches = (r) => r.token === outcome.token || (id && r.id === id && r.pid === pid);

  return {
    ok: true,
    token: outcome.token,
    used: outcome.used,
    completed: outcome.completed,
    inflight: outcome.inflight,
    revalidate({ now: checkNow } = {}) {
      if (settled) {
        return { ok: false, lost: true, used: cap, reason: `${label}: reservation already settled` };
      }
      const curNow = resolveNow(checkNow ?? now);
      const curDay = utcDayKey(curNow);
      const curMs = curNow.getTime();
      const check = runLocked(quotasFile, memoryStore, (state, save) => {
        const active = pruneKindList(state[kind], { isAlive });
        const self = active.find((r) => r.token === outcome.token);
        const completed = countCompleted(curNow);
        if (!self) {
          if (active.length !== (state[kind]?.length ?? 0)) save({ ...state, [kind]: active });
          return { ok: false, lost: true, used: completed + active.length, completed, inflight: active.length };
        }
        const others = active.filter((r) => !matches(r));
        if (completed + others.length + 1 > cap) {
          save({ ...state, [kind]: others });
          return { ok: false, lost: false, used: completed + others.length, completed, inflight: others.length };
        }
        if (self.day !== curDay || active.length !== (state[kind]?.length ?? 0)) {
          const nextList = active.map((r) => (r.token === outcome.token ? { ...r, day: curDay, at: curMs } : r));
          save({ ...state, [kind]: nextList });
        }
        return { ok: true, used: completed + others.length + 1, completed, inflight: others.length + 1 };
      });
      if (!check.ok) {
        settled = true;
        return {
          ok: false,
          lost: Boolean(check.lost),
          used: check.used,
          completed: check.completed,
          inflight: check.inflight,
          reason: check.lost
            ? `${label}: reservation no longer active`
            : `${label}: ${check.used} of ${cap} used or reserved today`,
        };
      }
      return check;
    },
    commit(onCommit) {
      if (settled) return onCommit?.();
      return runLocked(quotasFile, memoryStore, (state, save) => {
        const res = onCommit?.();
        const nextList = pruneKindList(state[kind], { isAlive }).filter((r) => !matches(r));
        save({ ...state, [kind]: nextList });
        settled = true;
        return res;
      });
    },
    release() {
      if (settled) return;
      settled = true;
      runLocked(quotasFile, memoryStore, (state, save) => {
        const nextList = pruneKindList(state[kind], { isAlive }).filter((r) => !matches(r));
        save({ ...state, [kind]: nextList });
      });
    },
  };
}
