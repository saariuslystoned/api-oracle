// Nightly lessons batch, stage 1: the night's inputs. The day's briefs under
// runs/, the day's ledger lines, the CI watcher's admitted and skipped runs,
// and the ClawSweeper verdicts the guards collector cached that day, reduced
// to one bounded digest. The reducers are pure over data the readers hand
// them; nothing here calls a provider or GitHub.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR } from "../config.mjs";
import { listBriefs } from "../brief.mjs";
import { effectiveLedgerEntries, readLedger } from "../ledger.mjs";
import { GUARDS_DIR } from "../guards/collect.mjs";
import { readTaggedThreads } from "../threads/tag.mjs";
import { redactThreadText } from "../threads/redact.mjs";

const DEFAULT_DEEPSEC_FINDINGS_FILE = join(STATE_DIR, "gardener", "deepsec-findings.json");
const DEEPSEC_SEVERITY_RANK = { CRITICAL: 5, HIGH: 4, HIGH_BUG: 3, MEDIUM: 2, BUG: 1, LOW: 0 };
export const DEEP_RESEARCH_LANES = new Set(["night-research", "deep-research"]);

export const LESSONS_DIR = join(STATE_DIR, "lessons");
export const WATCH_CURSOR_FILE = join(LESSONS_DIR, "watch-cursor.json");
const CI_SEEN_FILE = join(STATE_DIR, "ci-seen.json");
const VERDICT_CACHE_DIR = join(GUARDS_DIR, "cache");

const pad = (n) => String(n).padStart(2, "0");

// The local calendar day: the night runs on the machine's clock (the daemon's
// hour is local), so the day is local too. `date` picks another day.
export function dayWindow(now = new Date(), date = null) {
  let start;
  if (date) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!m) throw new Error(`--date must be YYYY-MM-DD, not ${date}`);
    start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  } else start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  return { date: `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`, start, end };
}

// The window a new night covers: from where the last night stopped (its
// coveredUntil) to now, so the rest of the hour after a 23:00 run is seen by
// the next night and a daemon that was off for days catches up in one night.
// With no previous night it starts at local midnight. The date label is the
// local date of `now`. An explicit date (an owner's rerun) is that calendar day.
export function nightWindow({ now = new Date(), date = null, nights = {} } = {}) {
  if (date) return { ...dayWindow(now, date), since: "calendar day" };
  const today = dayWindow(now);
  // The last night's cursor wins even when it lies before today's midnight:
  // that is exactly the hour a 23:00 run would otherwise lose. A failed night
  // produced nothing and did not advance watch-cursor, so its uncovered window
  // is not treated as covered.
  let last = null;
  for (const n of Object.values(nights)) {
    if (n?.status === "failed") continue;
    const t = new Date(n?.coveredUntil ?? 0).getTime();
    if (Number.isFinite(t) && t > 0 && (last === null || t > last)) last = t;
  }
  let start = last === null ? today.start : new Date(last);
  const since = last === null ? "local midnight" : "last night";
  const end = new Date(now.getTime());
  if (start.getTime() > end.getTime()) start = new Date(end.getTime());
  return { date: today.date, start, end, since };
}

export function within(iso, window) {
  const t = new Date(iso ?? 0).getTime();
  return Number.isFinite(t) && t >= window.start.getTime() && t < window.end.getTime();
}

