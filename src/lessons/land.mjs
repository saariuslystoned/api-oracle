// Landing a night: the lessons branch in its own worktree under state/,
// merged up with main, one dated commit, pushed as the App, and the rolling
// DRAFT PR created or its body updated. Fresh PR after a merge or close; a
// held night only rewrites the body with the decision request. git and the
// GitHub client are injectable so the tests record every command and call.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROOT } from "../config.mjs";
import { GUARDS_DIR } from "../guards/collect.mjs";
import { APPROVALS_FILE, approveGuardIfNone, autoRepoFor } from "../guards/approvals.mjs";
import { LESSONS_DIR, threadDecisionConfidence } from "./collect.mjs";
import { PROPOSALS_FILE, isNonActionableObservation, parseProposals, renderProposals, mergeNight, candidateFor, openCount, stopDecision, renderNight, renderPrBody, commitMessage, normalizeItem, referenceTokens, legacyPrContext, PR_ACTIONS, prLinks, citesEvidenceToken, hasExternalResearchEvidence } from "./proposals.mjs";

export { hasExternalResearchEvidence };

import { maintenanceView, hasPriorMaintenanceReport, MAINTENANCE_REPORT } from "./maintenance.mjs";

export const WORKTREE_DIR = join(LESSONS_DIR, "worktree");
export const CANDIDATES_DIR = join(GUARDS_DIR, "candidates");

// Allowlisted git environment: the lessons identity, no terminal prompt, and
// when the App token is present git's credential lookup routed through gh so
// the push is the App's, never the owner's keychain.
export function gitEnv({ gitIdentity = {}, token = null, base = process.env } = {}) {
  const env = { PATH: base.PATH, HOME: base.HOME, GIT_TERMINAL_PROMPT: "0" };
  env.GIT_AUTHOR_NAME = gitIdentity.name ?? "api-oracle lessons";
  env.GIT_AUTHOR_EMAIL = gitIdentity.email ?? "api-oracle-lessons@users.noreply.github.com";
  env.GIT_COMMITTER_NAME = env.GIT_AUTHOR_NAME;
  env.GIT_COMMITTER_EMAIL = env.GIT_AUTHOR_EMAIL;
  for (const k of ["TMPDIR", "LANG"]) if (base[k]) env[k] = base[k];
  if (token) {
    env.GH_TOKEN = token;
    env.GIT_CONFIG_COUNT = "2";
    env.GIT_CONFIG_KEY_0 = "credential.helper";
    env.GIT_CONFIG_VALUE_0 = "";
    env.GIT_CONFIG_KEY_1 = "credential.helper";
    env.GIT_CONFIG_VALUE_1 = "!gh auth git-credential";
  }
  return env;
}

export function gitRunner(cwd, env) {
  return (args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }).trim();
}

// The branch's own worktree under state/lessons/, detached at first so the
// branch can be (re)created inside it each night. The main checkout is never
// touched.
function symlinkAt(path) {
  try { return lstatSync(path).isSymbolicLink(); }
  catch (e) { if (e.code === "ENOENT") return false; throw e; }
}

export function ensureWorktree({ root = ROOT, path = WORKTREE_DIR, base = "main", git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) } = {}) {
  if (symlinkAt(path) || symlinkAt(join(path, ".git"))) throw new Error("lessons worktree path must not be a symlink");
  if (existsSync(join(path, ".git"))) return { path, created: false };
  mkdirSync(dirname(path), { recursive: true });
  git(["fetch", "origin", "--prune"], root);
  git(["worktree", "add", "--detach", path, `origin/${base}`], root);
  return { path, created: true };
}

// Rolling while the previous PR is open; fresh after a merge or close.
export function branchPlan(pr) {
  if (!pr) return { fresh: true, why: "no previous lessons PR" };
  if (pr.state === "open") return { fresh: false, why: `PR #${pr.number} open since ${pr.createdAt}` };
  if (pr.state === "merged" || pr.state === "closed") return { fresh: true, why: `PR #${pr.number} is ${pr.state}; starting a fresh PR` };
  return { fresh: false, blocked: true, why: `PR #${pr.number ?? "?"} state is unknown; not rewriting the lessons branch` };
}

