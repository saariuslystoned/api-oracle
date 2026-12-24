// Local spend ledger: one JSON line per run. No balance tracking; cost is an
// estimate from returned usage and the local price table.
import { execFileSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LEDGER_FILE, CLOSURES_FILE, ensureStateDirs } from "./config.mjs";

let cachedSelfStart;

// ps lstart is stable across invocations on Darwin and Linux. Never treat
// permission errors or a failed ps lookup of a live PID as evidence of exit.
export function processStart(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid recorded PID");
  if (pid === process.pid && cachedSelfStart !== undefined) return cachedSelfStart;
  try {
    const start = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" }, stdio: "pipe",
    }).trim();
    if (start) {
      if (pid === process.pid) cachedSelfStart = start;
      return start;
    }
  } catch { /* confirm absence below */ }
  try { process.kill(pid, 0); } catch (e) { if (e.code === "ESRCH") return null; }
  throw new Error("could not verify process identity");
}

export function pricesFor(pcfg, model) {
  const table = pcfg.prices ?? {};
  if (table.input !== undefined) return table; // flat table
  return table[model] ?? table.default ?? {};
}

export function speedMultiplierFor(pcfg, { serviceTier = null, speed = null } = {}) {
  const tierMul = typeof serviceTier === "string" ? pcfg?.serviceTierMultipliers?.[serviceTier] : null;
  if (typeof tierMul === "number" && Number.isFinite(tierMul) && tierMul > 0) return tierMul;
  const speedMul = typeof speed === "string" ? pcfg?.speedMultipliers?.[speed] : null;
  if (typeof speedMul === "number" && Number.isFinite(speedMul) && speedMul > 0) return speedMul;
  return 1;
}

// Sum cost over per-model iterations (advisor runs), falling back to the
// flat usage when no iteration breakdown exists, and apply any configured
// service-tier or fast-speed multiplier.
export function costFromIterations(pcfg, model, usage, iterations, tierOpts = null) {
  const base = iterations?.length
    ? iterations.reduce((a, it) => a + priceUsd(pricesFor(pcfg, it.model), it), 0)
    : priceUsd(pricesFor(pcfg, model), usage);
  const mul = speedMultiplierFor(pcfg, tierOpts ?? {});
  return mul === 1 ? base : +(base * mul).toFixed(9);
}

export function priceUsd(prices, usage) {
  const u = usage ?? {};
  const per = (n, p) => ((n ?? 0) / 1_000_000) * (p ?? 0);
  return (
    per(u.input, prices.input) +
    per(u.cachedInput, prices.cachedInput) +
    per(u.cacheWrite, prices.cacheWrite) +
    per(u.cacheWrite5m, prices.cacheWrite5m ?? prices.cacheWrite) +
    per(u.output, prices.output) +
    (u.searches ?? 0) * (prices.perSearch ?? 0)
  );
}

export function appendLedger(entry) {
  ensureStateDirs();
  withLedgerWriter(LEDGER_FILE, () => appendLedgerRow(LEDGER_FILE, entry));
}

function publishLedgerClaim(dir, name, payload) {
  const tmp = join(dir, `.tmp-${name}`);
  const claim = join(dir, name);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, payload);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { linkSync(tmp, claim); } finally { rmSync(tmp, { force: true }); }
  return claim;
}

function readLedgerClaim(file, name) {
  let raw;
  try { raw = readFileSync(file, "utf8"); } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  if (!raw.trim()) {
    const pid = Number(name.split("-")[0]);
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("invalid ledger claim");
    return { pid, startedAt: null };
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error("invalid ledger claim"); }
  if (!Number.isSafeInteger(parsed?.pid) || parsed.pid < 1) throw new Error("invalid ledger claim");
  const startedAt = typeof parsed.startedAt === "string" && parsed.startedAt.trim() ? parsed.startedAt.trim() : null;
  return { pid: parsed.pid, startedAt };
}

