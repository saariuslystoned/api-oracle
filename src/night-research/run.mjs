// Nightly deep-research orchestrator: collect scrubbed daily work → synthesize
// 1..N high-leverage prompts on Gemini → advance any active on-demand
// `deep-research` jobs and nightly topics via the shared engine → reserve
// spend in shared ledger → poll/cancel non-blockingly in a detached scheduled
// child → reconcile final spend (tokens + searches) → write briefs.
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROOT, loadConfig } from "../config.mjs";
import { acquireLock, readLock, lockHeld } from "../locks.mjs";
import { appendLedger, isQuotaRefusal, closeProvider, readClosures, readLedger } from "../ledger.mjs";
import { GEMINI_CALL_RESERVE_USD } from "../router.mjs";
import { geminiOp, nextRenewal } from "../run.mjs";
import { writeBrief, normalizeGhRepo } from "../brief.mjs";
import { dayWindow } from "../lessons/collect.mjs";
import { collectDailyWork } from "./collect.mjs";
import { buildSynthesisPrompt, formatMorningAcceleratorBrief, recentTopicSlugs, validateSynthesizedTopics } from "./synthesize.mjs";
import {
  LOCK_FILE,
  LOCK_MAX_AGE_MS,
  NIGHTS_FILE,
  PASS_LOG_FILE,
  TERMINAL_NIGHT,
  TERMINAL_TOPIC,
  advanceDeepResearchItem,
  checkGeminiRoute,
  hasObservedUsage,
  ledgerHasReservation,
  ledgerHasSettlement,
  mergeUsage,
  nightResearchSettings,
  priceGemini,
  reconcileDeepResearchItem,
  reserveUsdForAgent,
} from "./engine.mjs";
import { JOBS_DIR, advanceOnDemandJobsLocked, readOnDemandJobs } from "./ondemand.mjs";

export {
  NIGHTS_FILE,
  LOCK_FILE,
  PASS_LOG_FILE,
  LOCK_MAX_AGE_MS,
  TERMINAL_NIGHT,
  TERMINAL_TOPIC,
  nightResearchSettings,
  reserveUsdForAgent,
  mergeUsage,
  hasObservedUsage,
  priceGemini,
  checkGeminiRoute,
  ledgerHasReservation,
  ledgerHasSettlement,
  advanceDeepResearchItem,
  reconcileDeepResearchItem,
};

export function readNights(file = NIGHTS_FILE) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw new Error(`failed to read night-research state (${file}): ${err?.message ?? err}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`corrupt night-research state (${file}): ${err?.message ?? err}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`invalid night-research state (${file}): expected JSON object`);
  }
  return parsed;
}

export function writeNights(nights, file = NIGHTS_FILE) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(nights, null, 2) + "\n");
  renameSync(tmp, file);
}

function reservationIdFor(ticket) {
  return `nr-res-${ticket.id}`;
}

function hasActiveOrUnreconciledTopics(night) {
  if (!night || !Array.isArray(night.topics)) return false;
  return night.topics.some((t) => {
    if (!t) return false;
    if (t.status === "running" || t.status === "cancelling" || t.status === "submitting" || t.status === "submission_unknown") return true;
    return !TERMINAL_TOPIC.has(t.status) && Boolean(t.interactionId || t.reservationId);
  });
}

export function topicTicket(date, topic, idx = 0, executionId = null) {
  const fullSlug = String(topic.slug ?? `topic-${idx + 1}`);
  const safeSlug = fullSlug.replace(/[^a-z0-9-]/gi, "-").replace(/^-+|-+$/g, "") || `topic-${idx + 1}`;
  const suffix = createHash("sha256").update(fullSlug).digest("hex").slice(0, 6);
  const execSuffix = executionId ? `-${String(executionId).replace(/[^a-z0-9]/gi, "").slice(0, 8)}` : "";
  const id = `${date.replace(/-/g, "")}-night-${safeSlug.slice(0, 32)}-${suffix}${execSuffix}`;
  const isLocalPath = typeof topic.repo === "string" && topic.repo.startsWith("/") && existsSync(topic.repo);
  const ghRepo = !isLocalPath ? normalizeGhRepo(topic.repo) : null;
  return {
    id,
    lane: "night-research",
    repo: isLocalPath ? topic.repo : null,
    ghRepo,
    question: topic.title,
  };
}

