// Only on-demand DeepSec survives the Gardener retirement. There is no
// scheduler, even for installations with the old enabled flags set.
import { loadConfig } from "../config.mjs";
import { checkDeepsecSetup, deepsecStatus, runDeepsecPreflight, runDeepsecSweep } from "./deepsec.mjs";

export const GARDENER_RETIRED_MESSAGE =
  "oracle gardener is retired (rail-health, contracts, okf and scheduled runs). " +
  "Use oracle deepsec on demand. See decisions/2026-10-29-spend-lanes-lock.md (Amendment 2026-12-17b).";

export function gardenerRefusal(ticket) {
  if (ticket?.lane === "rail-health") return GARDENER_RETIRED_MESSAGE;
  if (ticket?.lane === "deepsec") return "deepsec never runs from the queue or the drainer; use: oracle deepsec";
  return null;
}

function formatDeepsecCheckResult(c) {
  if (c.ok) {
    return `deepsec=clean repos=${c.reposChecked} shared_matchers=${c.sharedMatchersCount} repo_matchers=${c.repoMatchersCount}`;
  }
  const lines = [`deepsec=drift repos=${c.reposChecked} errors=${c.errors.length}`];
  for (const err of c.errors) lines.push(`  ✗ ${err}`);
  return lines.join("\n");
}

function formatDeepsecPreflightResult(p) {
  const lines = [
    `deepsec preflight (${p.mode}, $0 regex-only) · repos=${p.totals.reposChecked} · scanned=${p.totals.filesScanned}/${p.totals.filesSelected ?? p.totals.filesScanned} (eligible=${p.totals.filesEligible}, priority=${p.totals.priorityMatchedFiles}, ignoredByScope=${p.totals.filesIgnoredByScope}) · matchedFiles=${p.totals.matchedFilesCount} · hits=${p.totals.totalCandidateHits}`,
  ];
  if (p.customSharedMatchersWarning) lines.push(`  note: ${p.customSharedMatchersWarning}`);
  for (const r of p.results ?? []) {
    const top = (r.byMatcher ?? []).slice(0, 4).map((m) => `${m.slug}:${m.hits}`).join(", ");
    lines.push(`  - ${r.repo}: scanned=${r.filesScanned}/${r.filesSelected ?? r.filesScanned} matched=${r.matchedFilesCount} hits=${r.totalCandidateHits}${top ? ` [${top}]` : ""}`);
    if ((r.gitProbeIncompleteFiles?.length ?? 0) > 0) {
      const sampleFiles = r.gitProbeIncompleteFiles.slice(0, 5).join(", ");
      const more = r.gitProbeIncompleteFiles.length > 5 ? ` (+${r.gitProbeIncompleteFiles.length - 5} more)` : "";
      lines.push(`    ✗ git probe incomplete (${r.gitProbeError ?? "git check failed"}): withheld ${r.gitProbeIncompleteFiles.length} file(s) [${sampleFiles}${more}] — repair git checkout/index and rerun \`oracle deepsec preflight\``);
    }
  }
  for (const m of p.missingRepos ?? []) {
    lines.push(`  skip ${m.repo}: ${m.reason}`);
  }
  if (!p.ok && (p.results ?? []).some((r) => (r.gitProbeIncompleteFiles?.length ?? 0) > 0)) {
    lines.push(`  ✗ incomplete: instruction-file Git probes failed; resolve the Git errors above and rerun \`oracle deepsec preflight\``);
  }
  return lines.join("\n");
}

function formatDeepsecResult(d) {
  if (d.locked) return `deepsec: ${d.why}`;
  if (d.dryRun) {
    const willRun = (d.targets ?? []).filter((t) => t.wouldRun).length;
    const lines = [
      `deepsec ${d.date} (dry run) · mode=${d.mode} · agent=${d.agent} · auth=${d.modelAuth} · binary=${d.binaryAvailable ? "ok" : "missing"} · targets=${willRun}/${(d.targets ?? []).length} would run`,
      `  workspace: ${d.workspaceDir}`,
    ];
    for (const t of d.targets ?? []) {
      lines.push(`  ${t.wouldRun ? "→" : "-"} ${t.repo} (${t.reason}${t.changedFilesCount !== null ? `, ${t.changedFilesCount} changed` : ""})`);
    }
    for (const s of d.skippedRepos ?? []) {
      lines.push(`  skip ${s.repo}: ${s.reason}`);
    }
    return lines.join("\n");
  }
  if (!d.ok && (d.status === "deepsec_binary_missing" || d.status === "no_local_checkouts")) {
    return `✗ deepsec ${d.date ?? ""}: ${d.why ?? d.status}`;
  }
  const lines = [
    `${d.ok ? "✓" : "✗"} deepsec ${d.date ?? ""} (${d.mode}, ${d.agent}/${d.modelAuth}) · repos=${d.reposSwept ?? 0} · findings=${d.findingsCount ?? 0} (stored=${d.totalStoredFindingsCount ?? 0}) · candidates=${d.candidatesCount ?? 0}`,
    ...(d.why ? [`  error: ${d.why}`] : []),
    ...(d.briefDir ? [`  brief: ${d.briefDir}/brief.md`] : []),
  ];
  for (const c of (d.candidates ?? []).slice(0, 6)) {
    lines.push(`  candidate ${c.id} (${c.priority}, ${c.repo}): ${c.file}`);
  }
  return lines.join("\n");
}

