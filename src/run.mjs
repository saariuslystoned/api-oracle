// Runs one ticket: route, resolve the key (falling back when a provider's
// key cannot be resolved), collect inputs, call the provider in a child with
// an allowlisted env, price it, ledger it, write the brief. Every exit path
// leaves a brief: nothing is ever dropped silently.
import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, LEDGER_FILE, assertLiveConfig, assertValidConfig, isLoopbackUrl, loadConfig } from "./config.mjs";
import { route, providerOpen, grantPeriodStart, eligiblePacedProviders, laneProviders, GEMINI_CALL_RESERVE_USD, rankKeySlots } from "./router.mjs";
import { calculateCredits } from "./credits.mjs";
import { readLedger, readClosures, appendLedger as defaultAppendLedger, appendLedgerRow, costFromIterations, closeProvider, isQuotaRefusal, planCapReservation, withLedgerWriter } from "./ledger.mjs";
import { resolveKey, resolveField, resolveJevKey, childEnv, providerKeyFields } from "./keys.mjs";
import { appBot, appSlug, installationToken, commentOnPr } from "./github-app.mjs";
import { build, currentDiff } from "./lanes/index.mjs";
import { writeBrief, formatPrComment, listBriefs, updateMeta, PR_MARKER } from "./brief.mjs";
import { diffAuditGate, skippedBriefText, writeDiffTokens } from "./diff-audit/dedupe.mjs";
import { postDecision, postEligible, commentsPostedToday, runFactsFrom, prFactsFrom } from "./post-guard.mjs";
import { QUOTAS_FILE, memoryQuotaStoreFor, reserveDailyQuota } from "./quota.mjs";

const appendLedger = defaultAppendLedger;

export function nextRenewal(cfg, provider) {
  const dates = cfg.grants.filter((g) => g.provider === provider && g.renewDay).map((g) => {
    const s = grantPeriodStart(g);
    s.setUTCMonth(s.getUTCMonth() + 1);
    return s;
  });
  if (!dates.length) return null;
  return new Date(Math.min(...dates.map((d) => d.getTime()))).toISOString();
}