// Pure, zero-I/O-on-git due check used by both the daemon spawner and
// scheduled ticks so idle daemon cycles never scan briefs/threads or run git.
export function nightResearchDue({ cfg = loadConfig(), now = new Date(), nights = {}, jobs = [] } = {}) {
  const settings = nightResearchSettings(cfg);
  const activeJobs = (Array.isArray(jobs) ? jobs : []).filter((j) => j && !TERMINAL_TOPIC.has(j.status));
  // Always resume already-active nights (e.g. launched manually with --no-wait)
  // and active on-demand deep-research jobs even before the nightly hour or
  // when unattended nightly synthesis is disabled.
  const pendingDates = Object.keys(nights).sort().filter((d) => !TERMINAL_NIGHT.has(nights[d]?.status));
  if (pendingDates.length) {
    return {
      due: true,
      status: "resume",
      date: pendingDates[0],
      ...(activeJobs.length ? { hasOnDemand: true, activeJobCount: activeJobs.length } : {}),
      why: `resuming active night ${pendingDates[0]}`,
    };
  }
  const todayDate = dayWindow(now).date;
  if (activeJobs.length) {
    return {
      due: true,
      status: "on-demand",
      date: todayDate,
      hasOnDemand: true,
      activeJobCount: activeJobs.length,
      why: `${activeJobs.length} active on-demand deep-research job(s)`,
    };
  }
  if (!settings.enabled) return { due: false, status: "disabled", date: todayDate, why: "nightResearch.enabled is false" };
  const existing = nights[todayDate];
  if (existing && TERMINAL_NIGHT.has(existing.status)) {
    return { due: false, status: existing.status, date: todayDate, why: `night ${todayDate} already ${existing.status}` };
  }
  if (now.getHours() < settings.hour) {
    return { due: false, status: "waiting-hour", date: todayDate, why: `before hour ${settings.hour}` };
  }
  return { due: true, status: "due", date: todayDate, why: `night ${todayDate} due` };
}

function scheduledChildEnv(env = process.env) {
  const out = { ...env, ORACLE_NO_PROMPT: "1" };
  delete out.OP_SERVICE_ACCOUNT_TOKEN;
  for (const k of Object.keys(out)) {
    if (k.startsWith("OP_SESSION_")) delete out[k];
  }
  return out;
}

// Detached scheduled launcher so network
// calls or git commit collection never block runDaemonCycle / queue draining.
export function spawnScheduledNightResearchPass({
  cfg = loadConfig(),
  now = new Date(),
  oracle = join(ROOT, "bin", "oracle"),
  logFile = PASS_LOG_FILE,
  lockFile = LOCK_FILE,
  nightsFile = NIGHTS_FILE,
  jobsDir = null,
  spawnFn = spawn,
  env = process.env,
} = {}) {
  const resolvedJobsDir = jobsDir ?? (nightsFile !== NIGHTS_FILE ? join(dirname(nightsFile), "jobs") : JOBS_DIR);
  const due = nightResearchDue({ cfg, now, nights: readNights(nightsFile), jobs: readOnDemandJobs(resolvedJobsDir) });
  if (!due.due) {
    return { spawned: false, status: due.status, date: due.date, why: due.why };
  }
  const held = readLock(lockFile);
  if (lockHeld(held)) {
    return { spawned: false, status: "locked", pid: held?.pid ?? null, date: due.date, why: `pass already running (pid ${held?.pid ?? "?"})` };
  }
  mkdirSync(dirname(logFile), { recursive: true });
  const fd = openSync(logFile, "a");
  try {
    const child = spawnFn(
      process.execPath,
      [oracle, "night-research", "run", "--scheduled", "--no-wait"],
      {
        detached: true,
        stdio: ["ignore", fd, fd],
        env: scheduledChildEnv(env),
      },
    );
    child.unref();
    return { spawned: true, status: "started", pid: child.pid, date: due.date, logFile };
  } finally {
    closeSync(fd);
  }
}