export async function gardenerMain(sub, o = {}, one = (obj, k) => obj[k], deps = {}) {
  if (sub !== "deepsec") {
    (deps.err ?? console.error)(GARDENER_RETIRED_MESSAGE);
    return 2;
  }
  const out = deps.out ?? ((m) => console.log(m));
  const cfg = deps.cfg ?? loadConfig();
  const asJson = Boolean(o.json);
  const rawSub = deps.restArgs?.[0] ?? "run";
  if (o.preflight && rawSub !== "run" && rawSub !== "preflight") {
    throw new Error(`--preflight cannot be combined with deepsec "${rawSub}"`);
  }
  const subAction = o.preflight ? "preflight" : rawSub;
  const repos = o.repo === undefined || o.repo === true ? null : (Array.isArray(o.repo) ? o.repo : [o.repo]);
  if (subAction === "status") {
    const s = (deps.deepsecStatus ?? deepsecStatus)({ cfg, ...(deps.deepsecStatusOpts ?? {}) });
    if (asJson) { out(JSON.stringify(s, null, 2)); return 0; }
    out(`deepsec status · on-demand only · auth=${s.modelAuth} · agent=${s.agent} · concurrency=${s.concurrency} · minSeverity=${s.minSeverity} · binary=${s.binaryAvailable ? "ok" : "missing"} · targets=${s.availableTargetsCount}/${s.targetsCount} · storedFindings=${s.storedFindingsCount}`);
    out(`  workspace: ${s.workspaceDir}`);
    if (s.latest) out(`  latest: ${s.latest.at} (${s.latest.mode}, ${s.latest.findingsCount} findings, ${s.latest.candidatesCount} candidates, status=${s.latest.status})`);
    return 0;
  }
  if (subAction === "check") {
    const c = (deps.checkDeepsecSetup ?? checkDeepsecSetup)({ cfg, repos, bundled: Boolean(o.bundled), ...(deps.deepsecCheckOpts ?? {}) });
    out(asJson ? JSON.stringify(c, null, 2) : formatDeepsecCheckResult(c));
    return c.ok ? 0 : 1;
  }
  if (subAction !== "run" && subAction !== "preflight") {
    throw new Error(`unknown deepsec subcommand "${subAction}"; expected status, check, preflight, or run`);
  }
  const options = {
    cfg,
    now: deps.now ?? new Date(),
    mode: one(o, "mode") ?? (o.full ? "full" : o.diff !== undefined ? "diff" : subAction === "preflight" ? "full" : null),
    diffRef: typeof o.diff === "string" ? o.diff : (Array.isArray(o.diff) ? o.diff[0] : null),
    repos,
    limit: one(o, "limit") ?? null,
    workspaceDir: one(o, "workspace") ?? null,
    deps: deps.deepsec,
  };
  if (subAction === "preflight") {
    const p = (deps.runDeepsecPreflight ?? runDeepsecPreflight)(options);
    out(asJson ? JSON.stringify(p, null, 2) : formatDeepsecPreflightResult(p));
    return p.ok ? 0 : 1;
  }
  const maxCandRaw = one(o, "max-candidates");
  const maxCandidates = maxCandRaw !== undefined && maxCandRaw !== true ? Number(maxCandRaw) : 10;
  const d = await (deps.runDeepsecSweep ?? runDeepsecSweep)({
    ...options,
    agent: one(o, "agent") ?? null,
    model: one(o, "model") ?? null,
    thinkingLevel: one(o, "thinking-level") ?? null,
    concurrency: one(o, "concurrency") ?? null,
    reinvestigate: o["no-reinvestigate"] ? false : (one(o, "reinvestigate") ?? null),
    maxCostUsd: one(o, "max-cost-usd") ?? null,
    maxDuration: one(o, "max-duration") ?? null,
    minSeverity: one(o, "min-severity") ?? null,
    modelAuth: one(o, "model-auth") ?? "local",
    revalidate: !o["no-revalidate"],
    report: !o["no-report"],
    emitCandidates: !o["no-candidates"],
    maxCandidates: Number.isFinite(maxCandidates) && maxCandidates >= 0 ? maxCandidates : 10,
    syncMatchers: Boolean(o["sync-matchers"]),
    dryRun: Boolean(o["dry-run"]),
  });
  out(asJson ? JSON.stringify(d, null, 2) : formatDeepsecResult(d));
  if (d.locked) return 1;
  return d.dryRun || d.ok ? 0 : 1;
}
