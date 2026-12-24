// The configured GitHub App client for the lessons PR: find the PR on
// the lessons branch, open it as a DRAFT, update its body. That is the whole
// surface: there is no method that marks a PR ready, reviews it or merges it,
// so the batch cannot do those by construction. The token comes from the
// local key cache on workstations or the non-interactive 0400 service-account
// token file in headless mode (never a desktop 1Password prompt in a nightly run);
// fetch is injectable for tests. The one read beyond the
// lessons PR is prState: a single PR's state at a fixed api.github.com path
// built from a validated owner/name and number, under a deadline and a size
// bound, for the publication PR-state check in src/lessons/land.mjs.
import { ConfigValidationError, assertLiveConfig, isLoopbackUrl, isSyntheticRepo } from "../config.mjs";
import { ORACLE_APP_BOT, appBot, appSlug, installationToken } from "../github-app.mjs";
import { resolveUnattendedField } from "../keys.mjs";
import { PR_REPO } from "./proposals.mjs";

export const APP_AS = ORACLE_APP_BOT;

export async function lessonsAppToken(cfg, ghRepo, { cache = null, resolve = resolveUnattendedField, mint = installationToken, apiBase } = {}) {
  if (!cache && mint === installationToken && !isLoopbackUrl(apiBase)) {
    assertLiveConfig(cfg, { kind: "github-write", targetRepo: ghRepo, apiBaseUrl: apiBase ?? null });
  }
  const c = cfg.comments ?? {};
  const slug = appSlug(cfg);
  if (!c.appIdField || !c.appPrivateKeyField) return { token: null, reason: "no App credential fields configured (comments.appIdField, comments.appPrivateKeyField)" };
  const appIdRes = cache ? { value: cache(c.appIdField), error: null } : resolve(cfg, c.appIdField);
  const pemRes = cache ? { value: cache(c.appPrivateKeyField), error: null } : resolve(cfg, c.appPrivateKeyField);
  const appId = appIdRes?.value ?? null;
  const pem = pemRes?.value ?? null;
  if (!appId || !pem) {
    const err = appIdRes?.error || pemRes?.error;
    return { token: null, reason: err || `the ${slug} App credential is not in this machine's key cache (oracle keys sync pulls it)` };
  }
  try {
    const t = await mint({ appId, privateKeyPem: pem, ghRepo, permissions: { contents: "write", pull_requests: "write" }, slug, ...(apiBase ? { apiBase } : {}) });
    return { token: t.token, as: appBot(cfg), expiresAt: t.expiresAt };
  } catch (e) {
    return { token: null, reason: `${slug} App token failed: ${String(e.message).split("\n")[0]}` };
  }
}

export function prFacts(p) {
  if (!p) return null;
  return {
    number: p.number,
    state: p.merged_at ? "merged" : p.state === "open" ? "open" : p.state === "closed" ? "closed" : "unknown",
    draft: Boolean(p.draft),
    createdAt: p.created_at ?? null,
    url: p.html_url ?? null,
    title: p.title ?? null,
    headSha: p.head?.sha ?? null,
    headRef: p.head?.ref ?? null,
    baseRef: p.base?.ref ?? null,
  };
}

export const PR_LOOKUP_TIMEOUT_MS = 10_000;
export const PR_LOOKUP_MAX_BYTES = 1_000_000;

// The only URL prState ever fetches. Throws on anything that is not a GitHub
// owner/name and a positive safe integer.
export function prStateUrl(repo, number) {
  if (typeof repo !== "string" || !PR_REPO.test(repo)) throw new Error("untrusted PR repository reference");
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error("untrusted PR number");
  const [owner, name] = repo.split("/");
  return `https://api.github.com/repos/${owner}/${name}/pulls/${number}`;
}

