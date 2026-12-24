import { join } from "node:path";
import { STATE_DIR, loadConfig } from "../config.mjs";
import { appBot } from "../github-app.mjs";
import { APP_AS } from "../lessons/github.mjs";
import { INBOX, inboxRepoFor, fromGuardLedger, ingest, decide, marker, remoteDecision, renderProposal, validId } from "./model.mjs";
import { STATE_FILE, readInbox, readBoundedJson, withInbox } from "./store.mjs";
import { proposalClient } from "./github.mjs";

function ownedIssue(issue, p, appAs = APP_AS) {
  return issue && !issue.pull_request && issue.user?.login === appAs && issue.user?.type === "Bot" &&
    Number.isSafeInteger(issue.number) && issue.number > 0 && String(issue.body ?? "").split("\n")[0] === marker(p);
}
const issueTitle = (p) => `[Oracle proposal] ${p.data.title}`;
const find = (s, id) => { if (!validId(id)) throw new Error("invalid proposal id"); const p = s.proposals.find((x) => x.id === id); if (!p) throw new Error("proposal not found; collect a guard first"); return p; };

// One proposal, one explicit pass. No queue, model calls, or automatic dispatch.
export async function syncProposal(state, p, { client, save, trustedAuthors = [], inbox = INBOX, appAs = APP_AS, now = () => new Date().toISOString() }) {
  try {
    client = typeof client === "function" ? await client() : client;
    const ownerBot = client?.as ?? appAs;
    // Full bounded inventory, including closed issues: do not trust search-index
    // freshness or arbitrary remote body/label edits as identity/authority.
    const issues = await client.listIssues();
    const matches = issues.filter((i) => ownedIssue(i, p, ownerBot));
    if (matches.length > 1) throw Object.assign(new Error("duplicate App proposal identities; owner reconciliation needed"), { code: "DUPLICATE_IDENTITY" });
    let issue = matches[0] ?? null;
    if (p.issue) {
      const fresh = await client.getIssue(p.issue);
      if (!ownedIssue(fresh, p, ownerBot) || (issue && issue.number !== p.issue)) throw Object.assign(new Error("stored issue identity mismatch; no write"), { code: "ISSUE_IDENTITY" });
      issue = fresh;
    }
    if (!issue) {
      if (p.status === "rejected" && !p.publishUncertain) return { id: p.id, status: p.status, suppressed: true };
      if (p.publishUncertain) throw Object.assign(new Error("prior create outcome uncertain; reconcile existing issue before any retry"), { code: "CREATE_UNCERTAIN" });
      // Intent must be durable BEFORE the HTTP POST. A crash/timeout is not an
      // empty inbox, so subsequent passes cannot blindly create a duplicate.
      p.publishUncertain = { at: now(), digest: p.digest };
      save(state);
      try { issue = await client.create({ title: issueTitle(p), body: renderProposal(p) }); }
      catch (e) { if (e.definiteRejection) { p.publishUncertain = null; save(state); } throw e; }
      if (!ownedIssue(issue, p, ownerBot)) throw Object.assign(new Error("invalid create response; reconcile before retry"), { code: "INVALID_CREATE" });
    }
    p.issue = issue.number;
    p.publishUncertain = null;
    save(state); // recover association before any comments or PATCH
    if (p.status === "pending") {
      const decision = remoteDecision(p, await client.comments(p.issue), trustedAuthors);
      if (decision) { decide(p, decision); save(state); }
    }
    const body = renderProposal(p);
    const fields = { title: issueTitle(p), body };
    if (p.status !== "pending") fields.state = "closed";
    if (issue.body !== body || issue.title !== fields.title || (fields.state && issue.state !== fields.state)) {
      const updated = await client.update(p.issue, fields);
      if (!ownedIssue(updated, p, ownerBot) || updated.number !== p.issue || updated.body !== body || updated.title !== fields.title || (fields.state && updated.state !== fields.state)) throw Object.assign(new Error("proposal update readback mismatch"), { code: "UPDATE_READBACK" });
    }
    p.lastSyncedAt = now();
    p.lastError = null;
    save(state);
    const dest = client?.inbox ?? inbox;
    return { id: p.id, status: p.status, issue: `${dest}#${p.issue}`, url: `https://github.com/${dest}/issues/${p.issue}`, closedWithoutDecision: p.status === "pending" && issue.state === "closed" };
  } catch (e) {
    const failure = { at: now(), id: p.id, digest: p.digest, code: e.code ?? "PROPOSAL_SYNC_FAILED", ...(Number.isInteger(e.status) ? { status: e.status } : {}) };
    p.lastError = failure;
    state.failures = [...state.failures, failure].slice(-20);
    save(state);
    throw e;
  }
}

const USAGE = 'usage: oracle proposals collect --guard <id> | list | show <id> | sync <id> | decide <id> --status accepted|rejected --reason "<reason>"';
export async function proposalsMain(sub, o, one, rest = [], deps = {}) {
  const file = deps.file ?? STATE_FILE;
  const out = deps.out ?? ((s) => console.log(s));
  const cfg = deps.cfg ?? loadConfig();
  const now = deps.now ?? (() => new Date().toISOString());
  if (sub === "list" || sub === "show") {
    const state = readInbox(file);
    if (sub === "show") out(renderProposal(find(state, rest[0])));
    else out(JSON.stringify({ count: state.proposals.length, failures: state.failures.length, proposals: state.proposals.map((p) => ({ id: p.id, status: p.status, target: p.data.target, title: p.data.title, reason: p.reason.length > 160 ? `${p.reason.slice(0, 157)}...` : p.reason, issue: p.issue, newEvidenceHeld: Boolean(p.newEvidence), lastError: p.lastError?.code ?? null })) }, null, 2));
    return 0;
  }
  if (!["collect", "sync", "decide"].includes(sub)) throw new Error(USAGE);
  return withInbox(async (state, save) => {
    if (sub === "collect") {
      try {
        const ledger = readBoundedJson(deps.ledgerFile ?? join(STATE_DIR, "guards", "ledger.json"), 1024 * 1024);
        const candidate = fromGuardLedger(ledger, one(o, "guard"));
        const result = ingest(state, candidate, now());
        save(state); out(JSON.stringify(result)); return 0;
      } catch (e) {
        state.failures = [...state.failures, { at: now(), stage: "collect", code: "INTAKE_REFUSED" }].slice(-20);
        save(state); throw e;
      }
    }
    const p = find(state, rest[0]);
    if (sub === "decide") {
      // Explicit local operator action, like guards approve/revoke. Remote
      // authorship is checked separately; source/model text cannot call this.
      decide(p, { status: one(o, "status"), reason: one(o, "reason"), by: "local-operator", at: now() });
      save(state); out(JSON.stringify({ id: p.id, status: p.status, reason: p.reason, dispatch: false })); return 0;
    }
    const client = deps.client ?? (() => proposalClient(cfg));
    const result = await syncProposal(state, p, { client, save, trustedAuthors: cfg.watch?.trustedAuthors, inbox: inboxRepoFor(cfg), appAs: appBot(cfg), now });
    out(JSON.stringify(result)); return 0;
  }, { file });
}