// A tail repair must not truncate a concurrent append from another lane.
// Publish a unique claim carrying `{ pid, startedAt }` atomically via tmp+link
// before scanning. Only a sole claimant may enter; overlapping contenders back
// off *without* holding a claim. Dead or PID-reused claims have unique names so
// cleaning one can never remove a successor's lock.
export function withLedgerWriter(file, fn, { timeoutMs = 10_000, processStartFn = processStart } = {}) {
  const dir = `${file}.guard`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const selfStart = processStartFn(process.pid);
  const payload = JSON.stringify({ pid: process.pid, startedAt: selfStart });
  const name = `${process.pid}-${randomUUID()}`;
  const deadline = Date.now() + timeoutMs;
  do {
    const claim = publishLedgerClaim(dir, name, payload);
    try {
      const busy = readdirSync(dir).some(other => {
        if (other === name || other.startsWith(".")) return false;
        const otherPath = join(dir, other);
        const held = readLedgerClaim(otherPath, other);
        if (!held) return false;
        let live;
        try { live = processStartFn(held.pid); } catch { return true; }
        if (live === null || (held.startedAt && live !== held.startedAt)) {
          rmSync(otherPath, { force: true });
          return false;
        }
        return true;
      });
      if (!busy) return fn();
    } finally { rmSync(claim, { force: true }); }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, randomInt(5, 25));
  } while (Date.now() < deadline);
  throw new Error("ledger writer busy");
}

