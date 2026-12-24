// Mint a short-lived GitHub App installation token for the api-oracle App so
// PR comments post as `api-oracle[bot]` (or configured comments.appSlug), never as the owner's login. The App
// id and private key come through the same key resolver as provider keys
// (1Password item fields, cached in the local secret store). Tokens live one
// hour; we mint per run and never write them anywhere.
import { createSign } from "node:crypto";
import { ConfigValidationError, isLoopbackUrl, isSyntheticRepo } from "./config.mjs";

export const ORACLE_APP_SLUG = "api-oracle";
export const ORACLE_APP_BOT = `${ORACLE_APP_SLUG}[bot]`;

export function appSlug(cfg) {
  const s = cfg?.comments?.appSlug;
  return typeof s === "string" && s.trim() ? s.trim() : ORACLE_APP_SLUG;
}

export function appBot(cfg) {
  return `${appSlug(cfg)}[bot]`;
}

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

// Pure: build the App JWT from id + PEM. Tested for shape only.
export function appJwt(appId, privateKeyPem, now = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: String(appId) }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  const sig = b64url(signer.sign(privateKeyPem));
  return `${header}.${payload}.${sig}`;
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

function definitePreSend(error) {
  const codes = chainCodes(error);
  return codes.length > 0 && codes.every((code) => PRE_SEND_NETWORK_CODES.has(code));
}

// phase is "pre-send" (request never left), "request" (transport failed and
// delivery cannot be excluded), "body" (headers arrived, body read failed),
// or "parse" (body arrived but was not JSON). ambiguousAck means a comment
// POST may already exist, so the daily quota slot must be kept.
function tagGitHubError(error, { phase, status = null, ambiguous = false }) {
  const err = error instanceof Error ? error : new Error(String(error ?? "GitHub request failed"));
  err.phase = phase;
  if (status != null) err.status = status;
  if (phase === "pre-send") {
    err.preSend = true;
    err.ambiguousAck = false;
    err.postAckLost = false;
  } else if (ambiguous) {
    err.preSend = false;
    err.ambiguousAck = true;
    err.postAckLost = true;
  }
  return err;
}

async function ghApi(path, { token, method = "GET", body, apiBase = "https://api.github.com" } = {}) {
  let res;
  try {
    res = await fetch(`${apiBase.replace(/\/+$/, "")}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    const preSend = definitePreSend(e);
    throw tagGitHubError(e, { phase: preSend ? "pre-send" : "request", ambiguous: !preSend });
  }
  let text;
  try {
    text = await res.text();
  } catch (e) {
    const success = res.status >= 200 && res.status < 300;
    const server = res.status >= 500 && res.status <= 599;
    throw tagGitHubError(e, { phase: "body", status: res.status, ambiguous: success || server || res.status === 408 || res.status === 429 });
  }
  if (!res.ok) {
    const err = new Error(`GitHub ${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
    const ambiguous = res.status === 408 || res.status === 429 || (res.status >= 500 && res.status <= 599);
    throw tagGitHubError(err, { phase: "response", status: res.status, ambiguous });
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    const err = e instanceof SyntaxError ? e : new SyntaxError(String(e?.message ?? e));
    if (e?.cause && !err.cause) err.cause = e.cause;
    const success = res.status >= 200 && res.status < 300;
    const server = res.status >= 500 && res.status <= 599;
    throw tagGitHubError(err, { phase: "parse", status: res.status, ambiguous: success || server || res.status === 408 || res.status === 429 });
  }
}

// Installation token scoped to the owner (org or user) of ghRepo.
export async function installationToken({ appId, privateKeyPem, ghRepo, permissions = { pull_requests: "write" }, apiBase = "https://api.github.com", slug = ORACLE_APP_SLUG }) {
  const jwt = appJwt(appId, privateKeyPem);
  const owner = ghRepo.split("/")[0];
  const installs = await ghApi("/app/installations?per_page=100", { token: jwt, apiBase });
  const inst = installs.find((i) => i.account?.login?.toLowerCase() === owner.toLowerCase());
  if (!inst) throw new Error(`${slug} App is not installed on ${owner}`);
  const tok = await ghApi(`/app/installations/${inst.id}/access_tokens`, { token: jwt, method: "POST", body: { repositories: [ghRepo.split("/")[1]], permissions }, apiBase });
  return { token: tok.token, expiresAt: tok.expires_at, installationId: inst.id };
}

export async function commentOnPr({ token, ghRepo, number, body, apiBase = "https://api.github.com" }) {
  if (!isLoopbackUrl(apiBase) && isSyntheticRepo(ghRepo)) {
    throw new ConfigValidationError(`Refusing GitHub PR comment on placeholder repository ${ghRepo}`, { code: "CONFIG_SYNTHETIC_BLOCKED" });
  }
  const r = await ghApi(`/repos/${ghRepo}/issues/${number}/comments`, { token, method: "POST", body: { body }, apiBase });
  if (!r?.html_url) {
    const err = new Error("GitHub comment response omitted html_url");
    err.phase = "parse";
    err.status = 201;
    err.ambiguousAck = true;
    err.postAckLost = true;
    throw err;
  }
  return r.html_url;
}
