import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { providerKeyFields } from "../keys.mjs";
import { closeProvider, isQuotaRefusal, pricesFor, priceUsd, readClosures, speedMultiplierFor } from "../ledger.mjs";
import { providerOpen } from "../router.mjs";
import { keySlotsForProvider, nextRenewal, tryResolveBackupKey } from "../run.mjs";
import { isSecretRuleFamily } from "../threads/redact.mjs";
import {
  callWorkerChild, resolveRoundtableSeats, resolveRoundtableTimeoutMs,
  roundtableCost, roundtableProfile, screen, ScreenRejection,
} from "./core.mjs";
import { hash, processStart } from "./converge-state.mjs";
import { callSubFallbackChild, sanitizeSubAuthLabel, subFallbackEnv, subFallbackSpec } from "./sub-fallback.mjs";

export const MAX_REGISTER = 12 * 1024;
export const MAX_POSITION = 20 * 1024;
// SYNTH composes 3 R1 decision lists + 3 R2 critiques (<= 6 * MAX_POSITION)
// plus system instructions, JSON schema, and framing.
const STEP_HEADROOM = 6 * MAX_POSITION + 16 * 1024;
const MAX_INPUT = 200 * 1024;
export const MAX_FACTS = MAX_INPUT - STEP_HEADROOM;
const DEFAULT_CONVERGE_MAX_OUTPUT = 24_576;
const MAX_ALLOWED_OUTPUT = 128_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const FRAMING = 1024;

function resolveConvergeMaxTokens(rcfg = {}, provider = null, profile = null) {
  const pick = v => (Number.isSafeInteger(v) && v > 0 && v <= MAX_ALLOWED_OUTPUT ? v : null);
  return (
    pick(provider ? rcfg?.convergeProviderMaxTokens?.[provider] : null)
    ?? pick(profile?.convergeMaxTokens)
    ?? pick(rcfg?.convergeMaxTokens)
    ?? pick(provider ? rcfg?.providerMaxTokens?.[provider] : null)
    ?? pick(profile?.maxTokens)
    ?? pick(rcfg?.maxTokens)
    ?? DEFAULT_CONVERGE_MAX_OUTPUT
  );
}

export class Halt extends Error {
  constructor(status, reason, details = null) {
    super(reason);
    this.status = status;
    if (details) this.details = details;
  }
}

function profileHashFor(cfg, provider, maxTokens, slots, model = null) {
  const pcfg = cfg.providers[provider];
  return hash([roundtableProfile(cfg, provider, model), maxTokens, pcfg.apiBaseUrl, slots]);
}

export function panelSlotsFor(cfg, provider, pinnedMember = null, { entries = null, now = new Date() } = {}) {
  const configured = providerKeyFields(cfg, provider);
  if (pinnedMember && provider === "gemini") {
    const seatModel = pinnedMember.seatSource === "override" ? pinnedMember.model : null;
    const legacy = [cfg.providers[provider].keyField];
    if (
      pinnedMember.profileHash !== profileHashFor(cfg, provider, pinnedMember.maxTokens, configured, seatModel)
      && pinnedMember.profileHash === profileHashFor(cfg, provider, pinnedMember.maxTokens, legacy, seatModel)
    ) {
      return legacy;
    }
  }
  return keySlotsForProvider(cfg, provider, { entries, now });
}

export function isCompatiblePanel(pinnedPanel, cfg, { resume = false, seatModels = null } = {}) {
  let current;
  try { current = panelFor(cfg, seatModels); } catch { return false; }
  if (hash(pinnedPanel) === hash(current)) return true;
  if (!resume || !Array.isArray(pinnedPanel) || pinnedPanel.length !== current.length) return false;
  return current.every((expected, i) => {
    const actual = pinnedPanel[i];
    if (!actual || typeof actual !== "object") return false;
    if (hash(actual) === hash(expected)) return true;
    // Narrow compatibility path: pre-upgrade runs pinned Gemini's profileHash
    // with only [GEMINI_API_KEY]. Preserve every other pinned field (model,
    // tier, prices, multiplier, timeout, maxTokens, apiBaseUrl) and keep the
    // resumed run restricted to [GEMINI_API_KEY] via panelSlotsFor.
    if (expected.provider !== "gemini") return false;
    const seatModel = expected.seatSource === "override" ? expected.model : null;
    const legacyHash = profileHashFor(cfg, "gemini", expected.maxTokens, [cfg.providers.gemini.keyField], seatModel);
    return hash(actual) === hash({ ...expected, profileHash: legacyHash });
  });
}

