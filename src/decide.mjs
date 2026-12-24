// Fast structured decision broker (`oracle decide`).
// Routes structured `{state, questions}` queries through the existing isolated
// `src/worker.mjs` decisions op (OpenAI `gpt-6-luna` primary -> hosted TypeSafe
// Jev `jev-1.13.0` fallback when `provider="auto"`), respecting quota closures,
// recording spend/usage in `state/ledger.jsonl`, and NEVER leaking provider
// keys into caller shells, stdout, or error strings.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { performance } from "node:perf_hooks";
import { loadConfig } from "./config.mjs";
import { keyStatus } from "./keys.mjs";
import {
  appendLedger as defaultAppendLedger,
  closeProvider as defaultCloseProvider,
  isQuotaRefusal,
  priceUsd,
  pricesFor,
  readClosures as defaultReadClosures,
  readLedger as defaultReadLedger,
} from "./ledger.mjs";
import { providerOpen } from "./router.mjs";
import { createPersistentWorker, jevOp, keySlotsForProvider, nextRenewal, openaiOp, tryReadAdmission } from "./run.mjs";
import { encodeDecisionsRequest } from "./providers/openai.mjs";
import { DEFAULT_JEV_PRICES } from "./threads/tag.mjs";
import { redactThreadText } from "./threads/redact.mjs";

const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const VALID_DECIDE_PROVIDERS = Object.freeze(["auto", "openai", "jev"]);
const MAX_CALLER_LEN = 64;
const MAX_ERROR_LEN = 240;

export function sanitizeDecideError(err) {
  const raw = typeof err === "string" ? err : String(err?.message ?? err ?? "unknown error");
  const firstLine = raw.split(/\r?\n/)[0] ?? "";
  const redacted = redactThreadText(firstLine, { maxChars: MAX_ERROR_LEN })
    .replace(/op:\/\/\S+/g, "<selector>")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer <redacted>")
    .replace(/\b(?:sk|ts|op)_[A-Za-z0-9_-]{8,}\b/g, "<redacted>")
    .trim();
  return redacted.slice(0, MAX_ERROR_LEN) || "unknown error";
}

export function decideRefusal(ticket) {
  if (ticket?.lane === "decide") {
    return "decide runs only via `oracle decide` (never from `oracle ask` or the generic ticket queue)";
  }
  return null;
}

export function defaultDecideModels(cfg = loadConfig()) {
  const tcfg = cfg.threads ?? {};
  return {
    openai: cfg.lanes?.decide?.openai?.model ?? tcfg.openaiModel ?? cfg.lanes?.["thread-tag"]?.openai?.model ?? "gpt-6-luna",
    jev: tcfg.jevModel ?? "jev-1.13.0",
    jevBaseUrl: tcfg.jevBaseUrl ?? "https://api.typesafe.ai",
  };
}