const first = (e) => String(e?.message ?? e).split("\n")[0].slice(0, 200);
const hasRef = (git, ref) => { try { git(["rev-parse", "--verify", "--quiet", ref]); return true; } catch { return false; } };

// Fetch, decide fresh or rolling, check the branch out in the worktree and
// merge main into it. Returns the PR facts, the plan and the file as it is.
export async function prepareBranch({ cfg, worktree, git, client, assertLock = () => {} }) {
  const L = cfg.lessons ?? {};
  const branch = L.branch ?? "oracle/lessons";
  const base = L.baseBranch ?? "main";
  assertLock();
  const pr = await client.findPr(branch);
  assertLock();
  const plan = branchPlan(pr);
  if (plan.blocked) return { pr, plan, remoteExists: false, hadMaintenanceReport: false, branch, base, existing: [], dailyObservationFiles: new Map(), conflict: plan.why };
  git(["fetch", "origin", "--prune"]);
  const remoteExists = hasRef(git, `refs/remotes/origin/${branch}`);
  const hadMaintenanceReport =
    hasPriorMaintenanceReport({ worktree }) ||
    (remoteExists && hasRef(git, `refs/remotes/origin/${branch}:${MAINTENANCE_REPORT}`));
  if (plan.fresh || !remoteExists) git(["checkout", "-B", branch, `origin/${base}`]);
  else {
    git(["checkout", "-B", branch, `origin/${branch}`]);
    try { git(["merge", "--no-edit", `origin/${base}`]); } catch (e) {
      try { git(["merge", "--abort"]); } catch { /* nothing to abort */ }
      return { pr, plan, remoteExists, hadMaintenanceReport, branch, base, existing: [], conflict: `merging origin/${base} into ${branch} conflicts; resolve it on the PR branch: ${first(e)}` };
    }
  }
  const file = join(worktree, PROPOSALS_FILE);
  const existing = existsSync(file) ? parseProposals(readFileSync(file, "utf8")) : [];
  // Reload daily-only observations to preserve retries, dedupe and candidate
  // withdrawal without putting these rows back in the rolling ledger.
  const known = new Set(existing.map(i => i.key));
  const dailyObservationFiles = new Map();
  const lessonsDir = join(worktree, "lessons");
  if (existsSync(lessonsDir)) for (const name of readdirSync(lessonsDir).filter(n => /^\d{4}-\d{2}-\d{2}\.md$/.test(n)).sort().reverse()) {
    for (const row of parseProposals(readFileSync(join(lessonsDir, name), "utf8"))) {
      if (!isNonActionableObservation(row) || known.has(row.key)) continue;
      known.add(row.key);
      dailyObservationFiles.set(row.key, name);
      existing.push(row);
    }
  }
  return { pr, plan, remoteExists, hadMaintenanceReport, branch, base, existing, dailyObservationFiles, conflict: null };
}

const nightRows = (nights, prNumber) => Object.entries(nights).filter(([, n]) => n.status === "landed" && n.prNumber === prNumber).map(([date, n]) => ({ date, added: n.added, referenced: n.referenced, routed: n.routed?.length ?? n.routed ?? 0, cost: n.costUsd })).sort((a, b) => a.date.localeCompare(b.date));
const heldDates = (nights, prNumber) => Object.entries(nights).filter(([, n]) => n.status === "held" && n.prNumber === prNumber).map(([d]) => d).sort();

// The stop against the open PR, evaluated before any spend and again before
// appending. A held night rewrites the PR body with the decision request.
export function stopFor({ cfg, prepared, now }) {
  if (prepared.plan.fresh) return { stop: false, why: null, days: 0, open: openCount(prepared.existing) };
  const L = cfg.lessons ?? {};
  return stopDecision({ openedAt: prepared.pr.createdAt, now, openCount: openCount(prepared.existing), maxDays: L.maxDays, maxOpen: L.maxOpen });
}

