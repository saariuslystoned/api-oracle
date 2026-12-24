// One night of the lessons batch as a resumable record: collect → submit the
// batch → (poll) → fetch → land. State per night lives in
// state/lessons/nights.json so the daemon advances a night one step per loop
// without blocking the queue, and `oracle lessons run` waits on the batch.
//
// Lifecycle rules (ClawSweeper on #12 and the oracle's own audit):
// - A preview (--dry-run) is decided first: it collects and renders the
//   request and touches no state, lock, batch, git or PR, whatever is saved.
// - One run at a time: a lock file under state/lessons/ serializes the CLI
//   and the daemon; state is read after the lock is taken.
// - An unfinished night (submitted, distilled) is advanced before anything
//   else, whatever its date and the hour: its batch is paid for, and a batch
//   submitted at 23:xx that ends after midnight still lands.
// - A night resumes from its furthest paid stage: items → land, batchId →
//   fetch. A paid batch is never resubmitted; only a night with no batch data
//   collects again (and a final night only with --force).
// - A held night spends nothing: the stop is checked before the batch is
//   submitted. Held at the landing stage (rare), the items are kept.
// Everything with an effect is injectable through `deps` for tests.
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROOT, loadConfig } from "../config.mjs";
import { dayWindow, nightWindow, within, threadsDigest, collectNight, LESSONS_DIR, WATCH_CURSOR_FILE, readWatchCursor } from "./collect.mjs";
import { submitNight, nightBatchStatus, fetchNight, buildNightRequests, distillNightOpenAi } from "./distill.mjs";
import { parseProposals, PROPOSALS_FILE } from "./proposals.mjs";
import { lessonsAppToken, githubClient } from "./github.mjs";
import { ensureWorktree, gitEnv, gitRunner, prepareBranch, stopForCurrentPrState, holdNight, landNight, WORKTREE_DIR } from "./land.mjs";
import { collectThreads } from "../threads/collect.mjs";
import { tagThreads } from "../threads/tag.mjs";
import { closeProvider, readClosures, readLedger } from "../ledger.mjs";
import { route } from "../router.mjs";
import { nextRenewal, openaiOp, resolveModelProfile, routeWithKey } from "../run.mjs";

import { maintenanceView, maintenanceNeedsPublish, hasPriorMaintenanceReport } from "./maintenance.mjs";

export const NIGHTS_FILE = join(LESSONS_DIR, "nights.json");
export const LOCK_FILE = join(LESSONS_DIR, "lock");
export const FINAL = new Set(["landed", "held", "empty"]);
export const PENDING = new Set(["submitted", "distilled"]);
const POLL_EVERY_MS = 60_000;

export function readNights(file = NIGHTS_FILE) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; }
}

export function writeNights(nights, file = NIGHTS_FILE) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(nights, null, 2) + "\n");
  renameSync(tmp, file);
}

