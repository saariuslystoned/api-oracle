// Completed-thread collector.
// Harvests two thread families into sanitized, bounded local records:
//   1. Firebed L1 sessions: read-only SQLite inspection of firebed.sqlite
//      (sessions with active_turn_id IS NULL and >= 1 terminal turn, including
//      turns, verifier_attempts, and [STEER INTERRUPT] dpo_pairs) plus imported
//      oracle.firebed.thread-export.v1 JSON receipts.
//   2. Idle interactive sessions (Claude Code, Codex, Antigravity): local
//      transcripts merged with optional Stop stubs before idle/tag filtering.
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, opendirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { STATE_DIR, loadConfig } from "../config.mjs";
import { canonicalGhRepo } from "../brief.mjs";
import { redactThreadText } from "./redact.mjs";
import { withApprovalsLock } from "../locks.mjs";

export const THREADS_DIR = join(STATE_DIR, "threads");
export const STOPS_FILE = join(THREADS_DIR, "stops.jsonl");
export const IMPORTS_DIR = join(THREADS_DIR, "imports");
export const COLLECTED_FILE = join(THREADS_DIR, "collected.json");
export const TAGGED_FILE = join(THREADS_DIR, "tagged.json");

export const FIREBED_EXPORT_SCHEMA = "oracle.firebed.thread-export.v1";
const COMPAT_FIREBED_EXPORT_SCHEMA_RE = /^[a-z][a-z0-9_-]{0,31}\.firebed\.thread-export\.v1$/;

export function allowedFirebedSchemas(configured = null) {
  const out = [FIREBED_EXPORT_SCHEMA];
  if (Array.isArray(configured)) {
    for (const s of configured) {
      if (typeof s === "string" && s.trim() && !out.includes(s.trim())) out.push(s.trim());
    }
  }
  return out;
}

function isQualifiedFirebedSchema(schema, allowedSchemas, { allowCompatPersisted = false } = {}) {
  if (typeof schema !== "string" || !schema.trim()) return false;
  if (allowedSchemas.includes(schema)) return true;
  if (allowCompatPersisted && COMPAT_FIREBED_EXPORT_SCHEMA_RE.test(schema)) return true;
  return false;
}

const SAFE_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const CUE_SCAN_BYTES = 4 * 1024 * 1024;
const WALK_ENTRIES_PER_SOURCE = 20_000;
const COLLECTION_LIMIT = 200;
export const INTERACTIVE_SOURCE_FAMILIES = ["claude", "codex-sessions", "codex-archived", "antigravity"];
// One tagged chunk covers at most CHUNK_TURNS new user turns (16 x 240 chars
// fits maxInputChars); a session yields at most SESSION_CHUNKS per pass.
const CHUNK_TURNS = 16;
const SESSION_CHUNKS = 4;

function hash12(text) {
  return createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, 12);
}

function slugPart(raw, maxLen = 40) {
  const s = String(raw ?? "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, maxLen);
  return s || "session";
}

export function writePrivateJsonAtomic(file, data) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* best effort on non-POSIX fs */ }
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* best effort */ }
  renameSync(tmp, file);
}