export async function holdNight({ cfg, date, prepared, stop, nights = {}, client, git, maintenanceFile, worktree = WORKTREE_DIR, now = new Date(), priorReport = false, assertLock = () => {} }) {
  assertLock();
  const L = cfg.lessons ?? {};
  const pr = prepared.pr;
  const held = [...new Set([...heldDates(nights, pr.number), date])].sort();
  const headSha = hasRef(git, "HEAD") ? git(["rev-parse", "HEAD"]) : null;
  const baseSha = hasRef(git, `origin/${prepared.base}`) ? git(["rev-parse", `origin/${prepared.base}`]) : null;
  const body = renderPrBody({ branch: prepared.branch, base: prepared.base, baseSha, headSha: pr.headSha ?? headSha, nights: nightRows(nights, pr.number), held, open: stop.open, maxOpen: L.maxOpen, maxDays: L.maxDays, stop, as: client.as }) + "\n" + maintenanceView({ stateFile: maintenanceFile, worktree, now, held: true, priorReport: Boolean(priorReport || prepared.hadMaintenanceReport) });
  assertLock();
  await client.updatePrBody(pr.number, body);
  return { status: "held", why: stop.why, prNumber: pr.number, prUrl: pr.url, open: stop.open, days: stop.days };
}

// ---- the publication PR-state check ----
// The existing distillation call declares general / PR-action / note intent.
// Only complete structured PR targets are looked up, in the lessons/watched
// allowlist, bounded by PR_LOOKUP_LIMIT. Canonical links and assessment text
// derive from verified identities, never historical prose. Unclear, stale or
// untrusted items stay visible as quoted observations, excluded from actionable
// counts/candidates/approval. Legacy particular tasks are conservatively notes;
// settled owner statuses and factual observations are preserved.
export const PR_LOOKUP_LIMIT = 10;
const PR_STATES = new Set(["open", "merged", "closed"]);
const originalOf = it => it.observation ?? { title: it.title, body: it.body, guard: it.guard ?? "", where: it.where ?? "" };
const noteItem = (it, reason) => ({
  ...it, intent: it.type === "lesson" ? "note" : (it.intent ?? "note"), observation: originalOf(it), prCheck: reason,
  title: `Non-actionable observation: ${it.key}`, body: "Original observation retained below; no action or approval requested.",
  guard: "", // prCheck, never a cached behavior flag, gates candidate routing
});
const actionItem = it => {
  const action = PR_ACTIONS[it.prAction];
  const links = prLinks(it.prRefs);
  const body = `${action} ${links}. Verified open at publication only; this is not approval to merge, close, rebase, rerun or change source.`;
  return { ...it, observation: originalOf(it), title: action + " verified PR targets", body, guard: body,
    repo: new Set(it.prRefs.map(r => r.repo.toLowerCase())).size === 1 ? it.prRefs[0].repo : null,
    where: "GitHub pull request assessment; no source mutation authorized", layer: "4-process", guardType: "process", prCheck: undefined };
};

