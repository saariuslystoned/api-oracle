// On-demand `deep-research` jobs backed by the shared Gemini Interactions engine,
// ledger reservations, public-safe prompt validation, non-blocking lock/poll waits,
// and operator reconciliation.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../config.mjs";
import { acquireLock } from "../locks.mjs";
import { appendLedger, closeProvider, readClosures, readLedger } from "../ledger.mjs";
import { GEMINI_CALL_RESERVE_USD } from "../router.mjs";
import { geminiOp } from "../run.mjs";
import { canonicalGhRepo, normalizeGhRepo, writeBrief } from "../brief.mjs";
import { newId } from "../queue.mjs";
import { NIGHT_RESEARCH_DIR } from "./collect.mjs";
import { formatDeepResearchBrief, sanitizePublicResearchPrompt } from "./synthesize.mjs";
import {
  LOCK_FILE,
  LOCK_MAX_AGE_MS,
  TERMINAL_TOPIC,
  advanceDeepResearchItem,
  checkGeminiRoute,
  nightResearchSettings,
  reconcileDeepResearchItem,
  reserveUsdForAgent,
} from "./engine.mjs";

export const JOBS_DIR = join(NIGHT_RESEARCH_DIR, "jobs");
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TERMINAL_SUCCESS_STATES = new Set(["completed", "incomplete", "budget_exceeded"]);

function readJobFile(full, { ignoreMissing = false } = {}) {
  let raw;
  try {
    raw = readFileSync(full, "utf8");
  } catch (err) {
    if (ignoreMissing && err?.code === "ENOENT") return null;
    throw new Error(`failed to read deep-research job (${full}): ${err?.message ?? err}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`corrupt deep-research job (${full}): ${err?.message ?? err}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`invalid deep-research job (${full}): expected JSON object`);
  }
  return parsed;
}

export function readOnDemandJobs(jobsDir = JOBS_DIR) {
  if (!existsSync(jobsDir)) return [];
  const entries = readdirSync(jobsDir)
    .filter((name) => name.endsWith(".json") && !name.includes(".tmp"))
    .sort();
  const jobs = [];
  for (const name of entries) {
    const parsed = readJobFile(join(jobsDir, name), { ignoreMissing: true });
    if (parsed) jobs.push(parsed);
  }
  return jobs.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")) || String(b.id ?? "").localeCompare(String(a.id ?? "")));
}

export function readOnDemandJob(id, jobsDir = JOBS_DIR) {
  if (typeof id !== "string" || !SAFE_JOB_ID.test(id)) return null;
  const full = join(jobsDir, `${id}.json`);
  if (!existsSync(full)) return null;
  return readJobFile(full, { ignoreMissing: true });
}

