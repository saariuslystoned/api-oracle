// Fixed destination, existing App resolver, no auth fallback or permission grant.
import { ConfigValidationError, assertLiveConfig, isSyntheticRepo } from "../config.mjs";
import { lessonsAppToken, APP_AS } from "../lessons/github.mjs";
import { appBot, installationToken } from "../github-app.mjs";
import { INBOX, inboxRepoFor } from "./model.mjs";

export async function proposalClient(cfg) {
  const inbox = inboxRepoFor(cfg);
  assertLiveConfig(cfg, { kind: "github-write", targetRepo: inbox });
  const auth = await lessonsAppToken(cfg, inbox, {
    // Request only an already-granted installation capability. GitHub refuses
    // if the installation lacks it; this never installs or grants permissions.
    mint: (args) => installationToken({ ...args, permissions: { issues: "write" } }),
  });
  if (!auth.token) throw Object.assign(new Error("proposal App authentication unavailable; no identity fallback"), { code: "APP_UNAVAILABLE" });
  return issueClient({ token: auth.token, inbox, as: auth.as ?? appBot(cfg) });
}

export function issueClient({ token, inbox = INBOX, as = APP_AS, fetchImpl = globalThis.fetch, timeoutMs = 15_000, maxBytes = 2 * 1024 * 1024 }) {
  if (!token) throw new Error("proposal client requires App token");
  let requests = 0;
  const api = async (suffix, method = "GET", body) => {
    if (method !== "GET" && fetchImpl === globalThis.fetch && isSyntheticRepo(inbox)) {
      throw new ConfigValidationError(`Refusing GitHub proposal write to placeholder repository ${inbox}`, { code: "CONFIG_SYNTHETIC_BLOCKED" });
    }
    if (++requests > 20) throw Object.assign(new Error("proposal request budget exceeded"), { code: "REQUEST_LIMIT" });
    const controller = new AbortController();
    let timer;
    const operation = async () => {
      const res = await fetchImpl(`https://api.github.com/repos/${inbox}${suffix}`, {
        method, redirect: "error", signal: controller.signal,
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      let raw = "";
      if (res.body) {
        const reader = res.body.getReader(); const chunks = []; let size = 0;
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maxBytes) { await reader.cancel(); throw Object.assign(new Error("proposal response too large"), { code: "RESPONSE_LIMIT" }); }
            chunks.push(Buffer.from(value));
          }
          raw = Buffer.concat(chunks).toString("utf8");
        } finally { reader.releaseLock(); }
      }
      if (!res.ok) {
        // Do not persist raw remote text or reflected credentials in proof/state.
        const platform = /The owner of this application has been marked as spammy\./.test(raw);
        throw Object.assign(new Error(platform ? "GitHub App owner platform restriction (marked as spammy)" : `GitHub proposal request refused (${res.status})`), {
          code: platform ? "APP_OWNER_RESTRICTED" : "GITHUB_REFUSED", status: res.status,
          definiteRejection: res.status >= 400 && res.status < 500 && ![408, 429].includes(res.status),
        });
      }
      try { return raw ? JSON.parse(raw) : null; }
      catch { throw Object.assign(new Error("invalid GitHub proposal JSON response"), { code: "INVALID_RESPONSE" }); }
    };
    try {
      return await Promise.race([operation(), new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(Object.assign(new Error("proposal request deadline exceeded"), { code: "DEADLINE" })); }, timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  };
  const number = (n) => { if (!Number.isSafeInteger(n) || n <= 0) throw new Error("invalid issue number"); return n; };
  const pages = async (path, limit) => {
    const all = [];
    for (let page = 1; page <= limit; page++) {
      const rows = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      if (!Array.isArray(rows)) throw Object.assign(new Error("invalid proposal list response"), { code: "INVALID_RESPONSE" });
      all.push(...rows);
      if (rows.length < 100) return all;
    }
    throw Object.assign(new Error("proposal pagination incomplete; publication refused"), { code: "PAGE_LIMIT" });
  };
  return {
    as,
    inbox,
    listIssues: () => pages("/issues?state=all&sort=created&direction=asc", 10),
    getIssue: (n) => api(`/issues/${number(n)}`),
    comments: (n) => pages(`/issues/${number(n)}/comments`, 3),
    create: ({ title, body }) => api("/issues", "POST", { title, body }),
    update: (n, fields) => api(`/issues/${number(n)}`, "PATCH", fields),
  };
}