export async function reconcilePrState({ items = [], existing = [], summary = "", allowed = new Set(), lookup = null, maxLookups = PR_LOOKUP_LIMIT }) {
  const states = new Map();
  let lookups = 0;
  const stateOf = async ({ repo, number }) => {
    const id = `${repo.toLowerCase()}#${number}`;
    if (states.has(id)) return states.get(id);
    let s;
    if (!allowed.has(repo.toLowerCase())) s = "untrusted-repo";
    else if (!lookup) s = "lookup-unavailable";
    else if (lookups >= maxLookups) s = "lookup-limit";
    else {
      lookups++;
      try { s = await lookup(repo, number); } catch { s = "lookup-failed"; }
      if (!PR_STATES.has(s)) s = "lookup-failed";
    }
    states.set(id, s);
    return s;
  };
  // Intent and complete identities come from the same existing distillation
  // call. Prose can veto conflicting evidence but NEVER supplies a target or
  // an instruction. Missing legacy intent is not guessed from action verbs.
  const check = async it => {
    const original = originalOf(it);
    const fields = [original.title, ...(Array.isArray(original.body) ? original.body : [original.body]), original.guard];
    const refs = it.prRefs ?? [];
    const tokens = fields.flatMap(text => referenceTokens(text, { knownRepos: [...allowed, ...refs.map(r => r.repo)] })).filter(t => t.kind !== "issue");
    if (it.type === "lesson" || it.intent === "note") return it.prCheck || "narrative-or-ambiguous";
    if (!it.intent) return refs.length || it.prRefsInvalid || tokens.length || fields.some(legacyPrContext) ? "legacy-intent-unverified" : null;
    if (it.prRefsInvalid) return `invalid-pr-ref (${it.prRefsInvalid})`;
    if (it.intent === "general") return refs.length || tokens.length || it.prAction ? "general-target-conflict" : null;
    if (it.intent !== "pr_action" || !it.targetsComplete || !refs.length || !Object.hasOwn(PR_ACTIONS, it.prAction)) return "incomplete-pr-targets-or-intent";
    const missing = tokens.filter(m => refs.filter(r => r.number === m.number && (!m.repo || r.repo.toLowerCase() === m.repo)).length !== 1);
    if (missing.length) return `conflicting-pr-evidence ${[...new Set(missing.map(m => `${m.repo ?? ""}#${m.number}`))].join(", ")}`;
    for (const r of refs) {
      const s = await stateOf(r);
      if (s !== "open") return `${s} ${r.repo}#${r.number}`;
    }
    return null;
  };

  const kept = [], withheld = [], neutralized = [], seen = new Set();
  for (const raw of items) {
    const it = normalizeItem(raw);
    if (!it || seen.has(it.key)) continue;
    seen.add(it.key);
    const d = await check(it);
    if (d) {
      kept.push(noteItem(it, d));
      withheld.push({ key: it.key, type: it.type, disposition: d });
    } else kept.push(it.intent === "pr_action" ? actionItem(it) : { ...it, prCheck: undefined });
  }
  const checked = [];
  for (const i of existing) {
    if (i.status !== "open" || (i.type !== "proposal" && i.type !== "question")) { checked.push(i); continue; }
    const it = normalizeItem({ ...i, observation: originalOf(i) });
    const d = await check(it);
    // Preserve original observation and owner status/date. Current action
    // metadata can be reverified; legacy particular tasks stay visible notes.
    if (d) { checked.push({ ...i, ...noteItem(it, d), body: [noteItem(it, d).body] }); neutralized.push({ key: i.key, type: i.type, disposition: d }); }
    else {
      if (it.intent === "pr_action") {
        const next = actionItem(it);
        checked.push({ ...i, ...next, body: [next.body], ...(i.prCheck === "routed-to-fix-candidate" ? { prCheck: i.prCheck } : {}) });
      } else if (i.prCheck === "routed-to-fix-candidate") checked.push(i);
      else { const { prCheck, ...unchanged } = i; checked.push(unchanged); }
    }
  }
  // No free-form summary can smuggle a command back into the actionable view.
  // Original summary/factual observations remain visibly quoted in the night.
  const actions = kept.filter(i => i.intent === "pr_action" && !i.prCheck);
  const general = kept.filter(i => !i.prCheck && i.intent !== "pr_action");
  const outSummary = [
    ...actions.map(i => i.body),
    `${general.length} general items; ${kept.length - actions.length - general.length} non-actionable observations retained below.`,
  ].join(" ");
  return { items: kept, existing: checked, summary: outSummary, prCheck: { lookups, withheld, neutralized, summary: "derived", summaryObservation: summary } };
}

