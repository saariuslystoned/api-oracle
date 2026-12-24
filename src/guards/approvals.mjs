// Guard ledger access and the owner's approval record.
//
// The review-to-guard synthesis writes state/guards/ledger.json. Each proposed
// guard gets a stable id (slug of its finding class). Approvals live beside it
// in state/guards/approvals.json so a re-synthesis never clears them. A
// revocation (`oracle guards revoke <id> --note`) is recorded with its reason
// and date in the same file: the guard is no longer approved, `guards list`
// shows the note, and the next synthesis does not re-propose it. `fixRuns`
// records written by the retired fix lane (tombstoned 2026-12-17) stay
// readable as history. Nothing here calls a provider or the network. The
// approvals file is injectable for tests.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isArchivedExcludedRepo } from "../config.mjs";
import { withApprovalsLock } from "../locks.mjs";
import { GUARDS_DIR } from "./collect.mjs";

export const LEDGER_FILE = join(GUARDS_DIR, "ledger.json");
export const APPROVALS_FILE = join(GUARDS_DIR, "approvals.json");
export const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function autoRepoFor(guard, cfg = null) {
  const repos = guard?.repos ?? [];
  if (repos.length === 1 && REPO_SLUG_RE.test(repos[0])) {
    if (isArchivedExcludedRepo(repos[0], cfg)) return { repo: null, reason: `${repos[0]} is archived and excluded` };
    return { repo: repos[0] };
  }
  return { repo: null, reason: `names ${repos.length} repo${repos.length === 1 ? "" : "s"} (${repos.join(", ") || "none"}); needs one concrete owner/name` };
}

const LAYER_TYPE = { "1-architecture": "architecture", "2-ci": "ci-invariant", "3-skill": "skill-rule", "4-process": "process" };

// Stable id from the finding class. The synthesis writes near-synonyms in
// parentheses after the class name; only the class name is used.
export function guardId(category) {
  const head = String(category ?? "").split(" (")[0];
  const slug = head.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
  return slug || "guard";
}

export function withGuardIds(guards) {
  const seen = new Map();
  return (guards ?? []).map((g) => {
    let id = g.id ?? guardId(g.category);
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    if (n > 1) id = `${id}-${n}`;
    return { ...g, id };
  });
}

