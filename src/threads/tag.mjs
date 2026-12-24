// Completed-thread decision tagger.
// Evaluates four structured decision questions per sanitized thread:
//   - Primary: OpenAI POST /v1/decisions (gpt-6-luna) inside the isolated
//     src/worker.mjs child, burning monthly OpenAI grant credits and closing
//     OpenAI on quota refusal just like every other lane.
//   - Fallback: Hosted TypeSafe Jev POST /v1/systemone (jev-1.13.0) resolved
//     through src/keys.mjs and executed inside src/worker.mjs when OpenAI is
//     quota-closed, key-unavailable, refuses the content (422), or returns a
//     transport/provider failure (unless --strict is requested).
// A 422 content refusal that Jev does not answer is terminal for that thread
// or chunk: a durable marker in tagged.json keeps it from being re-billed.
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "../config.mjs";
import { acquireReclaimGuard } from "../locks.mjs";
import { resolveJevKey } from "../keys.mjs";
import { providerOpen } from "../router.mjs";
import { appendLedger as defaultAppendLedger, closeProvider as defaultCloseProvider, isQuotaRefusal, priceUsd, pricesFor, readClosures, readLedger } from "../ledger.mjs";
import { jevOp, nextRenewal, openaiOp } from "../run.mjs";
import { decodeJevResponse, encodeJevRequest } from "../providers/jev.mjs";
import { COLLECTED_FILE, IMPORTS_DIR, STOPS_FILE, TAGGED_FILE, collectThreads, readJsonObject, readTaggedStore, writePrivateJsonAtomic } from "./collect.mjs";
import { containsUnredactedSecret, redactThreadText } from "./redact.mjs";

export { decodeJevResponse, encodeJevRequest, resolveJevKey };

export const DEFAULT_JEV_PRICES = Object.freeze({
  "jev-1.13.0": { input: 0.042, cachedInput: 0.042, output: 0 },
  "kev-latest": { input: 0, cachedInput: 0, output: 0 },
  default: { input: 0.042, cachedInput: 0.042, output: 0 },
});