export function reconcileTopic({
  date,
  slug,
  outcome = null,
  costUsd = 0,
  cfg = loadConfig(),
  nightsFile = NIGHTS_FILE,
  lockFile = LOCK_FILE,
  appendLedgerFn = appendLedger,
  readLedgerFn = readLedger,
  runsDir,
  now = new Date(),
} = {}) {
  const resolvedLockFile = lockFile === LOCK_FILE && nightsFile !== NIGHTS_FILE
    ? join(dirname(nightsFile), "lock")
    : lockFile;
  const lock = acquireLock({ file: resolvedLockFile, maxAgeMs: LOCK_MAX_AGE_MS });
  if (lock.held) throw new Error(`night-research lock held by pid ${lock.held.pid ?? "?"}`);
  try {
    const nights = readNights(nightsFile);
    const night = nights[date];
    if (!night) throw new Error(`no night-research record for ${date}`);
    const idx = (night.topics ?? []).findIndex((t) => t.slug === slug);
    if (idx < 0) throw new Error(`no topic ${slug} in night ${date}`);
    const topic = night.topics[idx];
    const ticket = topicTicket(date, topic, idx, night.executionId ?? null);
    reconcileDeepResearchItem(topic, {
      lane: "night-research",
      ticket,
      defaultAgent: topic.agent ?? night.agent ?? nightResearchSettings(cfg).deepResearchAgent,
      outcome,
      costUsd,
      appendLedgerFn,
      readLedgerFn,
      runsDir,
      now,
    });
    const stillUnreconciled = night.topics.some((t) => t.status === "submission_unknown");
    if (!stillUnreconciled && night.topics.every((t) => TERMINAL_TOPIC.has(t.status))) {
      night.status = night.topics.some((t) => t.status === "completed" || t.status === "incomplete") ? "completed" : "failed";
      night.finishedAt = now.toISOString();
    }
    writeNights(nights, nightsFile);
    return { ok: true, date, slug, status: topic.status, nightStatus: night.status, costUsd: topic.costUsd };
  } finally {
    lock.release();
  }
}

export function approveNightPrompts({
  date,
  slug = null,
  nightsFile = NIGHTS_FILE,
  lockFile = LOCK_FILE,
  now = new Date(),
} = {}) {
  const resolvedLockFile = lockFile === LOCK_FILE && nightsFile !== NIGHTS_FILE
    ? join(dirname(nightsFile), "lock")
    : lockFile;
  const lock = acquireLock({ file: resolvedLockFile, maxAgeMs: LOCK_MAX_AGE_MS });
  if (lock.held) throw new Error(`night-research lock held by pid ${lock.held.pid ?? "?"}`);
  try {
    const nights = readNights(nightsFile);
    const night = nights[date];
    if (!night) throw new Error(`no night-research record for ${date}`);
    const approvedSlugs = [];
    for (const topic of night.topics ?? []) {
      if (topic.status !== "awaiting_approval") continue;
      if (slug && topic.slug !== slug) continue;
      topic.status = "pending";
      topic.approvedAt = now.toISOString();
      approvedSlugs.push(topic.slug);
    }
    if (slug && !approvedSlugs.length) {
      throw new Error(`no awaiting_approval topic ${slug} in night ${date}`);
    }
    if (approvedSlugs.length) {
      night.status = "running";
      night.finishedAt = null;
      writeNights(nights, nightsFile);
    }
    return { ok: true, date, approvedSlugs, nightStatus: night.status };
  } finally {
    lock.release();
  }
}

