// CLI surface and queue-refusal boundary for Flint completed-thread tagging.
import { loadConfig } from "../config.mjs";
import { COLLECTED_FILE, IMPORTS_DIR, STOPS_FILE, TAGGED_FILE, collectThreads, importFirebedExport, readJsonObject } from "./collect.mjs";
import { readTaggedThreads, tagThreads } from "./tag.mjs";

export function threadsRefusal(ticket) {
  return ticket?.lane === "thread-tag"
    ? "thread-tag never runs from oracle ask or the generic ticket queue; use: oracle threads tag"
    : null;
}

export function threadsStatus({
  taggedFile = TAGGED_FILE,
  collectedFile = COLLECTED_FILE,
  stopsFile = STOPS_FILE,
} = {}) {
  const tagged = readTaggedThreads(taggedFile);
  const collected = readJsonObject(collectedFile, { untaggedCount: 0, countsBySource: {}, at: null });
  const byOutcome = {};
  const byProvider = {};
  let worthMining = 0;
  for (const t of tagged) {
    const o = t.tags?.outcome ?? "unknown";
    byOutcome[o] = (byOutcome[o] ?? 0) + 1;
    const p = t.decisionProvider ?? "unknown";
    byProvider[p] = (byProvider[p] ?? 0) + 1;
    if (t.tags?.worthMining) worthMining++;
  }
  return {
    taggedCount: tagged.length,
    worthMiningCount: worthMining,
    byOutcome,
    byProvider,
    lastCollectedAt: collected.at ?? null,
    importCoverage: collected.importCoverage ?? { unqualified: null, conflictingIds: null },
    sourceCoverage: collected.sourceCoverage ?? null,
    coverageComplete: collected.coverageComplete ?? null,
    untaggedPending: collected.untaggedCount ?? 0,
    stopsFile,
    taggedFile,
  };
}

export async function threadsMain(sub = "status", o = {}, one = (x, k) => x[k], deps = {}) {
  const cfg = deps.cfg ?? loadConfig();
  const out = deps.out ?? ((m) => console.log(m));
  const asJson = Boolean(o.json);

  switch (sub) {
    case "status": {
      const s = threadsStatus(deps);
      if (asJson) out(JSON.stringify(s, null, 2));
      else {
        out(`threads tagged: ${s.taggedCount} (${s.worthMiningCount} worth mining) · untagged pending: ${s.untaggedPending}${s.lastCollectedAt ? ` (collected ${s.lastCollectedAt})` : ""}`);
        if (s.lastCollectedAt === null && s.taggedCount === 0) {
          out("  note: no collection has been recorded in this STATE_DIR yet (uninitialized store); run oracle threads collect");
        }
        if (s.coverageComplete === false) {
          const incomplete = Object.entries(s.sourceCoverage ?? {})
            .filter(([, info]) => !info?.complete)
            .map(([family, info]) => {
              const flags = [];
              if (info?.rootPresent === false) flags.push("missing root");
              if (info?.truncated) flags.push("truncated");
              return flags.length ? `${family} (${flags.join(", ")})` : family;
            });
          const importIssues = [];
          if ((s.importCoverage?.unqualified ?? 0) > 0) importIssues.push(`unqualified=${s.importCoverage.unqualified}`);
          if ((s.importCoverage?.conflictingIds ?? 0) > 0) importIssues.push(`conflictingIds=${s.importCoverage.conflictingIds}`);
          if ((s.importCoverage?.sourceConflicts ?? 0) > 0) importIssues.push(`sourceConflicts=${s.importCoverage.sourceConflicts}`);
          const details = [
            ...(incomplete.length ? [`incomplete sources: ${incomplete.join(", ")}`] : []),
            ...(importIssues.length ? [`import issues: ${importIssues.join(", ")}`] : []),
          ];
          out(`  coverage incomplete: ${details.join("; ") || "unknown"}`);
        }
        if (Object.keys(s.byOutcome).length) out(`  outcomes: ${Object.entries(s.byOutcome).map(([k, v]) => `${k}=${v}`).join(", ")}`);
        if (Object.keys(s.byProvider).length) out(`  providers: ${Object.entries(s.byProvider).map(([k, v]) => `${k}=${v}`).join(", ")}`);
      }
      return 0;
    }
    case "collect": {
      const r = collectThreads({
        cfg,
        includeActive: Boolean(o["include-active"]),
        retag: Boolean(o.retag),
        dryRun: Boolean(o["dry-run"]),
        ...deps,
      });
      if (asJson) out(JSON.stringify(r, null, 2));
      else out(`${o["dry-run"] ? "preview" : "collected"} ${r.untaggedCount} untagged thread(s) (${r.skippedAlreadyTagged} already tagged) · by source: ${JSON.stringify(r.countsBySource)}`);
      return 0;
    }
    case "import": {
      const file = one(o, "file");
      if (typeof file !== "string" || !file.trim()) {
        throw new Error("threads import requires --file <firebed-export.json>");
      }
      const r = importFirebedExport(file, {
        importsDir: deps.importsDir ?? IMPORTS_DIR,
        dryRun: Boolean(o["dry-run"]),
        allowedSchemas: cfg?.threads?.firebedExportSchemas,
      });
      // Metadata-only, including on dry-run: never echo imported summaries,
      // prompts, repository paths or verifier output to the terminal.
      if (asJson) out(JSON.stringify(r.report, null, 2));
      else out(`${o["dry-run"] ? "previewed" : "imported"} ${r.count} Firebed thread(s) · duplicates=${r.report.duplicates} rejected=${r.report.rejected} · reasons=${JSON.stringify(r.report.reasons)}`);
      return r.report.rejected ? 1 : 0;
    }
    case "tag": {
      const limit = o.limit !== undefined ? Number(one(o, "limit")) : undefined;
      const r = await tagThreads({
        cfg,
        limit,
        includeActive: Boolean(o["include-active"]),
        retag: Boolean(o.retag),
        strict: Boolean(o.strict),
        dryRun: Boolean(o["dry-run"]),
        deps,
      });
      if (asJson) out(JSON.stringify(r, null, 2));
      else {
        const fmtCost = r.costUsd > 0 && r.costUsd < 0.0001 ? r.costUsd.toFixed(6) : r.costUsd.toFixed(4);
        out(`${r.dryRun ? "dry run" : "tagged"} ${r.tagged.length}/${r.candidates} thread(s) ($${fmtCost})${r.errors.length ? ` · ${r.errors.length} error(s)` : ""}`);
        for (const t of r.tagged) {
          out(`  ✓ ${t.id} [${t.decisionProvider}/${t.decisionModel}] outcome=${t.tags.outcome} friction=${t.tags.frictionKind} layer=${t.tags.remediationLayer} mine=${t.tags.worthMining}`);
        }
        for (const e of r.errors) out(`  ✗ ${e.id}: ${e.error}`);
      }
      return r.errors.length && !r.tagged.length && r.candidates > 0 ? 1 : 0;
    }
    default:
      throw new Error("usage: oracle threads status [--json] | collect [--include-active] [--retag] [--dry-run] [--json] | import --file <export.json> [--dry-run] [--json] | tag [--limit <n>] [--include-active] [--retag] [--strict] [--dry-run] [--json]");
  }
}