async function readBounded(res, maxBytes) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`PR lookup response over ${maxBytes} bytes`);
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { reader.cancel().catch(() => {}); throw new Error(`PR lookup response over ${maxBytes} bytes`); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text) > maxBytes) throw new Error(`PR lookup response over ${maxBytes} bytes`);
  return text;
}

// "open", "merged" or "closed"; throws on any error, timeout, oversize or
// response that is not the PR asked for. One deadline covers the request and
// the body; redirects are refused, so nothing but the fixed URL is fetched.
export async function fetchPrState({ token, repo, number, fetchImpl = globalThis.fetch, timeoutMs = PR_LOOKUP_TIMEOUT_MS, maxBytes = PR_LOOKUP_MAX_BYTES }) {
  const url = prStateUrl(repo, number);
  const ctrl = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { ctrl.abort(); reject(new Error(`PR lookup timed out after ${timeoutMs}ms`)); }, timeoutMs);
  });
  const lookup = (async () => {
    const res = await fetchImpl(url, { method: "GET", redirect: "error", signal: ctrl.signal, headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } });
    if (!res.ok) throw new Error(`GitHub GET ${repo}#${number} -> ${res.status}`);
    const p = JSON.parse(await readBounded(res, maxBytes));
    if (p?.number !== number) throw new Error(`GitHub GET ${repo}#${number} answered another PR`);
    if (p.merged_at) return "merged";
    if (p.state === "open") return "open";
    if (p.state === "closed") return "closed";
    throw new Error(`GitHub GET ${repo}#${number}: unknown state`);
  })();
  try { return await Promise.race([lookup, deadline]); } finally { clearTimeout(timer); }
}

export function githubClient({ token, ghRepo, fetchImpl = globalThis.fetch, as = APP_AS }) {
  if (!token) throw new Error("githubClient: no token");
  const [owner] = ghRepo.split("/");
  const api = async (path, { method = "GET", body } = {}) => {
    const ctrl = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { ctrl.abort(); reject(new Error(`GitHub ${method} timed out`)); }, PR_LOOKUP_TIMEOUT_MS);
    });
    const lookup = (async () => {
      const res = await fetchImpl(`https://api.github.com${path}`, {
        method,
        redirect: "error",
        signal: ctrl.signal,
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await readBounded(res, PR_LOOKUP_MAX_BYTES);
      if (!res.ok) throw new Error(`GitHub ${method} ${path} -> ${res.status}`);
      return text ? JSON.parse(text) : null;
    })();
    try { return await Promise.race([lookup, deadline]); }
    finally { clearTimeout(timer); }
  };
  return {
    as,
    // The newest PR whose head is the lessons branch, open, closed or merged.
    async findPr(branch) {
      const list = await api(`/repos/${ghRepo}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=all&sort=created&direction=desc&per_page=10`);
      const pr = (list ?? []).find((p) => p.head?.ref === branch) ?? null;
      return prFacts(pr);
    },
    async createDraftPr({ head, base, title, body }) {
      if (fetchImpl === globalThis.fetch && isSyntheticRepo(ghRepo)) {
        throw new ConfigValidationError(`Refusing GitHub PR creation on placeholder repository ${ghRepo}`, { code: "CONFIG_SYNTHETIC_BLOCKED" });
      }
      return prFacts(await api(`/repos/${ghRepo}/pulls`, { method: "POST", body: { title, head, base, body, draft: true } }));
    },
    async updatePrBody(number, body) {
      if (fetchImpl === globalThis.fetch && isSyntheticRepo(ghRepo)) {
        throw new ConfigValidationError(`Refusing GitHub PR update on placeholder repository ${ghRepo}`, { code: "CONFIG_SYNTHETIC_BLOCKED" });
      }
      return prFacts(await api(`/repos/${ghRepo}/pulls/${number}`, { method: "PATCH", body: { body } }));
    },
    // Read-only: the live state of one PR the publication check names.
    async prState(repo, number) {
      return fetchPrState({ token, repo, number, fetchImpl });
    },
  };
}