function unavailableSet(env = process.env) {
  return new Set(
    String(env.ORACLE_UNAVAILABLE_PROVIDERS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

// Non-secret readiness check. Uses `keyStatus(cfg, { probeOp: false })` so no
// key value is ever read, printed, or prompted from desktop 1Password.
export function decideStatus({
  cfg = loadConfig(),
  env = process.env,
  home,
  uid,
  readCache,
  readClosures = defaultReadClosures,
  readLedger = defaultReadLedger,
  now = new Date(),
  keyStatusFn = keyStatus,
} = {}) {
  const models = defaultDecideModels(cfg);
  const ks = keyStatusFn(cfg, {
    probeOp: false,
    env,
    ...(home !== undefined ? { home } : {}),
    ...(uid !== undefined ? { uid } : {}),
    ...(readCache !== undefined ? { readCache } : {}),
  });
  const unavail = unavailableSet(env);
  const closures = readClosures();
  const entries = readLedger();
  const openaiOpen = providerOpen("openai", { closures, entries, providers: cfg.providers, now });

  const keyReadyFor = (name, row) => {
    if (!row) return { ready: false, source: "missing" };
    if (unavail.has("*") || unavail.has(name) || (name === "jev" && env.JEV_DISABLED === "1")) {
      return { ready: false, source: "unavailable" };
    }
    if (row.serviceAccount === "ok") return { ready: true, source: "op-service-account" };
    if (row.serviceAccount && row.serviceAccount !== "none") return { ready: false, source: `service-account-${row.serviceAccount}` };
    if (env.ORACLE_KEYS_FROM_ENV === "1" && row.envPresent) return { ready: true, source: "env" };
    if (row.cached) return { ready: true, source: row.backend };
    return { ready: false, source: "missing" };
  };

  const openaiKey = keyReadyFor("openai", ks.openai);
  const jevKey = keyReadyFor("jev", ks.jev);
  const openaiReady = openaiKey.ready && openaiOpen.open;
  const jevReady = jevKey.ready;

  return {
    ok: true,
    openai_ready: openaiReady,
    jev_ready: jevReady,
    default_model: models.openai,
    fallback_model: models.jev,
    providers: {
      openai: {
        ready: openaiReady,
        open: openaiOpen.open,
        reason: openaiOpen.open ? (openaiKey.ready ? "ready" : `key ${openaiKey.source}`) : openaiOpen.reason,
        key_source: openaiKey.source,
        model: models.openai,
      },
      jev: {
        ready: jevReady,
        reason: jevKey.ready ? "ready" : `key ${jevKey.source}`,
        key_source: jevKey.source,
        model: models.jev,
      },
    },
  };
}

export function validateDecideRequest(raw, { defaultProvider = "auto", defaultModel = null } = {}) {
  if (!isRecord(raw)) {
    throw new Error("decide request must be a JSON object");
  }
  if (raw.state === undefined || raw.state === null) {
    throw new Error("decide request requires a non-null 'state' field");
  }
  if (typeof raw.state === "string" && !raw.state.trim()) {
    throw new Error("decide request 'state' string must not be empty");
  }
  if (!isRecord(raw.questions) || !Object.keys(raw.questions).length) {
    throw new Error("decide request requires a non-empty 'questions' object");
  }

  // Validate exact question wire schema upfront so dry-run & live share one validator.
  encodeDecisionsRequest({ model: "gpt-6-luna", state: raw.state, questions: raw.questions });

  const chosenProvider = String(
    defaultProvider && defaultProvider !== "auto"
      ? defaultProvider
      : (raw.provider ?? defaultProvider ?? "auto"),
  ).trim().toLowerCase();
  if (!VALID_DECIDE_PROVIDERS.includes(chosenProvider)) {
    throw new Error(`invalid provider ${JSON.stringify(chosenProvider)} (expected auto|openai|jev)`);
  }

  const rawModel = defaultModel ?? raw.model ?? null;
  if (rawModel !== null && rawModel !== undefined && (typeof rawModel !== "string" || !rawModel.trim())) {
    throw new Error("model must be a non-empty string or null");
  }
  const model = typeof rawModel === "string" ? rawModel.trim() : null;

  const rawCaller = raw.caller === undefined || raw.caller === null ? "cli" : String(raw.caller).trim();
  const caller = (rawCaller.replace(/[^A-Za-z0-9._:@/-]/g, "_") || "cli").slice(0, MAX_CALLER_LEN);

  const id = raw.id !== undefined ? raw.id : undefined;

  return {
    ...(id !== undefined ? { id } : {}),
    state: raw.state,
    questions: raw.questions,
    provider: chosenProvider,
    model,
    caller,
  };
}

function buildDecideId(caller) {
  const safe = String(caller || "cli").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16) || "cli";
  return `decide-${safe}-${randomUUID().slice(0, 8)}`;
}

export async function runDecide(rawRequest, {
  cfg = loadConfig(),
  provider: cliProvider = undefined,
  model: cliModel = undefined,
  dryRun = false,
  now = new Date(),
  deps = {},
} = {}) {
  const started = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - started));

  let req;
  try {
    req = validateDecideRequest(rawRequest, {
      defaultProvider: cliProvider ?? "auto",
      defaultModel: cliModel ?? null,
    });
  } catch (e) {
    return {
      ok: false,
      ...(isRecord(rawRequest) && rawRequest.id !== undefined ? { id: rawRequest.id } : {}),
      provider: null,
      model: null,
      elapsed_ms: elapsed(),
      error: sanitizeDecideError(e),
      input_error: true,
    };
  }

  const models = defaultDecideModels(cfg);
  const idPrefix = req.id !== undefined ? { id: req.id } : {};

  if (dryRun) {
    const st = decideStatus({
      cfg,
      now,
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.home !== undefined ? { home: deps.home } : {}),
      ...(deps.uid !== undefined ? { uid: deps.uid } : {}),
      ...(deps.readCache ? { readCache: deps.readCache } : {}),
      ...(deps.readClosures ? { readClosures: deps.readClosures } : {}),
      ...(deps.readLedger ? { readLedger: deps.readLedger } : {}),
      ...(deps.keyStatus ? { keyStatusFn: deps.keyStatus } : {}),
    });
    let plannedProvider = req.provider;
    if (plannedProvider === "auto") {
      plannedProvider = st.openai_ready ? "openai" : (st.jev_ready ? "jev" : "openai");
    }
    const plannedModel = plannedProvider === "jev"
      ? ((req.provider === "jev" ? req.model : null) ?? models.jev)
      : (req.model ?? models.openai);
    const ready = plannedProvider === "openai" ? st.openai_ready : st.jev_ready;
    return {
      ...idPrefix,
      ok: true,
      dry_run: true,
      provider: plannedProvider,
      model: plannedModel,
      caller: req.caller,
      question_count: Object.keys(req.questions).length,
      ready,
      openai_ready: st.openai_ready,
      jev_ready: st.jev_ready,
      elapsed_ms: elapsed(),
    };
  }

  const appendLedgerFn = deps.appendLedger ?? defaultAppendLedger;
  const closeProviderFn = deps.closeProvider ?? defaultCloseProvider;
  const readClosuresFn = deps.readClosures ?? defaultReadClosures;
  const readLedgerFn = deps.readLedger ?? defaultReadLedger;
  // Default openaiCall is slot-scoped: each rotation step tries exactly one
  // configured key slot via openaiOp's `keyField` selector, so decide (like
  // runTicket) only observes -- and only closes on -- a quota refusal after
  // every resolvable slot is exhausted.
  const openaiCall = deps.openaiOp ?? ((op, payload, keyField) => openaiOp(op, payload, { cfg, ...(keyField ? { keyField } : {}) }));
  const jevCall = deps.jevOp ?? ((op, payload) => jevOp(op, payload, { cfg }));
  const runId = buildDecideId(req.caller);

  const isCredentialError = (e) => {
    const msg = String(e?.message ?? e ?? "");
    return (
      /key.*unavailable/i.test(msg) ||
      /missing key/i.test(msg) ||
      /empty key/i.test(msg) ||
      /credential/i.test(msg) ||
      /no openai key/i.test(msg) ||
      /key for openai unavailable/i.test(msg) ||
      e?.code === "KEY_UNAVAILABLE" ||
      e?.preSubmit === true
    );
  };
  const callOpenAi = async () => {
    const targetModel = req.model ?? models.openai;
    const closures = readClosuresFn();
    const entries = readLedgerFn();
    const openState = providerOpen("openai", { closures, entries, providers: cfg.providers, now });
    if (!openState.open) {
      return { ok: false, model: targetModel, skipped: true, reason: `openai ${openState.reason}` };
    }
    // Same-provider multi-key slot rotation (shared with runTicket): a
    // quota/429 refusal exhausts the active slot and rotates to the next
    // configured backup slot. closeProvider fires only once every
    // resolvable slot is exhausted.
    const slots = keySlotsForProvider(cfg, "openai", { entries, now });
    let lastQuota = null;
    let quotaSpendTotal = 0;
    let lastError = null;
    for (let slotIdx = 0; slotIdx < slots.length; slotIdx++) {
      const slot = slots[slotIdx];
      // Refresh provider admission before EVERY backup dispatch: if another
      // process closed OpenAI while the primary request was pending, refuse
      // the backup, settle accumulated spend cleanly, and do NOT write
      // another closure.
      if (slotIdx > 0) {
        // Fail CLOSED: unreadable admission refuses the backup without
        // dispatching it and without writing a closure, preserving spend.
        const admission = tryReadAdmission(readClosuresFn, readLedgerFn);
        if (!admission.ok) {
          if (lastQuota) {
            appendLedgerFn({
              id: runId,
              lane: "decide",
              caller: req.caller,
              provider: "openai",
              model: lastQuota.resolvedModel,
              refusal: false,
              usage: lastQuota.usage,
              costUsd: quotaSpendTotal,
              backupRefused: true,
              backupSlot: slot,
              admissionUnreadable: true,
            });
            return { ok: false, status: "admission_unreadable", admissionRefused: true, backupRefused: true, model: lastQuota.resolvedModel, reason: `openai admission unreadable; backup key ${slot} refused` };
          }
          return { ok: false, status: "admission_unreadable", admissionRefused: true, backupRefused: true, model: targetModel, reason: `openai admission unreadable; backup key ${slot} refused` };
        }
        const freshClosures = admission.closures;
        const freshEntries = admission.entries;
        const freshOpen = providerOpen("openai", { closures: freshClosures, entries: freshEntries, providers: cfg.providers, now });
        if (!freshOpen.open) {
          if (lastQuota) {
            appendLedgerFn({
              id: runId,
              lane: "decide",
              caller: req.caller,
              provider: "openai",
              model: lastQuota.resolvedModel,
              refusal: false,
              usage: lastQuota.usage,
              costUsd: quotaSpendTotal,
              backupRefused: true,
              backupSlot: slot,
            });
            return { ok: false, status: "provider_closed", admissionRefused: true, backupRefused: true, model: lastQuota.resolvedModel, reason: `openai ${freshOpen.reason}; backup key ${slot} refused` };
          }
          return { ok: false, status: "provider_closed", admissionRefused: true, backupRefused: true, model: targetModel, reason: `openai ${freshOpen.reason}; backup key ${slot} refused` };
        }
      }
      let res;
      try {
        res = await openaiCall("decisions", {
          model: targetModel,
          state: req.state,
          questions: req.questions,
        }, slot);
        // openaiOp multi-slot may return a structured worker_error when a
        // backup worker rejected after a primary quota: treat it as a
        // non-quota failure without a global closure.
        if (res && res.status === "worker_error") {
          appendLedgerFn({
            id: runId,
            lane: "decide",
            caller: req.caller,
            provider: "openai",
            model: res.model ?? targetModel,
            error: res.status ?? 502,
            usage: res.usage ?? (res.priorUsage ?? null),
            costUsd: quotaSpendTotal + (res.usage ? +priceUsd(pricesFor(cfg.providers.openai, res.model ?? targetModel), res.usage).toFixed(9) : 0),
          });
          return { ok: false, model: res.model ?? targetModel, reason: `openai backup worker failed: ${sanitizeDecideError(res.error ?? "worker error")}` };
        }
      } catch (e) {
        const cred = isCredentialError(e);
        if (!cred && lastQuota) {
          // Backup credential resolved but worker threw (timeout, nonzero
          // exit, transport error, unparseable output): settle as a
          // non-quota failure without a global closure. Preserve known
          // primary spend once; backup usage remains unknown.
          appendLedgerFn({
            id: runId,
            lane: "decide",
            caller: req.caller,
            provider: "openai",
            model: lastQuota.resolvedModel,
            error: 502,
            usage: lastQuota.usage ?? null,
            costUsd: quotaSpendTotal,
            workerError: sanitizeDecideError(e),
            backupSlot: slot,
          });
          return { ok: false, model: lastQuota.resolvedModel, reason: `openai backup worker failed: ${sanitizeDecideError(e)}` };
        }
        // Credential unavailable or primary slot failure before any quota:
        // try the next resolvable slot.
        lastError = e;
        continue;
      }
      if (res?.ok) {
        const resolvedModel = res.model ?? targetModel;
        const usage = res.usage ?? { input: 0, cachedInput: 0, output: 0 };
        const costUsd = +priceUsd(pricesFor(cfg.providers.openai, resolvedModel), usage).toFixed(9) + quotaSpendTotal;
        appendLedgerFn({
          id: runId,
          lane: "decide",
          caller: req.caller,
          provider: "openai",
          model: resolvedModel,
          usage,
          costUsd,
        });
        return {
          ok: true,
          provider: "openai",
          model: resolvedModel,
          answers: res.answers,
          usage,
          costUsd,
        };
      }
      const status = res?.status ?? 502;
      const errText = sanitizeDecideError(res?.error ?? "OpenAI decisions failed");
      const resolvedModel = res?.model ?? targetModel;
      const spent = res?.usage ? +priceUsd(pricesFor(cfg.providers.openai, resolvedModel), res.usage).toFixed(9) : 0;
      if (isQuotaRefusal(status, errText)) {
        quotaSpendTotal += spent;
        lastQuota = { status, errText, resolvedModel, spent, usage: res?.usage ?? null };
        continue;
      }
      appendLedgerFn({
        id: runId,
        lane: "decide",
        caller: req.caller,
        provider: "openai",
        model: resolvedModel,
        error: status,
        usage: res?.usage ?? null,
        costUsd: quotaSpendTotal + spent,
      });
      return { ok: false, model: resolvedModel, reason: `openai decisions failed (${status}): ${errText}` };
    }
    if (lastQuota) {
      // Fail CLOSED before writing a closure: unreadable admission settles
      // without closing.
      const terminalAdmission = tryReadAdmission(readClosuresFn, readLedgerFn);
      if (!terminalAdmission.ok) {
        appendLedgerFn({
          id: runId,
          lane: "decide",
          caller: req.caller,
          provider: "openai",
          model: lastQuota.resolvedModel,
          refusal: false,
          usage: lastQuota.usage,
          costUsd: quotaSpendTotal,
          backupRefused: true,
          admissionUnreadable: true,
        });
        return { ok: false, status: "admission_unreadable", admissionRefused: true, backupRefused: true, model: lastQuota.resolvedModel, reason: "openai admission unreadable; backup exhausted" };
      }
      const freshClosures = terminalAdmission.closures;
      const freshEntries = terminalAdmission.entries;
      const freshOpen = providerOpen("openai", { closures: freshClosures, entries: freshEntries, providers: cfg.providers, now });
      if (!freshOpen.open) {
        // Another process already closed OpenAI while we were pending:
        // settle accumulated spend without writing a duplicate closure.
        appendLedgerFn({
          id: runId,
          lane: "decide",
          caller: req.caller,
          provider: "openai",
          model: lastQuota.resolvedModel,
          refusal: false,
          usage: lastQuota.usage,
          costUsd: quotaSpendTotal,
          backupRefused: true,
        });
        return { ok: false, status: "provider_closed", admissionRefused: true, backupRefused: true, model: lastQuota.resolvedModel, reason: `openai ${freshOpen.reason}; backup exhausted` };
      }
      const until = nextRenewal(cfg, "openai");
      closeProviderFn("openai", `quota refusal (${lastQuota.status})`, until);
      appendLedgerFn({
        id: runId,
        lane: "decide",
        caller: req.caller,
        provider: "openai",
        model: lastQuota.resolvedModel,
        refusal: true,
        status: lastQuota.status,
        ...(req.provider === "openai" ? { error: lastQuota.status, terminal: true } : {}),
        usage: lastQuota.usage,
        costUsd: quotaSpendTotal,
      });
      return { ok: false, model: lastQuota.resolvedModel, reason: `openai quota refusal (${lastQuota.status}): ${lastQuota.errText}` };
    }
    return { ok: false, model: targetModel, reason: `openai unavailable: ${sanitizeDecideError(lastError ?? "no resolvable openai key slot")}` };
  };

  const callJev = async (fallbackReason = null) => {
    const targetModel = (req.provider === "jev" ? req.model : null) ?? models.jev;
    try {
      const res = await jevCall("decisions", {
        model: targetModel,
        apiBaseUrl: models.jevBaseUrl,
        state: req.state,
        questions: req.questions,
      });
      const resolvedModel = res?.model ?? targetModel;
      const jevPriceTable = pricesFor(
        { prices: cfg.threads?.jevPrices ?? cfg.providers?.jev?.prices ?? DEFAULT_JEV_PRICES },
        resolvedModel,
      );
      if (res?.ok) {
        const usage = res.usage ?? { input: 0, cachedInput: 0, output: 0 };
        const costUsd = +priceUsd(jevPriceTable, usage).toFixed(9);
        appendLedgerFn({
          id: runId,
          lane: "decide",
          caller: req.caller,
          provider: "jev",
          model: resolvedModel,
          usage,
          costUsd,
          ...(fallbackReason ? { fallbackFrom: "openai", why: fallbackReason } : {}),
        });
        return {
          ok: true,
          provider: "jev",
          model: resolvedModel,
          answers: res.answers,
          usage,
          costUsd,
          fallbackReason,
        };
      }
      const status = res?.status ?? 502;
      const errText = sanitizeDecideError(res?.error ?? "Jev decisions failed");
      if (res?.usage) {
        const spent = +priceUsd(jevPriceTable, res.usage).toFixed(9);
        appendLedgerFn({
          id: runId,
          lane: "decide",
          caller: req.caller,
          provider: "jev",
          model: resolvedModel,
          error: status,
          usage: res.usage,
          costUsd: spent,
          ...(fallbackReason ? { fallbackFrom: "openai", why: fallbackReason } : {}),
        });
      }
      return { ok: false, model: resolvedModel, reason: `jev decisions failed (${status}): ${errText}` };
    } catch (e) {
      return { ok: false, model: targetModel, reason: `jev unavailable: ${sanitizeDecideError(e)}` };
    }
  };

  if (req.provider === "openai") {
    const r = await callOpenAi();
    if (r.ok) {
      return {
        ...idPrefix,
        ok: true,
        provider: r.provider,
        model: r.model,
        elapsed_ms: elapsed(),
        answers: r.answers,
        usage: r.usage,
        cost_usd: r.costUsd,
      };
    }
    return {
      ...idPrefix,
      ok: false,
      provider: "openai",
      model: r.model,
      elapsed_ms: elapsed(),
      error: sanitizeDecideError(r.reason),
    };
  }

  if (req.provider === "jev") {
    const r = await callJev(null);
    if (r.ok) {
      return {
        ...idPrefix,
        ok: true,
        provider: r.provider,
        model: r.model,
        elapsed_ms: elapsed(),
        answers: r.answers,
        usage: r.usage,
        cost_usd: r.costUsd,
      };
    }
    return {
      ...idPrefix,
      ok: false,
      provider: "jev",
      model: r.model,
      elapsed_ms: elapsed(),
      error: sanitizeDecideError(r.reason),
    };
  }

  // provider === "auto": OpenAI primary -> Jev fallback
  const primary = await callOpenAi();
  if (primary.ok) {
    return {
      ...idPrefix,
      ok: true,
      provider: primary.provider,
      model: primary.model,
      elapsed_ms: elapsed(),
      answers: primary.answers,
      usage: primary.usage,
      cost_usd: primary.costUsd,
    };
  }
  const fallback = await callJev(primary.reason);
  if (fallback.ok) {
    return {
      ...idPrefix,
      ok: true,
      provider: fallback.provider,
      model: fallback.model,
      fallback_from: "openai",
      elapsed_ms: elapsed(),
      answers: fallback.answers,
      usage: fallback.usage,
      cost_usd: fallback.costUsd,
    };
  }
  return {
    ...idPrefix,
    ok: false,
    provider: "jev",
    fallback_from: "openai",
    model: fallback.model,
    elapsed_ms: elapsed(),
    error: sanitizeDecideError(`${primary.reason}; ${fallback.reason}`),
  };
}

