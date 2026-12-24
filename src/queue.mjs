import { readdirSync, readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { QUEUE_DIR, ensureStateDirs } from "./config.mjs";

export function newId() {
  const t = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
  return `${t}-${randomBytes(2).toString("hex")}`;
}

export function enqueue(ticket) {
  ensureStateDirs();
  const id = ticket.id ?? newId();
  const t = { id, createdAt: new Date().toISOString(), ...ticket };
  writeFileSync(join(QUEUE_DIR, `${id}.json`), JSON.stringify(t, null, 2));
  return t;
}

export function pending() {
  ensureStateDirs();
  return readdirSync(QUEUE_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(QUEUE_DIR, f), "utf8")));
}

export function claim(id) {
  const from = join(QUEUE_DIR, `${id}.json`);
  const dir = join(QUEUE_DIR, "running");
  if (!existsSync(dir)) mkdirSync(dir);
  const to = join(dir, `${id}.json`);
  renameSync(from, to);
  return to;
}

export function finish(id) {
  const from = join(QUEUE_DIR, "running", `${id}.json`);
  const dir = join(QUEUE_DIR, "done");
  if (!existsSync(dir)) mkdirSync(dir);
  if (existsSync(from)) renameSync(from, join(dir, `${id}.json`));
}
