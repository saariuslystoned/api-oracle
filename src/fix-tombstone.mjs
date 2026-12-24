// Tombstone for the retired `oracle fix` lane (owner decision 2026-12-17,
// decisions/2026-10-29-spend-lanes-lock.md "Amendment 2026-12-17").
//
// `fix.auto` was disabled on 2026-12-01 (#88) and the live auto-pass record
// shows zero live runs, so the Agent SDK / Codex repair loop, its
// scheduled pass, its PR watcher and its custom bash/gh policy parsers were
// removed instead of maintained. Every former entry point now refuses with
// this message before touching state, the network, `gh` or a provider.
// Historical `fix` ledger rows, `state/fix/` files and `fixRuns` approval
// history are left untouched and stay readable.
export const FIX_TOMBSTONE_DECISION = "decisions/2026-10-29-spend-lanes-lock.md (Amendment 2026-12-17)";

export const FIX_RETIRED_MESSAGE = [
  "oracle fix is retired (tombstoned 2026-12-17; fix.auto off since 2026-12-01 in #88, no live runs recorded).",
  "Nothing ran: no worktree, provider, network or gh call.",
  `Decision: ${FIX_TOMBSTONE_DECISION}.`,
  "Guards stay available read-only: oracle guards list | status <id> | report. Implement an approved guard in an ordinary reviewed PR.",
].join("\n");

// The drainer and `oracle ask` refuse the retired lane, including tickets a
// pre-tombstone checkout may have left in the queue.
export function fixRefusal(ticket) {
  return ticket?.lane === "fix" ? FIX_RETIRED_MESSAGE : null;
}