// Canonical panels keep their pre-override shape (and hash) so in-flight runs
// still resume; only explicitly overridden seats carry seatSource.
export function panelFor(cfg, seatModels = null) {
  return resolveRoundtableSeats(cfg, { seatModels }).map(({ provider, model: seatModel, source }) => {
    const pcfg = cfg.providers[provider];
    const profile = roundtableProfile(cfg, provider, seatModel);
    const { model, serviceTier, speed, reasoning, effort, thinkingLevel } = profile;
    const prices = pricesFor(pcfg, model);
    if (![prices.input, prices.output].every(n => Number.isFinite(n) && n > 0)) {
      throw new Error("converge: missing panel prices");
    }
    const timeoutMs = resolveRoundtableTimeoutMs({ rcfg: cfg.roundtable, provider, profile });
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1) {
      throw new Error("converge: invalid provider deadline");
    }
    const maxTokens = resolveConvergeMaxTokens(cfg.roundtable, provider, profile);
    return {
      provider, model, serviceTier, speed, reasoning, effort, thinkingLevel,
      timeoutMs, maxTokens, prices, multiplier: speedMultiplierFor(pcfg, profile),
      profileHash: profileHashFor(cfg, provider, maxTokens, providerKeyFields(cfg, provider), seatModel),
      ...(source === "override" ? { seatSource: "override" } : {}),
    };
  });
}

export function panelSeats(panel = []) {
  const seats = panel.map(({ provider, model, seatSource }) => ({ provider, model, source: seatSource ?? "canonical" }));
  return { seatRoster: seats.some(s => s.source === "override") ? "override" : "canonical", seats };
}

// Reserve one input token per UTF-8 byte, including schema, plus framing.
// No tools, cache writes, continuations or extra server turns in this mode.
function reserve(member, tokens) {
  return +(priceUsd(member.prices, { input: tokens, output: member.maxTokens }) * member.multiplier).toFixed(9);
}

// Typical single-call cost estimate (~3.5 UTF-8 bytes/token input, ~35% output fill)
// used only for operator budget guidance (never relaxes hard wave reservations).
function typicalCallUsd(member, bytesEstimate) {
  const input = Math.ceil(bytesEstimate / 3.5);
  const output = Math.ceil(member.maxTokens * 0.35);
  return priceUsd(member.prices, { input, output }) * member.multiplier;
}

export function budgetPlan({ panel, maxRounds, facts }, maxUsd) {
  const factsBytes = Buffer.byteLength(JSON.stringify(facts));
  const maxStepTokens = factsBytes + STEP_HEADROOM;
  const cap = tokens => Math.min(tokens, maxStepTokens);
  const r1Tokens = cap(FRAMING + factsBytes + 2048);
  const r1CompressTokens = cap(FRAMING + factsBytes + MAX_OUTPUT_BYTES + 4096);
  const r2Tokens = cap(FRAMING + factsBytes + 3 * MAX_POSITION + 2048);
  // Concurrent R2 compression waves carry up to 3 peer proposals plus each
  // panelist's previousDraft (bounded by makeJob at factsBytes + STEP_HEADROOM).
  const r2CompressTokens = maxStepTokens;
  const synthTokens = cap(FRAMING + factsBytes + 6 * MAX_POSITION + 4096);
  const synthCompressTokens = cap(FRAMING + factsBytes + MAX_OUTPUT_BYTES + 4096);
  const ratifyTokens = cap(FRAMING + factsBytes + MAX_REGISTER + 4096);
  const patchTokens = cap(FRAMING + factsBytes + 4 * MAX_REGISTER + 4096);
  const patchCompressTokens = cap(FRAMING + factsBytes + 4 * MAX_REGISTER + MAX_OUTPUT_BYTES + 4096);
  const sum = xs => xs.reduce((a, b) => a + b, 0);
  const waveReserve = tokens => sum(panel.map(m => reserve(m, tokens)));
  const firstWaveWorstCaseUsd = +waveReserve(r1Tokens).toFixed(9);
  const r1CompressWaveUsd = +waveReserve(Math.max(r1Tokens, r1CompressTokens)).toFixed(9);
  const r2WaveWorstCaseUsd = +waveReserve(r2Tokens).toFixed(9);
  const r2CompressWaveUsd = +waveReserve(Math.max(r2Tokens, r2CompressTokens)).toFixed(9);
  const ratifyWaveWorstCaseUsd = +waveReserve(ratifyTokens).toFixed(9);
  const peakWaveWorstCaseUsd = +Math.max(
    firstWaveWorstCaseUsd, r1CompressWaveUsd,
    r2WaveWorstCaseUsd, r2CompressWaveUsd,
    ratifyWaveWorstCaseUsd,
  ).toFixed(9);
  const ratifyRounds = Math.max(1, maxRounds - 2);
  const patchRounds = Math.max(0, maxRounds - 3);
  // Up to 2 non-quota attempts per panelist wave (normal + retry/compress);
  // all 3 editors per SYNTH/PATCH with up to 2 attempts each (normal + compress).
  const synthEditorsUsd = waveReserve(synthTokens);
  const synthRetryEditorsUsd = waveReserve(Math.max(synthTokens, synthCompressTokens));
  const patchEditorsUsd = waveReserve(patchTokens);
  const patchRetryEditorsUsd = waveReserve(Math.max(patchTokens, patchCompressTokens));
  const worstCaseUsd = +(
    firstWaveWorstCaseUsd + r1CompressWaveUsd
    + r2WaveWorstCaseUsd + r2CompressWaveUsd
    + 2 * ratifyRounds * ratifyWaveWorstCaseUsd
    + synthEditorsUsd + synthRetryEditorsUsd
    + patchRounds * (patchEditorsUsd + patchRetryEditorsUsd)
  ).toFixed(9);
  // Typical single-pass spend across R1, R2, 1 average SYNTH editor, ratifyRounds,
  // and patchRounds average PATCH editors, plus peak-wave reservation headroom so
  // the final wave does not prematurely halt with budget_exhausted.
  const avg = xs => xs.length ? sum(xs) / xs.length : 0;
  const typicalWave = tokens => sum(panel.map(m => typicalCallUsd(m, tokens)));
  const typicalEditor = tokens => avg(panel.map(m => typicalCallUsd(m, tokens)));
  const estimatedTypicalUsd = +(
    typicalWave(r1Tokens) + typicalWave(r2Tokens)
    + typicalEditor(synthTokens)
    + ratifyRounds * typicalWave(ratifyTokens)
    + patchRounds * typicalEditor(patchTokens)
  ).toFixed(4);
  const recommendedMaxUsd = Math.max(
    Math.ceil(peakWaveWorstCaseUsd * 1.5),
    Math.ceil(estimatedTypicalUsd * 1.2 + peakWaveWorstCaseUsd),
  );
  return {
    maxUsd,
    worstCaseUsd,
    firstWaveWorstCaseUsd,
    peakWaveWorstCaseUsd,
    estimatedTypicalUsd,
    recommendedMaxUsd,
  };
}