function callInChild(provider, field, value, payload, overrideFn, { timeoutMs = 0, cfg = null } = {}) {
  if (overrideFn) return overrideFn(provider, field, value, payload);
  if (cfg !== null) assertLiveConfig(cfg, { kind: "paid-provider", apiBaseUrl: payload?.apiBaseUrl ?? null });
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [join(ROOT, "src", "worker.mjs"), provider], { env: childEnv(field, value), stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    let settled = false;
    let timer = null;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(arg);
    };
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill("SIGTERM"); } catch {}
        finish(rej, new Error(`worker ${provider} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }
    child.stdout.on("data", (d) => (out += d));
    child.on("error", (e) => finish(rej, e));
    child.on("close", (code) => {
      if (code !== 0) return finish(rej, new Error(`worker exited ${code}`));
      try { finish(res, JSON.parse(out)); } catch (e) { finish(rej, new Error(`worker output unparseable: ${e.message}`)); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

// One ledger record per refused attempt. Each carries that attempt's own
// spend; the terminal one also carries the error status. No second record is
// written for a terminal refusal, so monthly run counts see it once.
export function refusalLedgerEntry({ ticket, provider, model, status, terminal, usage, costUsd, keySlot = null, exhaustedKeySlots = null }) {
  const base = { id: ticket.id, lane: ticket.lane, repo: ticket.repo ?? null, provider, model, refusal: true, status, usage, costUsd, ...(keySlot ? { keySlot } : {}), ...(exhaustedKeySlots?.length ? { exhaustedKeySlots } : {}) };
  return terminal ? { ...base, error: status, terminal: true } : base;
}

function safeReadLedger(readLedgerFn) {
  try {
    const entries = readLedgerFn();
    return Array.isArray(entries) ? entries : null;
  } catch {
    return null;
  }
}

// Non-secret key-slot identifiers for a provider, ordered earliest-expiring
// active grant first (falling back to configured [keyField, ...backupKeyFields]).
export function keySlotsForProvider(cfg, provider, { entries = null, now = new Date() } = {}) {
  let candidates;
  try {
    candidates = providerKeyFields(cfg, provider);
  } catch {
    const pcfg = cfg?.providers?.[provider];
    candidates = pcfg?.keyField ? [pcfg.keyField] : [];
  }
  return rankKeySlots(provider, candidates, { grants: cfg?.grants ?? [], entries, now });
}

// Resolve the first available key slot for a provider in expiring-first order.
// Throws the first slot's resolution error if no configured slot can be resolved.
export function resolveFirstProviderKey(cfg, provider, { entries = null, now = new Date(), resolve = resolveKey } = {}) {
  const slots = keySlotsForProvider(cfg, provider, { entries, now });
  if (!slots.length) return resolve(cfg, provider);
  let firstError = null;
  for (const field of slots) {
    try {
      const key = resolve(cfg, provider, { field });
      if (key?.value) return { ...key, field: key.field ?? field };
    } catch (e) {
      if (!firstError) firstError = e;
    }
  }
  if (firstError) throw firstError;
  throw new Error(`key for ${provider} unavailable`);
}

// Resolve a specific backup slot through the same fixed resolver. Returns null
// when the slot is missing/unconfigured so rotation degrades cleanly.
export function tryResolveBackupKey(cfg, provider, field, deps = {}) {
  const fn = deps.resolveKey ?? resolveKey;
  try {
    const r = fn(cfg, provider, { field });
    if (!r?.value) return null;
    return { field, value: r.value, source: r.source ?? "unknown" };
  } catch {
    return null;
  }
}

export async function listModels(provider, { cfg = loadConfig() } = {}) {
  const pcfg = cfg.providers[provider];
  if (!pcfg) throw new Error(`unknown provider ${provider}`);
  assertLiveConfig(cfg, { kind: "paid-provider", apiBaseUrl: pcfg.apiBaseUrl ?? null });
  const key = resolveFirstProviderKey(cfg, provider, { entries: safeReadLedger(readLedger) });
  return callInChild(provider, pcfg.keyField, key.value, { op: "models", ...(pcfg.apiBaseUrl ? { apiBaseUrl: pcfg.apiBaseUrl } : {}) }, undefined, { cfg });
}

// Route, then resolve the chosen provider's key. A provider whose key cannot
// be resolved is treated as closed for this run and routing is retried. A
// strict probe (`oracle ask … --provider p --strict`) never leaves its named
// provider: when that key cannot be resolved the run is skipped instead of
// falling back, so a live check can never pass through another provider.
// `resolve` is injectable so tests cover this without a keychain or network.
export function routeWithKey(cfg, ticket, entries, closures, { forceProvider, strict = false, disallowed = null, now, resolve = resolveKey, routeFn = route } = {}) {
  const unavailable = new Set();
  const notes = [];
  const probe = strict ? forceProvider : undefined;
  const effectiveNow = now ?? new Date();
  for (;;) {
    const decision = routeFn(ticket.lane, { lanes: cfg.lanes, grants: cfg.grants, entries, closures, providers: cfg.providers, policy: cfg.policy, forceProvider, unavailable, ...(disallowed ? { disallowed } : {}), ...(now ? { now } : {}) });
    decision.reasons = [...notes, ...decision.reasons.filter((r) => !/ key unavailable$/.test(r))];
    if (!decision.provider) return { decision, key: null };
    // Invariant, independent of how the router treats a forced provider: a
    // strict probe runs on its named provider or not at all.
    if (probe && decision.provider !== probe) return { decision: { ...decision, provider: null, reasons: [...decision.reasons, `strict probe of ${probe}: routing chose ${decision.provider}`] }, key: null };
    try {
      const key = resolveFirstProviderKey(cfg, decision.provider, { entries, now: effectiveNow, resolve });
      return { decision, key };
    } catch (e) {
      unavailable.add(decision.provider);
      notes.push(`${decision.provider} key unavailable (${String(e.message).split("\n")[0]})`);
      if (probe) return { decision: { ...decision, provider: null, reasons: [...notes, `strict probe of ${probe}: no fallback`] }, key: null };
      forceProvider = undefined; // a forced provider without a key falls through to normal routing
    }
  }
}

// A credit refusal reroutes across remaining listed providers (default 1
// reroute for 2-provider lanes); a strict probe is terminal at once.
export function refusalIsTerminal({ attempt, ticket, maxReroutes = 1 }) {
  return attempt >= maxReroutes || Boolean(ticket?.strict);
}

// Any provider-side operation (batches, model lists) through the same
// isolated worker, with the key resolved the same way as a run.
export async function anthropicOp(op, payload, { cfg = loadConfig(), callFn } = {}) {
  if (!callFn) assertLiveConfig(cfg, { kind: "paid-provider", apiBaseUrl: payload?.apiBaseUrl ?? cfg?.providers?.anthropic?.apiBaseUrl ?? null });
  const key = resolveFirstProviderKey(cfg, "anthropic", { entries: safeReadLedger(readLedger) });
  return callInChild("anthropic", cfg.providers.anthropic.keyField, key.value, { op, ...payload }, callFn, { cfg });
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Fail-closed admission read: any throw or invalid shape (closures must be a
// plain object, entries must be an array) means admission is unreadable and
// the backup must be refused.
export function tryReadAdmission(readClosuresFn, readLedgerFn) {
  let closures;
  let entries;
  try {
    closures = readClosuresFn();
    entries = readLedgerFn();
  } catch {
    return { ok: false };
  }
  if (!isPlainObject(closures) || !Array.isArray(entries)) return { ok: false };
  return { ok: true, closures, entries };
}

function sumOpUsage(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  return {
    input: (a.input ?? 0) + (b.input ?? 0),
    cachedInput: (a.cachedInput ?? 0) + (b.cachedInput ?? 0),
    output: (a.output ?? 0) + (b.output ?? 0),
    ...(a.cacheWrite || b.cacheWrite ? { cacheWrite: (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0) } : {}),
    ...(a.searches || b.searches ? { searches: (a.searches ?? 0) + (b.searches ?? 0) } : {}),
  };
}

export async function openaiOp(op, payload, { cfg = loadConfig(), resolve = resolveKey, callFn, keyField = null, readClosures: readClosuresOpt, readLedger: readLedgerOpt, now: nowOpt } = {}) {
  if (!callFn) assertLiveConfig(cfg, { kind: "paid-provider", apiBaseUrl: payload?.apiBaseUrl ?? cfg?.providers?.openai?.apiBaseUrl ?? null });
  const pcfg = cfg.providers.openai;
  const apiBaseOpt = pcfg?.apiBaseUrl ? { apiBaseUrl: pcfg.apiBaseUrl } : {};
  // Single-slot call (opaque session rotation owned by decide/runTicket):
  // the caller names the key slot; this dispatch tries exactly that slot.
  if (keyField) {
    const key = resolve(cfg, "openai", { field: keyField });
    return callInChild("openai", pcfg.keyField, key.value, { op, ...apiBaseOpt, ...payload }, callFn, { cfg });
  }
  // Multi-slot rotation shared across every openaiOp caller (decide,
  // thread-tag, lessons). A quota/429 refusal exhausts the active slot and
  // rotates to the next resolvable configured backup BEFORE any global
  // provider closure. Only when every resolvable slot is exhausted does the
  // caller observe (and close on) a quota refusal.
  // Reported usage accumulates across attempts so callers price all spend:
  // on success `usage` is the merged total and `priorUsage` is the pre-
  // success total; on terminal quota `usage` is the merged quota total.
  const readClosuresFn = readClosuresOpt ?? readClosures;
  const readLedgerFn = readLedgerOpt ?? readLedger;
  const nowForOpen = () => (nowOpt !== undefined ? (typeof nowOpt === "function" ? nowOpt() : nowOpt) : new Date());
  const slots = keySlotsForProvider(cfg, "openai", { entries: safeReadLedger(readLedgerFn), now: nowForOpen() });
  let lastQuota = null;
  let lastResolveError = null;
  let priorUsage = null;
  let priorKeySlot = null;
  for (let idx = 0; idx < slots.length; idx++) {
    const slot = slots[idx];
    let key;
    try {
      key = resolve(cfg, "openai", { field: slot });
    } catch (e) {
      lastResolveError = e;
      continue;
    }
    if (!key?.value) continue;
    if (idx > 0) {
      // Refresh provider admission before EVERY backup dispatch: if another
      // process closed OpenAI while the primary request was pending, refuse
      // the backup, settle accumulated spend, and do NOT write another
      // closure (callers treat provider_closed as non-quota). Checked after
      // credential resolution so revoked authority still fails closed with
      // the original credential error, not provider_closed.
      // Fail CLOSED: if admission state cannot be read (throw or invalid
      // shape), refuse the backup without dispatching it and without
      // writing any closure, preserving accumulated primary spend.
      const admission = tryReadAdmission(readClosuresFn, readLedgerFn);
      if (!admission.ok) {
        const preserved = priorUsage ?? (lastQuota?.usage ?? null);
        return {
          ok: false,
          status: "admission_unreadable",
          error: "openai admission unreadable",
          usage: preserved,
          priorUsage: preserved,
          admissionRefused: true,
          backupRefused: true,
          backupSlot: slot,
        };
      }
      const freshClosures = admission.closures;
      const freshEntries = admission.entries;
      const freshOpen = providerOpen("openai", { closures: freshClosures, entries: freshEntries, providers: cfg.providers, now: nowForOpen() });
      if (!freshOpen.open) {
        return {
          ok: false,
          status: "provider_closed",
          error: `openai ${freshOpen.reason}`,
          usage: priorUsage ?? (lastQuota?.usage ?? null),
          priorUsage: priorUsage ?? (lastQuota?.usage ?? null),
          admissionRefused: true,
          backupRefused: true,
          backupSlot: slot,
        };
      }
    }
    let res;
    try {
      res = await callInChild("openai", pcfg.keyField, key.value, { op, ...apiBaseOpt, ...payload }, callFn, { cfg });
    } catch (e) {
      // Backup crew resolved but worker threw: settle as a non-quota
      // worker_error without a global closure, preserving known primary
      // spend.
      if (lastQuota || priorUsage) {
        const preserved = priorUsage ?? (lastQuota?.usage ?? null);
        return {
          ok: false,
          status: "worker_error",
          error: String(e?.message ?? e).split("\n")[0].slice(0, 500),
          usage: preserved,
          priorUsage: preserved,
          priorKeySlot,
          backupWorkerError: true,
        };
      }
      if (idx === 0) throw e;
      // Backup slot without prior quota: treat as unavailable credential
      // attempt and continue to the next slot.
      lastResolveError = e;
      continue;
    }
    if (res?.ok) {
      if (priorUsage) {
        return { ...res, priorUsage, usage: sumOpUsage(priorUsage, res.usage ?? null) };
      }
      return res;
    }
    if (isQuotaRefusal(res?.status, res?.error)) {
      priorUsage = priorUsage ? sumOpUsage(priorUsage, res.usage ?? null) : (res.usage ?? null);
      priorKeySlot = slot;
      lastQuota = res;
      continue;
    }
    if (priorUsage && res.usage) {
      return { ...res, priorUsage, usage: sumOpUsage(priorUsage, res.usage) };
    }
    if (priorUsage) return { ...res, priorUsage, usage: priorUsage };
    return res;
  }
  if (lastQuota) {
    if (priorUsage) return { ...lastQuota, priorUsage: priorKeySlot ? priorUsage : null, usage: priorUsage };
    return lastQuota;
  }
  if (lastResolveError) throw lastResolveError;
  throw new Error("key for openai unavailable");
}

export async function jevOp(op, payload, { cfg = loadConfig(), resolve = resolveJevKey, callFn } = {}) {
  const baseUrl = payload?.apiBaseUrl ?? cfg?.threads?.jevBaseUrl ?? null;
  if (!callFn) assertLiveConfig(cfg, { kind: "paid-provider", apiBaseUrl: baseUrl });
  const key = resolve(cfg);
  const { apiBaseUrl: _omit, ...rest } = payload ?? {};
  return callInChild("jev", "TYPESAFE_API_KEY", key.value, { op, ...(baseUrl ? { apiBaseUrl: baseUrl } : {}), ...rest }, callFn, { cfg });
}

function keyDigest(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex");
}

// Persistent single-provider NDJSON worker child for `oracle decide --serve`.
// Keeps the exact same key-isolation boundary (`src/keys.mjs` -> `childEnv` ->
// isolated `src/worker.mjs <provider> --ndjson`) without re-spawning Node per
// tick. Revalidates credential authority before EVERY dispatch (killing the
// warm child immediately on revocation and respawning on key rotation), scopes
// all child event handlers to a monotonic generation ID so a timed-out child's
// delayed `close` never tears down a replacement worker, and reaps cleanly on
// close().
// Slot-aware: `call(op, payload, keyField | { keyField })` dispatches through
// the named key slot (`keySlotsForProvider`) so `oracle decide --serve`
// rotation to OPENAI_API_KEY_B actually dispatches with the backup key. The
// slot value passes under the standard env var, a rotated digest respawns the
// child, and the per-dispatch resolve + authority check is preserved: a
// revoked slot terminates any warm child and issues zero HTTP requests.
export function createPersistentWorker(provider, { cfg = loadConfig(), resolve, callFn, timeoutMs = 30_000, spawnFn = spawn } = {}) {
  assertValidConfig(cfg, "persistent worker config");
  const isJev = provider === "jev";
  const apiBaseUrl = isJev ? (cfg?.threads?.jevBaseUrl ?? null) : (cfg?.providers?.[provider]?.apiBaseUrl ?? null);
  const field = isJev ? "TYPESAFE_API_KEY" : cfg.providers?.[provider]?.keyField;
  if (!field) throw new Error(`unknown provider ${provider}`);
  const resolveFn = resolve ?? (isJev ? (c) => resolveJevKey(c) : (c, opts) => resolveKey(c, provider, opts?.field ? { field: opts.field } : {}));

  let active = null; // { gen, proc, rl, digest }
  let pending = null; // { gen, resolve, reject, timer }
  let queue = Promise.resolve();
  let closed = false;
  let nextGen = 0;
  let spawnCount = 0;

  const settlePendingFor = (gen, fn, arg) => {
    if (!pending || pending.gen !== gen) return;
    const p = pending;
    pending = null;
    if (p.timer) clearTimeout(p.timer);
    fn(p, arg);
  };

  const terminateEntry = (entry) => {
    if (!entry) return;
    if (active === entry) active = null;
    try { entry.rl.close(); } catch {}
    if (entry.proc && entry.proc.exitCode === null) {
      try { entry.proc.stdin.end(); } catch {}
      try { entry.proc.kill("SIGTERM"); } catch {}
    }
  };

  const ensureChildForKey = (keyValue) => {
    if (closed) throw new Error(`persistent worker ${provider} is closed`);
    const digest = keyDigest(keyValue);
    if (active && !active.proc.killed && active.proc.exitCode === null) {
      if (active.digest === digest) return active;
      // Credential rotated: terminate the stale child before spawning a fresh one.
      terminateEntry(active);
    } else if (active) {
      terminateEntry(active);
    }

    const gen = ++nextGen;
    spawnCount++;
    const proc = spawnFn(process.execPath, [join(ROOT, "src", "worker.mjs"), provider, "--ndjson"], {
      env: childEnv(field, keyValue),
      stdio: ["pipe", "pipe", "inherit"],
    });
    const lineReader = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    const entry = { gen, proc, rl: lineReader, digest };
    active = entry;

    lineReader.on("line", (line) => {
      settlePendingFor(gen, (p, raw) => {
        try { p.resolve(JSON.parse(raw)); } catch (e) { p.reject(new Error(`worker output unparseable: ${e.message}`)); }
      }, line);
    });
    proc.on("error", (e) => {
      if (active === entry) active = null;
      try { lineReader.close(); } catch {}
      settlePendingFor(gen, (p, err) => p.reject(err), e);
    });
    proc.on("close", (code) => {
      if (active === entry) active = null;
      try { lineReader.close(); } catch {}
      settlePendingFor(gen, (p, err) => p.reject(err), new Error(`worker ${provider} exited ${code ?? "signal"}`));
    });
    return entry;
  };

  const sendOne = (op, payload, callOpts) => {
    if (closed) return Promise.reject(new Error(`persistent worker ${provider} is closed`));
    const reqBase = payload?.apiBaseUrl ?? apiBaseUrl;
    if (!callFn && spawnFn === spawn) {
      try { assertLiveConfig(cfg, { kind: "paid-provider", apiBaseUrl: reqBase }); } catch (e) { return Promise.reject(e); }
    }
    const { apiBaseUrl: _omit, ...rest } = payload ?? {};
    const wire = { op, ...(reqBase ? { apiBaseUrl: reqBase } : {}), ...rest };
    const keyField = typeof callOpts === "string" ? callOpts : callOpts?.keyField ?? null;

    // Revalidate credential authority before every dispatch so revoked keys
    // terminate any warm child and never issue a provider HTTP request.
    // A named keyField revalidates THAT slot (per-dispatch authority
    // preserved), so mid-rotation revocation fails closed with zero HTTP.
    let key;
    try {
      key = keyField ? resolveFn(cfg, { field: keyField }) : resolveFn(cfg);
      if (!key || !key.value) throw new Error(`key for ${provider} unavailable`);
    } catch (e) {
      if (active) terminateEntry(active);
      return Promise.reject(e);
    }

    if (callFn) {
      return Promise.resolve(callFn(provider, field, key.value, wire));
    }
    return new Promise((res, rej) => {
      let entry;
      try { entry = ensureChildForKey(key.value); } catch (e) { return rej(e); }
      const p = { gen: entry.gen, resolve: res, reject: rej, timer: null };
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        p.timer = setTimeout(() => {
          if (pending === p) pending = null;
          terminateEntry(entry);
          rej(new Error(`worker ${provider} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      pending = p;
      try {
        entry.proc.stdin.write(JSON.stringify(wire) + "\n");
      } catch (e) {
        if (pending === p) pending = null;
        if (p.timer) clearTimeout(p.timer);
        terminateEntry(entry);
        rej(e);
      }
    });
  };

  return {
    provider,
    call(op, payload, callOpts) {
      const next = queue.then(() => sendOne(op, payload, callOpts));
      queue = next.catch(() => {});
      return next;
    },
    stats() {
      return { provider, spawnCount, alive: Boolean(active && !active.proc.killed && active.proc.exitCode === null) };
    },
    close() {
      closed = true;
      if (pending) {
        const p = pending;
        pending = null;
        if (p.timer) clearTimeout(p.timer);
        p.reject(new Error(`worker ${provider} closed`));
      }
      terminateEntry(active);
    },
  };
}