export function writeOnDemandJob(job, jobsDir = JOBS_DIR) {
  if (!job?.id || !SAFE_JOB_ID.test(String(job.id))) {
    throw new Error(`invalid deep-research job id: ${job?.id}`);
  }
  mkdirSync(jobsDir, { recursive: true });
  const target = join(jobsDir, `${job.id}.json`);
  const tmp = join(jobsDir, `${job.id}.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(tmp, JSON.stringify(job, null, 2) + "\n");
  renameSync(tmp, target);
  return job;
}

export function privateReposForTicket(ticket, cfg = loadConfig()) {
  const fromRepo = ticket?.repo ? canonicalGhRepo(ticket.repo) : null;
  const fromGh = ticket?.ghRepo ? normalizeGhRepo(ticket.ghRepo) : null;
  const watched = Array.isArray(cfg?.watch?.prRepos) ? cfg.watch.prRepos : [];
  return [...new Set([fromGh, fromRepo, ...watched].filter(Boolean))];
}

export function validateDeepResearchTicket(ticket, cfg = loadConfig()) {
  const settings = nightResearchSettings(cfg);
  const question = String(ticket?.question ?? "").trim();
  if (!question) throw new Error("--q required");
  if (Array.isArray(ticket?.files) && ticket.files.length > 0) {
    throw new Error("deep-research refuses --file (only public-safe --q text may be sent to Gemini Deep Research)");
  }
  if (ticket?.provider && ticket.provider !== "gemini") {
    throw new Error(`lane deep-research does not list provider ${ticket.provider}`);
  }
  if (ticket?.max && ticket?.model && ticket.model !== settings.maxAgent) {
    throw new Error(`cannot combine --max with --model ${ticket.model}`);
  }
  const requestedAgent = ticket?.max
    ? settings.maxAgent
    : (ticket?.model ?? settings.deepResearchAgent);
  const allowedAgents = [settings.deepResearchAgent, settings.maxAgent];
  if (!allowedAgents.includes(requestedAgent)) {
    throw new Error(`deep-research model must be ${allowedAgents.join(" or ")} (got ${requestedAgent})`);
  }
  const privateRepos = privateReposForTicket(ticket, cfg);
  const safePrompt = sanitizePublicResearchPrompt(question, {
    privateRepos,
    privateRepoPrefixes: cfg?.nightResearch?.privateRepoPrefixes ?? [],
  });
  if (!safePrompt) {
    throw new Error("deep-research --q failed public-safe gate (remove URLs, paths, emails, secrets, code fences, private repo slugs, or write >= 30 chars)");
  }
  return {
    agent: requestedAgent,
    reserveUsd: reserveUsdForAgent(requestedAgent, settings),
    safePrompt,
    privateRepos,
  };
}

export function jobTicket(job) {
  return {
    id: job.id,
    lane: "deep-research",
    repo: job.repo ?? null,
    ghRepo: job.ghRepo ?? null,
    question: job.researchPrompt ?? job.question ?? "",
  };
}

export function dryRunDeepResearchJob(ticket, { cfg = loadConfig(), deps = {} } = {}) {
  const settings = nightResearchSettings(cfg);
  const now = deps.now ? (typeof deps.now === "function" ? deps.now() : deps.now) : new Date();
  const readLedgerFn = deps.readLedger ?? readLedger;
  const readClosuresFn = deps.readClosures ?? readClosures;
  const validated = validateDeepResearchTicket(ticket, cfg);
  const routeDecision = checkGeminiRoute(cfg, {
    lane: "deep-research",
    entries: readLedgerFn(),
    closures: readClosuresFn(),
    now,
    extraReserveUsd: validated.reserveUsd,
    monthlyCeilingUsd: settings.monthlyCeilingUsd,
    forceProvider: ticket?.provider,
  });
  return {
    ok: true,
    dryRun: true,
    lane: "deep-research",
    repo: ticket?.repo ?? null,
    ghRepo: ticket?.ghRepo ?? null,
    agent: validated.agent,
    reserveUsd: validated.reserveUsd,
    totalHeadroomRequiredUsd: validated.reserveUsd + GEMINI_CALL_RESERVE_USD,
    researchPrompt: validated.safePrompt,
    route: routeDecision,
    wouldRun: routeDecision.provider === "gemini",
  };
}

export function enqueueDeepResearchJob(ticket, { cfg = loadConfig(), jobsDir = JOBS_DIR, now = new Date() } = {}) {
  const validated = validateDeepResearchTicket(ticket, cfg);
  let id = ticket?.id ? String(ticket.id) : null;
  if (id) {
    if (!SAFE_JOB_ID.test(id)) throw new Error(`invalid deep-research job id: ${id}`);
    const existing = readOnDemandJob(id, jobsDir);
    if (existing) return existing;
  } else {
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = newId();
      if (!existsSync(join(jobsDir, `${candidate}.json`))) {
        id = candidate;
        break;
      }
    }
    if (!id) id = `${newId()}-${randomUUID().slice(0, 4)}`;
  }

  const normalizedGh = ticket?.ghRepo ? normalizeGhRepo(ticket.ghRepo) : null;
  const job = {
    id,
    lane: "deep-research",
    createdAt: now.toISOString(),
    repo: ticket?.repo ?? null,
    ghRepo: normalizedGh,
    title: validated.safePrompt.slice(0, 120),
    question: validated.safePrompt,
    researchPrompt: validated.safePrompt,
    status: "pending",
    agent: validated.agent,
    reserveUsd: validated.reserveUsd,
    interactionId: null,
    reservationId: `dr-res-${id}`,
    startedAt: null,
    finishedAt: null,
    usage: { input: 0, cachedInput: 0, output: 0 },
    costUsd: 0,
    briefDir: null,
    error: null,
    remoteStatus: null,
    ...(ticket?.provider ? { forceProvider: ticket.provider } : {}),
  };
  return writeOnDemandJob(job, jobsDir);
}

export async function advanceOnDemandJobsLocked({
  onlyId = null,
  cfg = loadConfig(),
  settings = nightResearchSettings(cfg),
  jobsDir = JOBS_DIR,
  nowFn = () => new Date(),
  readLedgerFn = readLedger,
  readClosuresFn = readClosures,
  appendLedgerFn = appendLedger,
  closeProviderFn = closeProvider,
  writeBriefFn = writeBrief,
  geminiFn,
  log = () => {},
} = {}) {
  const geminiCall = geminiFn ?? ((op, payload) => geminiOp(op, { timeoutMs: settings.requestTimeoutMs, ...payload }, { cfg, timeoutMs: settings.requestTimeoutMs + 15_000 }));
  const allJobs = readOnDemandJobs(jobsDir).reverse(); // oldest-first FIFO
  const matching = allJobs.filter((j) => !onlyId || j.id === onlyId);
  let did = false;
  for (const job of matching) {
    if (TERMINAL_TOPIC.has(job.status)) continue;
    const tickNow = nowFn();
    const advanced = await advanceDeepResearchItem(job, {
      lane: "deep-research",
      ticket: jobTicket(job),
      cfg,
      settings,
      tickNow,
      readLedgerFn,
      readClosuresFn,
      appendLedgerFn,
      closeProviderFn,
      writeBriefFn,
      geminiFn: geminiCall,
      persistFn: () => writeOnDemandJob(job, jobsDir),
      formatBriefFn: ({ item, reportText, urls, citedUrls, discoveredUrls, agent, interactionId }) => formatDeepResearchBrief({
        job: item,
        reportText,
        urls,
        citedUrls,
        discoveredUrls,
        agent,
        interactionId,
      }),
      briefReason: "on-demand deep research",
      extraBriefMeta: { jobId: job.id },
      privateRepos: privateReposForTicket(job, cfg),
      forceProvider: job.forceProvider,
      label: `deep-research ${job.id}`,
      log,
      writeTerminalErrorBrief: true,
    });
    if (advanced) did = true;
  }
  const hasHardFailure = matching.some((j) => j.status === "failed" || j.status === "submission_unknown");
  return { ok: !hasHardFailure, did, jobs: matching };
}

async function acquireLockWithRetry({ lockFile, maxAgeMs, retries = 20, retryMs = 250 }) {
  for (let i = 0; i <= retries; i++) {
    const lock = acquireLock({ file: lockFile, maxAgeMs });
    if (!lock.held) return lock;
    if (i < retries && retryMs > 0) {
      await new Promise((r) => setTimeout(r, retryMs));
    } else if (i === retries) {
      return lock;
    }
  }
  return acquireLock({ file: lockFile, maxAgeMs });
}

export async function advanceOnDemandJobs({
  onlyId = null,
  wait = false,
  log = () => {},
  deps = {},
} = {}) {
  const cfg = deps.cfg ?? loadConfig();
  const settings = nightResearchSettings(cfg);
  const nowFn = deps.now ?? (() => new Date());
  const jobsDir = deps.jobsDir ?? JOBS_DIR;
  const lockFile = deps.lockFile ?? (deps.jobsDir ? join(dirname(deps.jobsDir), "lock") : LOCK_FILE);
  const readLedgerFn = deps.readLedger ?? readLedger;
  const readClosuresFn = deps.readClosures ?? readClosures;
  const appendLedgerFn = deps.appendLedger ?? appendLedger;
  const closeProviderFn = deps.closeProvider ?? closeProvider;
  const writeBriefFn = deps.writeBrief ?? writeBrief;
  const geminiFn = deps.geminiOp ?? ((op, payload) => geminiOp(op, { timeoutMs: settings.requestTimeoutMs, ...payload }, { cfg, timeoutMs: settings.requestTimeoutMs + 15_000 }));
  const sleepFn = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const pollIntervalMs = deps.pollIntervalMs ?? 15_000;
  const maxPollIterations = deps.maxPollIterations ?? 240;

  let didAny = false;
  let lastRes = { ok: true, did: false, jobs: [] };

  for (let guard = 0; guard <= maxPollIterations; guard++) {
    const lock = await acquireLockWithRetry({
      lockFile,
      maxAgeMs: LOCK_MAX_AGE_MS,
      retries: deps.lockRetries ?? 20,
      retryMs: deps.lockRetryMs ?? 250,
    });
    if (lock.held) {
      const current = readOnDemandJobs(jobsDir).filter((j) => !onlyId || j.id === onlyId);
      return {
        ok: false,
        did: didAny,
        status: "locked",
        why: `night-research lock held by pid ${lock.held.pid ?? "unknown"}`,
        jobs: current,
      };
    }

    try {
      lastRes = await advanceOnDemandJobsLocked({
        onlyId,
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
      if (lastRes.did) didAny = true;
    } finally {
      // Release lock before sleeping so concurrent daemon/manual callers are never blocked between polls.
      lock.release();
    }

    const targets = onlyId
      ? lastRes.jobs.filter((j) => j.id === onlyId)
      : lastRes.jobs;
    const allTerminal = targets.length === 0 || targets.every((j) => TERMINAL_TOPIC.has(j.status));
    if (allTerminal || !wait || guard >= maxPollIterations) break;
    await sleepFn(pollIntervalMs);
  }

  return { ...lastRes, did: didAny };
}

export async function runDeepResearchJob(id, { wait = true, log = () => {}, deps = {} } = {}) {
  const jobsDir = deps.jobsDir ?? JOBS_DIR;
  const initial = readOnDemandJob(id, jobsDir);
  if (!initial) {
    return { ok: false, did: false, status: "missing", error: `unknown deep-research job ${id}`, job: null };
  }
  const adv = await advanceOnDemandJobs({ onlyId: id, wait, log, deps });
  const job = readOnDemandJob(id, jobsDir) ?? adv.jobs.find((j) => j.id === id) ?? initial;
  const ok = wait
    ? TERMINAL_SUCCESS_STATES.has(job.status)
    : (adv.ok && job.status !== "failed" && job.status !== "submission_unknown");
  return {
    ok,
    did: adv.did,
    status: adv.status === "locked" ? "locked" : job.status,
    ...(adv.why ? { why: adv.why } : {}),
    job,
  };
}

export function reconcileOnDemandJob({
  id,
  outcome = null,
  costUsd = 0,
  cfg = loadConfig(),
  jobsDir = JOBS_DIR,
  lockFile = LOCK_FILE,
  appendLedgerFn = appendLedger,
  readLedgerFn = readLedger,
  writeBriefFn = writeBrief,
  runsDir,
  now = new Date(),
} = {}) {
  const resolvedLockFile = lockFile === LOCK_FILE && jobsDir !== JOBS_DIR
    ? join(dirname(jobsDir), "lock")
    : lockFile;
  const lock = acquireLock({ file: resolvedLockFile, maxAgeMs: LOCK_MAX_AGE_MS });
  if (lock.held) throw new Error(`night-research lock held by pid ${lock.held.pid ?? "?"}`);
  try {
    const job = readOnDemandJob(id, jobsDir);
    if (!job) throw new Error(`no deep-research job ${id}`);
    const settings = nightResearchSettings(cfg);
    reconcileDeepResearchItem(job, {
      lane: "deep-research",
      ticket: jobTicket(job),
      defaultAgent: job.agent ?? settings.deepResearchAgent,
      outcome,
      costUsd,
      appendLedgerFn,
      readLedgerFn,
      writeBriefFn,
      runsDir,
      extraBriefMeta: { jobId: job.id },
      writeTerminalErrorBrief: true,
      now,
    });
    writeOnDemandJob(job, jobsDir);
    return { ok: true, id: job.id, status: job.status, costUsd: job.costUsd, briefDir: job.briefDir ?? null };
  } finally {
    lock.release();
  }
}
