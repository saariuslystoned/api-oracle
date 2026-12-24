// Deterministic reporting only. No collector, provider, scheduler or repair.
import { constants, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { ROOT, STATE_DIR } from "../config.mjs";

export const MAINTENANCE_FILE = join(STATE_DIR, "lessons", "maintenance.json");
export const MAINTENANCE_REPORT = "lessons/MAINTENANCE.md";
export const CHECKS = Object.freeze({
  capture: "Check the latest collection completion receipt and expected cadence.",
  integrity: "Review the latest read-only database integrity receipt.",
  indexing: "Compare safe pending work with the previous indexing receipt.",
  exclusions: "Review policy-excluded coverage; do not broaden privacy policy.",
  replica: "Review canonical-versus-replica freshness evidence, not count parity alone.",
  backup: "Review backup age and separately recorded restore-test evidence.",
});
const MAX_BYTES = 8192;
const WEEK = 7 * 86400000;
const bad = () => { throw new Error("invalid maintenance metadata (only the documented receipt/state schema is accepted)"); };
const obj = (v, keys) => {
  if (!v || typeof v !== "object" || Array.isArray(v) || ![Object.prototype, null].includes(Object.getPrototypeOf(v)) || Object.keys(v).length !== keys.length || keys.some(k => !Object.hasOwn(v, k))) bad();
};
const stamp = (s) => {
  if (typeof s !== "string" || !/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s)) bad();
  const n = Date.parse(s);
  if (!Number.isFinite(n) || new Date(n).toISOString() !== s) bad();
  return n;
};
const status = (s) => { if (!["ok", "failed", "unknown"].includes(s)) bad(); };
const check = (s) => { if (typeof s !== "string" || !Object.hasOwn(CHECKS, s)) bad(); };
const clock = (now) => { const t = new Date(now).getTime(); if (!Number.isFinite(t)) bad(); return t; };

export function validateReceipt(raw, now = new Date()) {
  obj(raw, ["version", "observedAt", "validUntil", "checks"]);
  if (raw.version !== 1) bad();
  const at = stamp(raw.observedAt), until = stamp(raw.validUntil);
  if (at > clock(now) || until <= at || until - at > WEEK || !Array.isArray(raw.checks) || !raw.checks.length || raw.checks.length > Object.keys(CHECKS).length) bad();
  const seen = new Set();
  const checks = raw.checks.map(r => {
    obj(r, ["check", "status"]); check(r.check); status(r.status);
    if (seen.has(r.check)) bad(); seen.add(r.check);
    return { check: r.check, status: r.status };
  });
  return { version: 1, observedAt: raw.observedAt, validUntil: raw.validUntil, checks };
}

export function validateMaintenance(raw) {
  obj(raw, ["version", "checks"]);
  if (raw.version !== 1 || !Array.isArray(raw.checks) || raw.checks.length > Object.keys(CHECKS).length) bad();
  const seen = new Set();
  const checks = raw.checks.map(r => {
    obj(r, ["check", "status", "observedAt", "validUntil", "active", "firstFailure", "lastFailure", "recoveredAt"]);
    check(r.check); status(r.status);
    if (seen.has(r.check)) bad(); seen.add(r.check);
    const at = stamp(r.observedAt), until = stamp(r.validUntil);
    if (until <= at || until - at > WEEK || typeof r.active !== "boolean") bad();
    for (const k of ["firstFailure", "lastFailure", "recoveredAt"]) if (r[k] !== null && stamp(r[k]) > at) bad();
    if ((r.firstFailure === null) !== (r.lastFailure === null) || (r.firstFailure && r.firstFailure > r.lastFailure) || (r.active && (!r.lastFailure || r.recoveredAt !== null)) || (r.status === "failed" && !r.active) || (r.recoveredAt && (!r.lastFailure || r.recoveredAt <= r.lastFailure))) bad();
    return { check: r.check, status: r.status, observedAt: r.observedAt, validUntil: r.validUntil, active: r.active, firstFailure: r.firstFailure, lastFailure: r.lastFailure, recoveredAt: r.recoveredAt };
  });
  return { version: 1, checks: checks.sort((a,b) => a.check.localeCompare(b.check)) };
}