// ---- briefs ----
// Structured extraction for completed Gemini Deep Research briefs (both
// `night-research` Morning Accelerator Briefs and `deep-research` on-demand
// dossiers), ignoring noise-rated, errored, or empty placeholder runs.
export function extractDeepResearchBrief(meta, text = "", { maxExcerptChars = 2200, maxUrls = 10 } = {}) {
  if (!meta || !DEEP_RESEARCH_LANES.has(meta.lane)) return null;
  if (meta.error || meta.rating === "noise") return null;
  const body = String(text ?? "");
  if (!body.trim()) return null;

  const section = (re) => body.match(re)?.[1]?.trim() ?? "";
  const dossierRaw = section(/(?:^|\n)## Full Deep Research Dossier[^\n]*\n+([\s\S]*?)(?=\n## Cited URLs\b|\n## Additional Search\/Context URLs\b|$)/);
  if (!dossierRaw || /^\(Interaction ended with status `[^`]+` and no final text\.\)$/i.test(dossierRaw)) {
    return null;
  }
  const excerpt = redactThreadText(dossierRaw, { maxChars: maxExcerptChars }).trim();
  if (!excerpt) return null;

  const starterRaw = section(/(?:^|\n)## Morning Starter Prompt[^\n]*\n+([\s\S]*?)(?=\n## |$)/)
    .split("\n")
    .map((l) => l.replace(/^>\s?/, "").trim())
    .filter(Boolean)
    .join(" ");
  const questionRaw = section(/(?:^|\n)## (?:Synthesized )?Research Question[^\n]*\n+([\s\S]*?)(?=\n## |$)/);
  const urlsRaw = section(/(?:^|\n)## Cited URLs[^\n]*\n+([\s\S]*?)(?=\n## |$)/);
  const seenUrls = new Set();
  for (const line of urlsRaw.split("\n")) {
    const candidate = line.replace(/^\s*-\s*/, "").trim();
    if (/^https:\/\/[^\s<>)\]"']+$/i.test(candidate) && seenUrls.size < maxUrls) {
      seenUrls.add(candidate);
    }
  }

  return {
    id: meta.id,
    lane: meta.lane,
    repo: meta.ghRepo ?? meta.repo ?? null,
    rating: meta.rating ?? null,
    verdict: meta.verdict ? redactThreadText(String(meta.verdict), { maxChars: 240 }).trim() : null,
    question: questionRaw ? redactThreadText(questionRaw, { maxChars: 600 }).trim() : null,
    starterPrompt: starterRaw ? redactThreadText(starterRaw, { maxChars: 400 }).trim() : null,
    excerpt,
    citedUrls: [...seenUrls],
  };
}

// The FINDINGS block of a brief, or its error, bounded. Headers and the
// VERDICT line are already in the meta.
export function briefEntry(meta, text = "", { maxChars = 1500 } = {}) {
  const body = String(text ?? "");
  const findings = body.match(/FINDINGS:\n([\s\S]*?)(?:\n\nSKIPPED:|$)/)?.[1]?.trim() ?? "";
  const err = body.match(/ERROR\n\n```\n([\s\S]*?)\n```/)?.[1]?.trim() ?? null;
  const research = DEEP_RESEARCH_LANES.has(meta?.lane) ? extractDeepResearchBrief(meta, body) : null;
  return {
    id: meta.id,
    lane: meta.lane,
    repo: meta.repo ?? null,
    provider: meta.provider ?? null,
    model: meta.model ?? null,
    costUsd: typeof meta.costUsd === "number" ? +meta.costUsd.toFixed(4) : 0,
    rating: meta.rating ?? null,
    verdict: meta.verdict ?? null,
    error: err ? err.slice(0, 400) : (meta.error ? String(meta.error).slice(0, 400) : null),
    findings: findings.slice(0, maxChars),
    ...(research ? { research } : {}),
  };
}

export function researchDigest(briefEntries = []) {
  const out = [];
  for (const b of Array.isArray(briefEntries) ? briefEntries : []) {
    if (!b?.research || b.error || b.rating === "noise" || b.research.rating === "noise") continue;
    out.push(b.research);
  }
  return out.sort((a, b) => String(a.lane).localeCompare(String(b.lane)) || String(a.id).localeCompare(String(b.id)));
}

export function readDayBriefs(window, { briefs = listBriefs(), read = (b) => readFileSync(join(b.dir, "brief.md"), "utf8") } = {}) {
  const out = [];
  for (const b of briefs) {
    if (!within(b.createdAt, window)) continue;
    let text = "";
    try { text = read(b); } catch { text = ""; }
    out.push(briefEntry(b, text));
  }
  return out;
}

// ---- ledger ----
const kindOf = (e) => (e.batch ? "batch" : e.postGuard ? "postGuard" : e.prComment ? "comment" : e.skipped ? "skipped" : e.failed ? "failed" : e.refusal ? "refusal" : e.error ? "error" : "ok");

export function ledgerDigest(entries, window) {
  const d = { runs: 0, costUsd: 0, byLane: {}, byProvider: {}, postGuard: [], comments: 0, batches: [] };
  for (const e of effectiveLedgerEntries(entries)) {
    if (!within(e.at, window)) continue;
    if (e.reservation) continue;
    const k = kindOf(e);
    if (k === "postGuard") { d.postGuard.push({ id: e.id, lane: e.lane, ghRepo: e.ghRepo ?? null, pr: e.pr ?? null, decision: e.postGuard, why: e.why ?? null }); continue; }
    if (k === "comment") { d.comments++; continue; }
    const lane = e.lane ?? "unknown";
    const l = (d.byLane[lane] ??= { ok: 0, error: 0, failed: 0, skipped: 0, refusal: 0, batch: 0, costUsd: 0 });
    l[k] = (l[k] ?? 0) + 1;
    if (typeof e.costUsd === "number") {
      l.costUsd += e.costUsd;
      d.costUsd += e.costUsd;
      if (e.provider) d.byProvider[e.provider] = (d.byProvider[e.provider] ?? 0) + e.costUsd;
    }
    if (k === "batch") d.batches.push({ id: e.id, lane, requests: e.requests ?? null, succeeded: e.succeeded ?? null, failed: e.failed ?? null, costUsd: e.costUsd ?? 0 });
    if (k !== "batch") d.runs++;
    if (k === "skipped" || k === "failed" || k === "error" || k === "refusal") (l.reasons ??= []).push(String(e.reason ?? e.error ?? (e.reasons ?? []).join("; ") ?? "").slice(0, 160));
  }
  d.costUsd = +d.costUsd.toFixed(9);
  for (const l of Object.values(d.byLane)) l.costUsd = +l.costUsd.toFixed(9);
  for (const p of Object.keys(d.byProvider)) d.byProvider[p] = +d.byProvider[p].toFixed(9);
  return d;
}

// ---- CI watcher ----
// state/ci-seen.json maps repo#run to a ticket id (admitted), "seeded", "old",
// or "unadmitted: why" / "stale: why". A ticket id is a UTC timestamp
// (src/queue.mjs builds it from toISOString()), so it is compared with the
// window like a brief or a ledger line; skips carry no time, so a cursor of
// keys already reported dates them: a skip is the night's when it is new
// since the last night.
const TICKET_ID = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-[0-9a-f]+$/;

export function ticketTime(id) {
  const m = TICKET_ID.exec(String(id ?? ""));
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])).toISOString() : null;
}

export function watchDigest(seen, { window, previouslySeen = [] }) {
  const prev = new Set(previouslySeen);
  const admitted = [], skipped = [], newKeys = [];
  for (const [key, value] of Object.entries(seen ?? {})) {
    const v = String(value);
    if (!prev.has(key)) newKeys.push(key);
    const t = ticketTime(v);
    if (t) { if (within(t, window)) admitted.push({ key, ticket: v }); continue; }
    if ((v.startsWith("unadmitted:") || v.startsWith("stale:")) && !prev.has(key)) skipped.push({ key, why: v });
  }
  return { admitted, skipped, newKeys };
}

export function readWatchCursor() {
  try { return JSON.parse(readFileSync(WATCH_CURSOR_FILE, "utf8")).keys ?? []; } catch { return []; }
}

export function readCiSeen() {
  try { return JSON.parse(readFileSync(CI_SEEN_FILE, "utf8")); } catch { return {}; }
}

// ---- ClawSweeper verdicts the guards collector cached ----
export function verdictsDigest(records, window) {
  const out = [];
  for (const r of records) {
    if (!r?.verdict || !within(r.verdict.updatedAt, window)) continue;
    out.push({
      repo: r.repo, pr: r.pr, title: r.title, author: r.author ?? null, state: r.state ?? null,
      readiness: r.verdict.readiness, rating: r.verdict.rating,
      findings: (r.verdict.findings ?? []).map((f) => `[${f.severity}] ${f.text}${f.location ? ` — ${f.location}` : ""}`),
      beforeMerge: (r.verdict.beforeMerge ?? []).map((b) => `${b.title}: ${b.text}`),
    });
  }
  return out.sort((a, b) => `${a.repo}#${a.pr}`.localeCompare(`${b.repo}#${b.pr}`));
}

export function readVerdictCache(dir = VERDICT_CACHE_DIR) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const repoDir of readdirSync(dir)) {
    const p = join(dir, repoDir);
    let files = [];
    try { files = readdirSync(p).filter((f) => f.endsWith(".json")); } catch { continue; }
    for (const f of files) { try { out.push(JSON.parse(readFileSync(join(p, f), "utf8"))); } catch { /* a half-written cache file is not the night's business */ } }
  }
  return out;
}

