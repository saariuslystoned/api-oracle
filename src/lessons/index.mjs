// Nightly lessons batch CLI: run (one night, waiting on the batch), status
// (the nights record), candidates (behavior-changing proposals routed to the
// fix lane). The lane never runs from the queue or the drainer's ticket loop;
// the daemon calls lessonsTick at the configured hour.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lessonsTick, readNights, fileLock } from "./run.mjs";
import { CANDIDATES_DIR } from "./land.mjs";
import { fixCommandFor } from "./proposals.mjs";

import { importReceipt, renderMaintenance, maintenanceView } from "./maintenance.mjs";

export function lessonsRefusal(ticket) {
  return ticket?.lane === "lessons" ? "lessons never run from the queue or the drainer; use: oracle lessons run" : null;
}

export function listCandidates(dir = CANDIDATES_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => { try { return JSON.parse(readFileSync(join(dir, f), "utf8")); } catch { return null; } }).filter(g => g && !g.publicationWithheld && g.guard && g.where);
}

export async function lessonsMain(sub, o, one, { tick = lessonsTick, out = (m) => console.log(m), nightsFn = readNights, candidatesDir = CANDIDATES_DIR, maintenanceFile, now = new Date(), lockFn = fileLock } = {}) {
  const log = out;
  switch (sub) {
    case "maintenance-import": {
      const file = one(o, "file");
      if (typeof file !== "string") throw new Error("maintenance-import requires --file <sanitized-receipt.json>");
      const dryRun = Boolean(o["dry-run"]);
      const lock = dryRun ? null : lockFn();
      if (lock && !lock.acquire().ok) { out("maintenance import held: another lessons operation is running"); return 1; }
      try {
        const state = importReceipt(file, { stateFile: maintenanceFile, now, dryRun });
        out(`${dryRun ? "Preview only" : "Imported locally"}; no provider call or PR update.\n${renderMaintenance(state, { now })}`);
        return 0;
      } finally { lock?.release(); }
    }
    case "maintenance": {
      out(maintenanceView({ stateFile: maintenanceFile, now }) || "No archive receipts imported; archive health is unknown.");
      return 0;
    }
    case "run": {
      const r = await tick({ date: one(o, "date") ?? null, wait: !o["no-wait"], force: Boolean(o.force), dryRun: Boolean(o["dry-run"]), log });
      if (!r.did) { out(`lessons ${r.date}: nothing to do (${r.why})`); return 0; }
      if (r.status === "dry") {
        const extra = r.researchRequest && r.researchRequest.custom_id !== r.request.custom_id
          ? `\n\n--- research request ${r.researchRequest.custom_id} (${r.researchRequest.params.messages[0].content.length} chars) ---\n${r.researchRequest.params.messages[0].content}`
          : "";
        out(`dry run ${r.date}: window ${r.window.since} ${r.window.start} → ${r.window.end} · ${JSON.stringify(r.digest.counts)} · empty ${r.digest.empty} · request ${r.request.custom_id} on ${r.request.params.model} (${r.request.params.messages[0].content.length} chars)\n\n--- digest ---\n${r.request.params.messages[0].content}${extra}\n\n${r.maintenance ?? ""}`);
        return 0;
      }
      if (r.status === "empty") { out(`lessons ${r.date}: no inputs today (${JSON.stringify(r.counts)}); nothing submitted`); return 0; }
      if (r.status === "submitted") { out(`lessons ${r.date}: submitted batch ${r.batchId}; poll with: oracle lessons run --date ${r.date}`); return 0; }
      if (r.status === "pending") { out(`lessons ${r.date}: batch ${r.batchId} ${r.batchStatus ?? "in progress"}; poll with: oracle lessons run --date ${r.date}`); return 0; }
      if (r.status === "held") { out(`lessons ${r.date}: held (${r.why}); PR ${r.prUrl} asks for a decision; merge or close it to resume`); return 0; }
      if (r.status === "failed") { out(`✗ lessons ${r.date}: ${r.why}`); return 1; }
      if (r.status !== "landed") { out(`lessons ${r.date}: ${r.status}`); return 0; }
      out(`✓ lessons ${r.date}: ${r.fresh ? "opened draft" : "updated"} PR ${r.prUrl} (#${r.prNumber}) · +${r.added} new · ~${r.referenced} referenced · →${r.routed.length} routed · open ${r.open}${r.stop?.stop ? ` · DECISION REQUESTED: ${r.stop.why}` : ""}`);
      for (const c of r.routed) out(`  candidate ${c.id}${c.existed ? " (already)" : ""}: ${fixCommandFor({ id: c.id, repos: c.repo ? [c.repo] : [] })}`);
      return 0;
    }
    case "status": {
      const nights = nightsFn();
      const dates = Object.keys(nights).sort();
      if (!dates.length) { out("no nights yet; run: oracle lessons run"); return 0; }
      for (const d of dates) { const n = nights[d]; out(`${d}  ${String(n.status).padEnd(10)} ${n.coveredFrom ? `${n.coveredFrom.slice(0, 16)}→${String(n.coveredUntil).slice(0, 16)} ` : ""}${n.prUrl ? `PR #${n.prNumber} ` : ""}${n.batchId ? `batch ${n.batchId} ` : ""}${typeof n.costUsd === "number" ? `${n.costUsd.toFixed(4)} ` : ""}${n.added !== undefined ? `+${n.added} ~${n.referenced} →${n.routed?.length ?? 0} ` : ""}${n.items ? `(${n.items.length} items kept) ` : ""}${n.why ? `· ${n.why}` : ""}`); }
      const c = listCandidates(candidatesDir);
      out(`candidates: ${c.length}${c.length ? ` (oracle lessons candidates)` : ""}`);
      return 0;
    }
    case "candidates": {
      const c = listCandidates(candidatesDir);
      if (!c.length) { out("no guard candidates from the lessons batch"); return 0; }
      for (const g of c) out(`${g.id.padEnd(48)} ${(g.repos ?? []).join(",") || "-"}  ${g.source ?? ""}\n  ${String(g.guard).slice(0, 160)}\n  ${fixCommandFor(g)}`);
      return 0;
    }
    default:
      throw new Error("usage: oracle lessons run [--date YYYY-MM-DD] [--no-wait] [--force] [--dry-run] | status | candidates | maintenance | maintenance-import --file <sanitized-receipt.json> [--dry-run]");
  }
}