// Before a count-based pre-spend hold, refresh saved actions so closed PRs
// cannot permanently keep the rolling PR over maxOpen. Age holds are unchanged.
export async function stopForCurrentPrState({ cfg, prepared, client, now, candidatesDir = CANDIDATES_DIR, assertLock = () => {} }) {
  const stop = stopFor({ cfg, prepared, now });
  if (stop.stop && stop.open > (cfg.lessons?.maxOpen ?? 30) && stop.days < (cfg.lessons?.maxDays ?? 14)) {
    const pc = await reconcilePrState({ existing: prepared.existing, allowed: prLookupScope(cfg), lookup: typeof client.prState === "function" ? (repo, number) => client.prState(repo, number) : null });
    assertLock();
    withholdCandidates({ items: pc.existing.filter(i => i.status === "open"), date: null, candidatesDir });
    prepared.existing = pc.existing;
    return stopFor({ cfg, prepared, now });
  }
  return stop;
}

// Tombstone only this night's own candidate. It remains auditable, but the
// existing --guard-json loader rejects its null guard even with --approve.
// Different-night/unrelated candidates and owner approval records are untouched.
function withholdCandidates({ items, date, candidatesDir }) {
  for (const it of items) {
    if (!it.prCheck || it.prCheck === "routed-to-fix-candidate") continue;
    const sourceDate = it.date ?? date;
    const id = `lesson-${it.key}`, path = join(candidatesDir, `${id}.json`);
    if (!existsSync(path)) continue;
    let prior;
    try { prior = JSON.parse(readFileSync(path, "utf8")); } catch { continue; }
    if (prior.id !== id || prior.source !== `lessons:${sourceDate}` || prior.publicationWithheld) continue;
    writeFileSync(path, JSON.stringify({ ...prior, guard: null, publicationWithheld: it.prCheck, priorCandidate: prior }, null, 2) + "\n");
  }
}

export function prLookupScope(cfg) {
  return new Set([cfg.lessons?.ghRepo ?? "example-org/api-oracle", ...(cfg.watch?.prRepos ?? [])].map((r) => String(r).toLowerCase()));
}

