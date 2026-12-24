// Final-effect guard for App comments, and the watcher's run-to-PR pairing.
// Both are pure: the caller supplies facts read from GitHub at decision time
// (never a queued ticket's own claims) and gets a decision back. postAsApp
// mints no token and sends nothing when the guard refuses. A run pairs with
// a PR only by identity: the PR's head repository and head commit must be the
// run's own (and, when GitHub lists the run's pull requests, the PR must be
// among them). A fork run therefore pairs only with its own fork's PR, never
// with a same-named PR in the target repository, and the documented
// admission rule (default branch, trusted author, or the admit label) still
// applies to fork PRs after that identity check.
import { dayStartIso } from "./ledger.mjs";
import { PR_SIG_PREFIX, normalizeVerdictSignature } from "./brief.mjs";
import { appBot } from "./github-app.mjs";

export { PR_SIG_PREFIX, normalizeVerdictSignature };

export function extractCommentVerdict(body) {
  const raw = String(body ?? "");
  const m = raw.match(/(?:^|\n)VERDICT:\s*(.+)/im) ?? raw.match(/(?:^|\n)-\s*verdict:\s*(.+)/im);
  return m ? m[1].trim() : null;
}

function commentSig(body) {
  const raw = String(body ?? "");
  const embedded = raw.match(/<!--\s*api-oracle sig ([0-9a-f]{12})\s*-->/i);
  if (embedded) return embedded[1].toLowerCase();
  return normalizeVerdictSignature(raw).sig || null;
}

export function duplicatePrComment({ lane, body, existingComments, expectedBot } = {}) {
  if (lane !== "ci-triage") return { duplicate: false, sig: null };
  const targetSig = commentSig(body);
  const expectedLogin = canonicalLogin(expectedBot).toLowerCase();
  if (!targetSig || !expectedLogin) return { duplicate: false, sig: targetSig ?? null };
  for (const c of existingComments ?? []) {
    const rawLogin = c?.user?.login ?? c?.author?.login ?? (typeof c?.author === "string" ? c.author : "");
    const authorLogin = canonicalLogin(rawLogin).toLowerCase();
    if (!authorLogin || authorLogin !== expectedLogin) continue;
    if (c?.user?.type != null && String(c.user.type).toLowerCase() !== "bot") continue;
    const cBody = String(c?.body ?? "");
    if (!cBody.includes("<!-- api-oracle brief") || !cBody.includes("**api-oracle ci-triage**")) continue;
    const existingSig = commentSig(cBody);
    if (existingSig && existingSig === targetSig) {
      return { duplicate: true, priorUrl: c?.html_url ?? c?.url ?? null, sig: targetSig };
    }
  }
  return { duplicate: false, sig: targetSig };
}

export function commentsPostedToday(entries, now = new Date()) {
  const since = dayStartIso(now);
  return (entries ?? []).filter((e) => e.at >= since && Boolean(e.prComment && e.as)).length;
}

