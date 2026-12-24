import { MAX_PROCESSES, PROCESS_CLASSES } from "./collect.mjs";

export const LIMITS = Object.freeze({ chainDepth: 8, rapidGrowth: 32, growthWindowMs: 300_000,
  processCount: 2000, oldAgeSeconds: 7 * 86400, oldCount: 4, oldRssMiB: 512,
  swapGrowthMiB: 512, historyWindowMs: 1800_000, maxGroups: 64, maxIssues: 8 });
const round = (n) => Math.round(n * 10) / 10;

// Iterative path walk plus memoization: O(n) even on a 20,000-node chain. A
// malformed cycle cannot recurse, hang, or be mistaken for a valid long chain.
export function chainDepths(rows) {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const depths = new Map();
  for (const start of rows) {
    if (depths.has(start.pid)) continue;
    const path = [];
    const visiting = new Set();
    let current = start;
    let depth = 0;
    while (current && !depths.has(current.pid)) {
      if (visiting.has(current.pid)) throw new Error("machine-health: cyclic process observation");
      visiting.add(current.pid);
      path.push(current);
      const parent = byPid.get(current.ppid);
      current = parent?.identity === current.identity ? parent : undefined;
    }
    if (current) depth = depths.get(current.pid);
    for (let i = path.length - 1; i >= 0; i--) depths.set(path[i].pid, ++depth);
  }
  return depths;
}

export function detect(snapshot, previous = null) {
  const rows = snapshot.processes;
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_PROCESSES) throw new Error("machine-health: process count outside bounds");
  const depths = chainDepths(rows);
  const groups = new Map();
  let totalCpu = 0;
  let totalRss = 0;
  for (const p of rows) {
    const g = groups.get(p.identity) ?? { identity: p.identity, class: p.class, count: 0, maxDepth: 0, rssMiB: 0, oldCount: 0, oldRssMiB: 0 };
    g.count++;
    g.maxDepth = Math.max(g.maxDepth, depths.get(p.pid));
    g.rssMiB += p.rssMiB;
    if (p.class === "javascript-runtime" && p.ageSeconds >= LIMITS.oldAgeSeconds) { g.oldCount++; g.oldRssMiB += p.rssMiB; }
    groups.set(p.identity, g);
    totalCpu += p.cpu;
    totalRss += p.rssMiB;
  }
  const elapsedMs = previous ? Date.parse(snapshot.observedAt) - Date.parse(previous.observedAt) : NaN;
  const comparable = elapsedMs > 0 && elapsedMs <= LIMITS.historyWindowMs;
  const old = new Map((comparable ? previous.groups : []).map((g) => [g.identity, g]));
  // A full history is only the largest groups. A missing identity was at most
  // the smallest retained count, so growth below that floor is not claimed.
  const retainedCounts = [...old.values()].map((g) => g.count);
  const historySaturated = retainedCounts.length >= LIMITS.maxGroups;
  const minRetained = historySaturated ? Math.min(...retainedCounts) : 0;
  const issues = [];
  for (const g of groups.values()) {
    if (g.maxDepth >= LIMITS.chainDepth) issues.push({ kind: "same-executable-chain", class: g.class, severity: "high", count: g.count, depth: g.maxDepth });
    const before = old.get(g.identity);
    const growth = before ? g.count - before.count : (historySaturated ? g.count - minRetained : 0);
    if (comparable && elapsedMs <= LIMITS.growthWindowMs && growth >= LIMITS.rapidGrowth) issues.push({ kind: "rapid-process-growth", class: g.class, severity: "high", count: g.count, growth });
  }
  const oldCount = [...groups.values()].reduce((sum, g) => sum + g.oldCount, 0);
  const oldRssMiB = [...groups.values()].reduce((sum, g) => sum + g.oldRssMiB, 0);
  if (oldCount >= LIMITS.oldCount || oldRssMiB >= LIMITS.oldRssMiB) issues.push({ kind: "aged-runtime-candidates", class: "javascript-runtime", severity: "medium", count: oldCount, rssMiB: round(oldRssMiB) });
  if (rows.length >= LIMITS.processCount) issues.push({ kind: "high-process-count", class: "other", severity: "high", count: rows.length });
  if (["warning", "critical"].includes(snapshot.pressure)) issues.push({ kind: "memory-pressure", class: "other", severity: snapshot.pressure === "critical" ? "high" : "medium" });
  const swapGrowth = comparable && snapshot.swapMiB !== null && previous.swapMiB !== null ? snapshot.swapMiB - previous.swapMiB : 0;
  if (swapGrowth >= LIMITS.swapGrowthMiB) issues.push({ kind: "swap-growth", class: "other", severity: "medium", growth: round(swapGrowth) });
  const list = issues.sort((a, b) => (a.severity === "high" ? 0 : 1) - (b.severity === "high" ? 0 : 1)).slice(0, LIMITS.maxIssues);
  return {
    schema: "oracle.machine-health.v1", observedAt: snapshot.observedAt, platform: snapshot.platform,
    summary: { processCount: rows.length, logicalCpus: snapshot.logicalCpus, totalCpuPercent: round(totalCpu),
      summedRssMiB: round(totalRss), totalMiB: round(snapshot.totalMiB), freeMiB: round(snapshot.freeMiB),
      pressure: snapshot.pressure, swapMiB: snapshot.swapMiB, durationMs: snapshot.durationMs,
      processGrowth: comparable ? rows.length - previous.processCount : null,
      rssGrowthMiB: comparable ? round(totalRss - previous.summedRssMiB) : null },
    issues: list,
    // Local equality keys, never included in the provider packet.
    history: { observedAt: snapshot.observedAt, processCount: rows.length, summedRssMiB: round(totalRss), swapMiB: snapshot.swapMiB,
      groups: [...groups.values()].sort((a, b) => b.count - a.count || b.rssMiB - a.rssMiB).slice(0, LIMITS.maxGroups).map(({ identity, count }) => ({ identity, count })) },
  };
}

