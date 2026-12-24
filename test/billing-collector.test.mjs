import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { readCreditState, calculateCredits, recalculateCredits } from '../src/credits.mjs';
import { parseBillingRead, importBillingRead, probeBillingAccess, ACCESS_SCRIPT } from '../src/billing-collector.mjs';

const now = new Date('2026-11-11T12:00:00Z');
function receipt(provider = 'openai') {
  const cfg = loadConfig(), a = cfg.creditAccounts.find(a => a.provider === provider);
  return { schema: 'oracle.billing-read.v1', accountId: a.id, provider, observedAt: now.toISOString(),
    status: 'ok', authMode: 'persistent-session', accountBinding: 'matched',
    snapshot: { schema: 'oracle.credit-snapshot.v1', accountId: a.id, asOf: now.toISOString(),
      source: `${provider === 'gemini' ? 'google' : provider}-billing-ui`, scope: 'account', balanceKind: 'actual', remainingUsd: 100,
      coverage: { accountWide: true, commitmentsComplete: false, missingMachines: [] },
      tranches: [{ id: 'cycle-a', grantId: a.grantIds[0], issuedAt: '2026-10-29T12:00:00Z', expiresAt: '2026-11-21T12:00:00Z', remainingUsd: 100, funding: 'subscription', eligibility: 'unknown' }], reservations: [], usage: null } };
}
const options = () => ({ cfg: loadConfig(), now, entries: [], file: join(mkdtempSync(join(tmpdir(), 'oracle-billing-')), 'credits.json') });

test('parse sanitized producer receipt; two shared OpenAI tranches count balance once', () => {
  const r = receipt();
  r.snapshot.tranches.push({ ...r.snapshot.tranches[0], id: 'cycle-b', grantId: 'openai-b', remainingUsd: 20 });
  r.snapshot.remainingUsd = 120;
  const s = parseBillingRead(r, { cfg: loadConfig(), now });
  assert.equal(s.remainingUsd, 120);
  const o = options(); importBillingRead(r, o);
  const a = calculateCredits({ cfg: o.cfg, snapshots: readCreditState(o.file).snapshots, entries: [], now }).accounts[0];
  assert.equal(a.remainingUsd, 120);
  assert.equal(a.targetUsdPerDay, null, 'reserve and eligibility are not inferred by collection');
  const duplicate = structuredClone(r); duplicate.snapshot.tranches[1] = { ...duplicate.snapshot.tranches[0], id: 'alias' };
  assert.throws(() => parseBillingRead(duplicate, o));
});

test('Google stacked rows preserve issue/expiry instants and oldest-first order', () => {
  const r = receipt('gemini');
  r.snapshot.tranches.push({ ...r.snapshot.tranches[0], id: 'older', issuedAt: '2025-11-12T12:00:00Z', expiresAt: '2026-11-12T07:00:00-05:00', remainingUsd: 20 });
  r.snapshot.remainingUsd = 120;
  const s = parseBillingRead(r, { cfg: loadConfig(), now });
  assert.equal(s.tranches[0].id, 'older');
  assert.equal(s.tranches[0].expiresAt, '2026-11-12T12:00:00.000Z');
});

test('same read is byte-idempotent across importer restart; usage/daily recalculation unchanged', () => {
  const o = options(), r = receipt();
  importBillingRead(r, o);
  recalculateCredits(o);
  const before = readFileSync(o.file, 'utf8');
  importBillingRead(JSON.parse(JSON.stringify(r)), o);
  assert.equal(readFileSync(o.file, 'utf8'), before);
  const later = { ...o, now: new Date(+now + 3600_000), entries: [{ id: 'done', provider: 'openai', costUsd: 5, at: '2026-11-11T12:30:00Z' }] };
  assert.equal(recalculateCredits(later).accounts[0].postSnapshotEstimateUsd, 5);
  assert.equal(recalculateCredits({ ...later, now: new Date(+now + 86400_001) }).accounts[0].targetUsdPerDay, null);
  assert.deepEqual(o.cfg.creditAccounts, loadConfig().creditAccounts, 'caps/reserves unchanged');
});

test('stale capture never becomes fresh at import; read time cannot predate capture', () => {
  const r = receipt(), o = options();
  r.observedAt = new Date(+now + 2 * 86400_000).toISOString();
  o.now = new Date(r.observedAt);
  assert.equal(importBillingRead(r, o).accounts[0].freshness.status, 'stale');
  r.observedAt = '2026-11-11T11:00:00Z';
  assert.throws(() => parseBillingRead(r, o));
});

test('signed-out, revoked, drift and missing reads invalidate success; no old target reuse', () => {
  for (const status of ['signed_out', 'revoked', 'page_drift', 'unavailable']) {
    const o = options(), r = receipt(); importBillingRead(r, o);
    r.status = status; r.snapshot = null; r.observedAt = '2026-11-11T12:01:00Z';
    const out = importBillingRead(r, { ...o, now: new Date(r.observedAt) });
    assert.equal(out.accounts[0].balanceKind, 'unknown');
    assert.equal(out.accounts[0].remainingUsd, null);
    assert.equal(out.accounts[0].targetUsdPerDay, null);
    assert.equal(out.collection.status, status);
    assert.equal(out.collection.unattendedQualified, false);
  }
});

