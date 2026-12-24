// Tombstone: `oracle fix` was retired on 2026-12-17
// (decisions/2026-10-29-spend-lanes-lock.md, "Amendment 2026-12-17").
//
// This module no longer runs, schedules or watches anything. It survives only
// as a re-export of the shared pass lock so the existing `src/gardener/*`
// imports keep resolving while open Gardener PRs own those files; point those
// imports at ../locks.mjs and delete this file once they land.
export { acquireLock, lockHeld, readLock } from "../locks.mjs";