export const THREAD_QUESTIONS = Object.freeze({
  outcome: {
    type: "choice",
    instructions: "Classify the final execution outcome of this completed agent thread.",
    criteria: {
      clean_pass: "Completed cleanly on the first pass without mid-run steer corrections, stalls, or verifier failures.",
      steered_pass: "Completed after one or more user/supervisor steer corrections or course adjustments.",
      stalled: "Stalled, looped, timed out, or ended incomplete without reaching verification.",
      verifier_failed: "Failed deterministic verification, tests, lint, or contract checks.",
      blocked_gate: "Stopped cleanly at an explicit human, auth, or credential gate.",
    },
  },
  friction_kind: {
    type: "choice",
    instructions: "Identify the primary class of recurring agent friction visible in this thread.",
    criteria: {
      none: "No meaningful friction or repeatable mistake.",
      steer_correction: "Human or supervisor had to redirect approach, scope, or assumptions mid-thread.",
      missing_skill: "Agent lacked a reusable workflow, command recipe, or domain procedure that belongs in a SKILL.md.",
      contract_drift: "Repo contract, AGENTS.md, FEATURE_MAP.md, or interface documentation was stale or violated.",
      validator_gap: "A deterministic lint, test, or verify-* check could have caught the mistake automatically.",
      tool_friction: "CLI, harness, MCP, or environment friction slowed or broke execution.",
    },
  },
  remediation_layer: {
    type: "choice",
    instructions: "Pick the highest-leverage remediation layer in Poteto's correction order, or none when clean.",
    criteria: {
      none: "No remediation needed.",
      "1-architecture": "Type system, module boundary, or structural API change that makes the mistake impossible.",
      "2-ci": "Deterministic verify-* check, lint rule, or automated test in CI.",
      "3-skill": "SKILL.md or AGENTS.md contract rule with concrete command/path guidance.",
      "4-process": "Workflow or operator checklist adjustment.",
    },
  },
  worth_mining: {
    type: "boolean",
    instructions: "Should tonight's Flint lessons batch mine this thread into a concrete SKILL.md update, AGENTS.md contract update, or deterministic verify-* guard PR?",
    criteria: {
      true: "Contains a concrete, repeatable lesson, steer correction, verifier failure, or workflow gap worth encoding.",
      false: "Routine clean execution, pure human preference gate, or one-off noise with no reusable rule.",
    },
  },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function readLockSafe(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

// Async lease lock serializing `oracle threads tag` and the nightly `lessonsTick`
// prepass so concurrent callers never overwrite `tagged.json` or double-spend.
async function withTaggedStoreLock(taggedFile, fn, { staleMs = 15 * 60_000, timeoutMs = 20_000, pollMs = 20 } = {}) {
  mkdirSync(dirname(taggedFile), { recursive: true });
  const lockPath = `${taggedFile}.lock`;
  const pid = process.pid;
  const token = randomUUID();
  const isStale = (held) => !held || !pidAlive(held.pid) || !Number.isFinite(held.at) || Date.now() - held.at > staleMs;
  const owns = () => {
    const cur = readLockSafe(lockPath);
    return Boolean(cur && cur.pid === pid && cur.token === token);
  };
  const renew = () => {
    if (!owns()) return false;
    const tmp = `${lockPath}.${pid}.${token}.renew.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ pid, token, at: Date.now() }) + "\n");
      if (!owns()) { try { unlinkSync(tmp); } catch {} return false; }
      renameSync(tmp, lockPath);
      return true;
    } catch {
      try { unlinkSync(tmp); } catch {}
      return owns();
    }
  };
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (!acquired) {
    const tmp = `${lockPath}.${pid}.${token}.tmp`;
    try {
      const fd = openSync(tmp, "wx");
      writeFileSync(fd, JSON.stringify({ pid, token, at: Date.now() }) + "\n");
      closeSync(fd);
      linkSync(tmp, lockPath);
      acquired = true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    } finally {
      try { unlinkSync(tmp); } catch {}
    }
    if (acquired) break;
    const held = readLockSafe(lockPath);
    if (!held && !existsSync(lockPath)) continue;
    if (isStale(held)) {
      const guard = acquireReclaimGuard(`${lockPath}.reclaim.d`, { pid, staleMs, waitMs: 250 });
      if (guard) {
        try {
          const cur = readLockSafe(lockPath);
          if ((!cur || isStale(cur)) && guard.ownsGuard()) {
            const replaceTmp = `${lockPath}.${pid}.${token}.replace.tmp`;
            writeFileSync(replaceTmp, JSON.stringify({ pid, token, at: Date.now() }) + "\n");
            if (guard.ownsGuard()) {
              renameSync(replaceTmp, lockPath);
              acquired = true;
            } else {
              try { unlinkSync(replaceTmp); } catch {}
            }
          }
        } finally {
          guard.releaseGuard();
        }
        if (acquired) break;
      }
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for thread-tag lock ${lockPath}`);
    await sleep(pollMs);
  }
  const timer = setInterval(() => { renew(); }, 30_000);
  timer.unref?.();
  try {
    return await fn({ owns, renew });
  } finally {
    clearInterval(timer);
    try {
      if (owns()) unlinkSync(lockPath);
    } catch {}
  }
}

export async function evaluateJevFallback({
  state,
  questions = THREAD_QUESTIONS,
  model = "jev-1.13.0",
  baseUrl = "https://api.typesafe.ai",
  cfg = loadConfig(),
  resolve = undefined,
  callFn = undefined,
} = {}) {
  try {
    return await jevOp(
      "decisions",
      { model, apiBaseUrl: baseUrl, state, questions },
      { cfg, ...(resolve ? { resolve } : {}), ...(callFn ? { callFn } : {}) },
    );
  } catch (e) {
    return { ok: false, status: 0, error: String(e?.message ?? e).split("\n")[0] };
  }
}

export function summarizeTags(answers) {
  return {
    outcome: answers.outcome?.choice ?? "clean_pass",
    frictionKind: answers.friction_kind?.choice ?? "none",
    remediationLayer: answers.remediation_layer?.choice ?? "none",
    worthMining: Boolean(answers.worth_mining?.answer),
    confidences: {
      outcome: answers.outcome?.confidence ?? null,
      frictionKind: answers.friction_kind?.confidence ?? null,
      remediationLayer: answers.remediation_layer?.confidence ?? null,
      worthMiningProb: answers.worth_mining?.probabilityTrue ?? null,
    },
  };
}

export function readTaggedThreads(file = TAGGED_FILE) {
  const obj = readJsonObject(file, { threads: {} });
  return Object.values(obj.threads ?? {}).filter((t) => t && t.id);
}

export async function tagThreads({
  cfg = loadConfig(),
  limit,
  includeActive = false,
  retag = false,
  strict = false,
  dryRun = false,
  forDate = null,
  now = new Date(),
  deps = {},
} = {}) {
  const tcfg = cfg.threads ?? {};
  const maxPerPass = Number.isInteger(limit) && limit > 0
    ? limit
    : (Number.isInteger(tcfg.maxPerPass) && tcfg.maxPerPass > 0 ? tcfg.maxPerPass : 25);
  const openaiModel = tcfg.openaiModel ?? cfg.lanes?.["thread-tag"]?.openai?.model ?? "gpt-6-luna";
  const jevModel = tcfg.jevModel ?? "jev-1.13.0";
  const jevBaseUrl = tcfg.jevBaseUrl ?? "https://api.typesafe.ai";

  const taggedFile = deps.taggedFile ?? TAGGED_FILE;
  const collectedFile = deps.collectedFile ?? COLLECTED_FILE;
  const stopsFile = deps.stopsFile === undefined ? STOPS_FILE : deps.stopsFile;
  const importsDir = deps.importsDir ?? IMPORTS_DIR;

  const runCollect = () => deps.collected ?? collectThreads({
    cfg,
    now,
    includeActive,
    retag,
    save: !dryRun,
    dryRun,
    taggedFile,
    collectedFile,
    stopsFile,
    importsDir,
    ...(deps.firebedPaths ? { firebedPaths: deps.firebedPaths } : {}),
    ...(deps.runSqlite ? { runSqlite: deps.runSqlite } : {}),
    ...(deps.resolveRepo ? { resolveRepo: deps.resolveRepo } : {}),
    ...(deps.gitInfo ? { gitInfo: deps.gitInfo } : {}),
    ...(deps.antigravityDir !== undefined ? { antigravityDir: deps.antigravityDir } : {}),
    ...(deps.claudeDir !== undefined ? { claudeDir: deps.claudeDir } : {}),
    ...(deps.codexDir !== undefined ? { codexDir: deps.codexDir } : {}),
  });

  if (dryRun) {
    const collected = runCollect();
    const batch = (collected.threads ?? []).slice(0, maxPerPass);
    return {
      at: now.toISOString(),
      dryRun: true,
      candidates: batch.length,
      skippedAlreadyTagged: collected.skippedAlreadyTagged ?? 0,
      skippedRefused: collected.skippedRefused ?? 0,
      countsBySource: collected.countsBySource ?? {},
      tagged: [],
      errors: [],
      costUsd: 0,
    };
  }

  return withTaggedStoreLock(taggedFile, async ({ owns, renew }) => {
    const collected = runCollect();
    const batch = (collected.threads ?? []).slice(0, maxPerPass);

    const openaiCall = deps.openaiOp ?? ((op, payload) => openaiOp(op, payload, { cfg }));
    const jevCall = deps.jevCall ?? ((args) => evaluateJevFallback({
      ...args,
      cfg,
      model: jevModel,
      baseUrl: jevBaseUrl,
      ...(deps.resolveJevKey ? { resolve: deps.resolveJevKey } : {}),
      ...(deps.jevWorkerCall ? { callFn: deps.jevWorkerCall } : {}),
    }));
    const appendLedgerFn = deps.appendLedger ?? defaultAppendLedger;
    const closeProviderFn = deps.closeProvider ?? defaultCloseProvider;
    const readClosuresFn = deps.readClosures ?? readClosures;
    const readLedgerFn = deps.readLedger ?? readLedger;

    const store = readTaggedStore(taggedFile);
    // Per-session watermark cursors, seeded past turns a legacy one-shot record
    // already covered. --retag restarts each collected session from its chunks.
    const newWatermarks = retag ? {} : { ...collected.seededWatermarks };
    const watermarks = retag ? {} : { ...newWatermarks, ...store.watermarks };
    const newRefusals = {};
    const sessionKey = (thread) => `${thread.source}:${thread.sessionId}`;
    const advance = (thread) => {
      if (thread.chunk) watermarks[sessionKey(thread)] = newWatermarks[sessionKey(thread)] = thread.cursor;
    };
    // Terminal marker: never send this thread or chunk again, and move the
    // session watermark past it so later turns are still tagged.
    const refuse = (thread, reason, statuses = {}) => {
      newRefusals[thread.id] = {
        source: thread.source,
        sessionId: thread.sessionId ?? null,
        ...(thread.chunk ? { chunk: thread.chunk } : {}),
        at: now.toISOString(),
        reason,
        ...statuses,
      };
      advance(thread);
    };

    const newRecords = {};
    const tagged = [];
    const errors = [];
    let totalCostUsd = 0;
    let skippedAlreadyTagged = collected.skippedAlreadyTagged ?? 0;

    for (const thread of batch) {
      if (!retag && (store.threads[thread.id] || store.refusals[thread.id])) {
        skippedAlreadyTagged++;
        continue;
      }
      // Chunks advance in order: one that follows a still-pending chunk waits.
      if (thread.chunk && thread.chunk.from !== (watermarks[sessionKey(thread)]?.turns ?? 0)) continue;
      renew();
      const safeSummary = redactThreadText(thread.summaryText, { maxChars: tcfg.maxInputChars ?? 6000 });
      const safeVerifiers = (Array.isArray(thread.verifierFailures) ? thread.verifierFailures : []).map((v) => ({
        ...v,
        command: redactThreadText(v?.command ?? "", { maxChars: 160 }),
        excerpt: redactThreadText(v?.excerpt ?? "", { maxChars: 360 }),
      }));
      const safeDpoPairs = (Array.isArray(thread.dpoPairs) ? thread.dpoPairs : []).map((d) => ({
        ...d,
        steerMessage: redactThreadText(d?.steerMessage ?? "", { maxChars: 280 }),
        loserExcerpt: redactThreadText(d?.loserExcerpt ?? "", { maxChars: 280 }),
        winnerExcerpt: redactThreadText(d?.winnerExcerpt ?? "", { maxChars: 280 }),
      }));
      const hasResidualSecret =
        containsUnredactedSecret(safeSummary) ||
        safeVerifiers.some((v) => containsUnredactedSecret(v.command) || containsUnredactedSecret(v.excerpt)) ||
        safeDpoPairs.some((d) => containsUnredactedSecret(d.steerMessage) || containsUnredactedSecret(d.loserExcerpt) || containsUnredactedSecret(d.winnerExcerpt));
      if (hasResidualSecret) {
        errors.push({ id: thread.id, error: "refused: unredacted secret pattern remained after scrubbing" });
        // Never sent, so nothing is billed; a chunk must still not block its session.
        if (thread.chunk) refuse(thread, "unredacted_secret");
        continue;
      }

      let chosen = null;
      let fallbackReason = null;
      let openaiRefusal = null;
      const closures = readClosuresFn();
      const entries = readLedgerFn();
      const openState = providerOpen("openai", { closures, entries, providers: cfg.providers, now });

      if (openState.open) {
        try {
          const res = await openaiCall("decisions", {
            model: openaiModel,
            state: safeSummary,
            questions: THREAD_QUESTIONS,
          });
          if (res?.ok) {
            const resolvedOpenaiModel = res.model ?? openaiModel;
            const costUsd = +priceUsd(pricesFor(cfg.providers.openai, resolvedOpenaiModel), res.usage ?? {}).toFixed(9);
            totalCostUsd = +(totalCostUsd + costUsd).toFixed(9);
            appendLedgerFn({
              id: `thread-tag-${thread.id.slice(-12)}`,
              lane: "thread-tag",
              repo: thread.repo ?? null,
              ghRepo: thread.ghRepo ?? null,
              provider: "openai",
              model: resolvedOpenaiModel,
              usage: res.usage ?? null,
              costUsd,
            });
            chosen = {
              provider: "openai",
              model: resolvedOpenaiModel,
              answers: res.answers,
              costUsd,
              fallbackReason: null,
            };
          } else {
            const status = res?.status ?? 502;
            const errText = String(res?.error ?? "OpenAI decisions failed");
            const resolvedOpenaiModel = res?.model ?? openaiModel;
            // worker_error / provider_closed / admission_unreadable from
            // openaiOp preserve primary spend in res.usage / priorUsage and
            // must never close.
            if (res.status === "worker_error" || res.status === "provider_closed" || res.status === "admission_unreadable" || res.admissionRefused) {
              const preserved = res.usage ?? res.priorUsage ?? null;
              const spent = preserved ? +priceUsd(pricesFor(cfg.providers.openai, resolvedOpenaiModel), preserved).toFixed(9) : 0;
              totalCostUsd = +(totalCostUsd + spent).toFixed(9);
              appendLedgerFn({
                id: `thread-tag-${thread.id.slice(-12)}`,
                lane: "thread-tag",
                repo: thread.repo ?? null,
                ghRepo: thread.ghRepo ?? null,
                provider: "openai",
                model: resolvedOpenaiModel,
                error: status,
                usage: preserved,
                costUsd: spent,
                ...(res.priorUsage ? { priorUsage: res.priorUsage } : {}),
              });
              fallbackReason = `openai ${res.status}: ${errText.slice(0, 120)}`;
            } else {
            const spent = res?.usage ? +priceUsd(pricesFor(cfg.providers.openai, resolvedOpenaiModel), res.usage).toFixed(9) : 0;
            totalCostUsd = +(totalCostUsd + spent).toFixed(9);
            if (isQuotaRefusal(status, errText)) {
              const until = nextRenewal(cfg, "openai");
              closeProviderFn("openai", `quota refusal (${status})`, until);
              appendLedgerFn({
                id: `thread-tag-${thread.id.slice(-12)}`,
                lane: "thread-tag",
                repo: thread.repo ?? null,
                ghRepo: thread.ghRepo ?? null,
                provider: "openai",
                model: resolvedOpenaiModel,
                refusal: true,
                status,
                ...(strict ? { error: status, terminal: true } : {}),
                usage: res?.usage ?? null,
                costUsd: spent,
              });
              fallbackReason = `openai quota refusal (${status})`;
            } else {
              appendLedgerFn({
                id: `thread-tag-${thread.id.slice(-12)}`,
                lane: "thread-tag",
                repo: thread.repo ?? null,
                ghRepo: thread.ghRepo ?? null,
                provider: "openai",
                model: resolvedOpenaiModel,
                error: status,
                usage: res?.usage ?? null,
                costUsd: spent,
              });
              if (res?.refusal === true || status === 422) openaiRefusal = status;
              fallbackReason = openaiRefusal
                ? `openai content refusal (${status})`
                : `openai decisions failed (${status}): ${errText.slice(0, 120)}`;
            }
            }
          }
        } catch (e) {
          if (e?.priorUsage) {
            const preserved = e.priorUsage;
            const spent = +priceUsd(pricesFor(cfg.providers.openai, openaiModel), preserved).toFixed(9);
            totalCostUsd = +(totalCostUsd + spent).toFixed(9);
            appendLedgerFn({
              id: `thread-tag-${thread.id.slice(-12)}`,
              lane: "thread-tag",
              repo: thread.repo ?? null,
              ghRepo: thread.ghRepo ?? null,
              provider: "openai",
              model: openaiModel,
              error: "worker_error",
              usage: preserved,
              costUsd: spent,
              priorUsage: preserved,
            });
          }
          fallbackReason = `openai unavailable (${String(e?.message ?? e).split("\n")[0].slice(0, 120)})`;
        }
      } else {
        fallbackReason = `openai ${openState.reason}`;
      }

      if (!chosen) {
        if (strict) {
          errors.push({ id: thread.id, error: fallbackReason ?? "strict OpenAI decisions failed" });
          if (openaiRefusal) refuse(thread, "openai_refusal_strict", { openaiStatus: openaiRefusal });
          continue;
        }
        const jevRes = await jevCall({ state: safeSummary, questions: THREAD_QUESTIONS });
        const resolvedJevModel = jevRes?.model ?? jevModel;
        const jevPriceTable = pricesFor(
          { prices: tcfg.jevPrices ?? cfg.providers?.jev?.prices ?? DEFAULT_JEV_PRICES },
          resolvedJevModel,
        );
        if (!jevRes?.ok) {
          if (jevRes?.usage) {
            const jevSpent = +priceUsd(jevPriceTable, jevRes.usage).toFixed(9);
            totalCostUsd = +(totalCostUsd + jevSpent).toFixed(9);
            appendLedgerFn({
              id: `thread-tag-${thread.id.slice(-12)}`,
              lane: "thread-tag",
              repo: thread.repo ?? null,
              ghRepo: thread.ghRepo ?? null,
              provider: "jev",
              model: resolvedJevModel,
              error: jevRes?.status ?? 502,
              usage: jevRes.usage,
              costUsd: jevSpent,
              fallbackFrom: "openai",
              why: fallbackReason,
            });
          }
          errors.push({ id: thread.id, error: `${fallbackReason ?? "openai skipped"}; jev fallback failed: ${jevRes?.error ?? "unknown"}` });
          if (openaiRefusal) refuse(thread, "openai_refusal_jev_failed", { openaiStatus: openaiRefusal, jevStatus: jevRes?.status ?? null });
          continue;
        }
        const jevCostUsd = +priceUsd(jevPriceTable, jevRes.usage ?? {}).toFixed(9);
        totalCostUsd = +(totalCostUsd + jevCostUsd).toFixed(9);
        appendLedgerFn({
          id: `thread-tag-${thread.id.slice(-12)}`,
          lane: "thread-tag",
          repo: thread.repo ?? null,
          ghRepo: thread.ghRepo ?? null,
          provider: "jev",
          model: resolvedJevModel,
          usage: jevRes.usage ?? null,
          costUsd: jevCostUsd,
          fallbackFrom: "openai",
          why: fallbackReason,
        });
        chosen = {
          provider: "jev",
          model: resolvedJevModel,
          answers: jevRes.answers,
          usage: jevRes.usage ?? null,
          costUsd: jevCostUsd,
          fallbackReason,
        };
      }

      const record = {
        id: thread.id,
        source: thread.source,
        sessionId: thread.sessionId ?? null,
        repo: thread.repo ?? null,
        ghRepo: thread.ghRepo ?? null,
        branch: thread.branch ?? null,
        completedAt: thread.completedAt,
        // Keep the declared source receipt locally through tagging; never add
        // host/checkpoint metadata to the model's summary-only input.
        ...(thread.provenance ? { provenance: thread.provenance, eligibility: thread.eligibility } : {}),
        taggedAt: now.toISOString(),
        ...(forDate ? { forDate } : {}),
        turnCount: thread.turnCount ?? 1,
        ...(thread.chunk ? { chunk: thread.chunk } : {}),
        steerCount: thread.steerCount ?? 0,
        decisionProvider: chosen.provider,
        decisionModel: chosen.model,
        fallbackReason: chosen.fallbackReason,
        costUsd: chosen.costUsd,
        tags: summarizeTags(chosen.answers),
        verifierFailures: safeVerifiers,
        dpoPairs: safeDpoPairs,
        summaryText: safeSummary,
      };
      store.threads[thread.id] = record;
      newRecords[thread.id] = record;
      tagged.push(record);
      advance(thread);
    }

    if (!owns()) throw new Error(`lost thread-tag lock at ${taggedFile}.lock`);
    // Records, refusal markers and watermarks land in one atomic rename. A
    // stored watermark never moves back: a stale seed or a partial --retag
    // would otherwise park the session behind chunk IDs that already exist.
    const freshStore = readTaggedStore(taggedFile);
    const mergedWatermarks = { ...freshStore.watermarks };
    for (const [key, cursor] of Object.entries(newWatermarks)) {
      if (!(mergedWatermarks[key]?.turns >= cursor.turns)) mergedWatermarks[key] = cursor;
    }
    writePrivateJsonAtomic(taggedFile, {
      ...freshStore,
      threads: { ...freshStore.threads, ...newRecords },
      watermarks: mergedWatermarks,
      refusals: { ...freshStore.refusals, ...newRefusals },
      updatedAt: now.toISOString(),
    });

    return {
      at: now.toISOString(),
      dryRun: false,
      candidates: batch.length,
      skippedAlreadyTagged,
      skippedRefused: collected.skippedRefused ?? 0,
      countsBySource: collected.countsBySource ?? {},
      tagged,
      errors,
      costUsd: totalCostUsd,
    };
  });
}