export async function serveDecide({
  cfg = loadConfig(),
  provider = undefined,
  model = undefined,
  dryRun = false,
  input = process.stdin,
  output = process.stdout,
  deps = {},
} = {}) {
  const openaiWorker = !dryRun && !deps.openaiOp
    ? createPersistentWorker("openai", { cfg, ...(deps.resolveOpenai ? { resolve: deps.resolveOpenai } : {}), ...(deps.callFn ? { callFn: deps.callFn } : {}) })
    : null;
  const jevWorker = !dryRun && !deps.jevOp
    ? createPersistentWorker("jev", { cfg, ...(deps.resolveJev ? { resolve: deps.resolveJev } : {}), ...(deps.callFn ? { callFn: deps.callFn } : {}) })
    : null;

  const activeDeps = {
    ...deps,
    ...(openaiWorker ? { openaiOp: (op, payload, slot) => openaiWorker.call(op, payload, slot ? { keyField: slot } : undefined) } : {}),
    ...(jevWorker ? { jevOp: (op, payload) => jevWorker.call(op, payload) } : {}),
  };

  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (e) {
        output.write(JSON.stringify({ ok: false, error: `invalid JSON: ${sanitizeDecideError(e)}` }) + "\n");
        continue;
      }
      const res = await runDecide(parsed, {
        cfg,
        provider,
        model,
        dryRun,
        deps: activeDeps,
      });
      const { input_error: _omit, ...wire } = res;
      output.write(JSON.stringify(wire) + "\n");
    }
  } finally {
    rl.close();
    openaiWorker?.close();
    jevWorker?.close();
  }
  return {
    ok: true,
    workers: {
      ...(openaiWorker ? { openai: openaiWorker.stats() } : {}),
      ...(jevWorker ? { jev: jevWorker.stats() } : {}),
    },
  };
}

