// CLI entry point for `oracle night-research status|run|approve|reconcile` and queue refusal guard.
import { dirname, join } from "node:path";
import { loadConfig } from "../config.mjs";
import { NIGHTS_FILE, approveNightPrompts, nightResearchSettings, readNights, reconcileTopic, runNightResearch } from "./run.mjs";
import { JOBS_DIR, readOnDemandJobs, reconcileOnDemandJob } from "./ondemand.mjs";

export function nightResearchRefusal(ticket) {
  if (ticket?.lane === "night-research") {
    return "night-research is scheduled-only (run `oracle night-research run`, never `oracle ask`)";
  }
  return null;
}

export function nightResearchStatus({ cfg = loadConfig(), nightsFile = NIGHTS_FILE, jobsDir = null } = {}) {
  const settings = nightResearchSettings(cfg);
  const nights = readNights(nightsFile);
  const dates = Object.keys(nights).sort().reverse();
  const recent = dates.slice(0, 7).map((d) => {
    const n = nights[d];
    return {
      date: d,
      status: n.status,
      signalCount: n.signalCount ?? 0,
      summary: n.summary ?? null,
      why: n.why ?? null,
      topics: (n.topics ?? []).map((t) => ({
        slug: t.slug,
        repo: t.repo,
        status: t.status,
        interactionId: t.interactionId ?? null,
        reservationId: t.reservationId ?? null,
        briefDir: t.briefDir ?? null,
        costUsd: t.costUsd ?? 0,
      })),
    };
  });
  const resolvedJobsDir = jobsDir ?? (nightsFile !== NIGHTS_FILE ? join(dirname(nightsFile), "jobs") : JOBS_DIR);
  const onDemandJobs = readOnDemandJobs(resolvedJobsDir).slice(0, 10).map((j) => ({
    id: j.id,
    status: j.status,
    repo: j.repo ?? null,
    ghRepo: j.ghRepo ?? null,
    agent: j.agent ?? null,
    interactionId: j.interactionId ?? null,
    reservationId: j.reservationId ?? null,
    briefDir: j.briefDir ?? null,
    costUsd: j.costUsd ?? 0,
    error: j.error ?? null,
    createdAt: j.createdAt ?? null,
    finishedAt: j.finishedAt ?? null,
  }));
  return { settings, totalNights: dates.length, recent, onDemandJobs };
}