export function preview({ panel, maxRounds, facts }, maxUsd, { subFallback = true } = {}) {
  const plan = budgetPlan({ panel, maxRounds, facts }, maxUsd);
  return {
    dryRun: true, maxRounds, maxUsd, subFallback,
    ...panelSeats(panel),
    panel: panel.map(({ provider, model, timeoutMs, maxTokens }) => ({ provider, model, timeoutMs, maxTokens })),
    worstCaseUsd: plan.worstCaseUsd,
    firstWaveWorstCaseUsd: plan.firstWaveWorstCaseUsd,
    peakWaveWorstCaseUsd: plan.peakWaveWorstCaseUsd,
    estimatedTypicalUsd: plan.estimatedTypicalUsd,
    recommendedMaxUsd: plan.recommendedMaxUsd,
  };
}

function makeJob({ state, evidence, cfg }, phase, { provider, system, user, schema }, slot = `${phase}:${provider}`) {
  const member = evidence.panel.find(m => m.provider === provider);
  const { model, serviceTier, speed, reasoning, effort, thinkingLevel, maxTokens, timeoutMs } = member;
  const payload = {
    model, serviceTier, speed, reasoning, effort, thinkingLevel, maxTokens, timeoutMs,
    system, user: JSON.stringify(user), schema, singleShot: true, apiBaseUrl: cfg.providers[provider].apiBaseUrl,
  };
  const tokens = FRAMING + Buffer.byteLength(system) + Buffer.byteLength(payload.user) + Buffer.byteLength(JSON.stringify(schema));
  if (tokens > Buffer.byteLength(JSON.stringify(evidence.facts)) + STEP_HEADROOM) throw new Halt("incomplete", "context limit");
  const inputHash = hash(payload);
  const { inputs } = state.checkpoint;
  if (inputs[slot] && inputs[slot] !== inputHash) throw new Error("converge: input hash mismatch");
  inputs[slot] = inputHash;
  return { slot, phase, provider, member, payload, inputHash, worstCaseUsd: reserve(member, tokens) };
}

export function jobTokensFit(facts, { system, user, schema }) {
  const tokens = FRAMING + Buffer.byteLength(system) + Buffer.byteLength(JSON.stringify(user)) + Buffer.byteLength(JSON.stringify(schema));
  return tokens <= Buffer.byteLength(JSON.stringify(facts)) + STEP_HEADROOM;
}

// Only fixed codes and names from the local schema may describe rejected output.
// Never journal parser errors, rejected text, or model-supplied field names.
const corrections = {
  invalid_json: "Return one valid JSON object with double-quoted keys, no trailing commas, commentary or fences.",
  null_json: "Return a complete JSON object, never null.",
  output_too_large: "Shorten the response to fit the stated byte limit including JSON syntax.",
  phase_too_large: "Keep the complete response under the phase byte limit.",
  truncated: "The response was cut off. Use shorter values and finish the JSON object.",
  thinking_budget_exhausted: "Use less reasoning and reserve enough tokens for the complete JSON object.",
  schema_invalid: "Match every required field and type exactly. Omit extra fields, placeholders and commentary.",
  phase_invalid: "Recheck the phase requirements, including any required nonempty lists, IDs and candidate hash.",
  provider_error: "Return a complete response matching the requested schema.",
  serialization_failed: "Return a simple, shallow JSON object.",
  unknown_output: "Return a concise, complete JSON object matching the schema.",
};

const schemaHints = {
  missing_field: "Include every required field.",
  wrong_type: "Use the required JSON type.",
  wrong_item_type: "Check the type of every array item.",
  blank: "Replace blank or whitespace-only strings with meaningful text.",
  placeholder_or_leak: "Replace placeholders or draft reasoning with final content.",
  invalid_choice: "Use an allowed choice exactly.",
  invalid_variant: "Match one complete item schema.",
  extra_field: "Remove fields outside the schema.",
};

