// Bounded expiring-OpenAI-grant pilot (`oracle grant pilot`).
//
// Purpose: before the openai-a / openai-b tranches expire, prove with a tiny
// bounded spend that each key slot authenticates and bills the shared dev
// organization, and that the org credit balance moves by the ledger amount.
// Dry-run is the default and never resolves keys, touches the network, or
// writes state. Live mode is a human gate: it requires --live plus
// --approve <planHash> copied from the dry-run, a not-before date, a
// hard cap <= $25, open provider admission, and a per-call worst-case
// reservation that keeps cumulative spend under the approved cap.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeProvider, isQuotaRefusal, pricesFor, priceUsd } from "./ledger.mjs";
import { providerKeyFields } from "./keys.mjs";
import { nextRenewal } from "./run.mjs";

export const GRANT_PILOT_SCHEMA = "oracle.grant-pilot.v1";
export const GRANT_PILOT_HARD_CAP_USD = 25;
export const GRANT_PILOT_MIN_CAP_USD = 5;
export const GRANT_PILOT_DEFAULT_CAP_USD = 5;
export const GRANT_PILOT_MAX_CALLS_PER_SLOT = 10;
export const GRANT_PILOT_NOT_BEFORE = "2026-01-01T00:00:00Z";
// Synthetic defaults; operators override grantPilot.notBefore, grantPilot.expires,
// and grantPilot.tranches in their private ORACLE_CONFIG_DIR overlay.
export const GRANT_PILOT_EXPIRES = "2099-01-31T23:59:59Z";
export const GRANT_PILOT_TRANCHES = Object.freeze([
  { grantId: "openai-a", slot: "primary", account: "OpenAI Account #1", statedBalanceUsd: 300, balanceBasis: "synthetic example" },
  { grantId: "openai-b", slot: "backup", account: "OpenAI Account #2", statedBalanceUsd: 500, balanceBasis: "synthetic example" },
]);
export const GRANT_PILOT_MODEL = "gpt-6.3-astra";
// Large enough that each call moves the org balance measurably (~$0.3) so the
// post-run delta check is not lost in rounding; small enough to stay bounded.
export const GRANT_PILOT_MAX_TOKENS = 8192;
export const GRANT_PILOT_DEFAULT_CALLS_PER_SLOT = 3;

const PROMPT = Object.freeze({
  system: "You are a billing connectivity probe. Answer exactly with the requested JSON and nothing else.",
  user: "Return {\"ok\":\"pilot\",\"sequence\":\"<every integer from 1 to 1500 in order, separated by single spaces>\"}.",
  schema: {
    type: "object", additionalProperties: false, required: ["ok", "sequence"],
    properties: { ok: { type: "string" }, sequence: { type: "string" } },
  },
});

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
const sha = (v) => createHash("sha256").update(canonical(v)).digest("hex");

export function parsePilotOptions({ maxUsd, callsPerSlot, grants, tranches = GRANT_PILOT_TRANCHES } = {}) {
  const cap = maxUsd === undefined || maxUsd === null ? GRANT_PILOT_DEFAULT_CAP_USD : Number(maxUsd);
  if (!Number.isFinite(cap) || cap < GRANT_PILOT_MIN_CAP_USD || cap > GRANT_PILOT_HARD_CAP_USD) {
    throw new Error(`grant pilot: --max-usd must be between ${GRANT_PILOT_MIN_CAP_USD} and ${GRANT_PILOT_HARD_CAP_USD} (hard cap)`);
  }
  const calls = callsPerSlot === undefined || callsPerSlot === null ? GRANT_PILOT_DEFAULT_CALLS_PER_SLOT : Number(callsPerSlot);
  if (!Number.isSafeInteger(calls) || calls < 1 || calls > GRANT_PILOT_MAX_CALLS_PER_SLOT) {
    throw new Error(`grant pilot: --calls-per-slot must be an integer 1..${GRANT_PILOT_MAX_CALLS_PER_SLOT}`);
  }
  const known = tranches.map((t) => t.grantId);
  const list = grants === undefined || grants === null ? known : String(grants).split(",").map((s) => s.trim()).filter(Boolean);
  if (!list.length || list.some((g) => !known.includes(g)) || new Set(list).size !== list.length) {
    throw new Error(`grant pilot: --grants must be a subset of ${known.join(",")}`);
  }
  return { maxUsd: cap, callsPerSlot: calls, grants: list };
}