export async function nightResearchMain(sub, o, one, restArgs = []) {
  const action = sub ?? "status";
  if (action === "status") {
    const s = nightResearchStatus();
    if (o.json) {
      console.log(JSON.stringify(s, null, 2));
      return 0;
    }
    const { settings } = s;
    console.log(`night-research · ${settings.enabled ? `enabled (hour ${settings.hour}:00 local)` : "disabled"} · synth ${settings.model} · agent ${settings.deepResearchAgent} (reserve $${settings.standardReserveUsd}/$${settings.maxReserveUsd}) · maxTopics ${settings.maxTopics}`);
    if (!s.recent.length) {
      console.log("no nights recorded yet");
    } else {
      for (const n of s.recent) {
        console.log(`- ${n.date} [${n.status}] signals=${n.signalCount}${n.summary ? ` · ${n.summary}` : ""}${n.why ? ` (${n.why})` : ""}`);
        for (const t of n.topics) {
          console.log(`    · ${t.slug} (${t.repo}) [${t.status}] $${(t.costUsd ?? 0).toFixed(4)}${t.briefDir ? ` -> ${t.briefDir}/brief.md` : ""}`);
        }
      }
    }
    if (s.onDemandJobs.length) {
      console.log("on-demand deep-research jobs:");
      for (const j of s.onDemandJobs) {
        const target = j.ghRepo ?? j.repo ?? "global";
        console.log(`- ${j.id} (${target}) [${j.status}] $${(j.costUsd ?? 0).toFixed(4)}${j.interactionId ? ` (${j.interactionId})` : ""}${j.briefDir ? ` -> ${j.briefDir}/brief.md` : ""}${j.error ? ` (${j.error})` : ""}`);
      }
    }
    return 0;
  }

  if (action === "run") {
    const maxTopics = one(o, "max-topics") !== undefined ? Number(one(o, "max-topics")) : null;
    const res = await runNightResearch({
      date: one(o, "date") ?? null,
      maxTopics: Number.isFinite(maxTopics) ? maxTopics : null,
      useMaxAgent: Boolean(o.max),
      approve: Boolean(o.approve),
      force: Boolean(o.force),
      noWait: Boolean(o["no-wait"]),
      includeArchiveConversations: Boolean(o["include-archive"]),
      scheduled: Boolean(o.scheduled),
      dryRun: Boolean(o["dry-run"]),
      log: (m) => { if (!o.json) console.log(m); },
    });
    if (o.json) {
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    if (res.dryRun) {
      console.log(`night-research dry-run ${res.date} · signals=${res.signalCount}/${res.minSignals} · repos=${res.repos.length} · wouldRun=${res.wouldRun} · agent=${res.agent} (reserve $${res.reserveUsd})`);
      if (res.route?.reasons?.length) console.log(`route: ${res.route.provider ?? "none"} (${res.route.reasons.join("; ")})`);
      console.log(`\n--- scrubbed daily digest preview ---\n${res.digestPreview}`);
      return 0;
    }
    console.log(`night-research ${res.date ?? ""}: ${res.status}${res.why ? ` (${res.why})` : ""}`);
    for (const t of res.night?.topics ?? []) {
      console.log(`  · ${t.slug} [${t.status}] $${(t.costUsd ?? 0).toFixed(4)}${t.briefDir ? ` -> ${t.briefDir}/brief.md` : ""}${t.error ? ` (${t.error})` : ""}`);
      if (t.status === "awaiting_approval" && t.researchPrompt) {
        console.log(`      prompt: ${t.researchPrompt}`);
      }
    }
    for (const j of res.jobs ?? []) {
      console.log(`  · job ${j.id} [${j.status}] $${(j.costUsd ?? 0).toFixed(4)}${j.briefDir ? ` -> ${j.briefDir}/brief.md` : ""}${j.error ? ` (${j.error})` : ""}`);
    }
    return res.ok ? 0 : 1;
  }

  if (action === "approve") {
    const [date, slug] = restArgs;
    if (!date) throw new Error("usage: oracle night-research approve <YYYY-MM-DD> [slug]");
    const res = approveNightPrompts({ date, slug: slug ?? null });
    if (o.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`approved ${res.approvedSlugs.length} prompt(s) for ${date} (${res.approvedSlugs.join(", ") || "none"}) · run \`oracle night-research run --date ${date}\` or let daemon finish`);
    return 0;
  }

  if (action === "reconcile") {
    const rawJob = one(o, "job");
    if (rawJob === true) throw new Error("--job requires a deep-research job id");
    const jobId = typeof rawJob === "string" && rawJob.trim() ? rawJob.trim() : null;
    const [date, slug] = restArgs;
    if (jobId && (date || slug)) {
      throw new Error("reconcile accepts either <YYYY-MM-DD> <slug> or --job <id>, not both");
    }
    if (!jobId && (!date || !slug)) {
      throw new Error("usage: oracle night-research reconcile <YYYY-MM-DD> <slug> [--outcome completed|incomplete|cancelled|failed] --cost-usd <n> | --job <id> [--outcome ...] --cost-usd <n>");
    }
    const outcome = one(o, "outcome") ?? null;
    const rawCost = one(o, "cost-usd");
    if (rawCost === undefined || rawCost === "" || !Number.isFinite(Number(rawCost)) || Number(rawCost) < 0) {
      throw new Error("reconcile requires an explicit --cost-usd <non-negative number> (pass --cost-usd 0 for an intentional zero settlement)");
    }
    const costUsd = Number(rawCost);
    if (jobId) {
      const res = reconcileOnDemandJob({ id: jobId, outcome, costUsd });
      if (o.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`reconciled job ${jobId} as ${res.status} ($${res.costUsd.toFixed(4)})${res.briefDir ? ` -> ${res.briefDir}/brief.md` : ""}`);
      return 0;
    }
    const res = reconcileTopic({ date, slug, outcome, costUsd });
    if (o.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`reconciled ${date}/${slug} as ${res.status} ($${res.costUsd.toFixed(4)}) · night=${res.nightStatus}`);
    return 0;
  }

  throw new Error("usage: oracle night-research status [--json] | run [--date YYYY-MM-DD] [--max-topics N] [--max] [--approve] [--include-archive] [--scheduled] [--force] [--no-wait] [--dry-run] [--json] | approve <YYYY-MM-DD> [slug] | reconcile (<YYYY-MM-DD> <slug> | --job <id>) [--outcome completed|incomplete|cancelled|failed] --cost-usd <n>");
}