// Stateful Gemini Deep Research Interactions lifecycle operations. Remote
// interactions are account-scoped and persisted records store `interactionId`
// without a key slot, so lifecycle calls stay pinned to the configured primary
// key (`cfg.providers.gemini.keyField`) unless an explicit `keyField` is passed.
export const GEMINI_RESEARCH_LIFECYCLE_OPS = new Set(["dr_start", "dr_status", "dr_cancel"]);

export async function geminiOp(op, payload, { cfg = loadConfig(), resolve = resolveKey, callFn, timeoutMs = 90_000, keyField = null, readLedger: readLedgerOpt, now: nowOpt } = {}) {
  if (!callFn) assertLiveConfig(cfg, { kind: "paid-provider", apiBaseUrl: payload?.apiBaseUrl ?? cfg?.providers?.gemini?.apiBaseUrl ?? null });
  const pcfg = cfg.providers.gemini;
  let key;
  try {
    if (keyField) {
      key = resolve(cfg, "gemini", { field: keyField });
    } else if (GEMINI_RESEARCH_LIFECYCLE_OPS.has(op)) {
      key = pcfg?.keyField ? resolve(cfg, "gemini", { field: pcfg.keyField }) : resolve(cfg, "gemini");
    } else {
      const entries = safeReadLedger(readLedgerOpt ?? readLedger);
      const now = nowOpt !== undefined ? (typeof nowOpt === "function" ? nowOpt() : nowOpt) : new Date();
      key = resolveFirstProviderKey(cfg, "gemini", { entries, now, resolve });
    }
  } catch (e) {
    const err = e instanceof Error && !Object.isFrozen(e)
      ? e
      : Object.assign(new Error(String(e?.message ?? e ?? "gemini key unavailable")), { cause: e });
    err.preSubmit = true;
    err.code = err.code ?? "KEY_UNAVAILABLE";
    throw err;
  }
  return callInChild("gemini", pcfg.keyField, key.value, { op, ...payload }, callFn, { timeoutMs, cfg });
}

// The diff-audit run gate: the worktree's diff, its branch, and the gate's
// decision against this worktree's earlier briefs. deps lets a test supply
// briefs and their findings without the runs folder.
export function gateDiffAudit(ticket, deps = {}) {
  const cfg = deps.cfg ?? loadConfig();
  const base = ticket.base ?? "main";
  let repo = ticket.repo;
  try {
    repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: ticket.repo, encoding: "utf8" }).trim() || ticket.repo;
  } catch {}
  const diff = (deps.currentDiff ?? currentDiff)(repo, base);
  // The live branch, like the live diff; a queued ticket's branch may be stale.
  const branch = deps.branch ?? execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const briefs = deps.briefs ?? listBriefs({ repo, exactWorktree: true });
  const minDeltaLines = deps.minDeltaLines ?? cfg.policy?.diffAuditMinLines ?? 0;
  return {
    repo,
    diff,
    ...diffAuditGate({
      diff,
      branch,
      base,
      briefs,
      minDeltaLines,
      ...(deps.findings ? { findings: deps.findings } : {}),
    }),
  };
}

export function resolveModelProfile({ pcfg = {}, laneProv = {}, inputs = {}, ticket = {}, decision = {} } = {}) {
  if (ticket?.model) {
    return {
      model: ticket.model,
      fallbackModel: null,
      reasoning: pcfg.reasoning ?? undefined,
      effort: pcfg.effort ?? undefined,
      serviceTier: pcfg.serviceTier ?? null,
      speed: pcfg.speed ?? null,
      thinkingLevel: pcfg.thinkingLevel ?? null,
      urgentBurnActive: false,
    };
  }
  if (decision?.urgent && !decision.urgent.capped && pcfg.urgentBurn?.model) {
    return {
      model: pcfg.urgentBurn.model,
      fallbackModel: pcfg.fallbackModel ?? pcfg.model ?? null,
      reasoning: laneProv.reasoning ?? pcfg.urgentBurn.reasoning ?? pcfg.reasoning ?? undefined,
      effort: laneProv.effort ?? pcfg.urgentBurn.effort ?? pcfg.effort ?? undefined,
      serviceTier: pcfg.urgentBurn.serviceTier ?? null,
      speed: pcfg.urgentBurn.speed ?? null,
      thinkingLevel: laneProv.thinkingLevel ?? pcfg.urgentBurn.thinkingLevel ?? pcfg.thinkingLevel ?? null,
      urgentBurnActive: true,
    };
  }
  const model = laneProv.model ?? (inputs.cache && pcfg.cacheModel ? pcfg.cacheModel : pcfg.model);
  const fallbackModel = laneProv.fallbackModel ?? (laneProv.model ? null : pcfg.fallbackModel ?? null);
  return {
    model,
    fallbackModel,
    reasoning: laneProv.reasoning ?? pcfg.reasoning ?? undefined,
    effort: laneProv.effort ?? pcfg.effort ?? undefined,
    serviceTier: laneProv.serviceTier ?? pcfg.serviceTier ?? null,
    speed: laneProv.speed ?? pcfg.speed ?? null,
    thinkingLevel: laneProv.thinkingLevel ?? pcfg.thinkingLevel ?? null,
    urgentBurnActive: false,
  };
}

