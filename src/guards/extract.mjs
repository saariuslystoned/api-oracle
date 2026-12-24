// review-to-guard, stage 2: normalize every source document into findings
// with a stable category slug and a guard type, through the Anthropic
// Message Batches API (no clock on it, half price). Stage 3 clusters them.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { GUARDS_DIR, readSources } from "./collect.mjs";
import { anthropicOp } from "../run.mjs";
import { appendLedger, priceUsd, pricesFor } from "../ledger.mjs";
import { loadConfig } from "../config.mjs";

export const FINDINGS_FILE = join(GUARDS_DIR, "findings.jsonl");
export const BATCH_FILE = join(GUARDS_DIR, "batch.json");

export const FINDINGS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["findings"],
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["category", "guard_type", "severity", "adjudication", "location", "summary"],
        properties: {
          category: { type: "string", description: "Stable kebab-case slug, 2-4 words, naming the class of defect (e.g. missing-changeset, unpinned-dependency, mutable-alias-leak, secret-in-log). Reuse the same slug for the same class." },
          guard_type: { type: "string", enum: ["test", "lint", "ci-invariant", "architecture", "skill-rule", "runtime-check", "process", "unguardable"] },
          severity: { type: "string", enum: ["high", "medium", "low"] },
          adjudication: { type: "string", enum: ["accepted", "rejected", "deferred", "human_gate", "unknown"] },
          location: { type: "string", description: "file:line, path, or 'n/a'" },
          summary: { type: "string", description: "One sentence, the defect itself, not the fix." },
        },
      },
    },
  },
};

const SYSTEM = `You normalize code-review findings into a stable taxonomy so recurrence can be counted across repositories. Read the review text and emit one entry per distinct finding. Choose category slugs that name the class of defect, not the instance, so that the same kind of mistake in a different file gets the same slug. Choose guard_type as the cheapest hard check that would make the finding impossible or automatically caught: a test, a lint rule, a CI invariant, an architectural boundary, a runtime check, a rule in an agent skill, a process rule, or unguardable. Set adjudication from the text when it says accepted/required_fix, rejected/false positive, deferred, or human gate; otherwise unknown. Ignore praise, summaries, rating tables, and workflow boilerplate.`;

export function buildBatchRequests(docs, { model = "claude-sonnet-5-5" } = {}) {
  return docs.map((d) => ({
    custom_id: d.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64),
    params: {
      model,
      max_tokens: 2048,
      system: SYSTEM,
      messages: [{ role: "user", content: `Source: ${d.kind} ${d.ref}\nRepository: ${d.repo}\nTitle: ${d.title}\n\n${d.text}` }],
      output_config: { format: { type: "json_schema", schema: FINDINGS_SCHEMA } },
    },
  }));
}

export async function submitExtraction({ model } = {}) {
  const docs = readSources();
  if (!docs.length) throw new Error("no sources; run: oracle guards collect");
  const requests = buildBatchRequests(docs, { model });
  const idMap = Object.fromEntries(requests.map((r, i) => [r.custom_id, docs[i]]));
  const r = await anthropicOp("batch_submit", { requests });
  if (!r.ok) throw new Error(`batch submit failed: ${r.status} ${r.error}`);
  mkdirSync(GUARDS_DIR, { recursive: true });
  writeFileSync(BATCH_FILE, JSON.stringify({ id: r.batch.id, submittedAt: new Date().toISOString(), model: model ?? "claude-sonnet-5-5", count: requests.length, idMap: Object.fromEntries(Object.entries(idMap).map(([k, d]) => [k, { id: d.id, kind: d.kind, repo: d.repo, ref: d.ref, title: d.title }])) }, null, 2));
  return { batchId: r.batch.id, count: requests.length };
}

export async function extractionStatus() {
  if (!existsSync(BATCH_FILE)) return { none: true };
  const b = JSON.parse(readFileSync(BATCH_FILE, "utf8"));
  const r = await anthropicOp("batch_status", { id: b.id });
  if (!r.ok) throw new Error(`batch status failed: ${r.status} ${r.error}`);
  return { batchId: b.id, count: b.count, status: r.batch.processing_status, counts: r.batch.request_counts, resultsUrl: r.batch.results_url ?? null };
}

export async function fetchExtraction() {
  const b = JSON.parse(readFileSync(BATCH_FILE, "utf8"));
  const st = await extractionStatus();
  if (st.status !== "ended") throw new Error(`batch not ended: ${st.status}`);
  const r = await anthropicOp("batch_results", { resultsUrl: st.resultsUrl });
  if (!r.ok) throw new Error(`batch results failed: ${r.status} ${r.error}`);
  const cfg = loadConfig();
  const prices = pricesFor(cfg.providers.anthropic, b.model);
  let cost = 0, ok = 0, failed = 0, nFindings = 0;
  const lines = [];
  for (const row of r.rows) {
    const src = b.idMap[row.custom_id];
    if (row.result?.type !== "succeeded") { failed++; lines.push(JSON.stringify({ source: src, error: row.result?.type ?? "unknown", detail: row.result?.error ?? null })); continue; }
    const msg = row.result.message;
    const u = msg.usage ?? {};
    cost += 0.5 * priceUsd(prices, { input: u.input_tokens ?? 0, cachedInput: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 });
    const text = (msg.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
    let parsed;
    try { parsed = JSON.parse(text); } catch { failed++; lines.push(JSON.stringify({ source: src, error: "json" })); continue; }
    ok++;
    for (const f of parsed.findings ?? []) { nFindings++; lines.push(JSON.stringify({ source: src, ...f })); }
  }
  writeFileSync(FINDINGS_FILE, lines.join("\n") + (lines.length ? "\n" : ""));
  appendLedger({ id: `guards-batch-${b.id}`, lane: "review-to-guard", repo: null, provider: "anthropic", model: b.model, batch: true, requests: b.count, succeeded: ok, failed, costUsd: cost });
  return { ok, failed, findings: nFindings, costUsd: cost, file: FINDINGS_FILE };
}

export function readFindings() {
  if (!existsSync(FINDINGS_FILE)) return [];
  return readFileSync(FINDINGS_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((f) => f.category);
}

// Pure aggregation for the synthesis prompt and for tests.
export function aggregate(findings) {
  const by = new Map();
  for (const f of findings) {
    const k = f.category;
    const e = by.get(k) ?? { category: k, count: 0, repos: {}, guardTypes: {}, adjudications: {}, severities: {}, examples: [] };
    e.count++;
    e.repos[f.source?.repo ?? "unknown"] = (e.repos[f.source?.repo ?? "unknown"] ?? 0) + 1;
    e.guardTypes[f.guard_type] = (e.guardTypes[f.guard_type] ?? 0) + 1;
    e.adjudications[f.adjudication] = (e.adjudications[f.adjudication] ?? 0) + 1;
    e.severities[f.severity] = (e.severities[f.severity] ?? 0) + 1;
    if (e.examples.length < 3) e.examples.push({ ref: f.source?.ref, location: f.location, summary: f.summary });
    by.set(k, e);
  }
  return [...by.values()].sort((a, b) => b.count - a.count);
}
