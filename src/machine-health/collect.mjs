// Fixed, one-shot macOS observations. Never collect argv, env, cwd or usernames.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { cpus, freemem, totalmem } from "node:os";

export const MAX_PROCESSES = 20_000;
export const MAX_PS_BYTES = 8 * 1024 * 1024;
export const PROCESS_CLASSES = ["computer-use", "javascript-runtime", "python-runtime", "file-events", "other"];

function classify(executable) {
  const name = basename(executable).toLowerCase();
  if (name === "skycomputeruseclient") return "computer-use";
  if (/^(node|bun|deno)$/.test(name)) return "javascript-runtime";
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(name)) return "python-runtime";
  if (name === "fseventsd") return "file-events";
  return "other";
}

function elapsed(text) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text);
  if (!m) throw new Error("machine-health: malformed process elapsed time");
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

export function parseProcesses(text) {
  if (typeof text !== "string" || Buffer.byteLength(text) > MAX_PS_BYTES) throw new Error("machine-health: process observation too large");
  const lines = text.trim().split("\n");
  if (!text.trim() || lines.length > MAX_PROCESSES) throw new Error("machine-health: process observation missing or over limit");
  const seen = new Set();
  return lines.map((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m) throw new Error("machine-health: malformed process observation");
    const [, pid, ppid, cpu, rss, age, executable] = m;
    if (seen.has(pid)) throw new Error("machine-health: duplicate process identity");
    seen.add(pid);
    const row = { pid: Number(pid), ppid: Number(ppid), cpu: Number(cpu), rssMiB: Number(rss) / 1024,
      ageSeconds: elapsed(age), class: classify(executable),
      identity: createHash("sha256").update(executable).digest("hex") };
    if (![row.pid, row.ppid, row.cpu, row.rssMiB, row.ageSeconds].every(Number.isFinite)) throw new Error("machine-health: invalid numeric process observation");
    return row;
  });
}

// Child output/errors never escape: an exec error can embed its output. No shell,
// hooks, callbacks, or dynamically configured child commands are involved.
function fixedRead(file, args, maxBuffer, run) {
  try {
    return run(file, args, { encoding: "utf8", timeout: 3000, maxBuffer, killSignal: "SIGKILL",
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"] });
  } catch { throw new Error("machine-health: bounded system observation failed"); }
}

export function collectMac({ platform = process.platform, run = execFileSync, clock = Date.now,
  system = { cpus, freemem, totalmem } } = {}) {
  if (platform !== "darwin") throw new Error("machine-health: native collector currently supports macOS only");
  const started = clock();
  const processes = parseProcesses(fixedRead("/bin/ps", ["-axww", "-o", "pid=,ppid=,pcpu=,rss=,etime=,comm="], MAX_PS_BYTES, run));
  // Missing kernel pressure support is explicit unknown, never inferred from % RAM.
  let pressure = "unknown";
  let swapMiB = null;
  try {
    const n = fixedRead("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], 4096, run).trim();
    pressure = ({ 1: "normal", 2: "warning", 4: "critical" })[n] ?? "unknown";
  } catch { /* optional kernel metric */ }
  try {
    const raw = fixedRead("/usr/sbin/sysctl", ["-n", "vm.swapusage"], 4096, run);
    const m = /used\s*=\s*([\d.]+)([MG])/.exec(raw);
    if (m) swapMiB = Number(m[1]) * (m[2] === "G" ? 1024 : 1);
  } catch { /* optional swap metric */ }
  return { observedAt: new Date(clock()).toISOString(), platform: "darwin", processes,
    logicalCpus: system.cpus().length, totalMiB: system.totalmem() / 1048576,
    freeMiB: system.freemem() / 1048576, pressure, swapMiB, durationMs: clock() - started };
}