// Pure plan: no keys, no network, no state. The planHash binds every field
// that affects spend, so a live run can only execute the reviewed plan.
export function buildGrantPilotPlan(cfg, options = {}) {
  const pilotCfg = cfg?.grantPilot ?? {};
  const tranches = Array.isArray(pilotCfg.tranches) && pilotCfg.tranches.length ? pilotCfg.tranches : GRANT_PILOT_TRANCHES;
  const notBefore = typeof pilotCfg.notBefore === "string" && pilotCfg.notBefore.trim() ? pilotCfg.notBefore.trim() : GRANT_PILOT_NOT_BEFORE;
  const expires = typeof pilotCfg.expires === "string" && pilotCfg.expires.trim() ? pilotCfg.expires.trim() : GRANT_PILOT_EXPIRES;
  const { maxUsd, callsPerSlot, grants } = parsePilotOptions({ ...options, tranches });
  const pcfg = cfg.providers?.openai;
  if (!pcfg) throw new Error("grant pilot: providers.openai missing");
  const prices = pricesFor(pcfg, GRANT_PILOT_MODEL);
  if (![prices.input, prices.output].every((n) => Number.isFinite(n) && n > 0)) throw new Error(`grant pilot: no price for ${GRANT_PILOT_MODEL}`);
  const fields = [pcfg.keyField, ...(pcfg.backupKeyFields ?? [])];
  const inputTokens = Math.ceil((PROMPT.system.length + PROMPT.user.length + JSON.stringify(PROMPT.schema).length) / 2) + 256;
  // Standard tier only: no serviceTier/speed multiplier and no reasoning knob.
  const perCallWorstUsd = +priceUsd(prices, { input: inputTokens, output: GRANT_PILOT_MAX_TOKENS }).toFixed(6);
  const slots = tranches.filter((t) => grants.includes(t.grantId)).map((t) => {
    const keySlot = t.slot === "primary" ? fields[0] : fields[1];
    if (!keySlot) throw new Error(`grant pilot: no ${t.slot} OpenAI key slot configured for ${t.grantId}`);
    return { grantId: t.grantId, account: t.account, keySlot, statedBalanceUsd: t.statedBalanceUsd, balanceBasis: t.balanceBasis, calls: callsPerSlot };
  });
  const worstCaseUsd = +(perCallWorstUsd * callsPerSlot * slots.length).toFixed(6);
  if (worstCaseUsd > maxUsd) throw new Error(`grant pilot: worst case $${worstCaseUsd} exceeds cap $${maxUsd}`);
  const core = {
    schema: GRANT_PILOT_SCHEMA, provider: "openai", model: GRANT_PILOT_MODEL, serviceTier: "standard", reasoning: "low",
    maxTokens: GRANT_PILOT_MAX_TOKENS, estInputTokens: inputTokens, promptHash: sha(PROMPT),
    maxUsd, hardCapUsd: GRANT_PILOT_HARD_CAP_USD, perCallWorstUsd, worstCaseUsd, slots,
    notBefore, expires,
  };
  const planHash = sha(core).slice(0, 16);
  const flags = [`--max-usd ${maxUsd}`, ...(callsPerSlot !== GRANT_PILOT_DEFAULT_CALLS_PER_SLOT ? [`--calls-per-slot ${callsPerSlot}`] : []), ...(grants.length !== tranches.length ? [`--grants ${grants.join(",")}`] : [])].join(" ");
  return {
    ...core,
    planHash,
    accounts: "Verify whether configured OpenAI key slots bill separate accounts or a shared organization; each slot's spend should match its account balance delta.",
    commands: {
      dryRun: `bin/oracle grant pilot ${flags} --json`,
      live: `bin/oracle grant pilot ${flags} --live --approve ${planHash} --json`,
    },
    checklist: [
      `Not before ${notBefore}; refuse after ${expires}.`,
      "Pre: record each account's Credit grants balance from the OpenAI billing page or `bin/oracle credits probe` (read-only); store a sanitized snapshot, never the raw page.",
      "Pre: `bin/oracle status --json` shows providers.openai.open=true and no closure.",
      `Run the live command above (hard cap $${maxUsd}; worst case $${worstCaseUsd}).`,
      "Check result.json: every slot ok=true; any key_unavailable/refused slot is fixed at the key source, never rotated around.",
      "Post (after 15 min settle): each account's balance change ~= that slot's summed call costUsd in result.json, within $0.05. Record pooling findings in your config overlay.",
      "Record verified balances in your grants.json overlay.",
      "Schedule any remaining verified balance into existing lanes before expiry (separate approval).",
    ],
    gate: "WAITING_FOR_HUMAN: live paid OpenAI calls require explicit operator approval of this planHash.",
  };
}