export function readJsonObject(file, fallback = {}) {
  try {
    if (!file || !existsSync(file)) return fallback;
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

// A tagged store that exists but cannot be trusted must stop collection and
// tagging: reading it as empty would re-bill every thread it ever recorded.
export function readTaggedStore(file) {
  if (!file || !existsSync(file)) return { threads: {}, watermarks: {}, refusals: {} };
  const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const count = (v) => Number.isSafeInteger(v) && v >= 0;
  let store = null;
  try { store = JSON.parse(readFileSync(file, "utf8")); } catch { /* reported below */ }
  const { threads = {}, watermarks = {}, refusals = {} } = isRecord(store) ? store : {};
  if (!isRecord(store) || ![threads, watermarks, refusals].every(isRecord)
      || Object.values(watermarks).some((w) => !isRecord(w) || !count(w.offset) || !count(w.turns)
        || !(w.overlap === null || (count(w.overlap) && w.overlap <= w.offset)))) {
    throw new Error(`corrupt thread tag store ${file}; refusing to collect or tag until it is repaired`);
  }
  return { ...store, threads, watermarks, refusals };
}

function defaultFirebedPaths(home = homedir(), env = process.env, extraPaths = []) {
  const candidates = [
    env.ORACLE_FIREBED_LEDGER,
    ...(Array.isArray(extraPaths) ? extraPaths : []),
    join(home, ".local", "share", "firebed", "firebed.sqlite"),
    join(home, ".local", "state", "api-oracle", "firebed", "firebed.sqlite"),
    join(home, "Library", "Application Support", "api-oracle", "firebed", "firebed.sqlite"),
  ].filter(Boolean);
  return [...new Set(candidates.map((p) => resolve(p)))];
}

function defaultRunSqlite(dbPath, sql) {
  let out = "";
  try {
    out = execFileSync("sqlite3", ["-json", "-cmd", ".timeout 3000", "-cmd", "PRAGMA query_only=ON;", dbPath, sql], {
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    const uri = `file:${encodeURI(dbPath).replace(/#/g, "%23").replace(/\?/g, "%3F")}?immutable=1`;
    out = execFileSync("sqlite3", ["-json", uri, sql], {
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  }
  return out ? JSON.parse(out) : [];
}

function defaultGitInfo(cwd) {
  if (!cwd || !existsSync(cwd)) return { branch: null, recentCommits: [] };
  let branch = null;
  let recentCommits = [];
  try {
    branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch { branch = null; }
  try {
    const logOut = execFileSync("git", ["log", "-n", "3", "--oneline"], { cwd, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    recentCommits = logOut ? logOut.split("\n").map((l) => redactThreadText(l, { maxChars: 160 })).filter(Boolean) : [];
  } catch { recentCommits = []; }
  return { branch, recentCommits };
}

function buildFirebedSummary({ ghRepo, repo, branch, status, title, turns, verifiers, dpoPairs }, maxInputChars) {
  const L = [
    `source: firebed`,
    `repo: ${ghRepo ?? (repo ? basename(repo) : "unknown")} · branch: ${branch ?? "unknown"} · session_status: ${status}`,
  ];
  if (title) L.push(`title: ${title}`);
  L.push(`turns (${turns.length}):`);
  for (const t of turns.slice(-8)) {
    L.push(`- turn ${t.turnId} [${t.status}] steers=${t.steerCount}${t.prompt ? `: ${t.prompt}` : ""}`);
    if (t.lastError) L.push(`  error: ${t.lastError}`);
  }
  if (verifiers.length) {
    L.push(`verifiers (${verifiers.length}):`);
    for (const v of verifiers.slice(-6)) {
      L.push(`- attempt #${v.attemptIndex} ${v.passed ? "PASS" : `FAIL (exit ${v.exitCode ?? "?"})`}${v.command ? ` cmd=${v.command}` : ""}`);
      if (!v.passed && v.excerpt) L.push(`  output: ${v.excerpt}`);
    }
  }
  if (dpoPairs.length) {
    L.push(`steer_interrupts (${dpoPairs.length}):`);
    for (const d of dpoPairs.slice(-5)) {
      L.push(`- steer: ${d.steerMessage}`);
      if (d.loserExcerpt) L.push(`  interrupted_loser: ${d.loserExcerpt}`);
      if (d.winnerExcerpt) L.push(`  steered_winner: ${d.winnerExcerpt}`);
    }
  }
  return redactThreadText(L.join("\n"), { maxChars: maxInputChars });
}

export function readFirebedSqliteThreads(dbPath, {
  maxInputChars = 6000,
  runSqlite = defaultRunSqlite,
  resolveRepo = canonicalGhRepo,
} = {}) {
  if (!dbPath || !existsSync(dbPath)) return [];
  let sessions = [], turns = [], verifiers = [], dpo = [];
  try {
    sessions = runSqlite(
      dbPath,
      "SELECT s.*, (SELECT e.event_sha256 FROM events e WHERE e.session_id = s.session_id ORDER BY e.seq DESC LIMIT 1) AS head_event_sha256, (SELECT e.payload_json FROM events e WHERE e.session_id = s.session_id AND e.event_type = 'session_started' ORDER BY e.seq ASC LIMIT 1) AS started_payload_json FROM sessions s WHERE s.status NOT IN ('running', 'handed_off') AND s.active_turn_id IS NULL ORDER BY s.updated_at DESC LIMIT 100;",
    );
    if (!Array.isArray(sessions) || !sessions.length) return [];
    const selectedIds = sessions
      .map((s) => String(s?.session_id ?? ""))
      .filter((id) => id.length > 0 && id.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(id));
    if (!selectedIds.length) return [];
    const inClause = selectedIds.map((id) => `'${id}'`).join(", ");
    turns = runSqlite(
      dbPath,
      `SELECT t.* FROM turns t WHERE t.session_id IN (${inClause}) ORDER BY t.started_at ASC;`,
    );
    verifiers = runSqlite(
      dbPath,
      `SELECT v.* FROM verifier_attempts v WHERE v.session_id IN (${inClause}) ORDER BY v.created_at ASC;`,
    );
    dpo = runSqlite(
      dbPath,
      `SELECT d.* FROM dpo_pairs d WHERE d.session_id IN (${inClause}) ORDER BY d.created_at ASC;`,
    );
  } catch {
    return [];
  }

  const bySession = (rows) => {
    const m = new Map();
    for (const r of Array.isArray(rows) ? rows : []) {
      const k = r?.session_id;
      if (!k) continue;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return m;
  };
  const turnsMap = bySession(turns);
  const verifiersMap = bySession(verifiers);
  const dpoMap = bySession(dpo);

  const out = [];
  for (const s of sessions) {
    const sTurns = (turnsMap.get(s.session_id) ?? []).filter((t) => ["completed", "failed", "interrupted"].includes(t.status));
    if (!sTurns.length) continue;
    let startedRepos = [];
    if (typeof s.started_payload_json === "string" && s.started_payload_json) {
      try {
        const sp = JSON.parse(s.started_payload_json);
        if (Array.isArray(sp?.repos)) startedRepos = sp.repos.filter((x) => typeof x === "string" && x.includes("/"));
      } catch { /* ignore */ }
    }
    const repoPath = s.repo_root || s.cwd || s.ridge_workspace || null;
    const ghRepo = startedRepos[0] ?? (repoPath ? (resolveRepo(repoPath) ?? null) : null);
    const branch = s.branch_name ?? s.ridge_branch ?? null;
    const cleanTurns = sTurns.map((t) => {
      const obj = t.prompt_preview ?? t.objective ?? "";
      const summary = t.summary ?? "";
      const promptText = summary && obj ? `${obj} -> ${summary}` : (obj || summary);
      const errText = t.last_error ?? t.interrupt_reason ?? (t.exit_code && Number(t.exit_code) !== 0 ? `exit ${t.exit_code}: ${t.output_excerpt ?? ""}` : "");
      return {
        turnId: String(t.turn_id ?? ""),
        status: String(t.status ?? ""),
        steerCount: Number(t.steer_count ?? (t.steered_from_turn_id ? 1 : 0)),
        prompt: redactThreadText(promptText, { maxChars: 320 }),
        lastError: redactThreadText(errText, { maxChars: 240 }),
        completedAt: t.completed_at ?? t.ended_at ?? null,
      };
    });
    const cleanVerifiers = (verifiersMap.get(s.session_id) ?? []).map((v, idx) => ({
      turnId: String(v.turn_id ?? ""),
      attemptIndex: Number(v.attempt_index ?? v.attempt_seq ?? (idx + 1)),
      passed: Boolean(v.passed),
      exitCode: v.exit_code ?? (v.passed ? 0 : 1),
      command: redactThreadText(v.command_json ?? v.verifier_card ?? "", { maxChars: 160 }),
      excerpt: redactThreadText(v.output_excerpt ?? v.failure_code ?? "", { maxChars: 360 }),
    }));
    const cleanDpo = (dpoMap.get(s.session_id) ?? []).map((d) => ({
      turnId: String(d.turn_id ?? d.winner_turn_id ?? d.loser_turn_id ?? ""),
      steerMessage: redactThreadText(d.steer_message ?? "", { maxChars: 280 }),
      loserExcerpt: redactThreadText(d.loser_excerpt ?? d.loser_partial_summary ?? d.loser_objective ?? "", { maxChars: 280 }),
      winnerExcerpt: redactThreadText(d.winner_excerpt ?? d.winner_outcome_summary ?? d.winner_objective ?? "", { maxChars: 280 }),
    }));
    const title = redactThreadText(s.title ?? s.task_slug ?? "", { maxChars: 160 });
    const completedAt = cleanTurns.at(-1)?.completedAt ?? s.updated_at ?? s.created_at ?? new Date().toISOString();
    const headRaw = String(s.head_event_sha256 ?? "");
    const headSig = /^[0-9a-f]{12,}$/i.test(headRaw) ? headRaw.slice(0, 12).toLowerCase() : hash12(`${s.session_id}:${headRaw || completedAt}`);
    const id = `firebed:${slugPart(s.session_id, 36)}:${headSig}`;
    const summaryText = buildFirebedSummary(
      { ghRepo, repo: repoPath, branch, status: s.status, title, turns: cleanTurns, verifiers: cleanVerifiers, dpoPairs: cleanDpo },
      maxInputChars,
    );
    out.push({
      id,
      source: "firebed",
      sessionId: String(s.session_id),
      // Full local source identity is needed to reconcile an imported receipt;
      // the legacy dedupe ID deliberately retains only a shortened event hash.
      firebedIdentity: { eventHead: /^[0-9a-f]{12,64}$/i.test(headRaw) ? headRaw.toLowerCase() : null, executionHost: s.execution_host ?? null },
      repo: repoPath,
      ghRepo,
      branch,
      completedAt,
      turnCount: cleanTurns.length,
      steerCount: cleanDpo.length,
      verifierFailures: cleanVerifiers.filter((v) => !v.passed).slice(-4),
      dpoPairs: cleanDpo.slice(-4),
      summaryText,
    });
  }
  return out;
}

const IMPORT_ELIGIBILITY = "firebed-import-eligibility.v1";
const TERMINAL_TURNS = new Set(["completed", "failed", "interrupted"]);
const INACTIVE_SESSIONS = new Set(["idle", "completed", "failed", "interrupted"]);

// Explicit timezone-bearing native timestamps only; Date.parse alone accepts
// dates such as February 30 and local-time strings. No observed-time fallback.
function nativeTime(value, now) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  if (Number(value.slice(11, 13)) > 23 || Number(value.slice(14, 16)) > 59 || Number(value.slice(17, 19)) > 59) return null;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms <= now.getTime() ? new Date(ms).toISOString() : null;
}

function importedEligibility(raw, now) {
  if (!raw || typeof raw !== "object" || typeof (raw.session_id ?? raw.sessionId) !== "string"
      || !/^[A-Za-z0-9_.:-]{1,128}$/.test(raw.session_id ?? raw.sessionId)
      || redactThreadText(raw.session_id ?? raw.sessionId) !== (raw.session_id ?? raw.sessionId)) return "invalid_session_id";
  if (!INACTIVE_SESSIONS.has(raw.status)) return "inactive_status_required";
  if (raw.active_turn_id != null || raw.activeTurnId != null) return "active_turn";
  if (!Array.isArray(raw.turns) || !raw.turns.length) return "terminal_turn_required";
  if (raw.turns.some((t) => !t || !TERMINAL_TURNS.has(t.status))) return "nonterminal_turn";
  if (raw.turns.some((t) => !nativeTime(t.completed_at ?? t.completedAt ?? t.ended_at, now))) return "invalid_terminal_time";
  const host = raw.execution_host ?? raw.executionHost;
  if (host != null && (typeof host !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(host) || redactThreadText(host) !== host)) return "invalid_declared_host";
  const head = raw.head_event_sha256 ?? raw.headEventSha256;
  if (head != null && (typeof head !== "string" || !/^[0-9a-f]{12,64}$/i.test(head))) return "invalid_event_head";
  return null;
}

function normalizeImportedFirebedThread(raw, { maxInputChars = 6000, resolveRepo = canonicalGhRepo, now = new Date(), exportedAt = null, importedAt = null, sourceSchema = FIREBED_EXPORT_SCHEMA } = {}) {
  const sessionId = raw.session_id ?? raw.sessionId;
  const repoPath = raw.repo_root ?? raw.cwd ?? raw.repo ?? null;
  const exportedRepo = Array.isArray(raw.repos) ? raw.repos.find((x) => typeof x === "string" && x.includes("/")) : null;
  const ghRepo = raw.ghRepo ?? exportedRepo ?? (repoPath ? (resolveRepo(repoPath) ?? null) : null);
  const branch = raw.branch_name ?? raw.ridge_branch ?? raw.branch ?? null;
  const turns = (Array.isArray(raw.turns) ? raw.turns : []).map((t) => {
    const obj = t.prompt_preview ?? t.prompt ?? t.objective ?? "";
    const summary = t.summary ?? "";
    const promptText = summary && obj ? `${obj} -> ${summary}` : (obj || summary);
    const errText = t.last_error ?? t.lastError ?? t.interrupt_reason ?? (t.exit_code && Number(t.exit_code) !== 0 ? `exit ${t.exit_code}: ${t.output_excerpt ?? ""}` : "");
    return {
      turnId: String(t.turn_id ?? t.turnId ?? ""),
      status: t.status,
      steerCount: Number(t.steer_count ?? t.steerCount ?? 0),
      prompt: redactThreadText(promptText, { maxChars: 320 }),
      lastError: redactThreadText(errText, { maxChars: 240 }),
      completedAt: nativeTime(t.completed_at ?? t.completedAt ?? t.ended_at, now),
    };
  });
  const verifiers = (Array.isArray(raw.verifier_attempts ?? raw.verifiers) ? (raw.verifier_attempts ?? raw.verifiers) : []).map((v, idx) => ({
    turnId: String(v.turn_id ?? v.turnId ?? ""),
    attemptIndex: Number(v.attempt_index ?? v.attemptIndex ?? (idx + 1)),
    passed: Boolean(v.passed),
    exitCode: v.exit_code ?? v.exitCode ?? (v.passed ? 0 : 1),
    command: redactThreadText(Array.isArray(v.command) ? v.command.join(" ") : (v.command_json ?? v.command ?? v.verifier_card ?? ""), { maxChars: 160 }),
    excerpt: redactThreadText(v.output_excerpt ?? v.excerpt ?? v.failure_code ?? "", { maxChars: 360 }),
  }));
  const dpoPairs = (Array.isArray(raw.dpo_pairs ?? raw.dpoPairs) ? (raw.dpo_pairs ?? raw.dpoPairs) : []).map((d) => ({
    turnId: String(d.turn_id ?? d.turnId ?? d.winner_turn_id ?? d.loser_turn_id ?? ""),
    steerMessage: redactThreadText(d.steer_message ?? d.steerMessage ?? "", { maxChars: 280 }),
    loserExcerpt: redactThreadText(d.loser_excerpt ?? d.loserExcerpt ?? d.loser_partial_summary ?? d.loser_objective ?? "", { maxChars: 280 }),
    winnerExcerpt: redactThreadText(d.winner_excerpt ?? d.winnerExcerpt ?? d.winner_outcome_summary ?? d.winner_objective ?? "", { maxChars: 280 }),
  }));
  const completedAt = turns.map((t) => t.completedAt).sort().at(-1);
  const headRaw = String(raw.head_event_sha256 ?? raw.headEventSha256 ?? "");
  // Preserve the prior fallback identity for headless receipts, including its
  // exact raw timestamp spelling. This is opaque dedupe material ONLY: it must
  // not change native completion/eligibility or revive wall-clock completion.
  const lastRawTurn = raw.turns.at(-1);
  const legacyIdentityTime = raw.updated_at ?? raw.completedAt
    ?? lastRawTurn.completed_at ?? lastRawTurn.completedAt ?? lastRawTurn.ended_at;
  const headSig = /^[0-9a-f]{12,}$/i.test(headRaw) ? headRaw.slice(0, 12).toLowerCase() : hash12(`${sessionId}:${headRaw || legacyIdentityTime}`);
  const id = `firebed:${slugPart(sessionId, 36)}:${headSig}`;
  const title = redactThreadText(raw.title ?? raw.task_slug ?? "", { maxChars: 160 });
  const summaryText = buildFirebedSummary(
    { ghRepo, repo: repoPath, branch, status: raw.status ?? "idle", title, turns, verifiers, dpoPairs },
    maxInputChars,
  );
  return {
    id,
    source: "firebed",
    sessionId,
    repo: repoPath,
    ghRepo,
    branch,
    completedAt,
    turnCount: turns.length,
    eligibility: { contract: IMPORT_ELIGIBILITY, sessionStatus: raw.status, terminalTurnCount: turns.length },
    provenance: {
      sourceSchema,
      executionHost: raw.execution_host ?? raw.executionHost ?? null,
      sessionId,
      eventHead: headRaw ? headRaw.toLowerCase() : null,
      exportedAt,
      importedAt,
      verification: "declared_unverified",
    },
    steerCount: dpoPairs.length,
    verifierFailures: verifiers.filter((v) => !v.passed).slice(-4),
    dpoPairs: dpoPairs.slice(-4),
    summaryText,
  };
}
export function importFirebedExport(file, {
  importsDir = IMPORTS_DIR,
  maxInputChars = 6000,
  resolveRepo = canonicalGhRepo,
  dryRun = false,
  now = new Date(),
  allowedSchemas = null,
} = {}) {
  const acceptedSchemas = allowedFirebedSchemas(allowedSchemas);
  if (statSync(resolve(file)).size > 8 * 1024 * 1024) throw new Error("Firebed export exceeds 8 MiB");
  let parsed;
  try { parsed = JSON.parse(readFileSync(resolve(file), "utf8")); }
  catch { throw new Error("Firebed export must be readable valid JSON"); }
  if (!parsed || !isQualifiedFirebedSchema(parsed.schema, acceptedSchemas) || !Array.isArray(parsed.threads)) {
    throw new Error(`expected schema ${acceptedSchemas.join(" or ")} with threads[]`);
  }
  const sourceSchema = parsed.schema;
  if (parsed.threads.length > 200) throw new Error("Firebed export exceeds 200 threads");
  const run = () => {
    const report = { accepted: 0, duplicates: 0, rejected: 0, reasons: {}, declaredHosts: Object.create(null), unknownHost: 0, checkpoints: [],
      sourceSchema, exportedAt: nativeTime(parsed.exported_at ?? parsed.generated_at ?? parsed.exportedAt, now),
      importedAt: now.toISOString(), verification: "declared_unverified", completionBoundary: "native_terminal_end_only" };
    const reject = (reason) => { report.rejected++; report.reasons[reason] = (report.reasons[reason] ?? 0) + 1; };
    // Include legacy IDs when checking conflicts, but NEVER qualify legacy data.
    const existing = new Map();
    for (const t of readImportedFirebedThreads(importsDir, { maxInputChars, now, includeUnqualified: true, allowedSchemas: acceptedSchemas })) {
      if (!existing.has(t.id)) existing.set(t.id, []);
      existing.get(t.id).push(t);
    }
    const normalized = [], batchConflicts = new Set();
    for (const raw of parsed.threads) {
      const reason = importedEligibility(raw, now);
      if (reason) { reject(reason); continue; }
      const t = normalizeImportedFirebedThread(raw, { maxInputChars, resolveRepo, now, exportedAt: report.exportedAt, importedAt: report.importedAt, sourceSchema });
      const prior = existing.get(t.id) ?? [];
      if (prior.length) {
        if (prior.some((p) => !qualifiedImport(p, now, acceptedSchemas))) reject("legacy_unqualified_id");
        else if (prior.some((p) => importIdentity(p) !== importIdentity(t))) {
          reject("provenance_or_content_conflict");
          batchConflicts.add(t.id);
        }
        else report.duplicates++;
        continue;
      }
      existing.set(t.id, [t]);
      normalized.push(t);
    }
    for (let i = normalized.length - 1; i >= 0; i--) {
      if (batchConflicts.has(normalized[i].id)) { normalized.splice(i, 1); reject("provenance_or_content_conflict"); }
    }
    for (const t of normalized) {
      report.checkpoints.push({ ...t.provenance, completedAt: t.completedAt });
      if (t.provenance.executionHost) report.declaredHosts[t.provenance.executionHost] = (report.declaredHosts[t.provenance.executionHost] ?? 0) + 1;
      else report.unknownHost++;
    }
    report.accepted = normalized.length;
    // No receipt for rejected/duplicate-only input. Read-only previews never
    // create directories or a lock. One writer serializes conflict checking.
    const dest = !dryRun && normalized.length ? join(importsDir, `${report.importedAt.replace(/[:.]/g, "-")}-${randomUUID()}.json`) : null;
    if (dest) writePrivateJsonAtomic(dest, { schema: sourceSchema, ...report, count: normalized.length, threads: normalized });
    return { importedAt: report.importedAt, count: normalized.length, dest, threads: normalized, report };
  };
  return dryRun ? run() : withApprovalsLock(join(importsDir, "import-store"), run);
}

function qualifiedImport(t, now, allowedSchemas = [FIREBED_EXPORT_SCHEMA]) {
  return t?.eligibility?.contract === IMPORT_ELIGIBILITY
    && INACTIVE_SESSIONS.has(t.eligibility.sessionStatus)
    && Number.isInteger(t.turnCount) && t.turnCount > 0 && t.turnCount === t.eligibility.terminalTurnCount
    && Boolean(nativeTime(t.completedAt, now))
    && isQualifiedFirebedSchema(t.provenance?.sourceSchema, allowedSchemas, { allowCompatPersisted: true })
    && t.provenance?.sessionId === t.sessionId;
}

function importIdentity(t) {
  // Delivery/export times are checkpoints, not native source identity.
  const { importedAt: _i, exportedAt: _e, ...source } = t.provenance ?? {};
  return JSON.stringify([t.sessionId, t.repo, t.ghRepo, t.branch, t.completedAt, t.turnCount,
    t.steerCount, t.verifierFailures, t.dpoPairs, t.summaryText, t.eligibility, source]);
}

export function readImportedFirebedThreads(importsDir = IMPORTS_DIR, { maxInputChars = 6000, now = new Date(), includeUnqualified = false, report = {}, allowedSchemas = null } = {}) {
  if (!importsDir || !existsSync(importsDir)) return [];
  const acceptedSchemas = allowedFirebedSchemas(allowedSchemas);
  const out = [];
  let names = [];
  try { names = readdirSync(importsDir).filter((f) => f.endsWith(".json")).sort(); } catch { return []; }
  for (const name of names) {
    const rec = readJsonObject(join(importsDir, name), null);
    if (!rec || !Array.isArray(rec.threads)) continue;
    for (const t of rec.threads) {
      if (!t || !t.id) continue;
      if (!qualifiedImport(t, now, acceptedSchemas)) {
        report.unqualified = (report.unqualified ?? 0) + 1;
        if (!includeUnqualified) continue;
      }
      if (qualifiedImport(t, now, acceptedSchemas)) {
        report.qualified = (report.qualified ?? 0) + 1;
        report.latestImportedAt = [report.latestImportedAt, nativeTime(t.provenance.importedAt, now)].filter(Boolean).sort().at(-1) ?? null;
        report.latestExportedAt = [report.latestExportedAt, nativeTime(t.provenance.exportedAt, now)].filter(Boolean).sort().at(-1) ?? null;
      }
      out.push({
        ...t,
        verifierFailures: (Array.isArray(t.verifierFailures) ? t.verifierFailures : []).map((v) => ({
          ...v,
          command: redactThreadText(v?.command ?? "", { maxChars: 160 }),
          excerpt: redactThreadText(v?.excerpt ?? "", { maxChars: 360 }),
        })),
        dpoPairs: (Array.isArray(t.dpoPairs) ? t.dpoPairs : []).map((d) => ({
          ...d,
          steerMessage: redactThreadText(d?.steerMessage ?? "", { maxChars: 280 }),
          loserExcerpt: redactThreadText(d?.loserExcerpt ?? "", { maxChars: 280 }),
          winnerExcerpt: redactThreadText(d?.winnerExcerpt ?? "", { maxChars: 280 }),
        })),
        summaryText: redactThreadText(t.summaryText ?? "", { maxChars: maxInputChars }),
      });
    }
  }
  // Preserve conflicting files for diagnosis, but do not send either version
  // for tagging. Identical deliveries retain the first checkpoint and one ID.
  if (includeUnqualified) return out;
  const byId = new Map(), conflicts = new Set();
  for (const t of out) {
    if (byId.has(t.id) && importIdentity(byId.get(t.id)) !== importIdentity(t)) conflicts.add(t.id);
    else if (!byId.has(t.id)) byId.set(t.id, t);
  }
  report.conflictingIds = conflicts.size;
  return [...byId.values()].filter((t) => !conflicts.has(t.id));
}

// macOS exposes the system temp directories through /var and /tmp aliases.
// Canonicalize just those aliases, never a caller-supplied symlink.
function localPath(path) {
  const abs = resolve(path);
  return process.platform === "darwin" ? abs.replace(/^\/(var|tmp)\//, "/private/$1/") : abs;
}

// Latest complete lines of the Stop store, bounded to CUE_SCAN_BYTES.
function readBoundedLines(filePath) {
  if (!filePath) return [];
  try {
    const path = localPath(filePath);
    const st = lstatSync(path);
    if (!st.isFile() || st.size <= 0 || realpathSync(path) !== path) return [];
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== st.dev || opened.ino !== st.ino || opened.size !== st.size || opened.mtimeMs !== st.mtimeMs) return [];
      const length = Math.min(st.size, CUE_SCAN_BYTES);
      const buf = Buffer.alloc(length);
      const lines = buf.toString("utf8", 0, readSync(fd, buf, 0, length, st.size - length)).split("\n");
      // A partial boundary line is discarded; the bounded scan must never
      // manufacture a record.
      return (st.size > length ? lines.slice(1) : lines).filter(Boolean);
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}

const PRIVATE_NAME = /(?:^|[._-])(?:auth(?:entication|orization)?|oauth|credentials?|secrets?|tokens?|api[_-]?keys?|passwords?|env)(?:[._-]|$)|^cookies?(?:[._-]|$)/i;
const TEMP_STOP = /^\/(?:private\/)?(?:tmp|var\/tmp|var\/folders\/(?:[^/]+\/)+T)\/oracle-(?:codex|claude|agy)-stop-[^/]+(?:\/|$)/;
const CODEX_DATE = [/^\d{4}$/, /^(?:0[1-9]|1[0-2])$/, /^(?:0[1-9]|[12]\d|3[01])$/];
const ROLLOUT_UUID = /^rollout-.+-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i;

function safeSessionId(id) {
  return SAFE_ID_RE.test(id) && !PRIVATE_NAME.test(id) && redactThreadText(id) === id;
}

// Only enumerate the harness layouts, never arbitrary nested JSONL files.
// Index metadata once; no transcript is opened until after idle/tag filtering.
function discoverSessions(source, root, groups, coverageEntry, sourceFamily, onDuplicateOverride) {
  if (!root) return;
  const resolvedRoot = localPath(root);
  if (!coverageEntry?.rootPresent) return;
  try {
    const st = lstatSync(resolvedRoot);
    if (!st.isDirectory() || realpathSync(resolvedRoot) !== resolvedRoot) {
      coverageEntry.unusableRoot = true;
      return;
    }
  } catch {
    coverageEntry.unusableRoot = true;
    return;
  }
  let remaining = WALK_ENTRIES_PER_SOURCE;
  function entries(path) {
    const result = [];
    if (!remaining) {
      coverageEntry.walkLimitHit = true;
      return result;
    }
    let dir;
    try {
      if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) return result;
      dir = opendirSync(path);
      while (remaining > 0) {
        const entry = dir.readSync();
        if (!entry) break;
        remaining--;
        if (!entry.name.startsWith(".") && !entry.isSymbolicLink()) result.push(entry);
      }
      if (remaining === 0 && dir.readSync()) coverageEntry.walkLimitHit = true;
    } catch {
      if (path === resolvedRoot) coverageEntry.unusableRoot = true;
    }
    finally { dir?.closeSync(); }
    return result.sort((a, b) => b.name.localeCompare(a.name));
  }

  function add(sessionId, path) {
    if (!safeSessionId(sessionId)) return;
    let stat;
    try { stat = lstatSync(path); } catch { return; }
    if (!stat.isFile() || stat.size === 0 || stat.nlink !== 1) return;
    const key = `${source}:${sessionId}`;
    const existing = groups.get(key);
    if (existing?.file) {
      if (existing.file.stat.mtimeMs >= stat.mtimeMs) {
        onDuplicateOverride(sourceFamily);
        return;
      }
      onDuplicateOverride(existing.sourceFamily);
    }
    const group = existing ?? { source, sourceFamily, sessionId, cwd: "", turnCount: 0, lastAtMs: -Infinity };
    group.sourceFamily = sourceFamily;
    group.file = { path, stat };
    group.lastAtMs = Math.max(group.lastAtMs, stat.mtimeMs);
    groups.set(key, group);
  }

  function walk(path, depth) {
    for (const entry of entries(path)) {
      const name = entry.name;
      const child = join(path, name);
      if (source === "antigravity") {
        if (!entry.isDirectory()) continue;
        const generated = join(child, ".system_generated");
        const logs = join(generated, "logs");
        try {
          if (!lstatSync(generated).isDirectory() || !lstatSync(logs).isDirectory()) continue;
        } catch { continue; }
        add(name, join(logs, "transcript.jsonl"));
      } else if (entry.isDirectory()) {
        const project = source === "claude" && depth === 0;
        const claudeNested = source === "claude" && depth >= 1;
        const date = source === "codex" && CODEX_DATE[depth]?.test(name);
        if (project || claudeNested || date) walk(child, depth + 1);
      } else if (entry.isFile() && name.endsWith(".jsonl")) {
        const stem = name.slice(0, -6);
        if (source === "claude") {
          if (depth === 1 && !PRIVATE_NAME.test(stem)) add(stem, child);
          else if (depth >= 2) coverageEntry.nestedExcludedFiles = (coverageEntry.nestedExcludedFiles ?? 0) + 1;
        }
        // Codex stores dated rollouts, or plain JSONL under a flat session root.
        if (source === "codex" && (depth === 0 || depth === 3) && !PRIVATE_NAME.test(stem)) {
          const id = ROLLOUT_UUID.exec(stem)?.[1] ?? stem.replace(/^rollout-(?:\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-)?/, "");
          add(id, child);
        }
      }
    }
  }
  walk(resolvedRoot, 0);
}

// One transcript line: its user-turn text (if any), error flag and native time.
function lineCue(source, line) {
  let obj;
  try { obj = JSON.parse(line); } catch { return null; }
  let content;
  let kind = "message";
  if (source === "antigravity") {
    if (obj?.type === "USER_INPUT" && typeof obj.content === "string") content = obj.content;
  } else if (source === "claude") {
    if (obj?.type === "user" || obj?.message?.role === "user") content = obj.message?.content;
  } else if ((obj?.payload?.role ?? obj?.role) === "user") {
    content = obj.payload?.content ?? obj.content;
  } else if (obj?.type === "event_msg" && obj.payload?.type === "user_message" && typeof obj.payload.message === "string") {
    content = obj.payload.message;
    kind = "event";
  }
  if (Array.isArray(content)) {
    content = content.filter((c) => c?.type === "text" || (source === "codex" && (!c?.type || c.type === "input_text")))
      .map((c) => c?.text ?? c?.input_text).filter((s) => typeof s === "string").join("\n");
  }
  return {
    text: typeof content === "string" && content.trim() ? content : null,
    kind,
    error: source === "antigravity" && obj?.status === "ERROR",
    atMs: Date.parse(obj?.created_at ?? obj?.timestamp),
  };
}

// Forward scan of complete JSONL lines from a byte cursor in bounded blocks.
// Returns the offset after the last consumed line, or null when the file
// changed, is unreadable, or the pass ran out of its transcript I/O budget.
function scanLines(source, file, from, io, onCue) {
  try {
    const path = localPath(file.path);
    const st = file.stat;
    if (realpathSync(path) !== path) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== st.dev || opened.ino !== st.ino || opened.size !== st.size || opened.mtimeMs !== st.mtimeMs) return null;
      let pos = from, end = from, carry = Buffer.alloc(0);
      while (pos < st.size) {
        if (io.bytesLeft <= 0) {
          io.exhausted = true;
          return null;
        }
        const block = Buffer.alloc(Math.min(CUE_SCAN_BYTES, st.size - pos));
        const n = readSync(fd, block, 0, block.length, pos);
        if (n <= 0) return null;
        io.bytesLeft -= n;
        const data = Buffer.concat([carry, block.subarray(0, n)]);
        const base = pos - carry.length;
        pos += n;
        let i = 0;
        for (let nl; (nl = data.indexOf(10, i)) !== -1; i = nl + 1) {
          const cue = lineCue(source, data.toString("utf8", i, nl));
          if (cue && onCue(cue, base + i) === false) return end;
          end = base + nl + 1;
        }
        carry = data.subarray(i);
      }
      // An idle transcript may end without a newline; a partial record never parses.
      const last = carry.length ? lineCue(source, carry.toString("utf8")) : null;
      if (last && onCue(last, st.size - carry.length) !== false) end = st.size;
      return end;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function buildInteractiveSummary({
  source,
  repoLabel,
  branch,
  completedAt,
  turnCount,
  recentCommits,
  from = 0,
  to = 0,
  errorSteps = 0,
  context = "",
  prompts = [],
  maxInputChars = 6000,
}) {
  const render = (includeCommits, includeContext, includeErrors) => {
    const L = [
      `source: ${source}`,
      `repo: ${repoLabel} · branch: ${branch ?? "unknown"} · turns_observed: ${turnCount} · idle_since: ${completedAt}`,
    ];
    if (from) L.push(`chunk_turns: ${from + 1}-${to}`);
    if (includeErrors && errorSteps > 0) L.push(`error_steps_observed: ${errorSteps}`);
    if (includeCommits && recentCommits.length) {
      L.push("recent_commits:");
      for (const commit of recentCommits) L.push(`- ${commit}`);
    }
    if (includeContext && context) L.push("prior_turn_context_redacted:", `- ${context}`);
    if (prompts.length) {
      L.push("user_turns_redacted:");
      for (const p of prompts) L.push(`- ${p}`);
    }
    return redactThreadText(L.join("\n"), { maxChars: 0 });
  };

  let scrubbed = render(true, true, true);
  // If optional annotations push a single-turn chunk past maxInputChars, drop
  // recent commits, overlap context, and error counts before rejecting it.
  if (scrubbed.length > maxInputChars && prompts.length <= 1) {
    if (recentCommits.length) scrubbed = render(false, true, true);
    if (scrubbed.length > maxInputChars && context) scrubbed = render(false, false, true);
    if (scrubbed.length > maxInputChars && errorSteps > 0) scrubbed = render(false, false, false);
  }
  return scrubbed;
}

// Next untagged chunks of one session, resuming at its watermark cursor
// { offset, turns, overlap }: offset is the first unprocessed byte, turns the
// user turns before it, overlap the byte offset of the last processed user
// turn (re-read as context only). A legacy-tagged session without a cursor is
// seeded past every turn its one-shot record already covered (seedAfterMs).
// Chunks are bounded by both CHUNK_TURNS and the effective summary budget
// (`maxInputChars`), so a cursor never advances past turns truncated away.
function sessionChunks(g, io, { summaryFor, maxInputChars }) {
  const start = g.cursor?.offset ?? 0;
  let turns = g.cursor?.turns ?? 0;
  let overlap = g.cursor?.overlap ?? null;
  let seeking = g.seedAfterMs != null;
  let seed = null, context = null, cur = null, last = null, oversized = false;
  const chunks = [];
  const close = (offset) => {
    chunks.push({ ...cur, to: turns, cursor: { offset, turns, overlap } });
    cur = null;
  };
  const end = scanLines(g.source, g.file, overlap ?? start, io, (cue, at) => {
    if (cue.error && cur) cur.errorSteps++;
    if (!cue.text) return true;
    // Codex often records the same input as both a message and an event.
    if (g.source === "codex" && last && last.kind !== cue.kind && last.text === cue.text) return true;
    last = cue;
    if (at < start) { context = cue.text; return true; }
    if (seeking && !(cue.atMs > g.seedAfterMs)) {
      turns++;
      context = cue.text;
      overlap = at;
      return true;
    }
    if (seeking) {
      seeking = false;
      seed = { offset: at, turns, overlap };
    }
    const prompt = redactThreadText(cue.text, { maxChars: 240 });
    if (cur) {
      const nextPrompts = prompt ? [...cur.prompts, prompt] : cur.prompts;
      const hitTurnCap = cur.rawCount >= CHUNK_TURNS;
      const exceedsBudget = Boolean(prompt) && cur.prompts.length > 0 && summaryFor({
        from: cur.from,
        to: turns + 1,
        errorSteps: Math.max(cur.errorSteps, 9999),
        context: cur.context,
        prompts: nextPrompts,
      }).length > maxInputChars;
      if (hitTurnCap || exceedsBudget) {
        close(at);
        if (chunks.length === SESSION_CHUNKS) return false;
      }
    }
    if (!cur) {
      const nextContext = turns ? redactThreadText(context, { maxChars: 240 }) : "";
      if (prompt) {
        const singletonFits = summaryFor({
          from: turns,
          to: turns + 1,
          errorSteps: 0,
          context: nextContext,
          prompts: [prompt],
        }).length <= maxInputChars;
        if (!singletonFits) {
          // Even one excerpt + required headers exceeds maxInputChars: stop
          // before consuming it so the cursor never skips truncated content.
          oversized = true;
          return false;
        }
      }
      cur = {
        from: turns,
        context: nextContext,
        prompts: [],
        rawCount: 0,
        errorSteps: 0,
      };
    }
    if (prompt) cur.prompts.push(prompt);
    cur.rawCount++;
    turns++;
    context = cue.text;
    overlap = at;
    return true;
  });
  if (end === null) return null;
  if (cur) close(end);
  if (seeking) seed = { offset: end, turns, overlap };
  return { chunks, seed, oversized };
}

function interactiveId(source, sessionId) {
  return `stop:${slugPart(source, 16)}:${slugPart(sessionId, 28)}:${hash12(`${source}:${sessionId}`)}`;
}

function chunkId(source, sessionId, from) {
  return `stop:${slugPart(source, 16)}:${slugPart(sessionId, 28)}:${hash12(`${source}:${sessionId}:${from}`)}`;
}

function legacyStopId({ source, sessionId, cwd, lastAt, turnCount }) {
  const sig = hash12(`${source}:${sessionId || cwd}:${lastAt}:${turnCount}`);
  return `stop:${slugPart(source, 16)}:${slugPart(sessionId || basename(cwd || "cwd"), 28)}:${sig}`;
}

// Chunks of one session share its idle time and stay in turn order.
function newestFirst(a, b) {
  return Date.parse(b.completedAt) - Date.parse(a.completedAt)
    || (a.chunk?.from ?? 0) - (b.chunk?.from ?? 0) || a.id.localeCompare(b.id);
}

export function collectStopThreads(options) {
  return collectInteractiveThreads(options).threads;
}

function collectInteractiveThreads({
  stopsFile = STOPS_FILE,
  idleMinutes = 30,
  includeActive = false,
  now = new Date(),
  maxInputChars = 6000,
  antigravityDir,
  claudeDir,
  codexDir,
  codexArchivedDir,
  alreadyTagged = new Set(),
  legacyAt = new Map(),
  watermarks = {},
  resolveRepo = canonicalGhRepo,
  gitInfo = defaultGitInfo,
} = {}) {
  const groups = new Map();
  for (const line of readBoundedLines(stopsFile)) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (typeof row?.at !== "string") continue;
    const atMs = Date.parse(row.at);
    if (!Number.isFinite(atMs)) continue;
    const source = row.source;
    if (!["antigravity", "claude", "codex"].includes(source)) continue;
    const sessionId = row.sessionId || null;
    if (sessionId && (typeof sessionId !== "string" || !safeSessionId(sessionId))) continue;
    const cwd = typeof row.cwd === "string" ? row.cwd : "";
    if (TEMP_STOP.test(cwd) || (!sessionId && !cwd) || redactThreadText(cwd, { maxChars: 4096 }) !== cwd) continue;
    const key = `${source}:${sessionId || cwd}`;
    const cur = groups.get(key) ?? {
      source,
      sourceFamily: source === "codex" ? "codex-sessions" : source,
      sessionId,
      cwd,
      lastAt: row.at,
      lastAtMs: atMs,
      turnCount: 0,
    };
    cur.turnCount += 1;
    if (atMs >= cur.lastAtMs) {
      cur.lastAt = row.at;
      cur.lastAtMs = atMs;
      if (cwd) cur.cwd = cwd;
    }
    groups.set(key, cur);
  }

  // A custom Stop store or ANY explicit root (including null) opts out of
  // all implicit HOME roots. Tests can only scan directories they supply.
  if (stopsFile === STOPS_FILE && !process.env.NODE_TEST_CONTEXT &&
      [antigravityDir, claudeDir, codexDir, codexArchivedDir].every((dir) => dir === undefined)) {
    antigravityDir = join(homedir(), ".gemini", "antigravity", "brain");
    claudeDir = join(homedir(), ".claude", "projects");
    codexDir = join(homedir(), ".codex", "sessions");
    codexArchivedDir = join(homedir(), ".codex", "archived_sessions");
  }

  const rootsByFamily = {
    claude: claudeDir,
    "codex-sessions": codexDir,
    "codex-archived": codexArchivedDir,
    antigravity: antigravityDir,
  };
  const coverage = Object.fromEntries(INTERACTIVE_SOURCE_FAMILIES.map((family) => {
    const root = rootsByFamily[family];
    return [family, {
      rootPresent: Boolean(root && existsSync(localPath(root))),
      discovered: 0,
      eligible: 0,
      ingested: 0,
      excluded: 0,
      excludedReasons: {},
      ...(family === "claude" ? { nestedExcludedFiles: 0 } : {}),
      truncated: false,
      complete: false,
      unusableRoot: false,
      walkLimitHit: false,
    }];
  }));
  const recordExclusion = (family, reason) => {
    const entry = coverage[family];
    entry.excluded += 1;
    entry.excludedReasons[reason] = (entry.excludedReasons[reason] ?? 0) + 1;
    if (reason === "collection_or_io_cap") entry.truncated = true;
  };
  const onDuplicateOverride = (family) => {
    coverage[family].discovered += 1;
    recordExclusion(family, "duplicate_session");
  };

  discoverSessions("antigravity", antigravityDir, groups, coverage.antigravity, "antigravity", onDuplicateOverride);
  discoverSessions("claude", claudeDir, groups, coverage.claude, "claude", onDuplicateOverride);
  discoverSessions("codex", codexDir, groups, coverage["codex-sessions"], "codex-sessions", onDuplicateOverride);
  discoverSessions("codex", codexArchivedDir, groups, coverage["codex-archived"], "codex-archived", onDuplicateOverride);

  const cutoff = now.getTime() - Math.max(0, Number(idleMinutes) || 0) * 60_000;
  const pending = [];
  const seededWatermarks = {};
  let skippedAlreadyTagged = 0;
  let cursorConflicts = 0;
  for (const g of groups.values()) {
    const family = g.sourceFamily ?? (g.source === "codex" ? "codex-sessions" : g.source);
    coverage[family].discovered += 1;
    if (!includeActive && g.lastAtMs > cutoff) {
      recordExclusion(family, "active_within_idle");
      continue;
    }
    // Keep legacy Stop hashes recognizable, including key-only tagged stores.
    const legacyId = g.turnCount ? legacyStopId(g) : null;
    const id = g.sessionId ? interactiveId(g.source, g.sessionId) : legacyId;
    const legacy = alreadyTagged.has(id) || alreadyTagged.has(legacyId);
    const cursor = g.file ? watermarks[`${g.source}:${g.sessionId}`] : undefined;
    // A legacy one-shot record covers every turn up to its completedAt; an
    // undated one covers the session as it stands when first scanned.
    const covered = [id, legacyId].map((k) => legacyAt.get(k)).filter(Number.isFinite);
    const seedAfterMs = !cursor && legacy ? (covered.length ? Math.max(...covered) : Infinity) : null;
    if (cursor && g.file.stat.size < cursor.offset) {
      // The transcript shrank below its watermark: not the file that was tagged.
      cursorConflicts++;
      recordExclusion(family, "cursor_conflict");
      continue;
    }
    // An undated legacy session is scanned once so its seed can be stored.
    if (cursor ? g.file.stat.size === cursor.offset : legacy && !(g.file && (seedAfterMs === Infinity || g.file.stat.mtimeMs > seedAfterMs))) {
      skippedAlreadyTagged++;
      recordExclusion(family, "already_tagged");
      continue;
    }
    pending.push({ ...g, sourceFamily: family, id, legacy, cursor, seedAfterMs, completedAt: new Date(g.lastAtMs).toISOString() });
  }

  const out = [];
  const emittedSessions = [];
  // Malformed/tool-only files don't consume a collection slot. Bound total
  // transcript I/O separately, even if no candidates have usable user turns.
  const io = { bytesLeft: COLLECTION_LIMIT * CUE_SCAN_BYTES, exhausted: false };
  for (const g of pending.sort(newestFirst)) {
    const family = g.sourceFamily;
    if (out.length >= COLLECTION_LIMIT || io.bytesLeft <= 0) {
      recordExclusion(family, "collection_or_io_cap");
      continue;
    }
    let meta = null;
    const sessionMeta = () => {
      if (meta) return meta;
      const ghRepo = g.cwd ? redactThreadText(resolveRepo(g.cwd)) || null : null;
      const git = g.cwd ? gitInfo(g.cwd) : { branch: null, recentCommits: [] };
      const branch = redactThreadText(git.branch) || null;
      const repoLabel = ghRepo ?? (g.cwd ? basename(g.cwd) : "unknown");
      meta = { ghRepo, git, branch, repoLabel };
      return meta;
    };
    const summaryFor = ({ from = 0, to = 0, errorSteps = 0, context = "", prompts = [] }) => {
      const m = sessionMeta();
      return buildInteractiveSummary({
        source: g.source,
        repoLabel: m.repoLabel,
        branch: m.branch,
        completedAt: g.completedAt,
        turnCount: Math.max(g.turnCount, to),
        recentCommits: m.git.recentCommits,
        from,
        to,
        errorSteps,
        context,
        prompts,
        maxInputChars,
      });
    };
    io.exhausted = false;
    const scan = g.file ? sessionChunks(g, io, { summaryFor, maxInputChars }) : { chunks: [] };
    if (!scan) {
      recordExclusion(family, io.exhausted ? "collection_or_io_cap" : "unreadable_or_changed");
      continue;
    }
    if (scan.seed) seededWatermarks[`${g.source}:${g.sessionId}`] = scan.seed;
    if (!scan.chunks.length) {
      if (scan.oversized) {
        recordExclusion(family, "oversized");
        continue;
      }
      if (g.cursor || g.legacy) {
        skippedAlreadyTagged++;
        recordExclusion(family, "already_tagged");
        continue;
      }
      // Stop stub without usable transcript turns: one metadata-only record.
      if (!g.turnCount) {
        recordExclusion(family, "no_usable_turns");
        continue;
      }
      scan.chunks.push(null);
    }
    const { ghRepo, branch } = sessionMeta();
    const threadIds = [];
    for (const c of scan.chunks) {
      const turnCount = Math.max(g.turnCount, c?.to ?? 0);
      const prompts = c?.prompts ?? [];
      const summary = summaryFor({
        from: c?.from ?? 0,
        to: c?.to ?? 0,
        errorSteps: c?.errorSteps ?? 0,
        context: c?.context ?? "",
        prompts,
      });
      const recId = c && (c.from || g.legacy) ? chunkId(g.source, g.sessionId, c.from) : g.id;
      threadIds.push(recId);
      out.push({
        // The first chunk of a never-tagged session keeps the stable session ID.
        id: recId,
        source: g.source,
        sessionId: g.sessionId,
        repo: g.cwd || null,
        ghRepo,
        branch,
        completedAt: g.completedAt,
        turnCount,
        ...(c ? { chunk: { from: c.from, to: c.to }, cursor: c.cursor } : {}),
        steerCount: Math.max(0, prompts.length - 1),
        verifierFailures: [],
        dpoPairs: [],
        summaryText: redactThreadText(summary, { maxChars: maxInputChars }),
      });
    }
    emittedSessions.push({ family, threadIds });
  }
  return { threads: out, skippedAlreadyTagged, seededWatermarks, cursorConflicts, coverage, emittedSessions };
}

export function collectThreads({
  cfg = loadConfig(),
  now = new Date(),
  includeActive = false,
  retag = false,
  save = true,
  dryRun = false,
  firebedPaths,
  importsDir = IMPORTS_DIR,
  stopsFile = STOPS_FILE,
  taggedFile = TAGGED_FILE,
  collectedFile = COLLECTED_FILE,
  runSqlite,
  resolveRepo = canonicalGhRepo,
  gitInfo,
  antigravityDir,
  claudeDir,
  codexDir,
  codexArchivedDir,
} = {}) {
  const tcfg = cfg.threads ?? {};
  const maxInputChars = Number.isInteger(tcfg.maxInputChars) && tcfg.maxInputChars > 0 ? tcfg.maxInputChars : 6000;
  const idleMinutes = Number.isFinite(tcfg.idleMinutes) ? tcfg.idleMinutes : 30;
  const taggedObj = readTaggedStore(taggedFile);
  const alreadyTagged = new Set(retag ? [] : Object.keys(taggedObj.threads));
  const legacyAt = new Map();
  if (!retag) {
    for (const [key, t] of Object.entries(taggedObj.threads)) {
      const interactive = t?.sessionId && ["antigravity", "claude", "codex"].includes(t.source);
      if (interactive) alreadyTagged.add(interactiveId(t.source, t.sessionId));
      const at = Date.parse(t?.completedAt);
      if (!Number.isFinite(at)) continue;
      for (const k of interactive ? [key, interactiveId(t.source, t.sessionId)] : [key]) {
        legacyAt.set(k, Math.max(legacyAt.get(k) ?? at, at));
      }
    }
  }

  const dbCandidates = firebedPaths ?? defaultFirebedPaths(homedir(), process.env, tcfg.firebedPaths);
  const firebedSqlite = [];
  for (const db of dbCandidates) {
    for (const item of readFirebedSqliteThreads(db, { maxInputChars, ...(runSqlite ? { runSqlite } : {}), resolveRepo })) {
      firebedSqlite.push(item);
    }
  }
  const importCoverage = { unqualified: 0, conflictingIds: 0, sourceConflicts: 0 };
  const firebedImported = readImportedFirebedThreads(importsDir, { maxInputChars, now, report: importCoverage, allowedSchemas: tcfg.firebedExportSchemas });
  const interactive = collectInteractiveThreads({
    alreadyTagged,
    legacyAt,
    watermarks: retag ? {} : taggedObj.watermarks,
    stopsFile,
    idleMinutes,
    includeActive,
    now,
    maxInputChars,
    resolveRepo,
    ...(gitInfo ? { gitInfo } : {}),
    ...(antigravityDir !== undefined ? { antigravityDir } : {}),
    ...(claudeDir !== undefined ? { claudeDir } : {}),
    ...(codexDir !== undefined ? { codexDir } : {}),
    ...(codexArchivedDir !== undefined ? { codexArchivedDir } : {}),
  });

  const byId = new Map(), sourceConflicts = new Set();
  for (const t of [...firebedSqlite, ...firebedImported, ...interactive.threads]) {
    if (sourceConflicts.has(t.id)) continue;
    const local = byId.get(t.id);
    if (local?.firebedIdentity && t.provenance) {
      const identity = local.firebedIdentity;
      const imported = t.provenance;
      if (local.sessionId !== t.sessionId || identity.eventHead !== imported.eventHead
          || (identity.executionHost != null && imported.executionHost != null && identity.executionHost !== imported.executionHost)) {
        sourceConflicts.add(t.id);
        byId.delete(t.id);
      } else {
        // Preserve native local evidence and the separate declared import
        // receipt/checkpoints. Matching IDs alone are not source attestation.
        byId.set(t.id, { ...local, provenance: imported, eligibility: t.eligibility });
      }
    } else if (!local) byId.set(t.id, t);
  }
  importCoverage.sourceConflicts = sourceConflicts.size;

  const untagged = [];
  let skippedAlreadyTagged = interactive.skippedAlreadyTagged;
  let skippedRefused = 0;
  const refusedIds = new Set();
  const countsBySource = {};
  for (const t of byId.values()) {
    if (!retag && alreadyTagged.has(t.id)) {
      skippedAlreadyTagged++;
      continue;
    }
    if (!retag && taggedObj.refusals[t.id]) {
      skippedRefused++;
      refusedIds.add(t.id);
      continue;
    }
    countsBySource[t.source] = (countsBySource[t.source] ?? 0) + 1;
    untagged.push(t);
  }
  untagged.sort(newestFirst);

  const limited = untagged.slice(0, COLLECTION_LIMIT);
  const limitedIds = new Set(limited.map((t) => t.id));
  const untaggedIds = new Set(untagged.map((t) => t.id));
  const sourceCoverage = interactive.coverage;
  for (const { family, threadIds } of interactive.emittedSessions) {
    const entry = sourceCoverage[family];
    if (threadIds.some((id) => limitedIds.has(id))) {
      entry.ingested += 1;
      entry.eligible += 1;
      if (threadIds.some((id) => untaggedIds.has(id) && !limitedIds.has(id))) {
        entry.truncated = true;
      }
    } else if (threadIds.some((id) => untaggedIds.has(id))) {
      entry.excluded += 1;
      entry.excludedReasons.collection_or_io_cap = (entry.excludedReasons.collection_or_io_cap ?? 0) + 1;
      entry.truncated = true;
    } else if (threadIds.some((id) => refusedIds.has(id))) {
      entry.eligible += 1;
      entry.excluded += 1;
      entry.excludedReasons.refused = (entry.excludedReasons.refused ?? 0) + 1;
    } else {
      entry.excluded += 1;
      entry.excludedReasons.already_tagged = (entry.excludedReasons.already_tagged ?? 0) + 1;
    }
  }
  for (const family of INTERACTIVE_SOURCE_FAMILIES) {
    const entry = sourceCoverage[family];
    entry.truncated = Boolean(entry.truncated || entry.walkLimitHit || (entry.excludedReasons.collection_or_io_cap ?? 0) > 0);
    entry.complete = Boolean(entry.rootPresent && !entry.unusableRoot && !entry.truncated);
    delete entry.unusableRoot;
    delete entry.walkLimitHit;
  }
  const coverageComplete = untagged.length <= COLLECTION_LIMIT
    && INTERACTIVE_SOURCE_FAMILIES.every((f) => sourceCoverage[f]?.complete === true)
    && (importCoverage.unqualified ?? 0) === 0
    && (importCoverage.conflictingIds ?? 0) === 0
    && (importCoverage.sourceConflicts ?? 0) === 0;

  const record = {
    at: now.toISOString(),
    untaggedCount: untagged.length,
    skippedAlreadyTagged,
    skippedRefused,
    cursorConflicts: interactive.cursorConflicts,
    seededWatermarks: interactive.seededWatermarks,
    countsBySource,
    importCoverage,
    sourceCoverage,
    coverageComplete,
    threads: limited,
  };
  if (save && !dryRun) writePrivateJsonAtomic(collectedFile, record);
  return record;
}
