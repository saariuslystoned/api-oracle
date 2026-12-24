// review-to-guard CLI: collect → extract (batch) → synthesize → report, plus the
// owner record (list, status, approve, revoke --note). The fix lane that once
// turned approved guards into PRs, its GitHub PR lookups and its `revoke:`
// watcher were retired on 2026-12-17; historical `fixRuns` stay readable.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { assertLiveConfig, loadConfig } from "../config.mjs";
import { collectClawsweeper, collectProofPackets, collectBriefs, collectDeepsecFindings, writeSources, readSources, GUARDS_DIR } from "./collect.mjs";
import { submitExtraction, extractionStatus, fetchExtraction, readFindings, aggregate } from "./extract.mjs";
import { enqueue, claim, finish } from "../queue.mjs";
import { runTicket } from "../run.mjs";
import { renderGuards } from "../brief.mjs";
import { listGuards, approveGuard, revokeGuard, withGuardIds, readApprovals, applyRevocations } from "./approvals.mjs";
import { FIX_RETIRED_MESSAGE } from "../fix-tombstone.mjs";

const LEDGER = join(GUARDS_DIR, "ledger.json");
const USAGE = "usage: oracle guards collect [--repo <owner/name>...] [--xapi <path>] | extract [--wait] [--model id] | status [<guard-id>] | aggregate [--top n] | synthesize [--provider p] | report | list | approve <guard-id> [--note text] | revoke <guard-id> --note \"<reason>\"";

export async function synthesizeGuards({ provider, model, burnUseful = false, burnProvider = null, runDeps, findings = readFindings(), ledgerFile = LEDGER, enqueueFn = enqueue, claimFn = claim, finishFn = finish, runFn = runTicket } = {}) {
  if (!findings.length) throw new Error("no findings; run: oracle guards extract --wait");
  const agg = aggregate(findings);
  const t = enqueueFn({
    lane: "review-to-guard",
    repo: null,
    aggregate: agg,
    provider,
    model,
    ...(burnUseful ? { source: "burn-useful", burnUseful: true, ...(burnProvider ? { burnProvider } : {}) } : {}),
  });
  claimFn(t.id);
  let r;
  try {
    r = await runFn(t, runDeps ? { deps: runDeps } : undefined);
  } finally {
    finishFn(t.id);
  }
  if (!r.ok) return { ok: false, id: t.id, brief: r.brief, decision: r.decision };
  const meta = JSON.parse(readFileSync(join(r.brief.dir, "meta.json"), "utf8"));
  let markdown = readFileSync(join(r.brief.dir, "raw.log"), "utf8");
  // Structured guards (with stable ids) ride along so the owner can
  // address one by id; approvals live in approvals.json and survive a
  // re-synthesis. A revoked guard is not re-proposed: it moves to the
  // unguarded list with the revocation as the reason, in the ledger and
  // in the rendered table (the brief on disk stays as the model wrote it).
  let structured = {};
  let revoked = [];
  if (existsSync(join(r.brief.dir, "result.json"))) {
    const j = JSON.parse(readFileSync(join(r.brief.dir, "result.json"), "utf8"));
    const applied = applyRevocations({ guards: withGuardIds(j.guards ?? []), unguarded: j.unguarded ?? [] }, readApprovals());
    // The set-aside proposals stay in the ledger (revokedGuards) so
    // `oracle guards approve <id>` can restore one without a new synthesis.
    structured = { guards: applied.guards, unguarded: applied.unguarded, revokedGuards: applied.revokedGuards };
    revoked = applied.revoked;
    if (revoked.length) markdown = renderGuards({ verdict: j.verdict, guards: applied.guards, unguarded: applied.unguarded });
  }
  writeFileSync(ledgerFile, JSON.stringify({ at: new Date().toISOString(), briefId: t.id, categories: agg.length, findings: findings.length, costUsd: meta.costUsd, markdown, revoked, ...structured }, null, 2));
  return { ok: true, id: t.id, brief: r.brief, decision: r.decision, costUsd: r.costUsd ?? 0, ledgerFile, revoked };
}