// A ledger written before structured persistence holds only the rendered
// Grill D table. Parse its rows back into guard objects.
export function parseGuardsMarkdown(md) {
  const rows = String(md ?? "").split("\n").filter((l) => /^\| P[123] \|/.test(l));
  return rows.map((r) => {
    const c = r.split("|").slice(1, -1).map((s) => s.trim());
    const [priority, category, rec, repos, layer, guard, where] = c;
    return {
      priority,
      category,
      recurrence: Number(String(rec ?? "").replace(/[^0-9]/g, "")) || 0,
      repos: String(repos ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      layer,
      guard_type: LAYER_TYPE[layer] ?? "test",
      guard,
      where,
      rationale: null,
    };
  });
}

export function guardsFromLedger(ledger) {
  if (!ledger) return [];
  if (Array.isArray(ledger.guards) && ledger.guards.length) return withGuardIds(ledger.guards);
  return withGuardIds(parseGuardsMarkdown(ledger.markdown));
}

// Proposals a synthesis set aside because the guard was revoked at the time
// (`applyRevocations`). They stay in the ledger so an explicit re-approval has
// the full proposal to restore.
export function revokedGuardsFromLedger(ledger) {
  return Array.isArray(ledger?.revokedGuards) ? ledger.revokedGuards.filter((g) => g && g.id) : [];
}

const PROPOSAL_FIELDS = ["priority", "category", "recurrence", "repos", "layer", "guard_type", "guard", "where", "rationale"];
function proposalOf(g) {
  if (!g || !g.guard || !g.where) return null;
  return Object.fromEntries(PROPOSAL_FIELDS.filter((k) => g[k] !== undefined).map((k) => [k, g[k]]));
}

export function readGuardLedger() {
  return existsSync(LEDGER_FILE) ? JSON.parse(readFileSync(LEDGER_FILE, "utf8")) : null;
}

// Owner state of one guard from its approvals record: `approved` (an approval
// stands), `revoked` (a revocation not followed by a new approval), or `none`.
// Re-approving after a revocation sets approvedAt again and keeps the
// revocation fields as history, so approvedAt alone decides.
export function approvalState(a) {
  if (!a) return "none";
  if (a.approvedAt) return "approved";
  if (a.revokedAt) return "revoked";
  return "none";
}

function decorate(g, briefId, a) {
  const state = approvalState(a);
  return {
    ...g,
    briefId,
    approved: state === "approved",
    revoked: state === "revoked",
    approvedAt: a?.approvedAt ?? null,
    revokedAt: a?.revokedAt ?? null,
    revokeNote: a?.revokeNote ?? null,
    revokedBy: a?.revokedBy ?? null,
    revokedPr: a?.revokedPr ?? null,
    fixRuns: a?.fixRuns ?? [],
  };
}

// Every guard the ledger proposes, decorated with its owner state and fix
// runs, then every proposal a synthesis set aside as revoked
// (`ledger.revokedGuards`, restorable by `oracle guards approve`), then any
// revoked guard neither list carries: from the proposal snapshot the
// revocation stored, or as a bare history row (`inLedger: false`, not
// restorable without a new synthesis). The revocation and its note stay
// visible in every case.
export function listGuards({ ledger = readGuardLedger(), approvals = readApprovals() } = {}) {
  const briefId = ledger?.briefId ?? null;
  const rows = guardsFromLedger(ledger).map((g) => decorate({ ...g, inLedger: true }, briefId, approvals[g.id]));
  const seen = new Set(rows.map((g) => g.id));
  for (const g of revokedGuardsFromLedger(ledger)) {
    if (seen.has(g.id)) continue;
    seen.add(g.id);
    rows.push(decorate({ ...g, inLedger: true, setAside: true }, briefId, approvals[g.id]));
  }
  for (const [id, a] of Object.entries(approvals)) {
    if (seen.has(id)) continue;
    const state = approvalState(a);
    const snap = proposalOf(a.proposal);
    if (state === "approved" && snap) {
      rows.push(decorate({ id, ...snap, inLedger: false, fromSnapshot: true }, a.briefId ?? null, a));
    } else if (state === "revoked") {
      rows.push(decorate(snap
        ? { id, ...snap, inLedger: false, fromSnapshot: true }
        : { id, category: a.category ?? id, priority: "-", layer: "-", recurrence: 0, repos: [], guard: null, where: null, guard_type: null, rationale: null, inLedger: false }, a.briefId ?? null, a));
    }
  }
  return rows;
}

export function findGuard(id, { ledger, approvals, approvalsFile = APPROVALS_FILE } = {}) {
  return listGuards({ ledger, approvals: approvals ?? readApprovals(approvalsFile) }).find((g) => g.id === id) ?? null;
}

// A guard supplied as a file (e.g. a synthetic guard for a proof run). It is
// not in the ledger, so only --approve can admit it.
export function loadGuardJson(file) {
  const g = JSON.parse(readFileSync(file, "utf8"));
  if (!g.guard || !g.where) throw new Error(`${file}: a guard needs at least {category, guard, where}`);
  return { priority: "P3", recurrence: 0, repos: [], layer: "2-ci", guard_type: "test", rationale: null, ...g, id: g.id ?? guardId(g.category), source: file };
}

export function readApprovals(file = APPROVALS_FILE) {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

function writeApprovalsAtomic(a, file = APPROVALS_FILE) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}-${Math.random().toString(16).slice(2, 10)}.tmp`;
  writeFileSync(tmp, JSON.stringify(a, null, 2) + "\n");
  renameSync(tmp, file);
}

// Owner action: `oracle guards approve <id>`. Re-approving is how a guard a
// synthesis set aside is restored: any row that still carries its proposal
// (the ledger's revokedGuards, or the snapshot the revocation stored) can be
// approved; only a bare history row with no proposal text needs a new
// synthesis first.
export function approveGuard(id, { by = "owner", note = null, guard, ledger } = {}, file = APPROVALS_FILE) {
  return withApprovalsLock(file, () => {
    const a = readApprovals(file);
    const g = guard ?? findGuard(id, { ledger, approvals: a, approvalsFile: file });
    if (!g) throw new Error(`no guard ${id} in ${LEDGER_FILE}; see: oracle guards list`);
    if (!proposalOf(g)) throw new Error(`guard ${id} is revoked and its proposal text is not on record; it can be approved again once a synthesis proposes it`);
    a[id] = { ...(a[id] ?? {}), approvedAt: new Date().toISOString(), by, briefId: g.briefId ?? null, category: g.category, note, ...(a[id]?.proposal ? {} : { proposal: proposalOf(g) }) };
    writeApprovalsAtomic(a, file);
    return a[id];
  });
}

// Atomic automatic admission for nightly Flint lessons: checks BOTH that the
// guard currently has no owner state (`approvalState === "none"`, so a
// concurrent `revokeGuard` can never be overwritten) AND that the night's
// durable admission budget (`lessonDate` count <= `maxForLessonDate`, counting
// even records subsequently revoked on the same night) has not been exhausted.
export function approveGuardIfNone(
  id,
  {
    by = "flint-lessons",
    note = null,
    guard,
    ledger,
    lessonDate = null,
    maxForLessonDate = null,
    decisionConfidence = null,
    backingThreadIds = null,
  } = {},
  file = APPROVALS_FILE,
) {
  return withApprovalsLock(file, () => {
    const a = readApprovals(file);
    const curState = approvalState(a[id]);
    if (curState !== "none") {
      return { approved: false, reason: curState, record: a[id] ?? null };
    }
    if (lessonDate && Number.isInteger(maxForLessonDate) && maxForLessonDate >= 0) {
      const usedForDate = Object.values(a).filter((rec) => rec && rec.lessonDate === lessonDate).length;
      if (usedForDate >= maxForLessonDate) {
        return { approved: false, reason: "night_cap_reached", used: usedForDate, record: null };
      }
    }
    const g = guard ?? findGuard(id, { ledger, approvals: a, approvalsFile: file });
    if (!g) throw new Error(`no guard ${id} in ${LEDGER_FILE}; see: oracle guards list`);
    if (!proposalOf(g)) throw new Error(`guard ${id} is revoked and its proposal text is not on record; it can be approved again once a synthesis proposes it`);
    a[id] = {
      ...(a[id] ?? {}),
      approvedAt: new Date().toISOString(),
      by,
      briefId: g.briefId ?? null,
      category: g.category,
      note,
      ...(lessonDate ? { lessonDate } : {}),
      ...(typeof decisionConfidence === "number" ? { decisionConfidence } : {}),
      ...(Array.isArray(backingThreadIds) && backingThreadIds.length ? { backingThreadIds } : {}),
      ...(a[id]?.proposal ? {} : { proposal: proposalOf(g) }),
    };
    writeApprovalsAtomic(a, file);
    return { approved: true, reason: null, record: a[id] };
  });
}

// Owner action (`oracle guards revoke <id> --note "<reason>"`). The reason
// and date are recorded with the revocation; the approval is withdrawn; the
// proposal is snapshotted so the guard stays restorable even if a later
// synthesis sets it aside. A guard
// never approved can still be revoked: the record then exists only to keep
// the synthesis from re-proposing it. The read and the write happen under the
// shared approvals lock.
export function revokeGuard(id, { note = null, by = "owner", prUrl = null, at = new Date().toISOString(), category = null, guard = null, ledger } = {}, file = APPROVALS_FILE) {
  return withApprovalsLock(file, () => {
    const a = readApprovals(file);
    const current = a[id] ?? {};
    const { approvedAt, ...rest } = current;
    const resolved = guard ?? ((ledger !== undefined || file === APPROVALS_FILE) ? findGuard(id, { ledger, approvals: a, approvalsFile: file }) : null);
    const snap = proposalOf(resolved) ?? rest.proposal ?? null;
    a[id] = { ...rest, revokedAt: at, revokedBy: by, revokeNote: note, revokedPr: prUrl, category: rest.category ?? resolved?.category ?? category ?? null, ...(snap ? { proposal: snap } : {}), ...(approvedAt ? { revokedApproval: approvedAt } : {}) };
    writeApprovalsAtomic(a, file);
    return a[id];
  });
}

// After a synthesis: a revoked guard is not re-proposed. It moves from the
// proposed guards to the unguarded list with the revocation as the reason, so
// the ledger and `guards report` say why it is absent, and its full proposal
// is kept under `revokedGuards` so `oracle guards approve <id>` can restore
// it without another synthesis. Pure.
export function applyRevocations({ guards = [], unguarded = [] } = {}, approvals = {}) {
  const kept = [];
  const revoked = [];
  const revokedGuards = [];
  const un = [...unguarded];
  for (const g of guards) {
    const a = approvals?.[g.id];
    if (approvalState(a) !== "revoked") { kept.push(g); continue; }
    revoked.push(g.id);
    revokedGuards.push(g);
    un.push({ category: g.category, reason: `revoked ${String(a.revokedAt).slice(0, 10)}${a.revokeNote ? `: ${a.revokeNote}` : ""}` });
  }
  return { guards: kept, unguarded: un, revoked, revokedGuards };
}