export function postDecision({ cfg, ticket, pr, run, postedToday = 0, existingComments = null, body = null }) {
  const c = cfg.comments ?? {};
  if (!c.enabled) return { allowed: false, why: "comments disabled" };
  if (!(c.lanes ?? []).includes(ticket.lane)) return { allowed: false, why: `lane ${ticket.lane} does not post` };
  if (!ticket.ghRepo || !ticket.pr) return { allowed: false, why: "ticket names no PR" };
  if (!pr) return { allowed: false, why: `PR ${ticket.ghRepo}#${ticket.pr} not found` };
  if (pr.number !== ticket.pr || (pr.repo && pr.repo !== ticket.ghRepo)) return { allowed: false, why: "live PR does not match the ticket" };
  if (pr.state && pr.state !== "OPEN") return { allowed: false, why: `PR is ${String(pr.state).toLowerCase()}` };
  const trusted = cfg.watch?.trustedAuthors ?? [];
  if (c.onlyTrustedAuthors && !trusted.includes(pr.author ?? "")) return { allowed: false, why: `author ${pr.author || "unknown"} not trusted` };
  if (ticket.runId) {
    if (!run) return { allowed: false, why: `run ${ticket.runId} not found` };
    if (!sameRepo(run.headRepo, pr.headRepo)) return { allowed: false, why: `run head repository ${run.headRepo || "unknown"} is not the PR head repository ${pr.headRepo || "unknown"}` };
    if (Array.isArray(run.prNumbers) && run.prNumbers.length && !run.prNumbers.includes(pr.number)) return { allowed: false, why: `GitHub associates run ${ticket.runId} with other pull requests, not #${pr.number}` };
    // Deliberate: a brief is about the commit that ran. If the PR moved on
    // between enqueue and drain, the brief is not posted; the spend stays in
    // the ledger and the refusal names the stale head.
    if (!run.headSha || run.headSha !== pr.headSha) return { allowed: false, why: `stale run: its head ${short(run.headSha)} is not the PR head ${short(pr.headSha)}` };
  }
  if (ticket.lane === "ci-triage" && Array.isArray(existingComments) && body) {
    const dup = duplicatePrComment({ lane: ticket.lane, body, existingComments, expectedBot: appBot(cfg) });
    if (dup.duplicate) {
      return {
        allowed: false,
        why: `duplicate ci-triage comment already posted on PR #${ticket.pr}${dup.priorUrl ? ` (${dup.priorUrl})` : ""}`,
      };
    }
  }
  if (Number.isFinite(c.dailyCap) && postedToday >= c.dailyCap) {
    return { allowed: false, why: `daily comment cap: ${postedToday} of comments.dailyCap ${c.dailyCap} posted today` };
  }
  return { allowed: true, author: pr.author };
}

// Cheap eligibility test for callers: no lookups, no ledger line. Mirrors the
// first three rules of postDecision so non-posting lanes and PR-less
// tickets cost nothing and leave no trace, as before the guard existed.
export function postEligible(cfg, ticket) {
  const c = cfg.comments ?? {};
  return Boolean(c.enabled && (c.lanes ?? []).includes(ticket.lane) && ticket.ghRepo && ticket.pr);
}

function sameRepo(a, b) {
  return Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();
}
function short(sha) {
  return sha ? String(sha).slice(0, 7) : "unknown";
}

// GitHub spells an App author two ways: REST says `<slug>[bot]`, the GraphQL
// behind `gh pr view` says `app/<slug>`. trustedAuthors uses the REST form.
export function canonicalLogin(login) {
  if (!login) return "";
  return login.startsWith("app/") ? `${login.slice(4)}[bot]` : login;
}

// Returns { pr } when a PR is the run's own, { stale: pr } when the run's
// head repository matches a PR but that PR has moved to a newer head (the
// newer head's own run will be triaged instead), and {} when nothing pairs.
export function pairRunWithPr({ run, candidates }) {
  if (!run || !run.headRepo || !run.headSha) return {};
  const listed = Array.isArray(run.prNumbers) && run.prNumbers.length ? run.prNumbers : null;
  let stale = null;
  for (const pr of candidates ?? []) {
    if (!sameRepo(pr.headRepo, run.headRepo)) continue;
    if (listed && !listed.includes(pr.number)) continue;
    if (pr.headSha && pr.headSha === run.headSha) return { pr };
    stale = stale ?? pr;
  }
  return stale ? { stale } : {};
}

// Shape GitHub's run and PR records into the facts the guard reads.
export function runFactsFrom(r) {
  if (!r) return null;
  const repoId = r.repository?.id ?? null;
  const headId = r.head_repository?.id ?? null;
  return {
    headRepo: r.head_repository?.full_name ?? null,
    headSha: r.head_sha ?? null,
    headBranch: r.head_branch ?? null,
    prNumbers: (r.pull_requests ?? []).map((x) => x.number),
    // Ids are stable across renames and case; a fork is a different repository id.
    fork: repoId != null && headId != null ? repoId !== headId : null,
  };
}
export function prFactsFrom(p, ghRepo) {
  if (!p) return null;
  const owner = p.headRepositoryOwner?.login;
  const name = p.headRepository?.name;
  return { number: p.number, state: p.state, author: canonicalLogin(p.author?.login), headSha: p.headRefOid ?? null, headRepo: owner && name ? `${owner}/${name}` : null, repo: ghRepo, labels: (p.labels ?? []).map((l) => l.name) };
}
