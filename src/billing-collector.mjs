// Sanitized producer boundary. This module never resolves credentials or reads
// browser stores. No undocumented API, model call, scheduler or cap mutation.
import { runSyncInProcessGroup } from './process-group.mjs';
import { lstatSync, readFileSync } from 'node:fs';
import { loadConfig } from './config.mjs';
import { creditAccounts, normalizeSnapshot, importCreditSnapshot } from './credits.mjs';

const PAGES = Object.freeze({
  openai: 'https://platform.openai.com/settings/organization/billing/overview',
  anthropic: 'https://platform.claude.com/settings/billing',
  gemini: 'https://console.cloud.google.com/billing',
});
const STATUSES = ['ok', 'signed_out', 'revoked', 'page_drift', 'unavailable'];
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const invalid = () => { throw new Error('invalid sanitized billing read (see docs/credit-pacing.md)'); };

export function parseBillingRead(input, { cfg = loadConfig(), now = new Date() } = {}) {
  try {
    if (!exact(input, ['schema', 'accountId', 'provider', 'observedAt', 'status', 'authMode', 'accountBinding', 'snapshot'])
      || input.schema !== 'oracle.billing-read.v1' || !STATUSES.includes(input.status)
      || !['persistent-session', 'refreshable-readonly'].includes(input.authMode)
      || !['matched', 'unknown', 'mismatch'].includes(input.accountBinding)) invalid();
    const account = creditAccounts(cfg).find(a => a.id === input.accountId && a.provider === input.provider);
    if (!account) invalid();
    const source = `${account.provider === 'gemini' ? 'google' : account.provider}-billing-ui`;
    // Reuse the strict timestamp/account validator even on failed reads.
    const unknown = normalizeSnapshot({ schema: 'oracle.credit-snapshot.v1', accountId: account.id,
      asOf: input.observedAt, source, scope: 'account', balanceKind: 'unknown', remainingUsd: null,
      coverage: { accountWide: false, commitmentsComplete: false, missingMachines: [] },
      tranches: [], reservations: [], usage: null }, cfg, now);
    if (input.status !== 'ok') {
      if (input.snapshot !== null) invalid();
      return unknown;
    }
    if (input.accountBinding !== 'matched') invalid();
    const snapshot = normalizeSnapshot(input.snapshot, cfg, now);
    if (snapshot.accountId !== account.id || snapshot.source !== source
      || Date.parse(snapshot.asOf) > Date.parse(unknown.asOf)) invalid();
    return snapshot;
  } catch { invalid(); }
}

export function importBillingRead(input, options = {}) {
  const snapshot = parseBillingRead(input, options);
  return { ...importCreditSnapshot(snapshot, options), collection: {
    status: input.status, observedAt: input.observedAt, authMode: input.authMode,
    accountBinding: input.accountBinding, unattendedQualified: false,
  } };
}

// Evaluated only inside the existing approved browser consumer. It returns
// booleans, never DOM text, identities, URLs, hidden state or financial details.
export const ACCESS_SCRIPT = `() => {
  const text = (document.body?.innerText || '').slice(0, 100000);
  return {
    loginRequired: /sign in|log in|login|continue with google/i.test(text),
    billingVisible: /credit balance|credit grants|remaining credit|promotional credits/i.test(text),
    challenge: /verify you are human|checking your browser|access denied/i.test(text),
    providerOrigin: ['platform.openai.com', 'platform.claude.com', 'console.anthropic.com', 'console.cloud.google.com'].includes(location.hostname),
    accountSelection: /select a billing account|manage billing accounts|billing accounts/i.test(text)
  };
}`;

function runConsumer(args) {
  // Errors/stdout are private in-memory; never echo a CLI error or page response.
  const env = Object.fromEntries(['HOME', 'PATH', 'TMPDIR'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
  const r = runSyncInProcessGroup('openclaw', args, { env, timeoutMs: 20000, maxBuffer: 262144 });
  if (r.status !== 0 || r.error) throw new Error('browser consumer unavailable');
  return JSON.parse(r.stdout);
}

export function probeBillingAccess(provider, profile, { run = runConsumer, now = new Date() } = {}) {
  if (!Object.hasOwn(PAGES, provider) || typeof profile !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(profile)) throw new Error('billing probe needs --provider openai|anthropic|gemini and --browser-profile <existing-running-profile>');
  const out = { provider, observedAt: now.toISOString(), status: 'consumer_unavailable', accountBinding: 'unknown', unattendedQualified: false, financialRead: false };
  const prefix = ['browser', '--browser-profile', profile, '--json'];
  let target;
  try {
    const profiles = run([...prefix, 'profiles']);
    if (!profiles.profiles?.some(p => p.name === profile && p.running === true)) return out;
    const opened = run([...prefix, 'open', PAGES[provider]]);
    if (typeof opened.targetId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(opened.targetId)) return out;
    target = opened.targetId;
    const r = run([...prefix, 'evaluate', '--target-id', target, '--fn', ACCESS_SCRIPT]).result;
    const keys = ['loginRequired', 'billingVisible', 'challenge', 'providerOrigin', 'accountSelection'];
    if (!r || keys.some(k => typeof r[k] !== 'boolean')) { out.status = 'page_drift'; return out; }
    // Reconstruct an allowlist projection even if the consumer adds fields.
    out.checks = Object.fromEntries(keys.map(k => [k, r[k]]));
    out.status = r.challenge ? 'challenge' : !r.providerOrigin ? 'unexpected_origin' : r.loginRequired ? 'signed_out' : r.billingVisible ? 'billing_visible_unbound' : r.accountSelection ? 'account_selection_unbound' : 'page_drift';
    return out;
  } catch { return out; }
  finally {
    if (target) {
      try { run([...prefix, 'close', target]); }
      catch { out.cleanup = 'probe_tab_close_failed'; }
    }
  }
}

export function billingCollectorMain(sub, opts, one) {
  if (sub === 'probe') {
    const result = probeBillingAccess(one(opts, 'provider'), one(opts, 'browser-profile'));
    console.log(JSON.stringify(result, null, 2));
    return 0; // diagnostic result, never financial readiness
  }
  const file = one(opts, 'file');
  if (typeof file !== 'string' || !file.endsWith('.json')) throw new Error('credits collect needs --file <sanitized-producer-read.json> [--dry-run]');
  const st = lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 1048576) invalid();
  let input;
  try { input = JSON.parse(readFileSync(file, 'utf8')); } catch { invalid(); }
  console.log(JSON.stringify(importBillingRead(input, { dryRun: Boolean(opts['dry-run']) }), null, 2));
  return 0;
}
