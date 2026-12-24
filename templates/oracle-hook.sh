#!/usr/bin/env bash
# Status: Withdrawn (2026-10-29 amendment).
# Kept in-tree as a syntax-checked record; do NOT install in product repos.
#
# api-oracle hook shim for Claude Code cloud sessions. Copy to
# .claude/hooks/oracle.sh in a product repo and wire it from
# .claude/settings.json (see templates/cloud-settings.json).
#
# Local sessions are left alone: on a developer machine the user-level hooks
# installed by `oracle setup` already cover this repo. In a cloud sandbox
# (CLAUDE_CODE_REMOTE=true) this shim installs the one reviewed api-oracle
# revision named below, verifies it, bootstraps the drainer once per session,
# and forwards hook events. Every failure is soft: the session always starts,
# the hook never blocks, and nothing executes unless the checkout matches the
# pinned revision exactly.
#
# Bumping ORACLE_REV is a reviewed change to this repository, on purpose.
set -uo pipefail

[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0

ORACLE_REV="__ORACLE_REV__"   # full commit SHA of api-oracle, set when this file is copied
ORACLE_REPO_URL="${ORACLE_REPO_URL:-https://github.com/example-org/api-oracle.git}"

event="${1:-}"
managed_dir="$HOME/.api-oracle/$ORACLE_REV"                 # the only directory this shim may create or delete
oracle_dir="${ORACLE_DIR:-$managed_dir}"                     # an override is used as-is, never modified
oracle="$oracle_dir/bin/oracle"

note() {
  # Soft failure: say why in SessionStart context, never fail the session.
  if [ "$event" = "session-start" ]; then
    printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"api-oracle cloud: %s Delegated audits are unavailable in this session."}}' "$1"
  fi
  exit 0
}

case "$ORACLE_REV" in
  *[!0-9a-f]*|"") note "ORACLE_REV in .claude/hooks/oracle.sh is not a full commit SHA." ;;
esac
[ "${#ORACLE_REV}" -eq 40 ] || note "ORACLE_REV in .claude/hooks/oracle.sh is not a full commit SHA."

# True only when the checkout is exactly the pinned revision with a clean tree.
verified() {
  [ -x "$oracle" ] || return 1
  [ "$(git -C "$oracle_dir" rev-parse --verify HEAD 2>/dev/null)" = "$ORACLE_REV" ] || return 1
  [ -z "$(git -C "$oracle_dir" status --porcelain 2>/dev/null)" ] || return 1
  return 0
}

# Clone from the configured URL only, then check out the pinned commit. When
# the URL is a GitHub repository and gh is authenticated, gh clones that same
# repository (never a hard-coded one); plain git is the fallback.
clone_configured() {
  local slug
  slug="$(printf '%s' "$ORACLE_REPO_URL" | sed -nE 's#^(https://github\.com/|git@github\.com:)([^/]+/[^/]+)/?$#\2#p' | sed -E 's/\.git$//')"
  if [ -n "$slug" ] && command -v gh >/dev/null 2>&1; then
    gh repo clone "$slug" "$oracle_dir" -- --quiet --no-checkout >/dev/null 2>&1 && return 0
    rm -rf "$oracle_dir"
  fi
  git clone --quiet --no-checkout "$ORACLE_REPO_URL" "$oracle_dir" >/dev/null 2>&1
}

# Install only into the managed, revision-specific directory. An overridden
# ORACLE_DIR that fails verification is left untouched and delegation is
# skipped; nothing outside $managed_dir is ever deleted.
install_pinned() {
  [ "$oracle_dir" = "$managed_dir" ] || return 1
  rm -rf "$managed_dir"
  mkdir -p "$(dirname "$managed_dir")" || return 1
  clone_configured || return 1
  git -C "$oracle_dir" fetch --quiet --depth 1 origin "$ORACLE_REV" >/dev/null 2>&1 || true
  git -C "$oracle_dir" checkout --quiet --detach "$ORACLE_REV" >/dev/null 2>&1 || return 1
  verified
}

case "$event" in
  session-start)
    if ! verified && ! install_pinned; then
      if [ "$oracle_dir" != "$managed_dir" ]; then
        note "ORACLE_DIR=$oracle_dir is not the pinned revision $ORACLE_REV with a clean tree; it was left untouched."
      fi
      note "could not install api-oracle at the pinned revision $ORACLE_REV from $ORACLE_REPO_URL; ensure the cloud environment can read that repository."
    fi
    [ -n "${CLAUDE_ENV_FILE:-}" ] && printf 'export ORACLE_DIR=%q\nexport PATH=%q:$PATH\n' "$oracle_dir" "$oracle_dir/bin" >> "$CLAUDE_ENV_FILE"
    exec "$oracle" cloud-bootstrap
    ;;
  stop|prompt)
    verified || exit 0
    exec "$oracle" hook "$event"
    ;;
  *)
    exit 0
    ;;
esac