export async function landNight({ cfg, date, items, threads = [], researchBriefIds = [], summary = "", counts = {}, cost = 0, batchId = null, model = null, nights = {}, now = new Date(), worktree, git, client, candidatesDir = CANDIDATES_DIR, approvalsFile, maintenanceFile, priorReport = false, assertLock = () => {}, log = () => {} }) {
  const L = cfg.lessons ?? {};
  const resolvedApprovalsFile = approvalsFile !== undefined ? approvalsFile : (candidatesDir === CANDIDATES_DIR ? APPROVALS_FILE : null);
  const prepared = await prepareBranch({ cfg, worktree, git, client, assertLock });
  if (prepared.conflict) return { status: "failed", why: prepared.conflict, prNumber: prepared.pr?.number ?? null, prUrl: prepared.pr?.url ?? null };
  const knownPriorReport = Boolean(priorReport || prepared.hadMaintenanceReport);
  const pc = await reconcilePrState({ items, existing: prepared.existing, summary, allowed: prLookupScope(cfg), lookup: typeof client.prState === "function" ? (repo, number) => client.prState(repo, number) : null });
  assertLock();
  withholdCandidates({ items: [...pc.items, ...pc.existing.filter(i => i.status === "open")], date, candidatesDir });
  prepared.existing = pc.existing;
  const before = stopFor({ cfg, prepared, now });
  if (before.stop) return holdNight({ cfg, date, prepared, stop: before, nights, client, git, maintenanceFile, worktree, now, priorReport: knownPriorReport, assertLock });

  const maintenance = maintenanceView({ stateFile: maintenanceFile, worktree, now, priorReport: knownPriorReport });
  const committedMaintenance = maintenanceView({ stateFile: maintenanceFile, worktree, now, includeEvaluatedAt: false, priorReport: knownPriorReport });
  if (pc.prCheck.withheld.length || pc.prCheck.neutralized.length || pc.prCheck.summary !== "kept") log(`lessons ${date}: PR-state check withheld ${pc.prCheck.withheld.length} new, ${pc.prCheck.neutralized.length} existing, summary ${pc.prCheck.summary} (${pc.prCheck.lookups} lookups)`);
  const merged = mergeNight({ existing: pc.existing, items: pc.items, date });
  // Same-date replacements have superseded the old identity, unlike older
  // referenced history. Do not label the accepted new content as withheld.
  const replacedKeys = new Set([...merged.added, ...merged.candidates].map(i => i.key));
  pc.prCheck.neutralized = pc.prCheck.neutralized.filter(i => !replacedKeys.has(i.key));
  const routed = [];
  const autoApproveEnabled = Boolean(L.autoApprove && resolvedApprovalsFile);
  const autoApproveMax = Number.isInteger(L.autoApproveMaxPerNight) && L.autoApproveMaxPerNight >= 0 ? L.autoApproveMaxPerNight : 3;
  const minConfidence = typeof L.autoApproveMinConfidence === "number" && Number.isFinite(L.autoApproveMinConfidence) ? L.autoApproveMinConfidence : 0.7;
  const autoApproveTypes = new Set(Array.isArray(L.autoApproveGuardTypes) ? L.autoApproveGuardTypes : ["skill-rule", "ci-invariant", "test", "lint", "process"]);
  const highConfThreads = new Map();
  for (const th of threads ?? []) {
    if (!th?.id || !th.worthMining) continue;
    const conf = typeof th.decisionConfidence === "number" && Number.isFinite(th.decisionConfidence)
      ? th.decisionConfidence
      : threadDecisionConfidence(th.tags ?? th);
    if (conf !== null && conf >= minConfidence) highConfThreads.set(String(th.id), conf);
  }
  let autoApprovedCount = 0;

  for (const it of merged.candidates) {
    const isExternalResearch = it.provenance === "external-research" || hasExternalResearchEvidence(it.evidence, researchBriefIds);
    const backingThreads = isExternalResearch
      ? []
      : [...highConfThreads.entries()].filter(([tid]) => citesEvidenceToken(it.evidence, tid));
    const backingThreadIds = backingThreads.map(([tid]) => tid);
    const decisionConfidence = backingThreads.length ? Math.max(...backingThreads.map(([, conf]) => conf)) : null;
    const g = candidateFor(it, date, { backingThreadIds, decisionConfidence });
    const p = join(candidatesDir, `${g.id}.json`);
    let priorCand = null;
    if (existsSync(p)) { try { priorCand = JSON.parse(readFileSync(p, "utf8")); } catch { priorCand = null; } }
    const existed = existsSync(p) && priorCand?.source !== g.source;
    // A current verified PR assessment must not reuse older free-form candidate
    // instructions under the same stable key. General-candidate dedupe is unchanged.
    if (!existed || it.intent === "pr_action") { mkdirSync(candidatesDir, { recursive: true }); writeFileSync(p, JSON.stringify(g, null, 2) + "\n"); }
    let autoApproved = false;
    const itemHighConf = it.confidence === "high";
    if (
      autoApproveEnabled &&
      !isExternalResearch &&
      it.intent !== "pr_action" && // open state is not owner approval of a PR operation
      autoApprovedCount < autoApproveMax &&
      itemHighConf &&
      backingThreadIds.length > 0 &&
      decisionConfidence !== null &&
      decisionConfidence >= minConfidence
    ) {
      const { repo: targetRepo } = autoRepoFor(g, cfg);
      const concreteWhere = Boolean(g.where && !g.where.startsWith("unspecified") && g.where !== targetRepo);
      if (targetRepo && concreteWhere && autoApproveTypes.has(g.guard_type)) {
        const res = approveGuardIfNone(
          g.id,
          {
            by: "flint-lessons",
            note: `auto-approved from lessons:${date}`,
            guard: g,
            lessonDate: date,
            maxForLessonDate: autoApproveMax,
            decisionConfidence,
            backingThreadIds,
          },
          resolvedApprovalsFile
        );
        if (res.approved) {
          autoApproved = true;
          autoApprovedCount++;
          log(`lessons ${date}: auto-approved ${g.id} → ${targetRepo} (${g.guard_type}, ${g.where}, confidence=${decisionConfidence.toFixed(2)})`);
        }
      }
    }
    routed.push({ id: g.id, key: it.key, title: it.title, repo: it.repo, file: p, existed, autoApproved, candidate: g, ...(it.observation ? { observation: it.observation } : {}) });
  }

  assertLock();
  mkdirSync(join(worktree, "lessons"), { recursive: true });
  writeFileSync(join(worktree, PROPOSALS_FILE), renderProposals(merged.all));
  writeFileSync(join(worktree, "lessons", `${date}.md`), renderNight({ date, summary: pc.summary, counts, cost, batchId, model, added: merged.added, referenced: merged.referenced, routed, observations: merged.all.filter(i => isNonActionableObservation(i) && (!prepared.dailyObservationFiles.has(i.key) || prepared.dailyObservationFiles.get(i.key) === `${date}.md`) && !merged.added.some(a => a.key === i.key)), prCheck: pc.prCheck }));
  if (committedMaintenance) writeFileSync(join(worktree, MAINTENANCE_REPORT), "# Maintenance report\n\n" + committedMaintenance);
  git(["add", "-A", "lessons"]);
  const dirty = Boolean(git(["status", "--porcelain", "--", "lessons"]));
  if (dirty) {
    git(["commit", "-m", commitMessage({ date, added: merged.added.length, referenced: merged.referenced.length, routed: routed.length, counts, model, batchId, cost, attribution: L.attribution ?? [] })]);
  }
  const headSha = git(["rev-parse", "HEAD"]);
  const baseSha = git(["rev-parse", `origin/${prepared.base}`]);
  const remoteSha = prepared.remoteExists ? git(["rev-parse", `refs/remotes/origin/${prepared.branch}`]) : null;
  if (dirty || headSha !== remoteSha) {
    assertLock();
    // A fresh PR on a branch the previous PR left behind resets that branch; its
    // commits are in main (merged) or on the closed PR, never lost.
    git(["push", ...(prepared.plan.fresh && prepared.remoteExists ? ["--force-with-lease"] : []), "-u", "origin", prepared.branch]);
    log(`lessons ${date}: pushed ${headSha.slice(0, 7)} to ${prepared.branch} (${prepared.plan.why})`);
  } else {
    log(`lessons ${date}: ${headSha.slice(0, 7)} already on ${prepared.branch}; updating PR only`);
  }

  const prNumber = prepared.plan.fresh ? null : prepared.pr.number;
  // A rerun of a landed date replaces its row rather than adding a second one.
  const rows = [...nightRows(nights, prNumber).filter((r) => r.date !== date), { date, added: merged.added.length, referenced: merged.referenced.length, routed: routed.length, cost }];
  const after = stopDecision({ openedAt: prepared.plan.fresh ? now : prepared.pr.createdAt, now, openCount: openCount(merged.all), maxDays: L.maxDays, maxOpen: L.maxOpen });
  const body = renderPrBody({ branch: prepared.branch, base: prepared.base, baseSha, headSha, nights: rows, held: prNumber ? heldDates(nights, prNumber) : [], open: after.open, maxOpen: L.maxOpen, maxDays: L.maxDays, stop: after, as: client.as }) + "\n" + maintenance;
  assertLock();
  const pr = prepared.plan.fresh
    ? await client.createDraftPr({ head: prepared.branch, base: prepared.base, title: `lessons: nightly batch (rolling, from ${date})`, body })
    : await client.updatePrBody(prepared.pr.number, body);
  log(`lessons ${date}: ${prepared.plan.fresh ? "opened draft" : "updated"} PR ${pr.url} as ${client.as}`);
  return { status: "landed", fresh: prepared.plan.fresh, prNumber: pr.number, prUrl: pr.url, draft: pr.draft, headSha, baseSha, added: merged.added.length, referenced: merged.referenced.length, routed: routed.map(({ candidate, ...r }) => r), prCheck: pc.prCheck, open: after.open, stop: after, days: after.days };
}