// Missing checks, stale receipts and unknown results NEVER clear active findings.
// Equal receipts are idempotent; contradictory equal-time or older facts fail closed.
export function mergeReceipt(prior, raw, now = new Date()) {
  const state = validateMaintenance(prior), receipt = validateReceipt(raw, now);
  const map = new Map(state.checks.map(r => [r.check, r]));
  for (const r of receipt.checks) {
    const p = map.get(r.check);
    if (p && receipt.observedAt < p.observedAt) bad();
    if (p && receipt.observedAt === p.observedAt) {
      if (p.status !== r.status || p.validUntil !== receipt.validUntil) bad();
      continue;
    }
    const failed = r.status === "failed";
    const recovered = r.status === "ok" && Date.parse(receipt.validUntil) > clock(now);
    const active = failed || Boolean(p?.active && !recovered);
    map.set(r.check, {
      check: r.check, status: r.status, observedAt: receipt.observedAt, validUntil: receipt.validUntil, active,
      firstFailure: failed ? (p?.active ? p.firstFailure : receipt.observedAt) : (p?.firstFailure ?? null),
      lastFailure: failed ? receipt.observedAt : (p?.lastFailure ?? null),
      recoveredAt: active ? null : (p?.active && recovered ? receipt.observedAt : (p?.recoveredAt ?? null)),
    });
  }
  return validateMaintenance({ version: 1, checks: [...map.values()] });
}

// Bound before reading and reject symlinks/non-regular files. Errors never echo
// input paths or parser excerpts (which could contain private text).
export function readMetadata(file, { missing = false } = {}) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > MAX_BYTES) bad();
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let used = 0, n;
    while (used < bytes.length && (n = readSync(fd, bytes, used, bytes.length - used, null)) > 0) used += n;
    if (used > MAX_BYTES) bad();
    return JSON.parse(bytes.subarray(0, used).toString("utf8"));
  } catch (e) {
    if (missing && e.code === "ENOENT") return { version: 1, checks: [] };
    return bad();
  } finally { if (fd !== undefined) closeSync(fd); }
}
export function readMaintenance(file = MAINTENANCE_FILE) { return validateMaintenance(readMetadata(file, { missing: true })); }

function readBoundedText(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > MAX_BYTES) return null;
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let used = 0, n;
    while (used < bytes.length && (n = readSync(fd, bytes, used, bytes.length - used, null)) > 0) used += n;
    if (used > MAX_BYTES) return null;
    return bytes.subarray(0, used).toString("utf8");
  } catch {
    return null;
  } finally { if (fd !== undefined) closeSync(fd); }
}

// Caller owns the existing lessons lock, shared with nightly publishing.
export function importReceipt(file, { stateFile = MAINTENANCE_FILE, now = new Date(), dryRun = false } = {}) {
  if (typeof file !== "string" || !file.endsWith(".json")) bad();
  const state = mergeReceipt(readMaintenance(stateFile), readMetadata(file), now);
  if (!dryRun) {
    mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${stateFile}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(tmp, stateFile);
    } finally { try { unlinkSync(tmp); } catch { /* already renamed */ } }
  }
  return state;
}