const isProb = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

// Conservative decision confidence for a tagged thread: requires at least one
// explicit finite [0, 1] confidence value and returns the minimum across all
// populated tag confidences (`worthMiningProb`, `outcome`, `frictionKind`,
// `remediationLayer`) so a low-confidence `worth_mining` tag (e.g. 0.51) stays
// below `autoApproveMinConfidence` (0.7) and missing confidences fail closed.
export function threadDecisionConfidence(tags) {
  if (!tags || typeof tags !== "object") return null;
  const c = tags.confidences && typeof tags.confidences === "object" ? tags.confidences : tags;
  const vals = [
    c.worthMiningProb ?? tags.worthMiningProb,
    c.outcome ?? c.outcomeConfidence,
    c.frictionKind ?? c.frictionConfidence,
    c.remediationLayer ?? c.remediationConfidence,
  ].filter(isProb);
  if (!vals.length) return null;
  return +Math.min(...vals).toFixed(4);
}

// ---- decision-tagged completed threads (Flint, #38) ----
export function threadsDigest(records, window) {
  const out = [];
  for (const r of Array.isArray(records) ? records : []) {
    if (!r) continue;
    const inWindow = r.forDate
      ? (window?.date ? r.forDate === window.date : within(r.completedAt ?? r.taggedAt, window))
      : within(r.taggedAt ?? r.completedAt, window);
    if (!inWindow) continue;
    const outcome = r.tags?.outcome ?? "clean_pass";
    const worthMining = Boolean(r.tags?.worthMining);
    if (!worthMining && outcome === "clean_pass") continue;
    const rawConf = r.tags?.confidences ?? {};
    out.push({
      id: r.id,
      source: r.source ?? "unknown",
      ghRepo: r.ghRepo ?? null,
      repo: r.repo ?? null,
      branch: r.branch ?? null,
      provider: r.decisionProvider ?? null,
      model: r.decisionModel ?? null,
      outcome,
      frictionKind: r.tags?.frictionKind ?? "none",
      remediationLayer: r.tags?.remediationLayer ?? "none",
      worthMining,
      confidences: {
        outcome: isProb(rawConf.outcome) ? rawConf.outcome : null,
        frictionKind: isProb(rawConf.frictionKind) ? rawConf.frictionKind : null,
        remediationLayer: isProb(rawConf.remediationLayer) ? rawConf.remediationLayer : null,
        worthMiningProb: isProb(rawConf.worthMiningProb) ? rawConf.worthMiningProb : null,
      },
      decisionConfidence: threadDecisionConfidence(r.tags),
      summaryText: String(r.summaryText ?? "").slice(0, 1400),
      dpoPairs: (r.dpoPairs ?? []).slice(0, 3),
      verifierFailures: (r.verifierFailures ?? []).slice(0, 3),
    });
  }
  return out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

// ---- Gardener DeepSec findings (cross-file/repo security & invariant sweeps) ----
export function readDeepsecFindings(file = DEFAULT_DEEPSEC_FINDINGS_FILE) {
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(parsed?.findings) ? parsed.findings : [];
  } catch {
    return [];
  }
}