const ISSUE_KINDS = ["same-executable-chain", "rapid-process-growth", "aged-runtime-candidates", "high-process-count", "memory-pressure", "swap-growth"];
const SUMMARY_NUMBERS = ["processCount", "logicalCpus", "totalCpuPercent", "summedRssMiB", "totalMiB", "freeMiB", "durationMs"];
const OPTIONAL_NUMBERS = ["swapMiB", "processGrowth", "rssGrowthMiB"];
function number(n, { signed = false } = {}) {
  if (typeof n !== "number" || !Number.isFinite(n) || Math.abs(n) > 1e12 || (!signed && n < 0)) throw new Error("machine-health: invalid packet number");
  return n;
}

// Re-project at the provider boundary too. Free text, identifiers and filenames
// in modified queue entries never reach the model through this lane.
export function safePacket(report) {
  if (report?.schema !== "oracle.machine-health.v1" || report.platform !== "darwin" ||
      typeof report.observedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(report.observedAt) || !Number.isFinite(Date.parse(report.observedAt))) throw new Error("machine-health: invalid packet identity");
  const s = report.summary;
  if (!s || !["normal", "warning", "critical", "unknown"].includes(s.pressure)) throw new Error("machine-health: invalid pressure state");
  const summary = Object.fromEntries(SUMMARY_NUMBERS.map((key) => [key, number(s[key])]));
  for (const key of OPTIONAL_NUMBERS) summary[key] = s[key] === null ? null : number(s[key], { signed: key !== "swapMiB" });
  summary.pressure = s.pressure;
  if (!Array.isArray(report.issues) || report.issues.length > LIMITS.maxIssues) throw new Error("machine-health: invalid packet issues");
  const issues = report.issues.map((i) => {
    if (!ISSUE_KINDS.includes(i.kind) || !PROCESS_CLASSES.includes(i.class) || !["high", "medium"].includes(i.severity)) throw new Error("machine-health: invalid issue classification");
    const clean = { kind: i.kind, class: i.class, severity: i.severity };
    for (const key of ["count", "depth", "rssMiB", "growth"]) if (i[key] !== undefined) clean[key] = number(i[key]);
    return clean;
  });
  return { schema: report.schema, observedAt: report.observedAt, platform: report.platform, summary, issues };
}