function expectedShape(field, schema) {
  if (!field) return "Return one JSON object with exactly the required fields.";
  const spec = schema.properties[field];
  if (spec.enum) return `Return ${field} as one of ${spec.enum.join(" or ")}.`;
  if (spec.type === "string") return `Return ${field} as one meaningful plain string.`;
  if (spec.items.type !== "string") return `Return ${field} as an array of objects matching the item schema.`;
  const nonempty = ["decisions", "acceptanceCriteria", "revisions"].includes(field);
  return `Return ${field} as ${nonempty ? "a nonempty" : "an"} array of meaningful plain strings.`;
}

// Apply the same allowlist before settlement and when rendering a replay.
// Older screen_rejected entries have neither field.
function screenDetails({ screenPass, screenRule }) {
  if (screenPass !== "serialized" && screenPass !== "string_value") return null;
  return { screenPass, screenRule: isSecretRuleFamily(screenRule) ? screenRule : "screen_error" };
}

function readOutput(res) {
  if (res.errorCode === "thinking_budget_exhausted") return { outputIssue: "thinking_budget_exhausted" };
  if (["MAX_TOKENS", "max_tokens", "max_output_tokens", "CONTINUATION"].includes(res.meta?.stopReason) ||
      res.errorCode === "max_tokens_truncated") return { outputIssue: "truncated" };
  if (res.errorCode) return { outputIssue: "provider_error" };
  if (res.json === null && res.text == null) return { outputIssue: "null_json" };
  let output, raw;
  try { output = res.json ?? JSON.parse(res.text); }
  catch { return { outputIssue: "invalid_json" }; }
  if (output === null) return { outputIssue: "null_json" };
  try { raw = JSON.stringify(output); }
  catch { return { outputIssue: "serialization_failed" }; }
  if (!raw || Buffer.byteLength(raw) > MAX_OUTPUT_BYTES) return { outputIssue: "output_too_large" };
  let screenPass = "serialized";
  try {
    screen(raw);
    screenPass = "string_value";
    JSON.stringify(output, (_, v) => typeof v === "string" ? screen(v) : v);
  } catch (error) {
    const screenRule = error instanceof ScreenRejection ? error.rule : null;
    return { outputIssue: "screen_rejected", screenPass, screenRule };
  }
  return { output };
}

function commitResponse(state, job, entry, res) {
  let output = null;
  if (entry.ok) {
    const parsed = readOutput(res);
    if (parsed.outputIssue) {
      entry.outputIssue = parsed.outputIssue;
      if (parsed.outputIssue === "screen_rejected") {
        // The provider's free-form stop reason could echo withheld text.
        delete entry.stopReason;
        Object.assign(entry, screenDetails(parsed));
      }
    } else if (job.validate(parsed.output, {})) output = parsed.output;
    else if (job.onOversize?.(job, parsed.output)) {
      // Keep only a screened, otherwise valid draft for the existing compression path.
      entry.outputIssue = "phase_too_large";
      output = parsed.output;
    } else {
      Object.assign(entry, job.validationIssue(job.payload.schema, parsed.output));
      if (entry.outputIssue === "schema_invalid") delete entry.stopReason;
    }
  }
  state.settle(state.record("RESPONSE_COMMITTED", entry.attemptId, { entry, output }));
}

function issueFor(job, response, fieldPrompts = true) {
  const { outputIssue, invalidField, invalidReason } = response.entry;
  if (outputIssue === "screen_rejected") {
    const details = screenDetails(response.entry);
    const reason = details ? ` [${details.screenPass}/${details.screenRule}]` : "";
    throw new Halt("incomplete", `${job.provider} ${job.phase}: screen_rejected${reason} (output withheld, review the brief before retrying)`);
  }
  // Older journals stored only null. Do not infer a cause from end_turn.
  const code = typeof outputIssue === "string" && Object.hasOwn(corrections, outputIssue) ? outputIssue : "unknown_output";
  const { schema } = job.payload;
  const field = schema.required.includes(invalidField) ? invalidField : null;
  const label = field ? `${code} (${field})` : code;
  if (fieldPrompts && code === "schema_invalid" && typeof invalidReason === "string" && Object.hasOwn(schemaHints, invalidReason)) {
    return { label: `${label} [${invalidReason}]`, hint: `${schemaHints[invalidReason]} ${expectedShape(field, schema)}` };
  }
  return { label, hint: corrections[code] };
}

function correctionJob(ctx, job, prompt, rejected) {
  const { label, hint } = issueFor(job, rejected, ctx.evidence.fieldPrompts === true);
  const system = `${prompt.system}\nCorrection for ${label}: ${hint}`;
  return makeJob(ctx, job.phase, { ...prompt, system }, `${job.slot}:correct`);
}

function attemptsExhausted(job, response) {
  const { provider, phase } = job;
  const detail = response?.entry.ok ? `: ${issueFor(job, response).label}` : "";
  return new Halt("incomplete", `${provider} exhausted attempts for ${phase}${detail}`);
}

