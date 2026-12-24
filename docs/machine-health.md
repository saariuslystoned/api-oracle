# Machine-health observations

From the installed API Oracle checkout:

```sh
bin/oracle machine-health sample --json
bin/oracle machine-health sample --enqueue
```

The first command is local only. The second allows an incident into the normal
queue, where the existing drainer can spend API credit and produce an ordinary
Oracle brief. No daemon is installed or started by either command. The capability
is macOS-only; other platforms fail explicitly. It is not continuous protection.

Exit codes: 0 healthy or throttled, 1 observation needs attention, 2 existing
collector lock. Other failures follow the CLI error path. Non-JSON healthy and
unchanged incident samples are quiet; new issue kinds/severity or an hour-long
reminder print one local line. JSON always reports the status and queue decision.

## What it detects

- A same-reported-executable parent chain at depth eight, distinct from a large
  set of unrelated processes. This uses `ps comm` equality, not an on-disk inode
  or signature verification. It is evidence for investigation, not a kill list.
- Growth of at least 32 processes of one reported executable in five minutes,
  when a prior group is present; total process count of at least 2,000.
- JavaScript runtime processes at least seven days old, when there are four or
  their summed RSS is at least 512 MiB. They are **candidates**, not confirmed
  development servers or abandoned processes; ownership requires a separate
  exact-target inventory. Long-running legitimate services may appear here.
- Kernel warning/critical memory pressure, or at least 512 MiB additional swap
  use across recent samples. Unsupported kernel pressure is reported unknown.
  Free RAM and summed RSS are context only: cache is useful, RSS can double-count
  shared memory and is not macOS physical footprint.

A maximum of eight issues is reported. Growth compares the previous sample only
when it is at most 30 minutes old (five minutes for process-growth alerts); the
local history holds at most 64 executable-group counts. New or omitted groups
need another sample for growth detection. An immediately deep chain needs none.

## Bounds and privacy

Three fixed commands at most, each with a three-second timeout, no shell or
callbacks; process output is capped at eight MiB and 20,000 rows. Exceeding a cap
is a failed observation, never a healthy result. The `ps` fields are PID, parent
PID, CPU, RSS, elapsed time and reported executable. No command arguments,
environment, usernames, working directories, open files or credentials are read.
Executable paths are converted immediately to local equality hashes and fixed
classes; PID-level records live only in memory.

`state/machine-health/latest.json` is a single 0600 snapshot, capped at 64 KiB.
It contains aggregate counts, a maximum of 64 local executable equality hashes,
last report and intake dedupe state. No unbounded sample log is written.
`sample.lock` admits one collector per installation; a nested invocation exits
without a child. Samples less than ten seconds apart are throttled. After a crash,
inspect the recorded PID before manually removing a stale lock; the tool never
kills a process or steals a lock. Use one installation per machine.

Only numeric metrics and fixed classifications enter the new lane. Revalidation
at prompt construction drops unknown keys and rejects unexpected string values.
No hostname, PID, executable identity, path or free-form process text is sent.
The model has no tools and a 2,000-token output cap (including OpenAI reasoning
tokens); its ordinary brief can recommend read-only investigation,
not execute remediation. Existing Oracle queue, provider, key and brief machinery
is unchanged. Intake allows one pending machine-health ticket, a one-hour cooldown
and four investigations per UTC day. A full/large shared queue fails closed. A
reservation before queue write may drop one investigation on a crash, but the
local report remains; it does not retry paid work without bounds.

## Activation proposal — not enabled

After merge and operator review, one owned scheduler could run the command every
60 seconds with an outer 15-second watchdog. Detection latency for a persistent
incident includes the polling interval plus collection time, and failed or
starved samples provide no latency guarantee. A 60-second interval can miss an
explosive fork chain's early growth; the eight-deep synthetic test proves the
detector, not timely continuous protection. Preventing the incident still needs
the notify-cycle fix and an appropriate process/resource boundary.

Start local-only, observe its false
positive rate and choose a local notification destination. If approved, add
`--enqueue` for bounded API interpretation. Report collection failures and stale
locks locally even when the API is unavailable. Do not attach this command to
Codex's legacy notify callback: that path can cause recursive wrapper loops.

There is no service file, scheduler change, automatic kill, system-daemon restart,
public listener, new API credential or new external notification in this change.
