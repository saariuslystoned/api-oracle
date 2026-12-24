// Bounded, atomic local state using the existing lessons lock (no new service).
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, writeFileSync, constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { STATE_DIR } from "../config.mjs";
import { fileLock } from "../lessons/run.mjs";
import { MAX_PROPOSALS, validId } from "./model.mjs";

export const PROPOSALS_DIR = join(STATE_DIR, "proposals");
export const STATE_FILE = join(PROPOSALS_DIR, "inbox.json");
const MAX_STATE = 8 * 1024 * 1024;
export function noSymlinks(path) {
  for (let p = resolve(path);; p = dirname(p)) {
    let st;
    try { st = lstatSync(p); }
    catch (e) { if (e.code !== "ENOENT") throw e; st = null; }
    if (st?.isSymbolicLink()) throw new Error("symlinked proposal path refused");
    if (dirname(p) === p) break;
  }
}
export function readBoundedJson(path, max = MAX_STATE) {
  noSymlinks(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > max) throw new Error("invalid or oversized proposal input");
    // Fixed buffer bounds the read even if a concurrent producer grows the file.
    const buf = Buffer.alloc(max + 1);
    const n = readFileSyncBounded(fd, buf);
    if (n > max) throw new Error("oversized proposal input");
    return JSON.parse(buf.subarray(0, n).toString("utf8"));
  } finally { closeSync(fd); }
}
function readFileSyncBounded(fd, buf) {
  let n = 0;
  while (n < buf.length) { const count = readSync(fd, buf, n, buf.length - n, null); if (!count) break; n += count; }
  return n;
}
export function readInbox(file = STATE_FILE) {
  noSymlinks(file);
  if (!existsSync(file)) return { version: 1, proposals: [], failures: [] };
  const s = readBoundedJson(file);
  if (s.version !== 1 || !Array.isArray(s.proposals) || s.proposals.length > MAX_PROPOSALS || !Array.isArray(s.failures) || s.failures.length > 20) throw new Error("invalid proposal state");
  const ids = new Set();
  for (const p of s.proposals) {
    if (!validId(p.id) || ids.has(p.id) || !/^[a-f0-9]{64}$/.test(p.digest) || !["pending", "accepted", "rejected"].includes(p.status) || !p.data || typeof p.reason !== "string") throw new Error("invalid proposal record");
    if (p.issue !== null && (!Number.isSafeInteger(p.issue) || p.issue <= 0)) throw new Error("invalid proposal issue");
    ids.add(p.id);
  }
  return s;
}
export function writeInbox(file, state) {
  noSymlinks(file);
  const data = JSON.stringify(state, null, 2) + "\n";
  if (Buffer.byteLength(data) > MAX_STATE) throw new Error("proposal state size limit exceeded");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
  // Persist the rename before a remote create can occur, not just file bytes.
  const dirFd = openSync(dirname(file), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
}
export async function withInbox(fn, { file = STATE_FILE } = {}) {
  noSymlinks(file);
  noSymlinks(`${file}.lock`);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lock = fileLock(`${file}.lock`);
  const got = lock.acquire();
  if (!got.ok) throw new Error("another proposal pass holds the inbox lock");
  const save = (state) => { if (!lock.owns()) throw new Error("proposal lock lost"); writeInbox(file, state); };
  try { return await fn(readInbox(file), save); } finally { lock.release(); }
}