// Also accepts an open append descriptor so replay can fsync the same inode.
export function appendLedgerRow(target, entry) {
  appendFileSync(target, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
}

export function readLedger() {
  if (!existsSync(LEDGER_FILE)) return [];
  return readFileSync(LEDGER_FILE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

// Filter out reservation entries superseded by a settled entry carrying the
// matching `reconcilesReservationId`, and deduplicate any repeated reservation
// or settlement entries carrying the same ID so interrupted checkpoints stay
// idempotent without double-counting. A cost-bearing `reservationRetained`
// row is only a known subtotal of that same reservation: once the reservation
// is settled at an explicit total, the subtotal is superseded too, so cap,
// grant, and report math count the reconciled total exactly once.
export function effectiveLedgerEntries(entries = []) {
  const settled = new Set();
  for (const e of entries) {
    if (e?.reconcilesReservationId) settled.add(e.reconcilesReservationId);
  }
  const seenReservations = new Set();
  const seenSettlements = new Set();
  const out = [];
  for (const e of entries) {
    if (e?.reservationRetained && e.reservationId && settled.has(e.reservationId)) continue;
    if (e?.reservation && e.reservationId) {
      if (settled.has(e.reservationId) || seenReservations.has(e.reservationId)) continue;
      seenReservations.add(e.reservationId);
    }
    if (e?.reconcilesReservationId) {
      if (seenSettlements.has(e.reconcilesReservationId)) continue;
      seenSettlements.add(e.reconcilesReservationId);
    }
    out.push(e);
  }
  return out;
}

export function spendSince(entries, provider, sinceIso) {
  // Reservations use the same timestamp window as settled spend. An unresolved
  // hold still counts inside the month or rolling window that contains its
  // `at`, and it stays on the ledger until reconciled. It does not keep
  // counting after that window, so a prior-month interruption cannot lock the
  // next billing month forever.
  return effectiveLedgerEntries(entries)
    .filter((e) => e.provider === provider && typeof e.costUsd === "number" && e.at >= sinceIso)
    .reduce((a, e) => a + e.costUsd, 0);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Deterministic monthly-cap hold: ticket id + UTC month boundary + generation.
// A later run recomputes the id from the ledger and stops while any earlier
// hold for that ticket and month is unresolved. An in-flight fallback passes
// allowAdditional so the next attempt gets its own generation while every
// unresolved hold stays on the ledger and keeps counting against the cap.
export function capReservationId(ticketId, at, generation = 1) {
  const when = at instanceof Date ? at : new Date(at);
  return `cap-${ticketId}-${monthStartIso(when)}-${generation}`;
}

export function planCapReservation(entries, ticketId, at, options = {}) {
  const allowAdditional = options?.allowAdditional === true;
  const when = at instanceof Date ? at : new Date(at);
  const month = monthStartIso(when);
  const matcher = new RegExp(`^cap-${escapeRegExp(ticketId)}-${escapeRegExp(month)}-(\\d+)$`);
  const settled = new Set((entries ?? []).map((e) => e?.reconcilesReservationId).filter(Boolean));
  const mine = (entries ?? []).filter((e) => e?.reservation && matcher.test(e.reservationId ?? ""));
  const unresolved = mine
    .filter((e) => !settled.has(e.reservationId))
    .sort((a, b) => a.reservationId.localeCompare(b.reservationId));
  if (unresolved.length && !allowAdditional) {
    const hold = unresolved[0];
    return { reservationId: hold.reservationId, reused: true, unresolved: true, costUsd: hold.costUsd, at: hold.at, month };
  }
  const generations = mine.map((e) => Number(matcher.exec(e.reservationId)?.[1])).filter((n) => Number.isInteger(n));
  const generation = (generations.length ? Math.max(...generations) : 0) + 1;
  return { reservationId: capReservationId(ticketId, when, generation), reused: false, unresolved: false, month, generation };
}

// Settle one interrupted cap reservation at an explicit cost. The settlement
// keeps the reservation's timestamp, so the cost stays in that billing month
// and is not dropped or moved onto a later month.
export function reconcileCapReservation({ reservationId, costUsd, entries = null, append = appendLedger, note = null } = {}) {
  if (typeof reservationId !== "string" || !/^cap-.+-\d+$/.test(reservationId)) {
    throw new Error("reservation id must be a cap reservation (cap-<ticket>-<month>-<generation>)");
  }
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) {
    throw new Error("--cost-usd must be a non-negative number (pass 0 only when billing is known to be zero)");
  }
  const list = entries ?? readLedger();
  const hold = list.find((e) => e?.reservation === true && e.reservationId === reservationId);
  if (!hold) throw new Error(`no cap reservation ${reservationId}`);
  if (list.some((e) => e?.reconcilesReservationId === reservationId)) {
    throw new Error(`cap reservation ${reservationId} is already reconciled`);
  }
  const entry = {
    at: hold.at,
    id: hold.id ?? null,
    lane: hold.lane ?? null,
    repo: hold.repo ?? null,
    provider: hold.provider,
    model: hold.model ?? null,
    reconcilesReservationId: reservationId,
    reconciled: true,
    costUsd,
    ...(costUsd === 0 ? { error: "reconciled_zero" } : { error: "reconciled" }),
    ...(typeof note === "string" && note.trim() ? { note: note.trim() } : {}),
  };
  append(entry);
  return { reservationId, costUsd, provider: hold.provider, id: hold.id ?? null, at: hold.at };
}

export function monthStartIso(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

export function dayStartIso(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

// Closures: a provider refused for insufficient credit. Closed until the
// next grant renewal for that provider.
export function readClosures() {
  if (!existsSync(CLOSURES_FILE)) return {};
  return JSON.parse(readFileSync(CLOSURES_FILE, "utf8"));
}

export function closeProvider(provider, reason, until) {
  ensureStateDirs();
  const c = readClosures();
  c[provider] = { reason, closedAt: new Date().toISOString(), until };
  writeFileSync(CLOSURES_FILE, JSON.stringify(c, null, 2));
}

export function reopenProvider(provider) {
  const c = readClosures();
  delete c[provider];
  writeFileSync(CLOSURES_FILE, JSON.stringify(c, null, 2));
}

// Does the error text look like the provider ran out of prepaid credit or hit
// a configured API usage/spend limit?
const USAGE_LIMIT_RE = /specified api usage limits?|reached your (?:[^\n]{0,80}\s)?usage limits?/;

export function isQuotaRefusal(status, text) {
  const t = String(text ?? "").toLowerCase();
  if (status === 402) return true;
  if (status === 429 && (/insufficient_quota|exceeded your current quota|billing/.test(t) || USAGE_LIMIT_RE.test(t))) return true;
  if (status === 400 && (/credit balance|too low|insufficient credit/.test(t) || USAGE_LIMIT_RE.test(t))) return true;
  return /insufficient[_ ]quota|credit balance is too low|out of credits/.test(t);
}