export function renderMaintenance(raw, { now = new Date(), held = false, includeEvaluatedAt = true } = {}) {
  const state = validateMaintenance(raw);
  if (!state.checks.length) return "";
  const time = clock(now);
  const L = ["## Maintenance — archive receipt metadata", "",
    ...(includeEvaluatedAt ? [`Report evaluated at: ${new Date(time).toISOString()}.`] : []),
    held ? "**Publishing held:** no maintenance file or dated commit is appended. This body shows the latest available local receipts; the committed report may be older. Merge or close the rolling PR to resume." : "Deterministic receipt report, independent of model-selected lessons. PR merge/close is not incident resolution.",
    "Only explicitly imported aggregate metadata is covered. Missing or stale evidence is not recovery. No collection, repair or privacy-policy change is authorized.", "",
    "| Check | Finding | Evidence | Last observed | Valid until | First failure | Last failure | Recovered at |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |"];
  const map = new Map(state.checks.map(r => [r.check, r]));
  for (const key of Object.keys(CHECKS)) {
    const r = map.get(key);
    if (!r) { L.push(`| ${key} | unknown | not supplied | — | — | — | — | — |`); continue; }
    const evidence = Date.parse(r.observedAt) > time ? "unknown (clock skew)" : Date.parse(r.validUntil) <= time ? "stale" : r.status;
    const finding = r.active ? "OPEN" : evidence === "ok" ? (r.recoveredAt ? "recovered" : "ok") : "unknown";
    L.push(`| ${key} | ${finding} | ${evidence} | ${r.observedAt} | ${r.validUntil} | ${r.firstFailure ?? "—"} | ${r.lastFailure ?? "—"} | ${r.recoveredAt ?? "—"} |`);
  }
  L.push("", "### Read-only next checks", "");
  for (const key of Object.keys(CHECKS)) {
    const r = map.get(key);
    if (!r || r.active || r.status !== "ok" || Date.parse(r.validUntil) <= time || Date.parse(r.observedAt) > time) L.push(`- **${key}:** ${CHECKS[key]}`);
  }
  L.push("", "Machine-health observations remain in the existing machine-health queue/brief path; this adapter neither samples machines nor imports free-form briefs into this table.", "");
  return L.join("\n");
}

export function hasPriorMaintenanceReport({ worktree = ROOT } = {}) {
  return [worktree, ROOT].some(root => existsSync(join(root, MAINTENANCE_REPORT)));
}

// Do not read/adopt the old Markdown as authority. Its existence alone is a
// signal that missing local state must stay visible rather than look healthy.
export function maintenanceView({ stateFile = MAINTENANCE_FILE, worktree = ROOT, now = new Date(), held = false, includeEvaluatedAt = true, priorReport = false } = {}) {
  const state = readMaintenance(stateFile);
  const rendered = renderMaintenance(state, { now, held, includeEvaluatedAt });
  if (rendered) return rendered;
  if (!priorReport && !hasPriorMaintenanceReport({ worktree })) return "";
  return ["## Maintenance — evidence unavailable", "",
    ...(includeEvaluatedAt ? [`Report evaluated at: ${new Date(clock(now)).toISOString()}.`] : []),
    "**UNKNOWN: prior maintenance report exists but local receipt state is unavailable. Prior findings are not resolved.**",
    held ? "Publishing held; the committed report is historical and no file or dated commit is appended." : "The historical report is not current health evidence. No finding is cleared by this notice.",
    "Restore the authoritative state through a reviewed operator process, or supply new approved receipts. Do not reconstruct facts from model summaries or silently assume health.", ""].join("\n");
}

// Quiet nights (empty digest) only wake publishing when maintenance has an
// active/unknown/stale/clock-skewed check, lost state after a prior report, or
// an existing local report that has not yet recorded a healthy recovery.
export function maintenanceNeedsPublish({ stateFile = MAINTENANCE_FILE, worktree = ROOT, now = new Date(), priorReport = false } = {}) {
  const state = readMaintenance(stateFile);
  const time = clock(now);
  if (!state.checks.length) return Boolean(priorReport) || hasPriorMaintenanceReport({ worktree });
  if (state.checks.some(r => r.active || r.status !== "ok" || Date.parse(r.validUntil) <= time || Date.parse(r.observedAt) > time)) return true;
  const expected = "# Maintenance report\n\n" + renderMaintenance(state, { now, includeEvaluatedAt: false });
  const worktreeReport = join(worktree, MAINTENANCE_REPORT);
  if (existsSync(worktreeReport)) return readBoundedText(worktreeReport) !== expected;
  const rootReport = join(ROOT, MAINTENANCE_REPORT);
  if (existsSync(rootReport)) return readBoundedText(rootReport) !== expected;
  return false;
}