export async function runTicket(ticket, { attempt = 0, deps = {} } = {}) {
  const cfg = deps.cfg ?? loadConfig();
  const appendLedger = deps.appendLedger ?? defaultAppendLedger;
  const writeBriefFn = deps.writeBrief ?? writeBrief;
  const updateMetaFn = deps.updateMeta ?? updateMeta;
  const closeProviderFn = deps.closeProvider ?? closeProvider;
  let decision = { provider: null, primary: cfg.lanes[ticket.lane]?.primary ?? null, reasons: [] };
  let fallbackExceptionAccounting = null;
  let budgetHold = null;
  // Extra cap holds acquired for fallback attempts of this run. The primary
  // hold stays in budgetHold. Each id is settled on its own so a known
  // fallback cost cannot release, or be added on top of, unresolved exposure.
  const attemptHolds = [];
  // Known spend already published against prior holds of this run (priced
  // primary → fallback / backup-key). Final settlement only records the
  // residual so prior spend is never double-counted.
  let settledSpendUsd = 0;
  // "pre-submit" until the provider worker is actually dispatched. A throw
  // before that never contacted the provider. After dispatch, a crash or a
  // status-0 result without usage may already have been billed.
  let providerPhase = "pre-submit";
  const settleAttemptHold = (entry, reservationId, costUsd) => {
    appendLedger({
      id: entry.id ?? ticket.id,
      lane: entry.lane ?? ticket.lane,
      repo: entry.repo ?? ticket.repo ?? null,
      provider: entry.provider ?? null,
      model: entry.model ?? null,
      reconcilesReservationId: reservationId,
      reconciled: true,
      costUsd,
      ...(costUsd === 0 ? { error: "reconciled_zero" } : {}),
    });
  };
  const settleLedger = (entry) => {
    if (!budgetHold?.reservationId) {
      appendLedger(entry);
      return;
    }
    const total = typeof entry.costUsd === "number" ? entry.costUsd : 0;
    const residual = Math.max(0, total - settledSpendUsd);
    appendLedger({ ...entry, costUsd: residual, reconcilesReservationId: budgetHold.reservationId });
    for (const extra of attemptHolds) settleAttemptHold(entry, extra.reservationId, 0);
    attemptHolds.length = 0;
    budgetHold = null;
    settledSpendUsd = 0;
  };
  // Keep the cap hold. Known partial spend is recorded without a
  // reconcilesReservationId, so the unresolved reservation still counts.
  const retainReservation = (entry) => {
    const line = { ...entry, reservationRetained: true, reservationId: budgetHold.reservationId };
    if (typeof line.costUsd === "number" && settledSpendUsd > 0) {
      line.costUsd = Math.max(0, line.costUsd - settledSpendUsd);
    }
    if (!(typeof line.costUsd === "number" && line.costUsd > 0)) delete line.costUsd;
    appendLedger(line);
  };
  // A known fallback replaces only the hold that covered that attempt. The
  // primary hold stays, on a costless marker, so reconciling it later cannot
  // drop the fallback cost or count either hold twice.
  const supersedeFallbackReservations = (entry, latestResult) => {
    if (!attemptHolds.length || usageFreeUnresolved(latestResult)) {
      retainReservation(entry);
      return;
    }
    const known = typeof entry.costUsd === "number" && entry.costUsd > 0 ? entry.costUsd : 0;
    const residual = Math.max(0, known - settledSpendUsd);
    const [priced, ...rest] = attemptHolds;
    appendLedger({ ...entry, costUsd: residual, reconcilesReservationId: priced.reservationId });
    for (const extra of rest) settleAttemptHold(entry, extra.reservationId, 0);
    attemptHolds.length = 0;
    const marker = { ...entry };
    delete marker.costUsd;
    delete marker.usage;
    retainReservation(marker);
  };
  // Billing uncertainty is sticky across EVERY dispatched attempt: once any
  // attempt may have been billed without reported usage (and was not a
  // confirmed pre-acceptance rejection), no later fallback success, fallback
  // rejection, or quota settlement may release the cap reservation. Only an
  // explicit operator reconciliation settles it.
  let billingUncertain = false;
  const noteBilling = (r) => {
    if (usageFreeUnresolved(r)) billingUncertain = true;
  };
  try {
    // An unchanged or sub-threshold diff is skipped before routing: no key, no provider call.
    const gate = ticket.lane === "diff-audit" ? (deps.gateDiffAudit ?? gateDiffAudit)(ticket, { cfg }) : null;
    if (gate?.repo && gate.repo !== ticket.repo) ticket = { ...ticket, repo: gate.repo };
    if (gate?.skip) {
      const reasons = [gate.why];
      const brief = writeBriefFn({
        ticket,
        decision: { ...decision, reasons },
        text: skippedBriefText(gate),
        extra: { dedupe: gate.reason, deltaLines: gate.deltaLines, read: true, announced: true, ...gate.meta },
      });
      appendLedger({ id: ticket.id, lane: ticket.lane, repo: ticket.repo ?? null, provider: null, skipped: true, reasons });
      return { ok: false, decision: { ...decision, reasons }, brief };
    }
    const entries = (deps.readLedger ?? readLedger)();
    const closures = (deps.readClosures ?? readClosures)();
    const runNow = deps.now ? (typeof deps.now === "function" ? deps.now() : deps.now) : new Date();
    const resolveCredits = (at, latestEntries) => {
      if (deps.credits !== undefined) return deps.credits;
      try { return calculateCredits({ cfg, entries: latestEntries, now: at }); } catch { return null; }
    };
    const isBurnTicket = Boolean(ticket.burnUseful || ticket.source === "burn-useful");
    let burnEligibleSet = null;
    let burnDisallowed = null;
    if (isBurnTicket) {
      const burnCheck = eligiblePacedProviders({ cfg, entries, closures, credits: resolveCredits(runNow, entries), now: runNow });
      burnEligibleSet = new Set(burnCheck.eligible.map((p) => p.provider));
      const skippedReasons = new Map(burnCheck.skippedProviders.map((s) => [s.provider, `burn-useful ineligible (${s.reason})`]));
      burnDisallowed = new Map();
      for (const p of Object.keys(cfg.providers)) {
        if (p === "note" || p.startsWith("_")) continue;
        if (!burnEligibleSet.has(p)) {
          burnDisallowed.set(p, skippedReasons.get(p) ?? `burn-useful ineligible (outside ${burnCheck.windowDays}d window or <= $${burnCheck.minRemainingUsd} remaining)`);
        }
      }
      const laneDef = cfg.lanes[ticket.lane] ?? {};
      const laneCandidates = laneProviders(laneDef);
      if (!laneCandidates.some((p) => burnEligibleSet.has(p))) {
        const reasons = laneCandidates.map((p) => `${p} ${burnDisallowed.get(p) ?? "burn-useful ineligible"}`);
        if (!reasons.length) reasons.push("burn-useful: no eligible urgent provider");
        const skippedDecision = { ...decision, provider: null, reasons };
        const brief = writeBriefFn({
          ticket,
          decision: skippedDecision,
          text: `VERDICT: skipped: ${reasons.join("; ")}\n\nFINDINGS:\n- none\n\nSKIPPED: ${reasons.join("; ")}\n`,
          extra: { burnSkipped: true, read: true, announced: true },
        });
        appendLedger({ id: ticket.id, lane: ticket.lane, repo: ticket.repo ?? null, provider: null, skipped: true, reasons });
        return { ok: false, decision: skippedDecision, brief };
      }
    }
    const preferredBurnProvider = isBurnTicket ? (ticket.burnProvider ?? ticket.provider) : undefined;
    const effectiveForce = attempt === 0
      ? (isBurnTicket ? (preferredBurnProvider && burnEligibleSet.has(preferredBurnProvider) ? preferredBurnProvider : undefined) : ticket.provider)
      : undefined;
    const readEntries = deps.readLedger ?? readLedger;
    // Cap admission shares the ledger writer lock with #93/#94/#95 converge
    // holds. Inside the lock write via appendLedgerRow so we never nest a
    // second withLedgerWriter claim (appendLedger would).
    const underCapLock = (fn) => (deps.readLedger || deps.appendLedger ? fn() : withLedgerWriter(LEDGER_FILE, fn));
    const writeHold = (entry) => {
      if (deps.appendLedger) appendLedger(entry);
      else appendLedgerRow(LEDGER_FILE, entry);
    };
    const budgetBlocked = new Map();
    let provider;
    let pcfg;
    let key;
    let routedEntries = entries;
    for (;;) {
      const latestEntries = readEntries();
      routedEntries = latestEntries;
      const blocked = new Map([...(burnDisallowed ?? []), ...budgetBlocked]);
      const routed = routeWithKey(cfg, ticket, latestEntries, closures, {
        forceProvider: budgetBlocked.size ? undefined : effectiveForce,
        strict: Boolean(ticket.strict),
        ...(blocked.size ? { disallowed: blocked } : {}),
        now: runNow,
        ...(deps.resolveKey ? { resolve: deps.resolveKey } : {}),
      });
      decision = routed.decision;
      if (!decision.provider) {
        const brief = writeBriefFn({ ticket, decision, error: `no open provider: ${decision.reasons.join("; ")}` });
        appendLedger({ id: ticket.id, lane: ticket.lane, repo: ticket.repo ?? null, provider: null, skipped: true, reasons: decision.reasons });
        return { ok: false, decision, brief };
      }
      provider = decision.provider;
      pcfg = cfg.providers[provider];
      key = routed.key;
      if (!pcfg?.monthlyCapUsd) break;
      // Check and hold the monthly reserve in one synchronous critical section
      // so a second caller cannot observe the same headroom and spend it too.
      const reserveCall = () => {
        const heldEntries = readEntries();
        const open = providerOpen(provider, { closures, entries: heldEntries, providers: cfg.providers, now: runNow });
        if (!open.open) return { ok: false, reason: open.reason };
        const plan = planCapReservation(heldEntries, ticket.id, runNow);
        if (plan.unresolved) {
          return {
            ok: false,
            unresolved: true,
            reservationId: plan.reservationId,
            reason: `unresolved monthly-cap reservation ${plan.reservationId}; reconcile with: oracle ledger reconcile ${plan.reservationId} --cost-usd <n>`,
          };
        }
        writeHold({
          id: ticket.id,
          lane: ticket.lane,
          repo: ticket.repo ?? null,
          provider,
          model: pcfg.model ?? null,
          reservation: true,
          reservationId: plan.reservationId,
          reservationMonth: plan.month,
          costUsd: GEMINI_CALL_RESERVE_USD,
        });
        return { ok: true, reservationId: plan.reservationId, costUsd: GEMINI_CALL_RESERVE_USD };
      };
      const hold = underCapLock(reserveCall);
      if (hold.unresolved) {
        const skippedDecision = { ...decision, reasons: [...decision.reasons, hold.reason] };
        const brief = writeBriefFn({ ticket, decision: skippedDecision, error: hold.reason });
        appendLedger({
          id: ticket.id,
          lane: ticket.lane,
          repo: ticket.repo ?? null,
          provider,
          failed: true,
          reservationRetained: true,
          reservationId: hold.reservationId,
          reason: hold.reason,
        });
        return { ok: false, decision: skippedDecision, brief, needsReconciliation: true, reservationId: hold.reservationId };
      }
      if (!hold.ok) {
        // An explicit --provider stays put. A burn preference may still move
        // to another eligible provider once this reserve is gone.
        if (!isBurnTicket && effectiveForce && budgetBlocked.size === 0) {
          const skippedDecision = { ...decision, provider: null, reasons: [...decision.reasons, `${provider} ${hold.reason}`] };
          const brief = writeBriefFn({ ticket, decision: skippedDecision, error: `no open provider: ${skippedDecision.reasons.join("; ")}` });
          appendLedger({ id: ticket.id, lane: ticket.lane, repo: ticket.repo ?? null, provider: null, skipped: true, reasons: skippedDecision.reasons });
          return { ok: false, decision: skippedDecision, brief };
        }
        budgetBlocked.set(provider, hold.reason);
        continue;
      }
      budgetHold = hold;
      break;
    }
    const keySlots = keySlotsForProvider(cfg, provider, { entries: routedEntries, now: runNow });
    let currentField = key?.field ?? keySlots[0] ?? pcfg.keyField;
    let currentKey = key;
    const exhaustedKeySlots = [];
    const unavailableKeySlots = new Set();
    const inputs = (deps.build ?? build)(ticket.lane, gate ? { ...ticket, diff: gate.diff, doNotRepeat: gate.doNotRepeat } : ticket, cfg.policy);
    const laneProv = cfg.lanes[ticket.lane]?.[provider] ?? {};
    const profile = resolveModelProfile({ pcfg, laneProv, inputs, ticket, decision });
    let model = profile.model;
    const fallbackModel = profile.fallbackModel;
    let serviceTier = profile.serviceTier;
    let speed = profile.speed;
    const reasoning = profile.reasoning;
    const effort = profile.effort;
    const thinkingLevel = profile.thinkingLevel;
    const advisor = profile.urgentBurnActive ? null : (laneProv.advisor ?? null);
    const currentNow = () => (deps.now ? (typeof deps.now === "function" ? deps.now() : deps.now) : new Date());
    // Fail CLOSED on unreadable admission: any throw or invalid shape
    // refuses further dispatch (returns false / empty set) and is tracked
    // via backupAdmissionUnreadable so the terminal path reports
    // admission_unreadable without closing the provider.
    let backupAdmissionUnreadable = false;
    const readAdmissionOrNull = () => {
      const admission = tryReadAdmission(deps.readClosures ?? readClosures, deps.readLedger ?? readLedger);
      backupAdmissionUnreadable = !admission.ok;
      if (!admission.ok) return null;
      return admission;
    };
    // A usage-free attempt is not priced: its hold stays in the ledger, and
    // the next attempt persists a separate reserve before dispatch. A priced
    // attempt publishes known spend against the current hold and reserves the
    // next attempt in the same critical section (see reservePricedNextAttempt).
    // canRetryModel remains for uncapped providers only.
    const withoutOwnReserve = (list) => {
      if (billingUncertain || attemptHolds.length || !budgetHold?.reservationId) return list;
      return list.filter((e) => e?.reservationId !== budgetHold.reservationId);
    };
    const freshBurnEligibleSet = (extraSpend, extraClosures = null) => {
      const curNow = currentNow();
      const admission = readAdmissionOrNull();
      if (!admission) return new Set();
      const latestEntries = withoutOwnReserve(admission.entries);
      const rawClosures = admission.closures;
      const latestClosures = extraClosures ? { ...rawClosures, ...extraClosures } : rawClosures;
      const incremental = Math.max(0, extraSpend - settledSpendUsd);
      const withAttempt = incremental > 0 ? [...latestEntries, { at: curNow.toISOString(), provider, costUsd: incremental }] : latestEntries;
      return new Set(eligiblePacedProviders({ cfg, entries: withAttempt, closures: latestClosures, credits: resolveCredits(curNow, withAttempt), now: curNow }).eligible.map((p) => p.provider));
    };
    const canRetryModel = (extraSpend) => {
      const curNow = currentNow();
      const admission = readAdmissionOrNull();
      if (!admission) return false;
      const latestEntries = withoutOwnReserve(admission.entries);
      const latestClosures = admission.closures;
      const incremental = Math.max(0, extraSpend - settledSpendUsd);
      const withAttempt = incremental > 0 ? [...latestEntries, { at: curNow.toISOString(), provider, costUsd: incremental }] : latestEntries;
      if (!providerOpen(provider, { closures: latestClosures, entries: withAttempt, providers: cfg.providers, now: curNow }).open) return false;
      if (!isBurnTicket) return true;
      return eligiblePacedProviders({ cfg, entries: withAttempt, closures: latestClosures, credits: resolveCredits(curNow, withAttempt), now: curNow }).eligible.some((p) => p.provider === provider);
    };
    // Count every unresolved hold, including this run's primary, and persist
    // the next attempt's reserve in the same critical section that checks it.
    const reserveNextAttempt = (targetModel) => {
      try {
        return underCapLock(() => {
          const heldEntries = readEntries();
          const curNow = currentNow();
          const latestClosures = (deps.readClosures ?? readClosures)();
          const open = providerOpen(provider, { closures: latestClosures, entries: heldEntries, providers: cfg.providers, now: curNow });
          if (!open.open) return { ok: false, reason: open.reason };
          if (isBurnTicket) {
            const stillEligible = eligiblePacedProviders({
              cfg,
              entries: heldEntries,
              closures: latestClosures,
              credits: resolveCredits(curNow, heldEntries),
              now: curNow,
            }).eligible.some((p) => p.provider === provider);
            if (!stillEligible) return { ok: false, reason: "burn-useful headroom exhausted" };
          }
          const plan = planCapReservation(heldEntries, ticket.id, curNow, { allowAdditional: true });
          if (plan.unresolved) return { ok: false, reason: `unresolved monthly-cap reservation ${plan.reservationId}` };
          writeHold({
            id: ticket.id,
            lane: ticket.lane,
            repo: ticket.repo ?? null,
            provider,
            model: targetModel,
            reservation: true,
            reservationId: plan.reservationId,
            reservationMonth: plan.month,
            costUsd: GEMINI_CALL_RESERVE_USD,
          });
          return { ok: true, reservationId: plan.reservationId, costUsd: GEMINI_CALL_RESERVE_USD };
        });
      } catch {
        return { ok: false, reason: "admission unreadable" };
      }
    };
    // Publish known accumulated spend against the current hold and reserve the
    // next attempt atomically so concurrent admissions see both before dispatch.
    // When the primary is billing-uncertain, never settle budgetHold: only the
    // resolved fallback attemptHolds are reconciled, and the next reserve joins
    // attemptHolds beside the retained primary.
    const reservePricedNextAttempt = (targetModel, knownTotalSpend) => {
      try {
        return underCapLock(() => {
          const heldEntries = readEntries();
          const curNow = currentNow();
          const latestClosures = (deps.readClosures ?? readClosures)();
          const incremental = Math.max(0, knownTotalSpend - settledSpendUsd);
          const preservePrimary = billingUncertain;
          let checkEntries;
          if (preservePrimary) {
            const attemptIds = new Set(attemptHolds.map((h) => h.reservationId));
            const withoutAttempts = attemptIds.size
              ? heldEntries.filter((e) => !(e?.reservation && attemptIds.has(e.reservationId)))
              : heldEntries;
            checkEntries = incremental > 0
              ? [...withoutAttempts, { at: curNow.toISOString(), provider, costUsd: incremental }]
              : withoutAttempts;
          } else {
            const withoutOwn = budgetHold?.reservationId
              ? heldEntries.filter((e) => e?.reservationId !== budgetHold.reservationId)
              : heldEntries;
            checkEntries = incremental > 0
              ? [...withoutOwn, { at: curNow.toISOString(), provider, costUsd: incremental }]
              : withoutOwn;
          }
          const open = providerOpen(provider, { closures: latestClosures, entries: checkEntries, providers: cfg.providers, now: curNow });
          if (!open.open) return { ok: false, reason: open.reason };
          if (isBurnTicket) {
            const stillEligible = eligiblePacedProviders({
              cfg,
              entries: checkEntries,
              closures: latestClosures,
              credits: resolveCredits(curNow, checkEntries),
              now: curNow,
            }).eligible.some((p) => p.provider === provider);
            if (!stillEligible) return { ok: false, reason: "burn-useful headroom exhausted" };
          }
          if (preservePrimary) {
            let remaining = incremental;
            for (const extra of attemptHolds) {
              const slice = remaining;
              remaining = 0;
              writeHold({
                id: ticket.id,
                lane: ticket.lane,
                repo: ticket.repo ?? null,
                provider,
                model: extra.model ?? model,
                reconcilesReservationId: extra.reservationId,
                reconciled: true,
                costUsd: slice,
                ...(slice === 0 ? { error: "reconciled_zero" } : {}),
              });
            }
            attemptHolds.length = 0;
          } else {
            if (budgetHold?.reservationId) {
              writeHold({
                id: ticket.id,
                lane: ticket.lane,
                repo: ticket.repo ?? null,
                provider,
                model,
                reconcilesReservationId: budgetHold.reservationId,
                reconciled: true,
                costUsd: incremental,
                ...(incremental === 0 ? { error: "reconciled_zero" } : {}),
              });
            }
            for (const extra of attemptHolds) {
              writeHold({
                id: ticket.id,
                lane: ticket.lane,
                repo: ticket.repo ?? null,
                provider,
                model: extra.model ?? model,
                reconcilesReservationId: extra.reservationId,
                reconciled: true,
                costUsd: 0,
                error: "reconciled_zero",
              });
            }
            attemptHolds.length = 0;
          }
          const afterSettle = readEntries();
          const plan = planCapReservation(afterSettle, ticket.id, curNow, { allowAdditional: true });
          if (plan.unresolved) return { ok: false, reason: `unresolved monthly-cap reservation ${plan.reservationId}` };
          writeHold({
            id: ticket.id,
            lane: ticket.lane,
            repo: ticket.repo ?? null,
            provider,
            model: targetModel,
            reservation: true,
            reservationId: plan.reservationId,
            reservationMonth: plan.month,
            costUsd: GEMINI_CALL_RESERVE_USD,
          });
          settledSpendUsd = knownTotalSpend;
          return {
            ok: true,
            reservationId: plan.reservationId,
            costUsd: GEMINI_CALL_RESERVE_USD,
            preservePrimary,
          };
        });
      } catch {
        return { ok: false, reason: "admission unreadable" };
      }
    };
    let priorCostUsd = 0;
    let primaryModelFailure = null;
    const apiBaseOpt = pcfg.apiBaseUrl ? { apiBaseUrl: pcfg.apiBaseUrl } : {};
    const buildCallPayload = () => ({
      ...inputs,
      model,
      advisor,
      ...(reasoning ? { reasoning } : {}),
      ...(effort ? { effort } : {}),
      ...(serviceTier ? { serviceTier } : {}),
      ...(speed ? { speed } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...apiBaseOpt,
    });
    providerPhase = "dispatched";
    let result = await callInChild(provider, pcfg.keyField, currentKey.value, buildCallPayload(), deps.callFn, { cfg });
    noteBilling(result);

    const canModelFallback = !ticket.model && ((fallbackModel && fallbackModel !== model) || Boolean(serviceTier) || Boolean(speed));
    const tryModelFallback = async (spendSoFar) => {
      if (result.ok || isQuotaRefusal(result.status, result.error) || !canModelFallback || primaryModelFailure) return false;
      noteBilling(result);
      const firstSpend = result.usage ? costFromIterations(pcfg, model, result.usage, result.meta?.iterations ?? [], { serviceTier, speed }) : 0;
      const targetModel = fallbackModel ?? model;
      const knownTotal = spendSoFar + firstSpend;
      if (budgetHold?.reservationId) {
        if (usageFreeUnresolved(result)) {
          const reserved = reserveNextAttempt(targetModel);
          if (!reserved.ok) {
            decision = { ...decision, reasons: [...decision.reasons, `${model} failed (${result.status}); skipped ${targetModel}: ${reserved.reason}`] };
            return false;
          }
          attemptHolds.push(reserved);
        } else {
          const reserved = reservePricedNextAttempt(targetModel, knownTotal);
          if (!reserved.ok) {
            decision = { ...decision, reasons: [...decision.reasons, `${model} failed (${result.status}); skipped ${targetModel}: ${reserved.reason}`] };
            return false;
          }
          if (reserved.preservePrimary) attemptHolds.push(reserved);
          else budgetHold = reserved;
        }
      } else if (!canRetryModel(knownTotal)) {
        decision = { ...decision, reasons: [...decision.reasons, `${model} failed (${result.status}); skipped ${targetModel} after eligibility/closure refresh`] };
        return false;
      }
      priorCostUsd = knownTotal;
      primaryModelFailure = { model, ...(serviceTier ? { serviceTier } : {}), ...(speed ? { speed } : {}), status: result.status, costUsd: priorCostUsd, ...(billingUncertain ? { billingUncertain: true } : {}) };
      const tierLabel = serviceTier ? ` (${serviceTier})` : speed ? ` (${speed})` : "";
      decision = { ...decision, reasons: [...decision.reasons, `${model}${tierLabel} failed (${result.status}), fell back to ${targetModel}`] };
      model = targetModel;
      serviceTier = null;
      speed = null;
      try {
        providerPhase = "dispatched";
        result = await callInChild(provider, pcfg.keyField, currentKey.value, buildCallPayload(), deps.callFn, { cfg });
        noteBilling(result);
      } catch (error) {
        billingUncertain = true;
        // Preserve known spend without treating transport error text as a
        // provider response (especially a quota refusal). The original outer
        // failed:true path settles once; fallback usage remains unknown.
        // When priced spend was already published, omit costUsd so retain
        // cannot double-count it beside the next-attempt hold.
        fallbackExceptionAccounting = {
          model,
          usage: null,
          ...(settledSpendUsd > 0 ? {} : { costUsd: priorCostUsd }),
          extra: { primaryModelFailure },
        };
        throw error;
      }
      return true;
    };
    await tryModelFallback(0);

    // Same-provider multi-key rotation on quota/429 exhaustion: mark the
    // current key slot exhausted and retry with the next resolvable backup
    // (passed under the provider's standard env var so worker isolation holds).
    // Only when all slots are exhausted does the provider close below.
    // Admission refusal (reserve/canRetry refuses the backup after closure/burn
    // refresh) is NOT provider exhaustion: it settles non-terminal without
    // closeProvider so a refused admission never closes an already-closed or
    // headroom-exhausted provider a second time.
    let backupAdmissionRefused = false;
    while (!result.ok && isQuotaRefusal(result.status, result.error)) {
      const failedSpend = result.usage ? costFromIterations(pcfg, model, result.usage, result.meta?.iterations ?? [], { serviceTier, speed }) : 0;
      const accumulated = priorCostUsd + failedSpend;
      let next = null;
      for (const candidate of keySlots) {
        if (candidate === currentField || exhaustedKeySlots.includes(candidate) || unavailableKeySlots.has(candidate)) continue;
        const resolved = tryResolveBackupKey(cfg, provider, candidate, deps);
        if (!resolved) {
          unavailableKeySlots.add(candidate);
          continue;
        }
        next = { candidate, resolved };
        break;
      }
      if (!next) break;
      // Revalidate admission before dispatching the backup key: if the
      // provider closed or burn headroom was exhausted while the primary was
      // pending, never dispatch the backup. priorCostUsd is intentionally
      // left untouched on refusal so the terminal path below settles exactly
      // the known accumulated spend (priorCostUsd + this attempt = accumulated).
      // Capped runs publish known spend and reserve the next attempt atomically.
      if (budgetHold?.reservationId) {
        const reserved = reservePricedNextAttempt(model, accumulated);
        if (!reserved.ok) {
          backupAdmissionRefused = true;
          decision = { ...decision, reasons: [...decision.reasons, `skipped backup key ${next.candidate}: ${reserved.reason}`] };
          break;
        }
        if (reserved.preservePrimary) attemptHolds.push(reserved);
        else budgetHold = reserved;
      } else if (!canRetryModel(accumulated)) {
        backupAdmissionRefused = true;
        decision = { ...decision, reasons: [...decision.reasons, `skipped backup key ${next.candidate} after eligibility/closure refresh`] };
        break;
      }
      exhaustedKeySlots.push(currentField);
      priorCostUsd = accumulated;
      decision = { ...decision, reasons: [...decision.reasons, `${provider} key ${currentField} exhausted (${result.status}), rotated to ${next.candidate}`] };
      currentField = next.candidate;
      currentKey = next.resolved;
      try {
        providerPhase = "dispatched";
        result = await callInChild(provider, pcfg.keyField, currentKey.value, buildCallPayload(), deps.callFn, { cfg });
        noteBilling(result);
      } catch (error) {
        billingUncertain = true;
        fallbackExceptionAccounting = {
          model,
          usage: null,
          ...(settledSpendUsd > 0 ? {} : { costUsd: priorCostUsd }),
          extra: primaryModelFailure ? { primaryModelFailure } : undefined,
        };
        throw error;
      }
      // A rotated key may now surface a non-quota model failure; preserve the
      // same-provider model fallback on the new key.
      if (!result.ok && !isQuotaRefusal(result.status, result.error)) {
        await tryModelFallback(priorCostUsd);
      }
    }

    if (!result.ok) {
      // Spend already made before the failure still counts, including billed
      // pause_turn requests or an intra-provider primary-model attempt.
      const hasUsage = Boolean(result.usage) && typeof result.usage === "object";
      const spent = priorCostUsd + (hasUsage ? costFromIterations(pcfg, model, result.usage, result.meta?.iterations ?? [], { serviceTier, speed }) : 0);
      // status 0 (worker crash / thrown provider call) and any other result
      // without usage whose HTTP status is not a confirmed rejection may have
      // been billed. Keep the reservation until an operator reconciles it.
      // `billingUncertain` also covers an ambiguous PRIMARY attempt whose
      // result a fallback overwrote: fallback rejection/success below must
      // never settle (release) that uncertain spend.
      noteBilling(result);
      if (budgetHold?.reservationId && (billingUncertain || (!hasUsage && !billingExcluded(result)))) {
        const reason = billingUncertain && hasUsage
          ? `${provider} an earlier dispatched attempt returned no usage and may have been billed; reservation ${budgetHold.reservationId} retained pending reconciliation`
          : `${provider} status ${result.status ?? 0} returned no usage after dispatch; reservation ${budgetHold.reservationId} retained pending reconciliation`;
        const brief = writeBriefFn({ ticket, decision, model, usage: null, ...(spent > 0 ? { costUsd: spent } : {}), error: reason, keySource: currentKey.source, extra: { keySlot: currentField, ...(exhaustedKeySlots.length ? { exhaustedKeySlots: [...exhaustedKeySlots] } : {}), ...(primaryModelFailure ? { primaryModelFailure } : {}) } });
        supersedeFallbackReservations({
          id: ticket.id,
          lane: ticket.lane,
          repo: ticket.repo ?? null,
          provider,
          model,
          failed: true,
          reason,
          status: result.status ?? 0,
          usage: null,
          ...(spent > 0 ? { costUsd: spent } : {}),
          ...(billingUncertain ? { billingUncertain: true } : {}),
          ...(primaryModelFailure ? { primaryModelFailure } : {}),
        }, result);
        return { ok: false, decision, brief, reservationRetained: true, reservationId: budgetHold.reservationId };
      }

      if (backupAdmissionRefused || backupAdmissionUnreadable) {
        // Admission refused before backup dispatch (closure/burn refresh or
        // unreadable state): settle exactly the accumulated spend with a
        // non-closure ledger/brief and never call closeProviderFn. The
        // unreadable variant reports admission_unreadable so callers do not
        // misclassify it as a normal quota closure.
        const status = backupAdmissionUnreadable ? "admission_unreadable" : result.status;
        const errText = backupAdmissionUnreadable ? "admission unreadable" : result.error;
        settleLedger(refusalLedgerEntry({ ticket, provider, model, status, terminal: false, usage: result.usage ?? null, costUsd: spent, keySlot: currentField, exhaustedKeySlots: [...exhaustedKeySlots] }));
        const brief = writeBriefFn({ ticket, decision, model, usage: result.usage, costUsd: spent, error: `${provider} ${status}: ${errText}; backup admission refused after eligibility/closure refresh (no provider closure)`, keySource: currentKey.source, extra: { keySlot: currentField, backupAdmissionRefused: true, ...(backupAdmissionUnreadable ? { admissionUnreadable: true, status: "admission_unreadable" } : {}), ...(exhaustedKeySlots.length ? { exhaustedKeySlots: [...exhaustedKeySlots] } : {}), ...(unavailableKeySlots.size ? { unavailableKeySlots: [...unavailableKeySlots] } : {}), ...(primaryModelFailure ? { primaryModelFailure } : {}) } });
        return { ok: false, decision, brief, admissionRefused: true, ...(backupAdmissionUnreadable ? { status: "admission_unreadable" } : { status: "provider_closed" }) };
      }
      if (isQuotaRefusal(result.status, result.error)) {
        const until = nextRenewal(cfg, provider);
        closeProviderFn(provider, `quota refusal (${result.status})`, until);
        const latestBurnEligible = isBurnTicket ? freshBurnEligibleSet(spent, { [provider]: { reason: `quota refusal (${result.status})`, until } }) : null;
        const laneCandidates = laneProviders(cfg.lanes[ticket.lane]);
        const maxReroutes = Math.max(1, laneCandidates.length - 1);
        const hasOtherBurnProvider = !isBurnTicket || laneCandidates.some((p) => p !== provider && latestBurnEligible.has(p));
        const terminal = refusalIsTerminal({ attempt, ticket, maxReroutes }) || !hasOtherBurnProvider;
        // Exactly one ledger record per refused attempt; the terminal one also
        // carries the error status so the monthly report counts it once.
        settleLedger(refusalLedgerEntry({ ticket, provider, model, status: result.status, terminal, usage: result.usage ?? null, costUsd: spent, keySlot: currentField, exhaustedKeySlots: [...exhaustedKeySlots] }));
        if (!terminal) return runTicket(ticket, { attempt: attempt + 1, deps });
        const brief = writeBriefFn({ ticket, decision, model, usage: result.usage, costUsd: spent, error: `${provider} ${result.status}: ${result.error}`, keySource: currentKey.source, extra: { keySlot: currentField, ...(exhaustedKeySlots.length ? { exhaustedKeySlots: [...exhaustedKeySlots] } : {}), ...(unavailableKeySlots.size ? { unavailableKeySlots: [...unavailableKeySlots] } : {}), ...(primaryModelFailure ? { primaryModelFailure } : {}) } });
        return { ok: false, decision, brief };
      }
      const brief = writeBriefFn({ ticket, decision, model, usage: result.usage, costUsd: spent, error: `${provider} ${result.status}: ${result.error}`, keySource: currentKey.source, extra: { keySlot: currentField, ...(exhaustedKeySlots.length ? { exhaustedKeySlots: [...exhaustedKeySlots] } : {}), ...(primaryModelFailure ? { primaryModelFailure } : {}) } });
      settleLedger({ id: ticket.id, lane: ticket.lane, repo: ticket.repo ?? null, provider, model, ...(serviceTier ? { serviceTier } : {}), ...(speed ? { speed } : {}), ...(thinkingLevel ? { thinkingLevel } : {}), error: result.status, usage: result.usage ?? null, costUsd: spent, keySlot: currentField, ...(exhaustedKeySlots.length ? { exhaustedKeySlots: [...exhaustedKeySlots] } : {}) });
      return { ok: false, decision, brief };
    }
    if (result.jsonError) {
      // Schema mode but the text did not parse (e.g. max_tokens): surface it as
      // an error brief with the raw text, never as a broken "success".
      const spent = priorCostUsd + costFromIterations(pcfg, model, result.usage, result.meta?.iterations ?? [], { serviceTier, speed });
      const brief = writeBriefFn({ ticket, decision, model, usage: result.usage, costUsd: spent, error: `${result.jsonError} (stop_reason ${result.meta?.stopReason ?? "unknown"}); raw text follows\n\n${result.text}`, keySource: currentKey.source, extra: { keySlot: currentField, ...(billingUncertain ? { billingUncertain: true } : {}), ...(primaryModelFailure ? { primaryModelFailure } : {}) } });
      const jsonEntry = { id: ticket.id, lane: ticket.lane, repo: ticket.repo ?? null, provider, model, ...(serviceTier ? { serviceTier } : {}), ...(speed ? { speed } : {}), ...(thinkingLevel ? { thinkingLevel } : {}), error: "json", usage: result.usage, costUsd: spent, keySlot: currentField, ...(billingUncertain ? { billingUncertain: true } : {}) };
      if (budgetHold?.reservationId && billingUncertain) {
        const reservationId = budgetHold.reservationId;
        supersedeFallbackReservations(jsonEntry, result);
        return { ok: false, decision, brief, reservationRetained: true, reservationId };
      }
      settleLedger({ ...jsonEntry, costUsd: spent });
      return { ok: false, decision, brief };
    }

    const iterations = result.meta?.iterations ?? [];
    const costUsd = priorCostUsd + costFromIterations(pcfg, model, result.usage, iterations, { serviceTier, speed });
    const advisorUsage = iterations.filter((it) => it.kind === "advisor_message").reduce((a, it) => ({ input: a.input + it.input, output: a.output + it.output }), { input: 0, output: 0 });
    const extra = { advisor, advisorCalls: result.meta?.advisorCalls ?? 0, advisorUsage: advisor ? advisorUsage : null, searches: result.meta?.searches ?? 0, keySlot: currentField, ...(exhaustedKeySlots.length ? { exhaustedKeySlots: [...exhaustedKeySlots] } : {}), ...(serviceTier ? { serviceTier } : {}), ...(speed ? { speed } : {}), ...(thinkingLevel ? { thinkingLevel } : {}), ...(profile.urgentBurnActive ? { urgentBurnProfile: true } : {}), iterations, rawUsage: result.meta?.rawUsage ?? null, ...(primaryModelFailure ? { primaryModelFailure } : {}), ...(gate ? { ...gate.meta, doNotRepeat: gate.doNotRepeat.length } : {}) };
    const successEntry = { id: ticket.id, lane: ticket.lane, repo: ticket.repo ?? null, provider, model, usage: result.usage, costUsd, keySource: currentKey.source, keySlot: currentField, ...(exhaustedKeySlots.length ? { exhaustedKeySlots: [...exhaustedKeySlots] } : {}), advisor: extra.advisor, advisorCalls: extra.advisorCalls, ...(serviceTier ? { serviceTier } : {}), ...(speed ? { speed } : {}), ...(thinkingLevel ? { thinkingLevel } : {}), ...(profile.urgentBurnActive ? { urgentBurnProfile: true } : {}), ...(primaryModelFailure ? { fallbackFromModel: primaryModelFailure.model } : {}), ...(billingUncertain ? { billingUncertain: true } : {}) };
    const retainedReservationId = budgetHold?.reservationId && billingUncertain ? budgetHold.reservationId : null;
    if (retainedReservationId) supersedeFallbackReservations(successEntry, result);
    else settleLedger({ ...successEntry, costUsd });
    const brief = writeBriefFn({ ticket, decision, model, usage: result.usage, costUsd, text: result.json ? null : result.text, json: result.json ?? null, keySource: currentKey.source, extra });
    if (gate?.tokens) writeDiffTokens(brief.dir, gate.tokens);
    const meta = { id: ticket.id, lane: ticket.lane, provider, model, costUsd };
    let prComment = null;
    try {
      if (deps.postComment) prComment = await deps.postComment(cfg, ticket, meta, brief.dir);
      else if (process.env.ORACLE_PR_COMMENTS === "1") prComment = postToPr(ticket, meta, brief.dir);
      else if (cfg.comments?.enabled) prComment = await postAsApp(cfg, ticket, meta, brief.dir);
    } catch (e) {
      // The run is already settled. Optional posting must not flip it to failed.
      const postError = String(e?.message ?? e).split("\n")[0];
      prComment = { error: postError };
      // Costless on purpose: the success line already holds the billed cost.
      // Kept off one line so the billed-ledger source scan does not treat it as spend.
      try {
        appendLedger({
          id: ticket.id,
          lane: ticket.lane,
          repo: ticket.repo ?? null,
          provider,
          postError,
          optionalPostFailed: true,
        });
      } catch { /* success line already stands */ }
    }
    if (prComment?.url) {
      try {
        const metaPath = brief?.dir ? join(brief.dir, "meta.json") : null;
        if (metaPath && existsSync(metaPath) && !deps.updateMeta) {
          const cur = JSON.parse(readFileSync(metaPath, "utf8"));
          writeFileSync(metaPath, JSON.stringify({ ...cur, read: true, announced: true, prComment: prComment.url }, null, 2));
        } else {
          updateMetaFn(ticket.id, { read: true, announced: true, prComment: prComment.url });
        }
      } catch {}
    }
    return { ok: true, decision, model, usage: result.usage, costUsd, brief, prComment, ...(retainedReservationId ? { reservationRetained: true, reservationId: retainedReservationId } : {}) };
  } catch (e) {
    // Anything that threw before or around the provider call still leaves a
    // brief and a ledger line, so the failure is visible in the next session.
    const msg = `run failed before completion: ${String(e?.message ?? e).split("\n")[0]}`;
    const brief = writeBriefFn({ ticket, decision, error: msg, ...(fallbackExceptionAccounting ?? {}) });
    const { extra: _extra, ...accounting } = fallbackExceptionAccounting ?? {};
    const failedEntry = { id: ticket.id, lane: ticket.lane, repo: ticket.repo ?? null, provider: decision.provider ?? null, failed: true, reason: msg, ...accounting };
    const preSubmit = providerPhase === "pre-submit" || e?.preSubmit === true;
    if (budgetHold?.reservationId && (!preSubmit || billingUncertain)) {
      retainReservation(failedEntry);
      return { ok: false, decision, brief, reservationRetained: true, reservationId: budgetHold.reservationId };
    }
    if (budgetHold?.reservationId && typeof failedEntry.costUsd !== "number") failedEntry.costUsd = 0;
    settleLedger(failedEntry);
    return { ok: false, decision, brief };
  }
}

// Post the brief on the open PR for the ticket's repo and branch, if any.
// Soft-fails: a missing PR or gh error never fails the run.
function postToPr(ticket, meta, briefDir) {
  if (!ticket.repo) return null;
  try {
    const head = execFileSync("gh", ["pr", "view", "--json", "number,url", "--jq", ".number"], { cwd: ticket.repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (!head) return null;
    const body = formatPrComment(meta, readFileSync(join(briefDir, "brief.md"), "utf8"));
    const url = execFileSync("gh", ["pr", "comment", head, "--body", body], { cwd: ticket.repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    appendLedger({ id: ticket.id, lane: ticket.lane, repo: ticket.repo, prComment: url });
    return { pr: Number(head), url };
  } catch (e) {
    return { error: String(e.message).split("\n")[0] };
  }
}

// Post as the api-oracle GitHub App on the PR a ticket names. Only for the
// configured lanes, only for trusted authors when so configured, never with
// the owner's login. Soft-fails and records the reason.
// Live facts for the final-effect guard, read with the owner's gh (reads
// only; the POST itself uses the App token). A failed lookup yields null so
// the guard refuses instead of guessing.
function liveFacts(ticket) {
  const gh = (args) => JSON.parse(execFileSync("gh", args, { encoding: "utf8", timeout: 30_000 }));
  let pr = null, run = null, comments = null;
  try { pr = prFactsFrom(gh(["pr", "view", String(ticket.pr), "--repo", ticket.ghRepo, "--json", "number,state,author,headRefOid,headRepository,headRepositoryOwner,labels"]), ticket.ghRepo); } catch { pr = null; }
  if (ticket.runId) { try { run = runFactsFrom(gh(["api", `repos/${ticket.ghRepo}/actions/runs/${ticket.runId}`])); } catch { run = null; } }
  // pr-audit (and every other PR comment lane) must see live comments too.
  // A 201 whose body never parsed cannot be recovered if this list stays empty.
  if (ticket.ghRepo && ticket.pr) {
    try {
      const rawComments = gh(["api", "--paginate", "--slurp", `repos/${ticket.ghRepo}/issues/${ticket.pr}/comments?per_page=100`]);
      comments = Array.isArray(rawComments) ? rawComments.flat() : [];
    } catch { comments = []; }
  }
  return { pr, run, comments };
}

// Provider answered with a rejection, so the call was not accepted. status 0
// is the worker's catch-all and is not in this set.
const CONFIRMED_PRE_ACCEPTANCE_STATUS = new Set([400, 401, 402, 403, 404, 422, 429]);

function billingExcluded(result) {
  if (result?.preSubmit === true) return true;
  if (isQuotaRefusal(result?.status, result?.error)) return true;
  return CONFIRMED_PRE_ACCEPTANCE_STATUS.has(Number(result?.status));
}

function usageFreeUnresolved(result) {
  return Boolean(result) && !(result.usage && typeof result.usage === "object") && !billingExcluded(result);
}

const PRE_SEND_NETWORK_CODES = new Set(["ENOTFOUND", "ECONNREFUSED", "EHOSTUNREACH", "EAI_AGAIN"]);

function errorChain(error) {
  const chain = [];
  const seen = new Set();
  let cur = error;
  while (cur && typeof cur === "object" && !seen.has(cur) && chain.length < 6) {
    seen.add(cur);
    chain.push(cur);
    cur = cur.cause;
  }
  return chain;
}

function chainCodes(error) {
  return errorChain(error).map((item) => item?.code).filter((code) => typeof code === "string" && code);
}

// A POST whose response never came back may still have created the comment.
// Confirmed pre-send failures (DNS, connection refused) and confirmed 4xx
// stay releasable. Body reads, JSON parse failures, cause-chain resets, and
// GitHub 5xx do not.
function isAmbiguousPostAck(error) {
  if (error?.preSend === true || error?.phase === "pre-send") return false;
  if (error?.ambiguousAck === true || error?.postAckLost === true) return true;
  const status = Number(error?.status);
  const confirmedRejection = Number.isFinite(status) && status >= 400 && status < 500 && status !== 408 && status !== 429;
  // Headers already proved a 4xx rejection. A later socket error on the body
  // does not make that rejection ambiguous.
  if (confirmedRejection && (error?.phase === "body" || error?.phase === "response" || error?.phase === "parse")) return false;
  if (error?.phase === "body" || error?.phase === "parse") return true;
  if (error?.name === "SyntaxError" || errorChain(error).some((item) => item?.name === "SyntaxError")) return true;
  const codes = chainCodes(error);
  if (codes.length > 0 && codes.every((code) => PRE_SEND_NETWORK_CODES.has(code))) return false;
  for (const item of errorChain(error)) {
    const code = String(item?.code ?? "");
    if (["ETIMEDOUT", "ECONNRESET", "ECONNABORTED", "ENETUNREACH", "EPIPE", "ABORT_ERR"].includes(code) || code.startsWith("UND_ERR")) return true;
    if (item?.name === "AbortError" || item?.name === "TimeoutError") return true;
    const status = Number(item?.status);
    if (status === 0 || status === 408 || status === 429 || (status >= 500 && status <= 599)) return true;
  }
  const msg = String(error?.message ?? error ?? "");
  if (/GitHub POST \S+ -> (408|429|5\d\d)\b/.test(msg)) return true;
  return /timeout|timed out|econnreset|socket hang up|fetch failed|network error|\baborted\b/i.test(msg);
}

function postedBriefUrl(comments, ticketId) {
  if (!Array.isArray(comments) || !ticketId) return null;
  const marker = `${PR_MARKER} ${ticketId} -->`;
  for (const c of comments) {
    if (String(c?.body ?? "").includes(marker)) return c.html_url ?? c.url ?? null;
  }
  return null;
}

async function lookupPostedBrief(live, ticket) {
  try {
    const facts = await live(ticket);
    if (!facts || !Array.isArray(facts.comments)) return { url: null };
    return { url: postedBriefUrl(facts.comments, ticket.id) };
  } catch {
    return { url: null };
  }
}

// Post a brief on its PR as the App. The guard decides on live facts and
// reserves a daily comment-quota slot atomically before any credential is read
// or token minted; a refusal is ledgered with its reason and nothing is sent.
// deps lets a test record effects.
export async function postAsApp(cfg, ticket, meta, briefDir, deps = {}) {
  const live = deps.live ?? liveFacts;
  const credentials = deps.credentials ?? (() => ({ appId: resolveField(cfg, cfg.comments.appIdField).value, pem: resolveField(cfg, cfg.comments.appPrivateKeyField).value }));
  const mint = deps.mint ?? installationToken;
  const post = deps.post ?? commentOnPr;
  const ledger = deps.ledger ?? appendLedger;
  const entries = deps.entries ?? (deps.ledger ? () => [] : readLedger);
  const nowFn = typeof deps.now === "function" ? deps.now : deps.now ? () => deps.now : () => new Date();
  const quotasFile = deps.quotasFile !== undefined ? deps.quotasFile : (deps.ledger || deps.entries ? null : QUOTAS_FILE);
  const memoryStore = deps.quotaStore ?? (quotasFile ? null : memoryQuotaStoreFor(deps.entries ?? deps.ledger ?? cfg));
  if (!postEligible(cfg, ticket)) return null;
  if (!deps.mint && !deps.post && !(deps.apiBase && isLoopbackUrl(deps.apiBase))) {
    assertLiveConfig(cfg, { kind: "github-write", targetRepo: ticket?.ghRepo ?? null, apiBaseUrl: deps.apiBase ?? null });
  }
  const { pr, run, comments } = live(ticket);
  let body = null;
  try { body = formatPrComment(meta, readFileSync(join(briefDir, "brief.md"), "utf8")); } catch {}
  const pre = postDecision({ cfg: { ...cfg, comments: { ...cfg.comments, dailyCap: undefined } }, ticket, pr, run, postedToday: 0, existingComments: comments ?? null, body });
  if (!pre.allowed) {
    ledger({ id: ticket.id, lane: ticket.lane, repo: null, ghRepo: ticket.ghRepo ?? null, pr: ticket.pr ?? null, postGuard: "refused", why: pre.why ?? null });
    return { skipped: pre.why };
  }
  const slot = reserveDailyQuota({
    kind: "comments",
    cap: cfg.comments?.dailyCap,
    label: "daily comment cap",
    countCompleted: (at) => commentsPostedToday(entries(), at),
    now: nowFn,
    quotasFile,
    memoryStore,
    ...(deps.pid !== undefined ? { pid: deps.pid } : {}),
    ...(deps.isAlive !== undefined ? { isAlive: deps.isAlive } : {}),
  });
  if (!slot.ok) {
    const why = `daily comment cap: ${slot.used} of comments.dailyCap ${cfg.comments.dailyCap} posted today`;
    ledger({ id: ticket.id, lane: ticket.lane, repo: null, ghRepo: ticket.ghRepo ?? null, pr: ticket.pr ?? null, postGuard: "refused", why });
    return { skipped: why };
  }
  let committed = false;
  let postAttempted = false;
  const refuse = (why) => {
    ledger({ id: ticket.id, lane: ticket.lane, repo: null, ghRepo: ticket.ghRepo ?? null, pr: ticket.pr ?? null, postGuard: "refused", why });
    return { skipped: why };
  };
  try {
    const { appId, pem } = credentials();
    const { token } = await mint({ appId, privateKeyPem: pem, ghRepo: ticket.ghRepo, slug: appSlug(cfg), ...(deps.apiBase ? { apiBase: deps.apiBase } : {}) });
    const commentBody = body ?? formatPrComment(meta, readFileSync(join(briefDir, "brief.md"), "utf8"));
    const recheck = slot.revalidate();
    if (!recheck.ok) {
      const why = recheck.lost
        ? "daily comment cap: reservation no longer active before POST"
        : `daily comment cap: ${recheck.used} of comments.dailyCap ${cfg.comments.dailyCap} posted today`;
      return refuse(why);
    }
    // Final eligibility verification immediately before the HTTP POST: the
    // PR can close, its author can lose trust, or its CI head can move while
    // the token is minting (or the quota slot is revalidated). The earlier
    // approval is not permission to post against that stale snapshot, so
    // re-read live facts and re-run postDecision (trusted-author and
    // run-head-vs-PR-head checks included) as the last gate before POST.
    let fresh;
    try { fresh = await live(ticket); } catch (e) {
      return refuse(`PR state recheck failed before POST: ${String(e?.message ?? e).split("\n")[0]}`);
    }
    const bound = postDecision({
      cfg: { ...cfg, comments: { ...cfg.comments, dailyCap: undefined } },
      ticket,
      pr: fresh?.pr ?? null,
      run: fresh?.run ?? null,
      postedToday: 0,
      existingComments: fresh?.comments ?? null,
      body: commentBody,
    });
    if (!bound.allowed) return refuse(bound.why ?? "PR no longer eligible");
    ledger({ id: ticket.id, lane: ticket.lane, repo: null, ghRepo: ticket.ghRepo ?? null, pr: ticket.pr ?? null, postGuard: "allowed", why: null });
    postAttempted = true;
    const url = await post({ token, ghRepo: ticket.ghRepo, number: ticket.pr, body: commentBody, ...(deps.apiBase ? { apiBase: deps.apiBase } : {}) });
    slot.commit(() => ledger({ id: ticket.id, lane: ticket.lane, repo: null, prComment: url, as: appBot(cfg) }));
    committed = true;
    return { pr: ticket.pr, url };
  } catch (e) {
    const message = String(e?.message ?? e).split("\n")[0];
    if (postAttempted) {
      const found = await lookupPostedBrief(live, ticket);
      // Lost acknowledgement: keep the daily slot. A definite failure still
      // keeps it when the comment is already on the PR.
      if (found.url || isAmbiguousPostAck(e)) {
        const url = found.url ?? `unacked:${ticket.ghRepo}#${ticket.pr}:${ticket.id}`;
        slot.commit(() => ledger({
          id: ticket.id,
          lane: ticket.lane,
          repo: null,
          ghRepo: ticket.ghRepo ?? null,
          pr: ticket.pr ?? null,
          prComment: url,
          as: appBot(cfg),
          postAck: found.url ? "recovered" : "lost",
        }));
        committed = true;
        if (found.url) return { pr: ticket.pr, url: found.url, recovered: true };
        return { error: message, quotaHeld: true };
      }
    }
    return { error: message };
  } finally {
    if (!committed) slot.release();
  }
}