export function liveRefusal(plan, { approve, now = new Date() } = {}) {
  if (!approve) return "live run requires --approve <planHash> from the reviewed dry-run";
  if (approve !== plan.planHash) return `--approve ${approve} does not match planHash ${plan.planHash}; re-run the dry-run and re-approve`;
  const nowMs = now?.getTime?.();
  if (!Number.isFinite(nowMs)) return "invalid evaluation timestamp";
  if (nowMs < Date.parse(plan.notBefore)) return `not before ${plan.notBefore}`;
  if (nowMs > Date.parse(plan.expires)) return `grant window closed at ${plan.expires}`;
  if (plan.worstCaseUsd > plan.maxUsd || plan.maxUsd > GRANT_PILOT_HARD_CAP_USD) return "plan exceeds hard cap";
  return null;
}

function windowStopReason(plan, approve, currentNow) {
  const refusal = liveRefusal(plan, { approve, now: currentNow });
  if (!refusal) return null;
  const nowMs = currentNow?.getTime?.();
  if (Number.isFinite(nowMs) && nowMs > Date.parse(plan.expires)) return "grant_window_closed";
  return `grant_window_refused:${refusal}`;
}

// Live executor. Every effect is injected so tests can prove the caps
// without keys or network: providerOpen, resolveKey, call, appendLedger,
// closeProvider, nextRenewal.
export async function runGrantPilot(plan, {
  cfg, approve, now = () => new Date(), deps, runsDir = null, runId = null, log = () => {},
} = {}) {
  const refusal = liveRefusal(plan, { approve, now: now() });
  if (refusal) return { ok: false, live: false, refused: refusal, planHash: plan.planHash, spentUsd: 0 };
  const pcfg = cfg.providers.openai;
  const prices = pricesFor(pcfg, plan.model);
  const id = runId ?? `${now().toISOString().replace(/[-:]/g, "").slice(0, 15)}-${plan.planHash.slice(0, 6)}`;
  const closeProviderFn = deps.closeProvider ?? closeProvider;
  const nextRenewalFn = deps.nextRenewal ?? nextRenewal;
  const configuredSlots = providerKeyFields(cfg, "openai");
  let spent = 0;
  const results = [];
  const quotaExhaustedSlots = new Set();
  const unavailableSlots = new Set();
  let lastQuotaStatus = 0;
  let stop = null;
  for (const slot of plan.slots) {
    const slotResult = { grantId: slot.grantId, keySlot: slot.keySlot, calls: [], ok: false };
    results.push(slotResult);
    if (stop) { slotResult.skipped = stop; continue; }
    for (let i = 0; i < slot.calls; i++) {
      const preWindowStop = windowStopReason(plan, approve, now());
      if (preWindowStop) { stop = preWindowStop; slotResult.skipped = stop; break; }
      const admission = deps.providerOpen();
      if (!admission?.open) { stop = `provider_closed:${admission?.reason ?? "unknown"}`; slotResult.skipped = stop; break; }
      if (+(spent + plan.perCallWorstUsd).toFixed(6) > plan.maxUsd) { stop = "cap_reserve_exhausted"; slotResult.skipped = stop; break; }
      let key = null;
      try { key = deps.resolveKey(slot.keySlot); } catch { key = null; }
      if (!key?.value) {
        slotResult.skipped = "key_unavailable";
        if (!slotResult.calls.some((c) => c.ok)) unavailableSlots.add(slot.keySlot);
        break;
      }
      // Revalidate the approved grant window immediately before invoking the
      // worker so key-resolution latency cannot carry a dispatch past expiry.
      const dispatchWindowStop = windowStopReason(plan, approve, now());
      if (dispatchWindowStop) { stop = dispatchWindowStop; slotResult.skipped = stop; break; }
      const payload = {
        model: plan.model, system: PROMPT.system, user: PROMPT.user, schema: PROMPT.schema,
        maxTokens: plan.maxTokens, reasoning: plan.reasoning, timeoutMs: 120_000,
        ...(pcfg.apiBaseUrl ? { apiBaseUrl: pcfg.apiBaseUrl } : {}),
      };
      let res;
      try { res = await deps.call(slot.keySlot, key.value, payload); }
      catch (e) { res = { ok: false, status: 0, error: String(e?.message ?? e).split("\n")[0] }; }
      const usage = { input: res?.usage?.input ?? 0, cachedInput: res?.usage?.cachedInput ?? 0, output: res?.usage?.output ?? 0 };
      // Unknown usage on success, transport failure, timeout or 5xx may still
      // be billed: book the worst case so the cap stays safe. A definite 4xx
      // refusal (auth/quota/validation) is not billed.
      const known = usage.input + usage.cachedInput + usage.output > 0;
      const status = Number(res?.status ?? 0);
      const uncertain = !known && (res?.ok || !status || status === 408 || status >= 500);
      const costUsd = +(known ? priceUsd(prices, usage) : (uncertain ? plan.perCallWorstUsd : 0)).toFixed(6);
      spent = +(spent + costUsd).toFixed(6);
      const ok = Boolean(res?.ok);
      const quotaRefusal = !ok && isQuotaRefusal(status, res?.error);
      deps.appendLedger({
        id: `${id}-${slot.grantId}-${i + 1}`, at: now().toISOString(), lane: "grant-pilot", grantPilotId: id,
        planHash: plan.planHash, grantId: slot.grantId, provider: "openai", model: plan.model,
        keySlot: slot.keySlot, keySource: key.source ?? "unknown", usage, costUsd, ok,
        ...(uncertain ? { costBasis: "worst-case-uncertain" } : {}),
        ...(quotaRefusal ? { quotaRefusal: true } : {}),
        ...(ok ? {} : { error: String(res?.status || res?.error || "failed").slice(0, 120) }),
      });
      slotResult.calls.push({
        ok, jsonOk: res?.json?.ok === "pilot", costUsd, status: res?.status ?? null,
        ...(quotaRefusal ? { quotaRefusal: true } : {}),
      });
      log(`grant pilot ${slot.grantId} call ${i + 1}/${slot.calls} ${ok ? "ok" : "failed"} $${costUsd.toFixed(4)} (total $${spent.toFixed(4)} / cap $${plan.maxUsd})`);
      if (!ok) {
        if (quotaRefusal) {
          quotaExhaustedSlots.add(slot.keySlot);
          slotResult.quotaRefused = true;
          lastQuotaStatus = status || lastQuotaStatus;
        }
        break;
      }
      // max_output_tokens bounds a call; anything above the planned worst case
      // means the pricing or adapter assumption is wrong. Stop immediately.
      if (costUsd > plan.perCallWorstUsd * 1.05) { stop = "usage_exceeded_worst_case"; break; }
    }
    slotResult.ok = !slotResult.skipped && slotResult.calls.length === slot.calls && slotResult.calls.every((c) => c.ok);
  }
  let providerClosed = false;
  if (
    quotaExhaustedSlots.size > 0
    && configuredSlots.length > 0
    && configuredSlots.every((field) => quotaExhaustedSlots.has(field) || unavailableSlots.has(field))
  ) {
    const freshOpen = deps.providerOpen();
    if (freshOpen?.open) {
      const reason = lastQuotaStatus ? `quota refusal (${lastQuotaStatus})` : "quota refusal";
      closeProviderFn("openai", reason, nextRenewalFn(cfg, "openai"));
      providerClosed = true;
      stop ??= "provider_closed:quota";
    }
  }
  const result = {
    ok: !stop && results.every((r) => r.ok), live: true, schema: GRANT_PILOT_SCHEMA, grantPilotId: id, planHash: plan.planHash,
    model: plan.model, maxUsd: plan.maxUsd, spentUsd: spent, stop,
    ...(providerClosed ? { providerClosed: true } : {}),
    ...(quotaExhaustedSlots.size ? { quotaExhaustedSlots: [...quotaExhaustedSlots] } : {}),
    slots: results, finishedAt: now().toISOString(),
    next: "Complete the post-run checklist: compare org balance delta to spentUsd and record verified balances.",
  };
  if (runsDir) {
    const dir = join(runsDir, "grant-pilot", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "result.json"), JSON.stringify({ plan, result }, null, 2) + "\n");
    result.dir = dir;
  }
  return result;
}