export async function runNightResearch({
  date = null,
  maxTopics = null,
  useMaxAgent = false,
  approve = false,
  force = false,
  noWait = false,
  scheduled = false,
  dryRun = false,
  includeArchiveConversations = false,
  log = () => {},
  deps = {},
} = {}) {
  const cfg = deps.cfg ?? loadConfig();
  const settings = nightResearchSettings(cfg);
  const nowFn = deps.now ?? (() => new Date());
  const now = nowFn();
  const nightsFile = deps.nightsFile ?? NIGHTS_FILE;
  const jobsDir = deps.jobsDir ?? (nightsFile !== NIGHTS_FILE ? join(dirname(nightsFile), "jobs") : JOBS_DIR);
  const lockFile = deps.lockFile ?? (nightsFile !== NIGHTS_FILE ? join(dirname(nightsFile), "lock") : LOCK_FILE);
  const readLedgerFn = deps.readLedger ?? readLedger;
  const readClosuresFn = deps.readClosures ?? readClosures;
  const appendLedgerFn = deps.appendLedger ?? appendLedger;
  const closeProviderFn = deps.closeProvider ?? closeProvider;
  const writeBriefFn = deps.writeBrief ?? writeBrief;
  const geminiFn = deps.geminiOp ?? ((op, payload) => geminiOp(op, { timeoutMs: settings.requestTimeoutMs, ...payload }, { cfg, timeoutMs: settings.requestTimeoutMs + 15_000 }));
  const collectFn = deps.collectDailyWork ?? ((opts) => collectDailyWork({ cfg, ...opts }));
  const sleepFn = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const pollIntervalMs = deps.pollIntervalMs ?? 15_000;
  const topicCap = Number.isInteger(maxTopics) && maxTopics >= 1 ? Math.min(maxTopics, 5) : settings.maxTopics;
  const agent = useMaxAgent ? settings.maxAgent : settings.deepResearchAgent;
  const jobReserveUsd = reserveUsdForAgent(agent, settings);

  if (dryRun) {
    const nights = readNights(nightsFile);
    const digest = collectFn({ now, date, nights, maxInputChars: settings.maxInputChars, includeArchiveConversations: includeArchiveConversations || settings.includeArchiveConversations });
    const recent = recentTopicSlugs(nights, { dedupeDays: settings.dedupeDays, now });
    const prompt = buildSynthesisPrompt({ digest, recentTopics: recent, maxTopics: topicCap });
    const decision = checkGeminiRoute(cfg, { lane: "night-research", entries: readLedgerFn(), closures: readClosuresFn(), now, extraReserveUsd: jobReserveUsd, monthlyCeilingUsd: settings.monthlyCeilingUsd });
    return {
      ok: true,
      dryRun: true,
      date: digest.date,
      enabled: settings.enabled,
      agent,
      reserveUsd: jobReserveUsd,
      totalHeadroomRequiredUsd: jobReserveUsd + GEMINI_CALL_RESERVE_USD,
      synthesisModel: settings.model,
      maxTopics: topicCap,
      signalCount: digest.signalCount,
      archiveStatus: digest.archiveStatus,
      minSignals: settings.minSignals,
      repos: digest.repos,
      recentTopics: recent,
      route: decision,
      wouldRun: Boolean((!scheduled || settings.enabled) && decision.provider === "gemini" && digest.signalCount >= settings.minSignals),
      digestPreview: digest.markdown.slice(0, 2000),
      promptChars: prompt.system.length + prompt.user.length,
    };
  }

  // Cheap zero-I/O due check BEFORE acquiring lock or collecting digest.
  if (scheduled && !force) {
    const preDue = nightResearchDue({ cfg, now, nights: readNights(nightsFile), jobs: readOnDemandJobs(jobsDir) });
    if (!preDue.due) {
      return { ok: true, did: false, date: preDue.date, status: preDue.status, why: preDue.why };
    }
  }

  const lock = acquireLock({ file: lockFile, maxAgeMs: LOCK_MAX_AGE_MS });
  if (lock.held) {
    return { ok: true, did: false, status: "locked", why: `held by pid ${lock.held.pid ?? "unknown"}` };
  }

  try {
    // Advance any active on-demand `deep-research` jobs one non-blocking tick first
    // so both scheduled polling and shared $80 ledger accounting stay serialized.
    let onDemandRes = { ok: true, did: false, jobs: [] };
    const hasActiveOnDemand = scheduled && readOnDemandJobs(jobsDir).some((j) => j && !TERMINAL_TOPIC.has(j.status));
    if (hasActiveOnDemand) {
      onDemandRes = await advanceOnDemandJobsLocked({
        cfg,
        settings,
        jobsDir,
        nowFn,
        readLedgerFn,
        readClosuresFn,
        appendLedgerFn,
        closeProviderFn,
        writeBriefFn,
        geminiFn,
        log,
      });
    }

    const nights = readNights(nightsFile);
    if (scheduled && !force) {
      const nightDue = nightResearchDue({ cfg, now, nights, jobs: [] });
      if (!nightDue.due) {
        return {
          ok: onDemandRes.ok,
          did: onDemandRes.did,
          date: dayWindow(now).date,
          status: hasActiveOnDemand ? "on-demand" : nightDue.status,
          ...(hasActiveOnDemand ? { jobs: onDemandRes.jobs } : { why: nightDue.why }),
        };
      }
    }

    // 1. Always finish an existing active night before starting a new one.
    let activeDate = date;
    if (!activeDate) {
      const pendingDates = Object.keys(nights).sort().filter((d) => !TERMINAL_NIGHT.has(nights[d]?.status));
      if (pendingDates.length) activeDate = pendingDates[0];
    }

    if (!activeDate) {
      activeDate = dayWindow(now).date;
      if (scheduled && now.getHours() < settings.hour) {
        return { ok: true, did: false, date: activeDate, status: "waiting-hour", why: `before hour ${settings.hour}` };
      }
    }

    let night = nights[activeDate];
    if (night && approve && !force && (night.topics ?? []).some((t) => t?.status === "awaiting_approval")) {
      let promoted = 0;
      for (const t of night.topics ?? []) {
        if (t?.status === "awaiting_approval") {
          t.status = "pending";
          t.approvedAt = now.toISOString();
          promoted++;
        }
      }
      if (promoted > 0) {
        night.status = "running";
        night.finishedAt = null;
        writeNights(nights, nightsFile);
      }
    }
    if (night && TERMINAL_NIGHT.has(night.status) && !force) {
      return { ok: true, did: false, date: activeDate, status: night.status, why: `night ${activeDate} already ${night.status}`, night };
    }

    // Never replace or discard active, submitting, cancelling, or unreconciled topics on --force.
    if (night && force && hasActiveOrUnreconciledTopics(night)) {
      const activeIds = night.topics
        .filter((t) => t && (["running", "cancelling", "submitting", "submission_unknown"].includes(t.status) || (!TERMINAL_TOPIC.has(t.status) && (t.interactionId || t.reservationId))))
        .map((t) => `${t.slug}:${t.interactionId ?? t.reservationId ?? "pending"}(${t.status})`);
      return {
        ok: false,
        did: false,
        date: activeDate,
        status: "active-conflict",
        why: `cannot --force while interactions or reservations remain active (${activeIds.join(", ")}); complete, cancel, or reconcile them first`,
        night,
      };
    }

    // 2. Initialize & synthesize topics if no active night exists yet.
    if (!night || (force && TERMINAL_NIGHT.has(night.status)) || night.status === "pending") {
      // Admission requires enough cap headroom for at least one full Deep Research job PLUS the shared $2 buffer.
      const decision = checkGeminiRoute(cfg, { lane: "night-research", entries: readLedgerFn(), closures: readClosuresFn(), now, extraReserveUsd: jobReserveUsd, monthlyCeilingUsd: settings.monthlyCeilingUsd });
      if (decision.provider !== "gemini") {
        const why = decision.reasons.join("; ") || "gemini unavailable";
        night = {
          date: activeDate,
          status: "skipped",
          startedAt: now.toISOString(),
          finishedAt: now.toISOString(),
          why,
          topics: [],
        };
        nights[activeDate] = night;
        writeNights(nights, nightsFile);
        return { ok: true, did: true, date: activeDate, status: "skipped", why, night };
      }

      const digest = collectFn({ now, date: date ?? null, nights, maxInputChars: settings.maxInputChars, includeArchiveConversations: includeArchiveConversations || settings.includeArchiveConversations });
      if (digest.signalCount < settings.minSignals) {
        night = {
          date: activeDate,
          status: "empty",
          startedAt: now.toISOString(),
          finishedAt: now.toISOString(),
          coveredUntil: digest.window.end,
          signalCount: digest.signalCount,
          why: `signalCount ${digest.signalCount} < minSignals ${settings.minSignals}`,
          topics: [],
        };
        nights[activeDate] = night;
        writeNights(nights, nightsFile);
        return { ok: true, did: true, date: activeDate, status: "empty", why: night.why, night };
      }

      const recent = recentTopicSlugs(nights, { dedupeDays: settings.dedupeDays, now });
      const synthReq = buildSynthesisPrompt({ digest, recentTopics: recent, maxTopics: topicCap });
      log(`night-research ${activeDate}: synthesizing from ${digest.signalCount} signal(s) across ${digest.repos.length} repo(s)`);

      let synthModel = settings.model;
      let synthPriorCost = 0;
      let synthRes;
      const runSynth = async (modelId) => {
        try {
          return await geminiFn("generate", {
            model: modelId,
            system: synthReq.system,
            user: synthReq.user,
            schema: synthReq.schema,
            maxTokens: 4096,
            ...(settings.thinkingLevel ? { thinkingLevel: settings.thinkingLevel } : {}),
          });
        } catch (e) {
          return { ok: false, status: 0, error: String(e?.message ?? e) };
        }
      };
      synthRes = await runSynth(synthModel);
      if (
        (!synthRes.ok || synthRes.jsonError || !synthRes.json) &&
        !isQuotaRefusal(synthRes.status, synthRes.error ?? "") &&
        settings.fallbackModel &&
        settings.fallbackModel !== synthModel
      ) {
        synthPriorCost = priceGemini(cfg, synthModel, synthRes.usage);
        log(`night-research ${activeDate}: ${synthModel} failed (${synthRes.jsonError ?? synthRes.error ?? synthRes.status}), falling back to ${settings.fallbackModel}`);
        synthModel = settings.fallbackModel;
        synthRes = await runSynth(synthModel);
      }

      const synthCost = synthPriorCost + priceGemini(cfg, synthModel, synthRes.usage);
      if (!synthRes.ok || synthRes.jsonError || !synthRes.json) {
        if (isQuotaRefusal(synthRes.status, synthRes.error ?? "")) {
          closeProviderFn("gemini", "quota", nextRenewal(cfg, "gemini"));
        }
        appendLedgerFn({
          id: `${activeDate.replace(/-/g, "")}-night-synth`,
          lane: "night-research",
          repo: null,
          provider: "gemini",
          model: synthModel,
          error: synthRes.status || "synthesis_error",
          usage: synthRes.usage ?? null,
          costUsd: synthCost,
        });
        night = {
          date: activeDate,
          status: "failed",
          startedAt: now.toISOString(),
          finishedAt: now.toISOString(),
          why: synthRes.jsonError ?? synthRes.error ?? `gemini HTTP ${synthRes.status}`,
          synthesisCostUsd: synthCost,
          topics: [],
        };
        nights[activeDate] = night;
        writeNights(nights, nightsFile);
        return { ok: false, did: true, date: activeDate, status: "failed", why: night.why, night };
      }

      appendLedgerFn({
        id: `${activeDate.replace(/-/g, "")}-night-synth`,
        lane: "night-research",
        repo: null,
        provider: "gemini",
        model: synthModel,
        stage: "synthesis",
        usage: synthRes.usage ?? null,
        costUsd: synthCost,
      });

      const validated = validateSynthesizedTopics(synthRes.json, {
        maxTopics: topicCap,
        recentSlugs: new Set(recent.map((r) => r.slug)),
        privateRepos: digest.repos ?? [],
        privateRepoPrefixes: cfg?.nightResearch?.privateRepoPrefixes ?? [],
      });

      if (!validated.topics.length) {
        night = {
          date: activeDate,
          status: "empty",
          startedAt: now.toISOString(),
          finishedAt: now.toISOString(),
          coveredUntil: digest.window.end,
          signalCount: digest.signalCount,
          summary: validated.summary,
          why: validated.skipReason || "no high-leverage research topics selected",
          synthesisCostUsd: synthCost,
          topics: [],
        };
        nights[activeDate] = night;
        writeNights(nights, nightsFile);
        return { ok: true, did: true, date: activeDate, status: "empty", why: night.why, night };
      }

      const executionId = randomUUID().slice(0, 8);
      const canSubmit = Boolean(approve || settings.autoSubmit);
      night = {
        date: activeDate,
        executionId,
        status: canSubmit ? "running" : "awaiting-approval",
        startedAt: now.toISOString(),
        ...(canSubmit ? {} : { finishedAt: now.toISOString() }),
        coveredUntil: digest.window.end,
        signalCount: digest.signalCount,
        summary: validated.summary,
        synthesisCostUsd: synthCost,
        agent,
        topics: validated.topics.map((t, idx) => {
          const tkt = topicTicket(activeDate, t, idx, executionId);
          return {
            ...t,
            status: canSubmit ? "pending" : "awaiting_approval",
            agent,
            reserveUsd: jobReserveUsd,
            interactionId: null,
            reservationId: reservationIdFor(tkt),
            startedAt: null,
            finishedAt: null,
            usage: { input: 0, cachedInput: 0, output: 0 },
            costUsd: 0,
            briefDir: null,
            error: null,
          };
        }),
      };
      nights[activeDate] = night;
      writeNights(nights, nightsFile);
      if (!canSubmit) {
        log(`night-research ${activeDate}: synthesized ${night.topics.length} topic(s) awaiting review (\`oracle night-research approve ${activeDate}\`)`);
        return {
          ok: true,
          did: true,
          date: activeDate,
          status: "awaiting-approval",
          why: `prompts synthesized and awaiting operator approval (\`oracle night-research approve ${activeDate}\` or --approve)`,
          night,
        };
      }
    }

    // 3. Advance topics via the shared Deep Research engine.
    const advanceOnce = async () => {
      const tickNow = nowFn();
      let didWork = false;
      for (let i = 0; i < night.topics.length; i++) {
        const topic = night.topics[i];
        if (TERMINAL_TOPIC.has(topic.status)) continue;
        const ticket = topicTicket(activeDate, topic, i, night.executionId ?? null);
        const advanced = await advanceDeepResearchItem(topic, {
          lane: "night-research",
          ticket,
          cfg,
          settings,
          tickNow,
          readLedgerFn,
          readClosuresFn,
          appendLedgerFn,
          closeProviderFn,
          writeBriefFn,
          geminiFn,
          persistFn: () => writeNights(nights, nightsFile),
          formatBriefFn: ({ item, reportText, urls, citedUrls, discoveredUrls, agent: topicAgent, interactionId }) => formatMorningAcceleratorBrief({
            date: activeDate,
            topic: item,
            reportText,
            urls,
            citedUrls,
            discoveredUrls,
            agent: topicAgent,
            interactionId,
          }),
          briefReason: "nightly daily-synthesis deep research",
          extraBriefMeta: { topicSlug: topic.slug, nightDate: activeDate },
          privateRepos: topic.repo ? [topic.repo] : [],
          label: `night-research ${activeDate}`,
          log,
          writeTerminalErrorBrief: false,
        });
        if (advanced) didWork = true;
      }

      const allDone = night.topics.every((t) => TERMINAL_TOPIC.has(t.status));
      if (allDone) {
        const hasUnreconciled = night.topics.some((t) => t.status === "submission_unknown");
        const hasAwaitingApproval = night.topics.some((t) => t.status === "awaiting_approval");
        const anyOk = night.topics.some((t) => t.status === "completed" || t.status === "incomplete");
        night.status = hasUnreconciled
          ? "needs-reconciliation"
          : (hasAwaitingApproval ? "awaiting-approval" : (anyOk ? "completed" : "failed"));
        night.finishedAt = tickNow.toISOString();
        writeNights(nights, nightsFile);
      }
      return didWork;
    };

    let did = (await advanceOnce()) || onDemandRes.did;
    if (!scheduled && !noWait) {
      let guard = 0;
      while (!TERMINAL_NIGHT.has(night.status) && guard++ < 240) {
        await sleepFn(pollIntervalMs);
        did = (await advanceOnce()) || did;
      }
    }

    return {
      ok: night.status !== "failed" && night.status !== "needs-reconciliation",
      did,
      date: activeDate,
      status: night.status,
      night,
      ...(hasActiveOnDemand ? { jobs: onDemandRes.jobs } : {}),
    };
  } finally {
    lock.release();
  }
}

export function nightResearchTick(opts = {}) {
  return runNightResearch({ scheduled: true, noWait: true, ...opts });
}