// ---- the lock ----
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function readLockHolder(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => { Atomics.wait(SLEEP_BUF, 0, 0, ms); };

// Exclusive reclamation guard backed by per-token files inside `reclaimDir`
// (`enter-<guardToken>.json` -> `lock-<guardToken>.json`). Because each
// contender writes and unlinks only filenames carrying its own unique token
// (and dead/abandoned cleanup unlinks only the exact dead `<name>` it
// inspected, never a shared path), a delayed dead-guard recovery can never
// unlink or rename away a newly acquired replacement holder's guard.
export function acquireReclaimGuard(reclaimDir, { pid = process.pid, alive = pidAlive, now = () => Date.now(), staleMs = 3 * 3_600_000, waitMs = 500, onDeadGuardObserved = null } = {}) {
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
  const isLiveGuard = (rec) => Boolean(rec && typeof rec.token === "string" && (rec.token === guardToken || alive(rec.pid)) && Number.isFinite(rec.at) && now() - rec.at <= staleMs);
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
            if ((!tmpPid || !alive(tmpPid)) && aged) unlinkSync(full);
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

// A lease lock created atomically via linkSync and holding {pid, token, at,
// heartbeatAt}. An active holder renews heartbeatAt on a background timer and
// across batch polling so multi-hour batch waits never look stale; stale-lock
// reclamation is serialized through `acquireReclaimGuard("${path}.reclaim.d")`
// so neither competing reclaimers nor concurrent dead-guard recoveries can
// displace a newly installed live winner.
export function fileLock(path = LOCK_FILE, { staleMs = 3 * 3_600_000, heartbeatMs = 60_000, reclaimWaitMs = 500, pid = process.pid, alive = pidAlive, now = () => Date.now(), onStaleObserved = null, onDeadGuardObserved = null } = {}) {
  const token = randomUUID();
  let openedAt = null;
  let timer = null;
  const stopHeartbeat = () => { if (timer) { clearInterval(timer); timer = null; } };
  const startHeartbeat = (stamp) => {
    openedAt = stamp;
    if (heartbeatMs > 0) {
      timer = setInterval(() => { renew(); }, heartbeatMs);
      timer.unref?.();
    }
  };
  const isStale = (held) => {
    if (!held) return true;
    const lastSeen = new Date(held.heartbeatAt ?? held.at ?? 0).getTime();
    return !alive(held.pid) || !Number.isFinite(lastSeen) || now() - lastSeen > staleMs;
  };
  const owns = () => {
    const cur = readLockHolder(path);
    return Boolean(cur && cur.pid === pid && cur.token === token);
  };
  const renew = () => {
    if (!owns()) { stopHeartbeat(); return false; }
    const tmp = `${path}.${pid}.${token}.renew.tmp`;
    try {
      const stamp = new Date(now()).toISOString();
      writeFileSync(tmp, JSON.stringify({ pid, token, at: openedAt ?? stamp, heartbeatAt: stamp }) + "\n");
      if (!owns()) { try { unlinkSync(tmp); } catch { /* gone */ } stopHeartbeat(); return false; }
      renameSync(tmp, path);
      return true;
    } catch {
      try { unlinkSync(tmp); } catch { /* gone */ }
      return owns();
    }
  };
  return {
    path,
    token,
    owns,
    renew,
    acquire() {
      mkdirSync(dirname(path), { recursive: true });
      for (let attempt = 0; attempt < 3; attempt++) {
        const stamp = new Date(now()).toISOString();
        const tmp = `${path}.${pid}.${token}.${attempt}.tmp`;
        try {
          const fd = openSync(tmp, "wx");
          writeFileSync(fd, JSON.stringify({ pid, token, at: stamp, heartbeatAt: stamp }) + "\n");
          closeSync(fd);
          linkSync(tmp, path);
          startHeartbeat(stamp);
          return { ok: true };
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
        } finally {
          try { unlinkSync(tmp); } catch { /* already gone */ }
        }
        const held = readLockHolder(path);
        if (!held && !existsSync(path)) continue;
        if (held && !isStale(held)) return { ok: false, why: `another lessons run holds the lock (pid ${held.pid} since ${held.at}); it is released when that run ends` };
        onStaleObserved?.(held);
        const guard = acquireReclaimGuard(`${path}.reclaim.d`, { pid, alive, now, staleMs, waitMs: reclaimWaitMs, onDeadGuardObserved });
        if (!guard) continue;
        try {
          const current = readLockHolder(path);
          if (!current && !existsSync(path)) continue;
          if (current && !isStale(current)) {
            return { ok: false, why: `another lessons run holds the lock (pid ${current.pid} since ${current.at}); it is released when that run ends` };
          }
          if (!guard.ownsGuard()) continue;
          const freshStamp = new Date(now()).toISOString();
          const replaceTmp = `${path}.${pid}.${token}.replace.tmp`;
          writeFileSync(replaceTmp, JSON.stringify({ pid, token, at: freshStamp, heartbeatAt: freshStamp }) + "\n");
          if (!guard.ownsGuard()) { try { unlinkSync(replaceTmp); } catch { /* gone */ } continue; }
          renameSync(replaceTmp, path);
          startHeartbeat(freshStamp);
          return { ok: true };
        } finally {
          guard.releaseGuard();
        }
      }
      const held = readLockHolder(path);
      return { ok: false, why: held ? `another lessons run holds the lock (pid ${held.pid} since ${held.at}); it is released when that run ends` : `could not take the lock at ${path}` };
    },
    release() {
      stopHeartbeat();
      try {
        const cur = readLockHolder(path);
        if (cur && cur.pid === pid && (!cur.token || cur.token === token)) unlinkSync(path);
      } catch { /* not ours or already gone */ }
    },
  };
}

// Pure: may a new night start for this date? Only after the configured local
// hour, once per date, never when the hour is null. Unfinished nights are
// advanced before this is asked and are not its business.
export function dueTonight({ cfg, now = new Date(), nights = {}, date }) {
  const hour = cfg.lessons?.hour;
  if (hour === null || hour === undefined) return { due: false, why: "lessons.hour is null; only oracle lessons run starts a night" };
  if (now.getHours() < Number(hour)) return { due: false, why: `before ${hour}:00 local` };
  const n = nights[date];
  if (n && FINAL.has(n.status)) return { due: false, why: `night ${date} already ${n.status}` };
  if (n?.status === "failed") return { due: false, why: `night ${date} failed (${n.why}); rerun with oracle lessons run --date ${date}${n.batchId || n.items ? "" : " --force"}` };
  return { due: true, why: n ? `night ${date} is ${n.status}` : `night ${date} not started` };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const first = (e) => String(e?.message ?? e).split("\n")[0].slice(0, 300);

// Items already in the file, for the prompt's "already proposed" list: the
// branch's copy when the worktree has one, else main's.
function existingItems(worktree) {
  for (const p of [join(worktree, PROPOSALS_FILE), join(ROOT, PROPOSALS_FILE)]) if (existsSync(p)) return parseProposals(readFileSync(p, "utf8"));
  return [];
}

// The watcher cursor advances only once a night has landed or been held, so
// a failed night reports the same skipped runs again next time.
function advanceCursor(newKeys = [], deps = {}) {
  if (deps.saveCursor) return deps.saveCursor(newKeys);
  const keys = new Set(readWatchCursor());
  for (const k of newKeys ?? []) keys.add(k);
  mkdirSync(LESSONS_DIR, { recursive: true });
  writeFileSync(WATCH_CURSOR_FILE, JSON.stringify({ at: new Date().toISOString(), keys: [...keys] }, null, 2) + "\n");
}

export async function lessonsTick({ now = new Date(), date = null, scheduled = false, wait = false, force = false, dryRun = false, log = () => {}, deps = {} } = {}) {
  const cfg = deps.cfg ?? loadConfig();
  const L = cfg.lessons ?? {};

  const routeLessons = (entries, closures) => {
    if (deps.routeLessons) return deps.routeLessons({ cfg, entries, closures, now });
    if (!cfg?.lanes?.lessons || !cfg?.providers) {
      return { decision: { provider: "anthropic", primary: "anthropic", reasons: [] } };
    }
    if (deps.op && !deps.resolveKey) {
      return {
        decision: route("lessons", { lanes: cfg.lanes, grants: cfg.grants ?? [], entries, closures, providers: cfg.providers, policy: cfg.policy ?? {}, now }),
      };
    }
    return routeWithKey(cfg, { lane: "lessons" }, entries, closures, {
      now,
      ...(deps.resolveKey ? { resolve: deps.resolveKey } : {}),
    });
  };
  const readLessonsEntries = () => (deps.readLedger ? deps.readLedger() : (deps.op ? [] : readLedger()));
  const readLessonsClosures = () => (deps.readClosures ? deps.readClosures() : (deps.op ? {} : readClosures()));

  // Preview first, before any saved night is looked at: no lock, no state
  // written, no batch, no git, no PR.
  if (dryRun) {
    const nights = deps.nights ?? readNights();
    const window = nightWindow({ now, date, nights });
    const digest = { ...collectNight(window, deps.collect ?? {}), since: window.since };
    const entries = readLessonsEntries();
    const closures = readLessonsClosures();
    const { decision } = routeLessons(entries, closures);
    const modelProfile = decision.provider === "openai"
      ? resolveModelProfile({ pcfg: cfg.providers?.openai ?? {}, decision })
      : resolveModelProfile({ pcfg: cfg.providers?.anthropic ?? {}, laneProv: { model: L.model, effort: L.effort }, decision: decision.provider === "anthropic" ? decision : {} });
    const requests = buildNightRequests(digest, { existing: existingItems(deps.worktree ?? WORKTREE_DIR), model: modelProfile.model, maxTokens: L.maxTokens, effort: modelProfile.effort ?? L.effort });
    const researchRequest = requests.find((req) => req.custom_id.startsWith("lessons-research-")) ?? null;
    return { did: true, date: window.date, status: "dry", provider: decision.provider, route: decision, serviceTier: modelProfile.serviceTier ?? null, window: { since: window.since, start: window.start.toISOString(), end: window.end.toISOString() }, digest, request: requests[0], requests, researchRequest, maintenance: maintenanceView({ stateFile: deps.maintenanceFile, worktree: deps.worktree ?? WORKTREE_DIR, now }) };
  }

  const clock = deps.nowFn ?? (() => Date.now());
  const lock = deps.lock ?? fileLock(LOCK_FILE, { now: clock });
  const got = lock.acquire();
  if (!got.ok) return { did: false, date: dayWindow(now, date).date, why: got.why };
  try {
    const assertLock = () => {
      if (lock.owns && !lock.owns()) throw Object.assign(new Error(`lost lessons lock at ${lock.path ?? LOCK_FILE}`), { code: "LOCK_LOST" });
    };
    const renewLock = () => {
      if (lock.renew && lock.renew() === false) throw Object.assign(new Error(`lost lessons lock at ${lock.path ?? LOCK_FILE}`), { code: "LOCK_LOST" });
      assertLock();
    };
    const nights = deps.nights ?? readNights(); // after the lock, never before
    const rawSave = deps.saveNights ?? ((n) => writeNights(n));
    const save = (n) => { assertLock(); rawSave(n); };
    const op = deps.op;
    const ghRepo = L.ghRepo ?? "example-org/api-oracle";
    const effects = async () => {
      assertLock();
      if (deps.git && deps.client) return { git: deps.git, client: deps.client, worktree: deps.worktree ?? WORKTREE_DIR };
      const app = deps.app ? await deps.app() : await lessonsAppToken(cfg, ghRepo);
      if (!app.token) throw Object.assign(new Error(app.reason), { code: "NO_APP" });
      assertLock();
      const env = gitEnv({ gitIdentity: L.gitIdentity, token: app.token });
      const wt = ensureWorktree({ base: L.baseBranch ?? "main", path: deps.worktree ?? WORKTREE_DIR, git: (args, cwd) => gitRunner(cwd, env)(args) });
      return { git: gitRunner(wt.path, env), client: githubClient({ token: app.token, ghRepo, as: app.as }), worktree: wt.path };
    };
    const result = (d, r) => ({ did: true, date: d, ...r });
    const fail = (d, e) => {
      const why = first(e);
      if (e?.code !== "LOCK_LOST" && (!lock.owns || lock.owns())) {
        // Batch ids and distilled items survive a failure so a rerun resumes instead of paying again.
        nights[d] = { ...(nights[d] ?? {}), status: "failed", why, at: now.toISOString(), ...(e?.code ? { code: e.code } : {}) };
        save(nights);
      }
      log(`lessons ${d}: failed: ${why}`);
      return result(d, { status: "failed", why, code: e?.code ?? null });
    };

    // Move a night with batch data forward as far as this call may.
    const advance = async (d) => {
      let n = { ...nights[d] };
      if (!n.items && n.batchId) {
        for (;;) {
          renewLock();
          const last = n.lastPolledAt ? new Date(n.lastPolledAt).getTime() : 0;
          if (!wait && scheduled && clock() - last < POLL_EVERY_MS) return result(d, { status: "pending", batchId: n.batchId, batchStatus: n.batchStatus ?? null });
          const st = await nightBatchStatus(n.batchId, { op });
          renewLock();
          n = { ...n, status: "submitted", lastPolledAt: new Date(clock()).toISOString(), batchStatus: st.status };
          nights[d] = n;
          save(nights);
          if (st.status === "ended") break;
          if (!wait) return result(d, { status: "pending", batchId: n.batchId, batchStatus: st.status });
          log(`lessons ${d}: batch ${n.batchId} ${st.status} ${JSON.stringify(st.counts ?? {})}`);
          await sleep(deps.pollMs ?? 30_000);
          renewLock();
        }
        assertLock();
        const f = await fetchNight({ batchId: n.batchId, customId: n.customId ?? null, researchCustomId: n.researchCustomId ?? null, model: n.model, date: d }, { cfg, op, ledger: deps.ledger });
        renewLock();
        if (!f.ok) {
          // The paid request produced nothing: a rerun collects and submits again.
          nights[d] = { ...n, status: "failed", why: `batch result: ${f.error}`, batchId: null, failedBatchId: n.batchId, costUsd: f.costUsd, at: now.toISOString() };
          save(nights);
          return result(d, { status: "failed", why: `batch result: ${f.error}` });
        }
        n = { ...n, status: "distilled", items: f.items, summary: f.summary, usage: f.usage, costUsd: f.costUsd, fetchedAt: new Date(clock()).toISOString() };
        nights[d] = n;
        save(nights);
        log(`lessons ${d}: distilled ${f.items.length} items for $${f.costUsd.toFixed(4)}`);
      }
      if (n.items) {
        renewLock();
        const fx = await effects();
        assertLock();
        const r = await landNight({ cfg, date: d, items: n.items, threads: n.threads ?? [], researchBriefIds: n.researchBriefIds ?? [], summary: n.summary, counts: n.counts, cost: n.costUsd, batchId: n.batchId, model: n.model, nights, now, worktree: fx.worktree, git: fx.git, client: fx.client, candidatesDir: deps.candidatesDir, approvalsFile: deps.approvalsFile, maintenanceFile: deps.maintenanceFile, priorReport: Boolean(n.priorReport), assertLock, log });
        renewLock();
        const rec = { ...n, ...r, at: now.toISOString() };
        if (r.status === "landed") { delete rec.items; delete rec.threads; delete rec.researchBriefIds; rec.itemsLanded = n.items.length; }
        // held or failed at landing: the items stay so a rerun lands them.
        if (r.status !== "failed") advanceCursor(n.newKeys, deps);
        nights[d] = rec;
        save(nights);
        return result(d, r);
      }
      return result(d, { status: n.status });
    };

    // Collect a window and submit its batch, or record an empty or held night.
    const start = async (window) => {
      const d = window.date;
      const isCalendarDay = window.since === "calendar day";
      const isHistoricalCalendarDay = isCalendarDay && window.end.getTime() <= Math.max(now.getTime(), clock());
      let effectiveWindow = window;
      let digest = { ...collectNight(effectiveWindow, deps.collect ?? {}), since: effectiveWindow.since };
      const initialWorktree = deps.worktree ?? WORKTREE_DIR;
      const localPriorReport = hasPriorMaintenanceReport({ worktree: initialWorktree });
      let maintenanceActionable = digest.empty
        ? maintenanceNeedsPublish({ stateFile: deps.maintenanceFile, worktree: initialWorktree, now, priorReport: localPriorReport })
        : false;
      const prepassEnabled = cfg.threads?.enabled !== false && (!deps.collect || Boolean(deps.tagThreads) || Boolean(deps.threadCollect));
      let hasPrepassCandidates = false;
      let seedOnlyCollected = null;
      let calendarPrepassCollected = null;
      if (prepassEnabled) {
        if (deps.tagThreads && !deps.threadCollect) {
          hasPrepassCandidates = true;
        } else {
          try {
            const probe = collectThreads({ cfg, now, save: false, dryRun: true, ...(deps.threadCollect ?? {}) });
            const hasSeededWatermarks = Object.keys(probe?.seededWatermarks ?? {}).length > 0;
            if (isCalendarDay) {
              const inDay = (probe?.threads ?? []).filter((t) => within(t.completedAt, window));
              hasPrepassCandidates = inDay.length > 0;
              if (hasPrepassCandidates) {
                calendarPrepassCollected = { ...probe, untaggedCount: inDay.length, threads: inDay };
              }
            } else {
              hasPrepassCandidates = (probe?.untaggedCount ?? 0) > 0;
            }
            if (hasSeededWatermarks) {
              seedOnlyCollected = { ...probe, untaggedCount: 0, threads: [] };
            }
          } catch (e) {
            log(`lessons ${d}: thread-collect precheck warning: ${first(e)}`);
          }
        }
      }
      // Persist legacy watermark seeds through the locked tagger even when no
      // paid candidate is queued (zero provider calls, zero spend).
      const persistSeedsOnly = async () => {
        if (!seedOnlyCollected) return;
        try {
          await (deps.tagThreads ?? tagThreads)({
            cfg,
            now,
            ...(isHistoricalCalendarDay ? { forDate: d } : {}),
            deps: { ...(deps.threadCollect ?? {}), collected: seedOnlyCollected },
          });
          renewLock();
        } catch (e) {
          if (e?.code === "LOCK_LOST") throw e;
          log(`lessons ${d}: thread-watermark seed warning: ${first(e)}`);
        }
      };
      if (!hasPrepassCandidates) await persistSeedsOnly();
      if (digest.empty && !maintenanceActionable && !hasPrepassCandidates) {
        const emptyBase = { startedAt: now.toISOString(), since: effectiveWindow.since, coveredFrom: effectiveWindow.start.toISOString(), coveredUntil: effectiveWindow.end.toISOString(), counts: digest.counts };
        nights[d] = { status: "empty", ...emptyBase };
        save(nights);
        return result(d, { status: "empty", counts: digest.counts });
      }
      // Fail closed before any spend (including thread-tag prepass): the App identity, branch state, and rolling-PR hold gate.
      const fx = await effects();
      const preBranchPriorReport = Boolean(localPriorReport || hasPriorMaintenanceReport({ worktree: fx.worktree }));
      const prepared = await prepareBranch({ cfg, worktree: fx.worktree, git: fx.git, client: fx.client, assertLock });
      const priorReport = Boolean(preBranchPriorReport || prepared.hadMaintenanceReport);
      const preBase = { startedAt: now.toISOString(), since: effectiveWindow.since, coveredFrom: effectiveWindow.start.toISOString(), coveredUntil: effectiveWindow.end.toISOString(), counts: digest.counts };
      if (prepared.conflict) { nights[d] = { status: "failed", why: prepared.conflict, priorReport, ...preBase }; save(nights); return result(d, { status: "failed", why: prepared.conflict }); }
      const stop = await stopForCurrentPrState({ cfg, prepared, client: fx.client, now, candidatesDir: deps.candidatesDir, assertLock });
      assertLock();
      if (stop.stop) {
        assertLock();
        await persistSeedsOnly();
        const h = await holdNight({ cfg, date: d, prepared, stop, nights, client: fx.client, git: fx.git, maintenanceFile: deps.maintenanceFile, worktree: fx.worktree, now, priorReport, assertLock });
        nights[d] = { ...h, priorReport, ...preBase };
        save(nights);
        advanceCursor(digest.watch.newKeys, deps);
        log(`lessons ${d}: held, ${stop.why}; PR ${h.prUrl} asks for a decision`);
        return result(d, h);
      }
      assertLock();
      if (hasPrepassCandidates) {
        let taggedInPrepass = [];
        try {
          const prepassDeps = calendarPrepassCollected
            ? { ...(deps.threadCollect ?? {}), collected: calendarPrepassCollected }
            : (deps.threadCollect ? { ...deps.threadCollect } : null);
          const tr = await (deps.tagThreads ?? tagThreads)({
            cfg,
            now,
            ...(isHistoricalCalendarDay ? { forDate: d } : {}),
            ...(prepassDeps ? { deps: prepassDeps } : {}),
          });
          renewLock();
          taggedInPrepass = Array.isArray(tr?.tagged) ? tr.tagged : [];
          if (taggedInPrepass.length) log(`lessons ${d}: tagged ${taggedInPrepass.length} completed thread(s) ($${Number(tr.costUsd ?? 0).toFixed(4)})`);
        } catch (e) {
          if (e?.code === "LOCK_LOST") throw e;
          log(`lessons ${d}: thread-tag prepass warning: ${first(e)}`);
        }
        if (!isCalendarDay) {
          const postTagEndMs = Math.max(window.end.getTime(), now.getTime() + 1, deps.nowFn ? deps.nowFn() + 1 : 0);
          effectiveWindow = { ...window, end: new Date(postTagEndMs) };
        }
        digest = { ...collectNight(effectiveWindow, deps.collect ?? {}), since: effectiveWindow.since };
        if (isCalendarDay && taggedInPrepass.length) {
          const extraRecords = taggedInPrepass
            .filter((r) => r && (!r.completedAt || within(r.completedAt, effectiveWindow)))
            .map((r) => (r.forDate ? r : { ...r, forDate: d }));
          const extraDigest = threadsDigest(extraRecords, effectiveWindow);
          if (extraDigest.length) {
            const seenIds = new Set((digest.threads ?? []).map((t) => t.id));
            const mergedThreads = [...(digest.threads ?? [])];
            for (const t of extraDigest) {
              if (!seenIds.has(t.id)) {
                seenIds.add(t.id);
                mergedThreads.push(t);
              }
            }
            mergedThreads.sort((a, b) => String(a.id).localeCompare(String(b.id)));
            const counts = { ...digest.counts, threads: mergedThreads.length };
            digest = { ...digest, threads: mergedThreads, counts, empty: Object.values(counts).every((n) => n === 0) };
          }
        }
        maintenanceActionable = digest.empty
          ? maintenanceNeedsPublish({ stateFile: deps.maintenanceFile, worktree: initialWorktree, now, priorReport })
          : false;
      }
      const base = { startedAt: now.toISOString(), since: effectiveWindow.since, coveredFrom: effectiveWindow.start.toISOString(), coveredUntil: effectiveWindow.end.toISOString(), counts: digest.counts };
      if (digest.empty && !maintenanceActionable) {
        nights[d] = { status: "empty", ...base };
        save(nights);
        return result(d, { status: "empty", counts: digest.counts });
      }
      if (digest.empty) {
        // Maintenance alone never requires paid distillation. Reuse the same
        // landing/hold/PR machinery and persist a resumable no-spend night.
        nights[d] = { status: "distilled", ...base, items: [], threads: [], summary: "Maintenance metadata only; no model call.", counts: digest.counts, costUsd: 0, model: "deterministic", newKeys: digest.watch.newKeys, priorReport };
        save(nights);
        return advance(d);
      }
      const digestThreads = (digest.threads ?? []).map((t) => ({
        id: t.id,
        ghRepo: t.ghRepo ?? null,
        worthMining: Boolean(t.worthMining),
        decisionConfidence: t.decisionConfidence ?? null,
      }));
      const researchBriefIds = (digest.research ?? []).map((r) => r.id).filter(Boolean);
      const entries = readLessonsEntries();
      const closures = readLessonsClosures();
      const { decision } = routeLessons(entries, closures);
      const closeProviderFn = deps.closeProvider ?? closeProvider;
      const runOpenAiDistill = async (oaiDecision) => {
        const oaiProfile = resolveModelProfile({ pcfg: cfg.providers?.openai ?? {}, decision: oaiDecision });
        const oaiOp = deps.openaiOp ?? ((_, payload) => openaiOp(undefined, payload, { cfg }));
        const f = await distillNightOpenAi(digest, {
          existing: prepared.existing,
          cfg,
          model: oaiProfile.model,
          fallbackModel: oaiProfile.fallbackModel,
          reasoning: oaiProfile.reasoning ?? "high",
          serviceTier: oaiProfile.serviceTier,
          maxTokens: L.maxTokens,
          op: oaiOp,
          ledger: deps.ledger,
        });
        renewLock();
        // Admission refusal is a clean stop: never a quota closure. The
        // merged priorUsage spend was already ledgered once inside
        // distillNightOpenAi; do not close and do not retry.
        if (f.quotaRefused) closeProviderFn("openai", `quota refusal (${f.status ?? 429})`, nextRenewal(cfg, "openai"));
        if (!f.ok) {
          const why = `openai distill: ${f.error}`;
          nights[d] = { ...base, status: "failed", provider: "openai", model: f.model, ...(f.serviceTier ? { serviceTier: f.serviceTier } : {}), ...(f.admissionRefused ? { admissionRefused: true, ...(f.status ? { admissionStatus: f.status } : {}) } : {}), why, costUsd: f.costUsd, at: now.toISOString() };
          save(nights);
          return result(d, { status: "failed", provider: "openai", why });
        }
        nights[d] = {
          status: "distilled",
          provider: "openai",
          model: f.model,
          ...(f.serviceTier ? { serviceTier: f.serviceTier } : {}),
          ...base,
          items: f.items,
          summary: f.summary,
          usage: f.usage,
          costUsd: f.costUsd,
          fetchedAt: new Date(clock()).toISOString(),
          threads: digestThreads,
          ...(researchBriefIds.length ? { researchBriefIds } : {}),
          newKeys: digest.watch.newKeys,
          prNumber: prepared.pr?.number ?? null,
          priorReport,
        };
        save(nights);
        log(`lessons ${d}: distilled ${f.items.length} items via openai/${f.model}${f.serviceTier ? ` (${f.serviceTier})` : ""} for $${f.costUsd.toFixed(4)}`);
        return advance(d);
      };

      if (!decision.provider) {
        throw new Error(`no open provider for lessons: ${decision.reasons.join("; ")}`);
      }
      if (decision.provider === "openai") {
        return await runOpenAiDistill(decision);
      }

      const anthropicProfile = resolveModelProfile({
        pcfg: cfg.providers?.anthropic ?? {},
        laneProv: { model: L.model, effort: L.effort },
        decision,
      });
      try {
        const s = await submitNight(digest, { existing: prepared.existing, model: anthropicProfile.model, maxTokens: L.maxTokens, effort: anthropicProfile.effort ?? L.effort, op });
        renewLock();
        nights[d] = { status: "submitted", provider: "anthropic", ...s, ...base, threads: digestThreads, ...(researchBriefIds.length ? { researchBriefIds } : {}), newKeys: digest.watch.newKeys, prNumber: prepared.pr?.number ?? null, priorReport };
        save(nights);
        log(`lessons ${d}: submitted batch ${s.batchId} on ${s.model} (${JSON.stringify(digest.counts)})`);
        return result(d, { status: "submitted", batchId: s.batchId });
      } catch (e) {
        if (!e?.quotaRefusal || cfg.lanes?.lessons?.fallback !== "openai") throw e;
        const until = nextRenewal(cfg, "anthropic");
        closeProviderFn("anthropic", `quota refusal (${e.status ?? 429})`, until);
        const updatedClosures = { ...closures, anthropic: { reason: `quota refusal (${e.status ?? 429})`, until } };
        const fallbackRoute = routeLessons(entries, updatedClosures);
        if (fallbackRoute.decision.provider !== "openai") throw e;
        log(`lessons ${d}: anthropic quota refusal (${e.status ?? 429}), falling back to openai`);
        return await runOpenAiDistill(fallbackRoute.decision);
      }
    };

    // One date: resume its paid stage, refuse a finished one without --force, else start it.
    const run = async (window) => {
      const d = window.date;
      const n = nights[d];
      if (n && (n.items || n.batchId) && !(FINAL.has(n.status) && !force)) return advance(d);
      if (n && (FINAL.has(n.status) || n.status === "failed") && !force) return { did: false, date: d, why: `night ${d} already ${n.status}${n.why ? ` (${n.why})` : ""}; pass --force to run it again` };
      const s = await start(window);
      return s.status === "submitted" && wait ? advance(d) : s;
    };

    const pendingDates = Object.keys(nights).filter((d) => PENDING.has(nights[d].status)).sort();
    if (scheduled) {
      // Unfinished nights first, oldest first, one step per loop, whatever the date or the hour.
      if (pendingDates.length) { const d = pendingDates[0]; try { return await advance(d); } catch (e) { return fail(d, e); } }
      const window = nightWindow({ now, nights });
      const due = dueTonight({ cfg, now, nights, date: window.date });
      if (!due.due) return { did: false, date: window.date, why: due.why };
      try { return await start(window); } catch (e) { return fail(window.date, e); }
    }
    if (date) { const window = nightWindow({ now, date, nights }); try { return await run(window); } catch (e) { return fail(window.date, e); } }
    // Tonight, after every unfinished night has been finished (a pending or
    // failed one stops here, and tonight's own record is tonight).
    const window = nightWindow({ now, nights });
    for (const d of pendingDates) {
      let r;
      try { r = await advance(d); } catch (e) { return fail(d, e); }
      if ((r.status !== "landed" && r.status !== "held") || d === window.date) return r;
    }
    try { return await run(window); } catch (e) { return fail(window.date, e); }
  } finally {
    lock.release();
  }
}