export function deepsecDigest(findings, window) {
  const out = [];
  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || !within(f.discoveredAt, window)) continue;
    out.push({
      id: f.id,
      repo: f.repo,
      severity: f.severity ?? "MEDIUM",
      normalizedSeverity: f.normalizedSeverity ?? "medium",
      confidence: f.confidence ?? "medium",
      vulnSlug: f.vulnSlug ?? "invariant-violation",
      location: f.location ?? f.filePath ?? "unknown",
      title: String(f.title ?? "").slice(0, 240),
      summary: String(f.summary ?? "").slice(0, 500),
      recommendation: String(f.recommendation ?? "").slice(0, 400),
    });
  }
  return out.sort((a, b) => (DEEPSEC_SEVERITY_RANK[b.severity] ?? 0) - (DEEPSEC_SEVERITY_RANK[a.severity] ?? 0) || String(a.id).localeCompare(String(b.id)));
}

// ---- the night ----
export function collectNight(window, opts = {}) {
  const { briefs, ledger, seen, previouslySeen, verdicts, threads, deepsec, research } = opts;
  const injected = "briefs" in opts || "ledger" in opts || "seen" in opts || "verdicts" in opts;
  const b = briefs ?? readDayBriefs(window);
  const l = ledgerDigest(ledger ?? readLedger(), window);
  const w = watchDigest(seen ?? readCiSeen(), { window, previouslySeen: previouslySeen ?? readWatchCursor() });
  const v = verdictsDigest(verdicts ?? readVerdictCache(), window);
  const th = threadsDigest(threads ?? (injected ? [] : readTaggedThreads()), window);
  const ds = deepsecDigest(deepsec ?? (injected ? [] : readDeepsecFindings()), window);
  const dr = research !== undefined
    ? (Array.isArray(research) ? research : [])
    : researchDigest(b);
  const counts = {
    briefs: b.length,
    runs: l.runs,
    admitted: w.admitted.length,
    skipped: w.skipped.length,
    verdicts: v.length,
    postGuard: l.postGuard.length,
    threads: th.length,
    ...(ds.length || deepsec !== undefined ? { deepsec: ds.length } : {}),
    ...(dr.length || research !== undefined ? { research: dr.length } : {}),
  };
  return {
    date: window.date,
    briefs: b,
    ledger: l,
    watch: w,
    verdicts: v,
    threads: th,
    ...(ds.length || deepsec !== undefined ? { deepsec: ds } : {}),
    ...(dr.length || research !== undefined ? { research: dr } : {}),
    counts,
    empty: Object.values(counts).every((n) => n === 0),
  };
}