function diagnosticCode(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try { return screen(value); } catch { return null; }
}

function usageFor(res) {
  const usage = {};
  for (const k of ["input", "cachedInput", "output", "cacheWrite", "cacheWrite5m"]) {
    const n = res.usage?.[k] ?? 0;
    if (!Number.isSafeInteger(n) || n < 0) return null;
    usage[k] = n;
  }
  return usage;
}

function subFallbackEnabled(ctx) {
  return ctx.subFallback !== false;
}

function subFallbackUnavailableMessage(provider, spec, runId) {
  const base = `${provider} subscription fallback unavailable`;
  const bin = typeof spec?.bin === "string" && spec.bin.trim() ? spec.bin.trim() : null;
  const safeRunId = typeof runId === "string" && runId.trim() ? runId.trim() : null;
  const detail = bin && safeRunId
    ? `${base} (requires '${bin}' CLI with active subscription login; repair install/auth and run 'oracle roundtable converge --resume ${safeRunId}', or pass '--no-sub-fallback')`
    : safeRunId
      ? `${base} (repair install/auth and run 'oracle roundtable converge --resume ${safeRunId}', or pass '--no-sub-fallback')`
      : base;
  try { return screen(detail); } catch { return base; }
}

function subFallbackFailedMessage(provider, phase, entry) {
  const base = `${provider} subscription fallback failed`;
  const cause = diagnosticCode(entry?.errorCode)
    ?? diagnosticCode(entry?.stopReason)
    ?? "harness_error";
  const transport = diagnosticCode(entry?.transport);
  const via = transport ? ` via ${transport}` : "";
  const detail = `${base} during ${phase} (${cause}${via}; check subscription CLI rate limits/health or restore ${provider} API credits, then start a fresh 'oracle roundtable converge' run or pass '--no-sub-fallback')`;
  try { return screen(detail); } catch { return base; }
}

function readClosuresSafe({ deps }) {
  try { return (deps.readClosures ?? readClosures)(); }
  catch { throw new Halt("incomplete", "provider closures unreadable"); }
}

function providerApiOpen(ctx, provider, entries, closures) {
  const { state, cfg } = ctx;
  if (ctx.quotaClosedProviders?.has(provider)) {
    return { open: false, reason: "closed: quota in run" };
  }
  // providerOpen already counts shared holds (including our own). Only
  // journals predating shared reservations can have unbooked uncertainty.
  let extraReserveUsd = 0;
  for (const { intent, abandoned } of state.attempts.values()) {
    if (abandoned && !intent.reservationId && intent.provider === provider) extraReserveUsd += intent.worstCaseUsd;
  }
  return providerOpen(provider, { closures, entries, providers: cfg.providers, now: new Date(state.now()), extraReserveUsd });
}

function planAdmission(ctx, jobs, entries = ctx.state.ledgerRows()) {
  const closures = readClosuresSafe(ctx);
  for (const job of jobs) {
    if (job.subFallback) {
      job.key = null;
      job.worstCaseUsd = 0;
      continue;
    }
    if (!providerApiOpen(ctx, job.provider, entries, closures).open) {
      if (subFallbackEnabled(ctx)) {
        job.subFallback = true;
        job.key = null;
        job.worstCaseUsd = 0;
      } else {
        throw new Halt("incomplete", `${job.provider} closed`);
      }
    }
  }
}

function reserveWave(ctx, jobs) {
  const { state, cfg } = ctx;
  state.updateLedger(entries => {
    // One job per provider. Recheck after key lookup, without releasing the
    // writer between admission and publication of the entire wave.
    planAdmission(ctx, jobs, entries);
    for (const job of jobs) {
      if (!job.subFallback) continue;
      try { job.subSpec = subFallbackSpec(job.provider, job.member.model, cfg); }
      catch { throw new Halt("incomplete", subFallbackUnavailableMessage(job.provider, null, state.checkpoint.runId)); }
    }
    return jobs.map(job => {
      const { slot, phase, provider, member, inputHash, worstCaseUsd, key, subFallback, subSpec } = job;
      const attemptId = randomUUID();
      const reservationId = `converge-${attemptId}`;
      if (subFallback) {
        job.intent = state.record("DISPATCH_INTENT", attemptId, {
          slot, provider, inputHash, keySlot: null, payer: "subscription", transport: subSpec.transport,
          worstCaseUsd: 0, providerTimeoutMs: member.timeoutMs, reservationId,
        });
        return {
          at: new Date(job.intent.createdAt).toISOString(), lane: "roundtable", roundtableId: state.checkpoint.runId,
          id: attemptId, attemptId, phase, provider, model: member.model, payer: "subscription",
          transport: subSpec.transport, reservation: true, reservationId, costUsd: 0,
          ...(member.seatSource ? { seatSource: member.seatSource } : {}),
        };
      }
      job.intent = state.record("DISPATCH_INTENT", attemptId, {
        slot, provider, inputHash, keySlot: key.field, worstCaseUsd, providerTimeoutMs: member.timeoutMs, reservationId,
      });
      return {
        at: new Date(job.intent.createdAt).toISOString(), lane: "roundtable", roundtableId: state.checkpoint.runId,
        id: attemptId, attemptId, phase, provider, model: member.model, reservation: true, reservationId, costUsd: worstCaseUsd,
        ...(member.seatSource ? { seatSource: member.seatSource } : {}),
      };
    });
  });
  state.after?.("RESERVATIONS_FSYNC", jobs.map(job => job.intent));
}