export async function guardsMain(sub, o, one, rest = []) {
  const cfg = loadConfig();
  const log = (m) => console.log(m);
  switch (sub) {
    case "collect": {
      assertLiveConfig(cfg, { kind: "remote-exec" });
      const repos = o.repo ?? [cfg.watch?.liveJourneysRepo, ...(cfg.watch?.prRepos ?? [])].filter(Boolean);
      const proofsRoot = one(o, "xapi") ?? cfg.guards?.proofsDir ?? null;
      const bots = cfg.guards?.clawsweeperBots;
      const defaultProofRepo = cfg.guards?.defaultProofRepo ?? "example-org/workspace";
      const docs = [
        ...collectClawsweeper(repos, { log, ...(bots ? { bots } : {}) }),
        ...(proofsRoot ? collectProofPackets(proofsRoot, { log, defaultRepo: defaultProofRepo }) : []),
        ...collectBriefs({ log }),
        ...collectDeepsecFindings({ log }),
      ];
      const f = writeSources(docs);
      console.log(`sources: ${docs.length} → ${f}`);
      return 0;
    }
    case "extract": {
      if (o.wait && existsSync(join(GUARDS_DIR, "batch.json"))) {
        for (;;) {
          const st = await extractionStatus();
          console.log(`${new Date().toISOString()} batch ${st.batchId}: ${st.status} ${JSON.stringify(st.counts)}`);
          if (st.status === "ended") break;
          await new Promise((r) => setTimeout(r, 30_000));
        }
        const r = await fetchExtraction();
        console.log(JSON.stringify(r, null, 2));
        return 0;
      }
      const r = await submitExtraction({ model: one(o, "model") });
      console.log(`submitted batch ${r.batchId} with ${r.count} requests; poll with: oracle guards extract --wait`);
      return 0;
    }
    case "status": {
      // `oracle guards status <guard-id>`: one guard with its owner state and
      // any historical fix runs recorded before the fix lane was retired.
      // Local and read-only: no GitHub lookup.
      if (rest[0]) {
        const g = listGuards().find((x) => x.id === rest[0]);
        if (!g) throw new Error(`no guard ${rest[0]}; see: oracle guards list`);
        const state = g.approved ? `approved ${g.approvedAt}${g.fixRuns.length ? "" : ""}` : g.revoked ? `revoked ${g.revokedAt} by ${g.revokedBy ?? "?"}${g.revokeNote ? `: ${g.revokeNote}` : ""}${g.revokedPr ? ` (${g.revokedPr})` : ""}` : "not approved";
        console.log(`${g.id}\n  class: ${g.category}\n  priority ${g.priority} · layer ${g.layer} · ×${g.recurrence} · repos ${(g.repos ?? []).join(", ") || "none"}${g.inLedger === false ? (g.fromSnapshot ? " · not in the ledger (proposal kept; approvable)" : " · not in the ledger (needs a new synthesis)") : g.setAside ? " · set aside by the last synthesis (approvable)" : ""}\n  guard: ${g.guard ?? "-"}\n  where: ${g.where ?? "-"}\n  state: ${state}`);
        for (const f of g.fixRuns) console.log(`  run ${f.runId} ${f.at} ${f.ok ? "ok" : "failed"}${f.auto ? " auto" : ""} $${(f.costUsd ?? 0).toFixed(4)} ${f.prUrl ?? f.compareUrl ?? f.branch ?? ""}${f.prDraft ? " (draft)" : ""} (historical fix lane)`);
        return 0;
      }
      const st = await extractionStatus();
      console.log(JSON.stringify(st, null, 2));
      console.log(`sources: ${readSources().length} · findings: ${readFindings().length} · categories: ${aggregate(readFindings()).length}`);
      return 0;
    }
    case "synthesize": {
      const res = await synthesizeGuards({ provider: one(o, "provider"), model: one(o, "model") });
      if (!res.ok) { console.log(`✗ ${res.brief.verdictLine}\n  ${res.brief.dir}/brief.md`); return 1; }
      console.log(`✓ review-to-guard ${res.id} [${res.decision.provider}] $${res.costUsd.toFixed(4)} ${res.brief.verdictLine}\n  ${res.brief.dir}/brief.md\n  ledger: ${res.ledgerFile}${res.revoked.length ? `\n  not re-proposed (revoked): ${res.revoked.join(", ")}` : ""}`);
      return 0;
    }
    case "list": {
      // `--prs` queried GitHub for the retired fix lane's branches; refuse it
      // before reading anything rather than silently dropping the flag.
      if (o.prs) { console.error(FIX_RETIRED_MESSAGE); return 2; }
      const gs = listGuards();
      if (!gs.length) { console.log("no guards; run: oracle guards synthesize"); return 0; }
      for (const g of gs) {
        const mark = g.approved ? "A" : g.revoked ? "R" : " ";
        const where = g.inLedger === false ? (g.fromSnapshot ? " (not in the ledger; proposal kept, approvable)" : " (not in the ledger; needs a new synthesis)") : g.setAside ? " (set aside by the last synthesis; approvable)" : "";
        console.log(`${mark} ${g.id.padEnd(48)} ${String(g.priority).padEnd(2)} ${String(g.layer).padEnd(15)} ×${String(g.recurrence).padEnd(4)} ${(g.repos ?? []).join(",").slice(0, 60)}${g.revoked ? `  revoked ${String(g.revokedAt).slice(0, 10)}${g.revokeNote ? `: ${g.revokeNote}` : ""}${where}` : ""}${g.fixRuns.length ? `  historical fixes: ${g.fixRuns.map((f) => f.prUrl ?? f.branch).join(" ")}` : ""}`);
      }
      console.log("A = approved · R = revoked (not re-proposed by the next synthesis)");
      return 0;
    }
    case "approve": {
      const id = rest[0];
      if (!id) throw new Error("usage: oracle guards approve <guard-id> [--note text]");
      const a = approveGuard(id, { by: process.env.USER ?? "owner", note: one(o, "note") ?? null });
      console.log(`approved ${id} at ${a.approvedAt}${a.revokedAt ? ` (its revocation of ${String(a.revokedAt).slice(0, 10)} is superseded)` : ""}`);
      return 0;
    }
    case "revoke": {
      const id = rest[0];
      const note = one(o, "note");
      if (!id || typeof note !== "string" || !note.trim()) throw new Error('usage: oracle guards revoke <guard-id> --note "<reason>"');
      const g = listGuards().find((x) => x.id === id) ?? null;
      const a = revokeGuard(id, { note: note.trim(), by: process.env.USER ?? "owner", category: g?.category ?? null, guard: g });
      console.log(`revoked ${id} at ${a.revokedAt}: ${a.revokeNote}${g ? "" : " (not in the ledger; recorded so the next synthesis does not propose it)"}`);
      return 0;
    }
    case "watch": {
      // The `revoke:` watcher over closed fix PRs retired with the fix lane;
      // revoke with `oracle guards revoke <id> --note "<reason>"`.
      console.error(FIX_RETIRED_MESSAGE);
      return 2;
    }
    case "report": {
      if (!existsSync(LEDGER)) { console.log("no synthesis yet"); return 0; }
      const l = JSON.parse(readFileSync(LEDGER, "utf8"));
      console.log(l.markdown);
      return 0;
    }
    case "aggregate": {
      const agg = aggregate(readFindings());
      for (const e of agg.slice(0, Number(one(o, "top") ?? 40))) console.log(`${String(e.count).padStart(4)}  ${e.category.padEnd(34)} ${Object.keys(e.repos).length} repos  ${JSON.stringify(e.guardTypes)}`);
      return 0;
    }
    default:
      throw new Error(USAGE);
  }
}