test('unbound/mismatched identities invalidate but cannot carry financial rows', () => {
  const o = options(), r = receipt();
  r.accountBinding = 'mismatch';
  assert.throws(() => parseBillingRead(r, o));
  r.status = 'unavailable'; r.snapshot = null;
  assert.equal(parseBillingRead(r, o).balanceKind, 'unknown');
});

test('secret-bearing extra fields and parser errors never echo input', () => {
  for (const mutate of [r => { r.cookie = 'SECRET-CANARY'; }, r => { r.snapshot.tranches[0].note = 'SECRET-CANARY'; }, r => { r.snapshot.remainingUsd = 'SECRET-CANARY'; }, r => { r.accountId = 'SECRET-CANARY'; }]) {
    const r = receipt(); mutate(r);
    assert.throws(() => parseBillingRead(r, options()), e => !e.message.includes('SECRET-CANARY'));
  }
});

test('live access probe uses fixed consumer, bounded safe projection, never storage/cookies', () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    if (args.includes('profiles')) return { profiles: [{ name: 'swarm', running: true }] };
    if (args.includes('open')) return { targetId: 'ABC123' };
    if (args.includes('evaluate')) return { result: { loginRequired: true, billingVisible: false, challenge: false, providerOrigin: true, accountSelection: false, cookie: 'SECRET-CANARY' } };
    return {};
  };
  const out = probeBillingAccess('openai', 'swarm', { run, now });
  assert.equal(out.status, 'signed_out');
  assert.equal(out.unattendedQualified, false);
  assert.ok(!JSON.stringify(out).includes('SECRET-CANARY'));
  assert.ok(calls.at(-1).includes('close'), 'only the newly opened probe tab is closed');
  assert.ok(!/cookie|localStorage|sessionStorage|fetch\(/i.test(ACCESS_SCRIPT));
  assert.throws(() => probeBillingAccess('other', 'swarm', { run }));
});

test('shipped CLI dry collection writes nothing, rejects raw JSON safely, normal collection uses existing state', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'oracle-billing-cli-')));
  const state = join(root, 'state'), runs = join(root, 'runs');
  mkdirSync(state); mkdirSync(runs);
  const input = join(root, 'read.json'); writeFileSync(input, JSON.stringify(receipt()));
  const cli = fileURLToPath(new URL('../bin/oracle', import.meta.url));
  const env = { PATH: process.env.PATH, HOME: root, ORACLE_STATE_DIR: state, ORACLE_RUNS_DIR: runs };
  const run = args => spawnSync(process.execPath, [cli, 'credits', 'collect', '--file', input, ...args], { env, encoding: 'utf8' });
  // Fixture is intentionally historical: the shipped CLI must label it stale.
  const dry = run(['--dry-run']); assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).accounts[0].targetUsdPerDay, null);
  assert.equal(existsSync(join(state, 'credits.json')), false);
  const real = run([]); assert.equal(real.status, 0, real.stderr);
  const before = readFileSync(join(state, 'credits.json'), 'utf8');
  assert.equal(run([]).status, 0); assert.equal(readFileSync(join(state, 'credits.json'), 'utf8'), before);
  writeFileSync(input, '{"cookie":"SECRET-CANARY",INVALID');
  const bad = run([]); assert.notEqual(bad.status, 0);
  assert.ok(!`${bad.stdout}${bad.stderr}`.includes('SECRET-CANARY'));
  assert.equal(readFileSync(join(state, 'credits.json'), 'utf8'), before);
  assert.equal(existsSync(join(state, 'ledger.jsonl')), false, 'no provider/model spend');
});

test('probe fails closed for restart, malformed page, wrong origin, challenge and transport failure', () => {
  const complete = { loginRequired: false, billingVisible: false, challenge: false, providerOrigin: true, accountSelection: false };
  for (const [result, expected] of [[{}, 'page_drift'], [complete, 'page_drift'],
    [{ ...complete, providerOrigin: false }, 'unexpected_origin'],
    [{ ...complete, challenge: true }, 'challenge'],
    [{ ...complete, billingVisible: true }, 'billing_visible_unbound'],
    [{ ...complete, accountSelection: true }, 'account_selection_unbound']]) {
    const run = args => args.includes('profiles') ? { profiles: [{ name: 'swarm', running: true }] } : args.includes('open') ? { targetId: 'ABC123' } : { result };
    assert.equal(probeBillingAccess('gemini', 'swarm', { run, now }).status, expected);
  }
  assert.equal(probeBillingAccess('openai', 'swarm', { run: () => { throw new Error('SECRET-CANARY'); }, now }).status, 'consumer_unavailable');
  let calls = 0;
  const out = probeBillingAccess('openai', 'swarm', { run: () => { calls++; return { profiles: [{ name: 'swarm', running: false }] }; }, now });
  assert.equal(out.status, 'consumer_unavailable'); assert.equal(calls, 1, 'never starts or restarts a browser');
});