function resolveSlotOrFallback(ctx, job) {
  if (job.subFallback) {
    job.key = null;
    job.worstCaseUsd = 0;
    return;
  }
  const { cfg, deps } = ctx;
  const { provider, member, previous, history = [] } = job;
  const quota = previous?.response?.entry.refusal;
  const fields = panelSlotsFor(cfg, provider, member, { entries: ctx.state.ledgerRows(), now: new Date(ctx.state.now()) });
  const exhausted = new Set(
    history.filter(a => a.response?.entry.refusal).map(a => a.intent.keySlot),
  );
  const tried = new Set(history.map(a => a.intent.keySlot));
  const last = previous?.intent.keySlot;
  const order = [
    ...fields.filter(f => !tried.has(f)),
    ...fields.filter(f => tried.has(f) && !exhausted.has(f) && f !== last),
  ];
  if (last && !quota && !exhausted.has(last)) order.push(last);
  for (const field of order) {
    const key = tryResolveBackupKey(cfg, provider, field, deps);
    if (key) { job.key = key; return; }
  }
  if (quota) {
    closeProviderForQuota(ctx, provider);
    job.subFallback = true;
    job.key = null;
    job.worstCaseUsd = 0;
    return;
  }
  if (subFallbackEnabled(ctx)) {
    job.subFallback = true;
    job.key = null;
    job.worstCaseUsd = 0;
    return;
  }
  throw new Halt("incomplete", `${provider} key unavailable`);
}

function closeProviderForQuota(ctx, provider) {
  const closures = readClosuresSafe(ctx);
  const entries = ctx.state.ledgerRows();
  const status = providerApiOpen(ctx, provider, entries, closures);
  if (!status.open) {
    if (!subFallbackEnabled(ctx)) throw new Halt("incomplete", `${provider} closed`);
    return;
  }
  (ctx.deps.closeProvider ?? closeProvider)(provider, "quota", nextRenewal(ctx.cfg, provider));
  ctx.quotaClosedProviders?.add(provider);
  if (!subFallbackEnabled(ctx)) throw new Halt("incomplete", `${provider} quota refusal`);
}

