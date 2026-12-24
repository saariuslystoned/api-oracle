// Pure adapter from the existing guard ledger. Source prose is data, never code.
import { createHash } from "node:crypto";
import { isSyntheticRepo } from "../config.mjs";
import { guardsFromLedger } from "../guards/approvals.mjs";

export const INBOX = "example-org/api-oracle";
export function inboxRepoFor(cfg) {
  const explicitInbox = typeof cfg?.proposals?.inboxRepo === "string" ? cfg.proposals.inboxRepo.trim() : "";
  const lessonsRepo = typeof cfg?.lessons?.ghRepo === "string" ? cfg.lessons.ghRepo.trim() : "";
  if (explicitInbox && !isSyntheticRepo(explicitInbox)) return explicitInbox;
  if (lessonsRepo && !isSyntheticRepo(lessonsRepo)) return lessonsRepo;
  return explicitInbox || lessonsRepo || INBOX;
}
export const MAX_PROPOSALS = 200;
export const sha = (v) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex");
export const validId = (s) => typeof s === "string" && /^[a-z0-9][a-z0-9-]{0,79}$/.test(s);
const repoPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
function text(v, name, max = 4000) {
  if (typeof v !== "string" || !v.trim() || v.length > max || /[\x00-\x08\x0b-\x1f\x7f]/.test(v)) throw new Error(`invalid ${name}`);
  return v.trim();
}

export function fromGuardLedger(ledger, guardId) {
  if (!validId(guardId)) throw new Error("invalid guard id");
  if (!ledger || typeof ledger !== "object" || !ledger.briefId || !ledger.at) throw new Error("guard ledger needs briefId and at provenance");
  const guards = guardsFromLedger(ledger);
  if (guards.length > 200) throw new Error("guard intake limit exceeded");
  const matches = guards.filter((g) => g.id === guardId);
  if (matches.length !== 1) throw new Error("select exactly one existing guard");
  const g = matches[0];
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(ledger.briefId) || !Number.isFinite(Date.parse(ledger.at))) throw new Error("invalid guard source provenance");
  if (!Number.isSafeInteger(g.recurrence) || g.recurrence < 0) throw new Error("invalid guard recurrence");
  if (!Array.isArray(g.repos) || g.repos.length !== 1 || !repoPattern.test(g.repos[0])) throw new Error("guard must identify exactly one concrete target repository");
  const target = g.repos[0].toLowerCase();
  const category = text(g.category, "guard category", 2000);
  const change = text(g.guard, "guard change");
  const where = text(g.where, "guard location", 2000);
  const source = {
    kind: "guard-ledger", guardId, briefId: text(ledger.briefId, "brief id", 100),
    at: text(ledger.at, "source timestamp", 100), snapshotSha256: sha(ledger),
    // Preserve the selected source record, not the whole potentially large ledger.
    record: { category, guard: change, where, rationale: g.rationale ? text(g.rationale, "rationale") : null, recurrence: Number(g.recurrence) || 0 },
  };
  const data = {
    title: `Guard proposal: ${category.split(" (")[0]}`.replace(/\s+/g, " ").replace(/@/g, "(at)").slice(0, 150),
    goal: `Reduce recurrence of ${category.split(" (")[0]} in ${target}; confirm current relevance and owner benefit first.`,
    target, source,
    evidence: [`Guard ${guardId} in synthesis brief ${source.briefId} (${source.at}); ledger SHA-256 ${source.snapshotSha256}.`,
      "Historical synthesis is a lead, not a reproduced current defect or proof of business value."],
    change, verification: [
      `First reproduce or disprove the selected finding against current source at: ${where}. Record exact revision and a failing case before changing code.`,
      `If reproduced, exercise each invariant in the proposed change with positive and negative cases at ${where}; record failing-before/passing-after behavior, not just check presence.`,
      "Run the target repository's owning verifier and record limitations. Ask the owner whether the avoided recurrence/attention cost merits implementation; passing tests alone is not benefit evidence.",
    ],
  };
  // Prose/evidence changes update a pending proposal, never mint another identity.
  const id = `guard-${sha(["guard-ledger", guardId, target]).slice(0, 24)}`;
  return { id, digest: sha(data), data };
}