async function readStreamText(stream) {
  let buf = "";
  stream.setEncoding?.("utf8");
  for await (const chunk of stream) buf += chunk;
  return buf;
}

export async function decideMain(rest, o, one, { input = process.stdin, output = process.stdout, cfg = loadConfig(), deps = {} } = {}) {
  const cliProvider = one(o, "provider");
  const cliModel = one(o, "model");
  const dryRun = Boolean(o["dry-run"]);

  if (o.status || rest[0] === "status") {
    const st = decideStatus({
      cfg,
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.readCache ? { readCache: deps.readCache } : {}),
      ...(deps.readClosures ? { readClosures: deps.readClosures } : {}),
      ...(deps.readLedger ? { readLedger: deps.readLedger } : {}),
      ...(deps.keyStatus ? { keyStatusFn: deps.keyStatus } : {}),
    });
    output.write(JSON.stringify(st) + "\n");
    return 0;
  }

  if (o.serve) {
    await serveDecide({
      cfg,
      provider: cliProvider,
      model: cliModel,
      dryRun,
      input,
      output,
      deps,
    });
    return 0;
  }

  if (!o.stdin) {
    output.write(JSON.stringify({
      ok: false,
      error: "usage: oracle decide --status [--json] | --stdin [--provider auto|openai|jev] [--model <id>] [--dry-run] [--json] | --serve",
    }) + "\n");
    return 2;
  }

  const rawText = (await readStreamText(input)).trim();
  if (!rawText) {
    output.write(JSON.stringify({ ok: false, error: "empty stdin: expected one JSON object" }) + "\n");
    return 2;
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (e) {
    output.write(JSON.stringify({ ok: false, error: `invalid JSON on stdin: ${sanitizeDecideError(e)}` }) + "\n");
    return 2;
  }

  const res = await runDecide(parsed, {
    cfg,
    provider: cliProvider,
    model: cliModel,
    dryRun,
    deps,
  });
  const { input_error: isInputError, ...wire } = res;
  output.write(JSON.stringify(wire) + "\n");
  if (res.ok) return 0;
  return isInputError ? 2 : 1;
}