async function attemptSubFallback({ state, deps }, job) {
  const { phase, provider, member, payload, intent, subSpec } = job;
  const { attemptId, reservationId } = intent;
  let res, spawnFailure;
  const recordSpawn = (childPid) => {
    try {
      const childStartedAt = (deps.processStart ?? processStart)(childPid);
      if (!childStartedAt) throw new Error("converge: subscription fallback exited before dispatch");
      state.record("WORKER_SPAWNED", attemptId, { childPid, childStartedAt });
    } catch (e) { spawnFailure = e; throw e; }
  };
  try {
    if (deps.subFallbackFn) {
      const cleanEnv = subFallbackEnv(deps.env);
      res = await deps.subFallbackFn({
        provider,
        model: member.model,
        phase,
        payload,
        spec: subSpec,
        env: cleanEnv,
        timeoutMs: member.timeoutMs,
        attemptId,
        onSpawn: recordSpawn,
      });
      if (res && !res.unavailable && !state.attempts.get(attemptId).spawn) {
        state.record("WORKER_SPAWNED", attemptId, { childPid: 0, childStartedAt: "sub-fallback-hook" });
      }
    } else {
      res = await callSubFallbackChild(subSpec, payload, {
        timeoutMs: member.timeoutMs,
        env: deps.env,
        spawnFn: deps.subSpawnFn,
        authFn: deps.subAuthFn,
        onSpawn: recordSpawn,
      });
      if (res?.spawnCallbackError) spawnFailure ??= res.spawnCallbackError;
    }
  } catch (e) {
    if (!state.attempts.get(attemptId).spawn) {
      res = { ok: false, unavailable: true, errorCode: e?.code || "spawn_error" };
    } else {
      res = { ok: false, errorCode: e?.code || "sub_fallback_error" };
    }
  }
  if (!state.attempts.get(attemptId).spawn) {
    state.cancelUnspawned(intent);
    throw new Halt("incomplete", subFallbackUnavailableMessage(provider, subSpec, state.checkpoint.runId));
  }
  if (spawnFailure) throw spawnFailure;
  const refused = Boolean(res?.refusal || ["refusal", "SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "RECITATION"].includes(res?.meta?.stopReason));
  const ok = Boolean(res?.ok && !refused && !res?.timeout);
  const subFallbackError = !ok && !refused;
  const usage = usageFor(res ?? {}) ?? { input: 0, cachedInput: 0, output: 0, cacheWrite: 0, cacheWrite5m: 0 };
  const stopReason = diagnosticCode(res?.meta?.stopReason);
  const errorCode = diagnosticCode(res?.errorCode);
  const subAuth = sanitizeSubAuthLabel(res?.subAuth);
  const entry = {
    at: new Date(state.now()).toISOString(), lane: "roundtable", roundtableId: state.checkpoint.runId,
    id: attemptId, attemptId, phase, provider, model: member.model, payer: "subscription",
    transport: subSpec.transport, usage, costUsd: 0, ok, refusal: false, reconcilesReservationId: reservationId,
    ...(subAuth ? { subAuth } : {}),
    ...(refused ? { contentRefusal: true } : {}),
    ...(subFallbackError ? { subFallbackError: true } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(member.seatSource ? { seatSource: member.seatSource } : {}),
  };
  commitResponse(state, job, entry, res);
}

async function attempt(ctx, job) {
  if (job.subFallback) return attemptSubFallback(ctx, job);
  const { state, cfg, deps } = ctx;
  const { phase, provider, member, payload, worstCaseUsd, key, intent } = job;
  const pcfg = cfg.providers[provider];
  const { attemptId, reservationId } = intent;
  let res, spawnFailure;
  try {
    const deadlineMs = intent.createdAt + member.timeoutMs;
    res = await callWorkerChild(provider, pcfg.keyField, key.value, { ...payload, attemptId, deadlineMs }, {
      timeoutMs: member.timeoutMs, graceMs: 0, spawnFn: deps.spawnFn, cfg,
      onSpawn(childPid) {
        try {
          const childStartedAt = (deps.processStart ?? processStart)(childPid);
          if (!childStartedAt) throw new Error("converge: worker exited before dispatch");
          state.record("WORKER_SPAWNED", attemptId, { childPid, childStartedAt });
        } catch (e) { spawnFailure = e; throw e; }
      },
    });
  } catch { /* classify by the durable spawn boundary, not the error text */ }
  if (!state.attempts.get(attemptId).spawn) {
    state.cancelUnspawned(intent);
    throw new Halt("incomplete", `${provider} worker unavailable`);
  }
  if (spawnFailure) throw spawnFailure;
  const quota = !res?.ok && isQuotaRefusal(res?.status, res?.error);
  const refused = res?.refusal || ["refusal", "SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "RECITATION"].includes(res?.meta?.stopReason);
  const transient = !res?.ok && !quota && !refused &&
    (!res?.status || [408, 429].includes(res.status) || res.status >= 500);
  if (res?.attemptId !== attemptId || transient || state.now() >= intent.createdAt + member.timeoutMs) {
    state.record("ABANDONED_UNCERTAIN_COST", attemptId, { reason: "transport or timeout" });
    return;
  }
  const usage = usageFor(res);
  const known = usage && (usage.input + usage.cachedInput + usage.output > 0 || !res.ok);
  const costUsd = known ? +roundtableCost(pcfg, member, usage).toFixed(9) : worstCaseUsd;
  const ok = Boolean(res.ok && !refused && !quota);
  const stopReason = diagnosticCode(res.meta?.stopReason);
  const errorCode = diagnosticCode(res.errorCode);
  const entry = {
    at: new Date(state.now()).toISOString(), lane: "roundtable", roundtableId: state.checkpoint.runId,
    id: attemptId, attemptId, phase, provider, model: member.model, serviceTier: member.serviceTier,
    speed: member.speed, keySlot: key.field, usage, costUsd, ok, refusal: quota, reconcilesReservationId: reservationId,
    ...(refused ? { contentRefusal: true } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(member.seatSource ? { seatSource: member.seatSource } : {}),
  };
  commitResponse(state, job, entry, res);
}

// Run one wave at a time. The next retry wave includes only missing/invalid
// slots, and has to pass the same full reservation and fresh admission checks.
export async function dispatch(ctx, phase, prompts, validate, opts = false) {
  const { editor = false, onOversize = null } = typeof opts === "boolean" ? { editor: opts } : (opts ?? {});
  const { state } = ctx;
  const legacyAttempts = new Set(state.checkpoint.legacyAttempts ?? []);
  const jobs = prompts.map(p => makeJob(ctx, phase, p));
  state.checkpointPhase({ phase });
  for (;;) {
    const results = [], pending = [];
    for (const [index, job] of jobs.entries()) {
      // A correction has a distinct pinned payload, but shares this seat's
      // attempt cap, quota rotation and reservation history across resumes.
      const correctedSlot = `${job.slot}:correct`;
      const history = [...state.attempts.values()].filter(a => a.intent.slot === job.slot || a.intent.slot === correctedSlot);
      const rejected = history.find(a => a.response?.entry.ok)?.response;
      const previous = history.at(-1);
      const response = previous?.response;
      const nonQuotaAttempts = history.filter(a => !a.response?.entry.refusal).length;
      if (response?.entry.ok) {
        const value = validate(response.output, {
          strictPlaceholders: !legacyAttempts.has(previous.intent.attemptId),
          issue: response.output === null ? issueFor(job, response).label : null,
        });
        if (value) { results.push(value); continue; }
        const oversize = onOversize?.(job, response.output) ?? null;
        if (oversize) {
          const compressSlot = `${job.slot}:compress`;
          const cHistory = [...state.attempts.values()].filter(a => a.intent.slot === compressSlot);
          const cPrevious = cHistory.at(-1);
          const cResponse = cPrevious?.response;
          const cNonQuota = cHistory.filter(a => !a.response?.entry.refusal).length;
          // Compression counts against the existing 2-attempt non-quota cap per
          // phase for both panelists and editors (never a 3rd call after a prior
          // transient failure + oversized draft).
          if (cResponse?.entry.ok) {
            const compressed = validate(cResponse.output, {
              strictPlaceholders: !legacyAttempts.has(cPrevious.intent.attemptId),
              issue: cResponse.output === null ? issueFor(job, cResponse).label : null,
            });
            if (compressed || editor) { results.push(compressed); continue; }
          } else if (cResponse && !cResponse.entry.refusal) {
            if (cResponse.entry.subFallbackError) {
              throw new Halt("incomplete", subFallbackFailedMessage(job.provider, phase, cResponse.entry));
            }
            throw new Halt("incomplete", `${job.provider} refused ${phase}`);
          }
          const cSlots = panelSlotsFor(ctx.cfg, job.provider, job.member, { entries: state.ledgerRows(), now: new Date(state.now()) });
          const cExhausted = new Set(cHistory.filter(a => a.response?.entry.refusal).map(a => a.intent.keySlot));
          let cSubFallback = false;
          if (cResponse?.entry.refusal) {
            if (cSlots.every(f => cExhausted.has(f))) {
              closeProviderForQuota(ctx, job.provider);
              cSubFallback = true;
            }
          } else if (cNonQuota >= 1 || nonQuotaAttempts + cNonQuota >= 2) {
            if (editor) { results.push(null); continue; }
            throw attemptsExhausted(job, cPrevious ? cResponse : response);
          }
          const compressJob = makeJob(ctx, phase, oversize.prompt, compressSlot);
          pending.push({
            ...compressJob,
            ...(cSubFallback ? { subFallback: true, worstCaseUsd: 0 } : {}),
            previous: cPrevious,
            history: cHistory,
          });
          continue;
        }
        if (editor) { results.push(null); continue; }
      } else if (response && !response.entry.refusal) {
        if (response.entry.subFallbackError) {
          throw new Halt("incomplete", subFallbackFailedMessage(job.provider, phase, response.entry));
        }
        throw new Halt("incomplete", `${job.provider} refused ${phase}`);
      }
      const slots = panelSlotsFor(ctx.cfg, job.provider, job.member, { entries: state.ledgerRows(), now: new Date(state.now()) });
      const exhausted = new Set(history.filter(a => a.response?.entry.refusal).map(a => a.intent.keySlot));
      let useSubFallback = false;
      if (response?.entry.refusal) {
        if (slots.every(f => exhausted.has(f))) {
          closeProviderForQuota(ctx, job.provider);
          useSubFallback = true;
        }
      } else if (nonQuotaAttempts >= 2) {
        throw attemptsExhausted(job, response);
      }
      pending.push({
        ...(rejected ? correctionJob(ctx, job, prompts[index], rejected) : job),
        ...(useSubFallback ? { subFallback: true, worstCaseUsd: 0 } : {}),
        previous,
        history,
      });
    }
    if (!pending.length) return results;
    if (subFallbackEnabled(ctx)) {
      planAdmission(ctx, pending);
      for (const j of pending) resolveSlotOrFallback(ctx, j);
    }
    const { actualSpentUsd, uncertainSpentUsd, reservedUsd } = state.spend();
    const committed = actualSpentUsd + uncertainSpentUsd + reservedUsd;
    const nextWaveWorstCaseUsd = +pending.reduce((n, j) => n + j.worstCaseUsd, 0).toFixed(9);
    const total = +(committed + nextWaveWorstCaseUsd).toFixed(9);
    if (total > state.checkpoint.maxUsd) {
      throw new Halt("budget_exhausted", `before ${phase}`, {
        phase,
        nextWaveWorstCaseUsd,
        requiredResumeMaxUsd: Math.ceil(total * 100) / 100,
        remainingBudgetUsd: Math.max(0, +(state.checkpoint.maxUsd - committed).toFixed(9)),
      });
    }
    if (pending.some(j => j.previous)) await (ctx.deps.jitter ?? delay)(randomInt(100, 401));
    planAdmission(ctx, pending);
    for (const j of pending) {
      if (!j.subFallback && !j.key) resolveSlotOrFallback(ctx, j);
    }
    // Persist the input hash for a new correction/compression slot before
    // recording any intent that must replay against it after a crash.
    if (pending.some(j => j.slot.endsWith(":correct") || j.slot.endsWith(":compress"))) state.checkpointPhase({});
    reserveWave(ctx, pending);
    const settled = await Promise.allSettled(pending.map(j =>
      attempt(ctx, { ...j, validate, onOversize, validationIssue: ctx.validationIssue })));
    const failure = settled.find(r => r.status === "rejected");
    if (failure) throw failure.reason;
  }
}