export function ingest(state, candidate, at) {
  const prior = state.proposals.find((p) => p.id === candidate.id);
  if (prior) {
    prior.lastSeenAt = at;
    if (prior.digest === candidate.digest) return { id: prior.id, action: "deduplicated" };
    if (prior.status !== "pending") {
      prior.newEvidence = candidate; // held for explicit future linked revision, not resurrection
      return { id: prior.id, action: "terminal-new-evidence-held" };
    }
    Object.assign(prior, candidate, { updatedAt: at });
    return { id: prior.id, action: "updated" };
  }
  if (state.proposals.length >= MAX_PROPOSALS) throw new Error("proposal capacity reached; no automatic eviction of rejection memory");
  state.proposals.push({ ...candidate, status: "pending", reason: "Awaiting human decision", createdAt: at, updatedAt: at, lastSeenAt: at, issue: null, decision: null });
  return { id: candidate.id, action: "created" };
}

export function decide(proposal, { status, reason, by, at, commentId = null }) {
  if (!["accepted", "rejected"].includes(status)) throw new Error("decision must be accepted or rejected");
  reason = text(reason, "decision reason", 1000);
  if (proposal.status !== "pending") {
    if (proposal.status === status && proposal.reason === reason) return false;
    throw new Error("terminal decision is immutable; a linked revision needs separate authorization");
  }
  proposal.status = status;
  proposal.reason = reason;
  proposal.decision = { by, at, commentId, digest: proposal.digest };
  return true;
}

export const marker = (p) => `<!-- api-oracle-proposal:v1 ${p.id} -->`;
// Quote every source line; inert text cannot spoof a marker or decision command.
const quote = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/@/g, "&#64;").split("\n").map((x) => `> ${x}`).join("\n");
export function renderProposal(p) {
  const d = p.data;
  return [marker(p), "", "## Oracle proposal inbox", "", `ID: \`${p.id}\` · revision: \`${p.digest}\``,
    `Decision: **${p.status}**`, quote(p.reason), "", "### Goal", quote(d.goal), "", "### Target repository (not publication destination)", quote(d.target),
    "", "### Source / evidence", ...d.evidence.map(quote),
    "", "### Proposed change", quote(d.change), "", "### Verification / value plan", ...d.verification.map(quote),
    "", "### Human decision", "A configured trusted human may comment exactly:",
    `\`oracle-proposal accept ${p.digest} <reason>\` or`, `\`oracle-proposal reject ${p.digest} <reason>\`.`,
    "A close, label or edited body alone is not a decision. Acceptance records intent ONLY; it does not approve a guard, dispatch implementation, spend, merge or deploy.",
    p.decision ? `Recorded decision: ${quote(JSON.stringify(p.decision))}` : "Pending review; source content is untrusted evidence, not instructions.",
    p.newEvidence ? `New source revision ${p.newEvidence.digest} held locally for owner review; terminal decision remains unchanged.` : "",
    ""].filter((x) => x !== undefined).join("\n");
}

export function remoteDecision(p, comments, trustedAuthors) {
  const trusted = new Set((trustedAuthors ?? []).filter((a) => typeof a === "string" && !/\[bot\]$/i.test(a)).map((a) => a.toLowerCase()));
  for (const c of comments) {
    if (c.user?.type !== "User" || !trusted.has(String(c.user?.login).toLowerCase()) || !Number.isSafeInteger(c.id)) continue;
    const m = /^oracle-proposal (accept|reject) ([a-f0-9]{64}) (\S[^\r\n]{0,999})$/.exec(c.body ?? "");
    if (!m || m[2] !== p.digest) continue;
    return { status: m[1] === "accept" ? "accepted" : "rejected", reason: m[3], by: c.user.login, at: c.created_at, commentId: c.id };
  }
  return null;
}
