#!/usr/bin/env bash
# Registers the cursor-plugins marketplace pinned in .claude/settings.json and installs pstack
# for Claude Code at that commit. Cloud environments run this from the setup script and cache
# the result, so a pin change reaches cloud sessions only after the environment cache is rebuilt.
# Installs at user scope because cloud sessions do not persist workspace trust, and Claude Code
# loads project-scope plugins only in a trusted workspace.
# Does nothing when the claude CLI is absent.
set -euo pipefail

log() {
  printf '[setup-pstack] %s\n' "$*"
}

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

if ! command -v claude >/dev/null 2>&1; then
  log "claude CLI not found; skipping pstack."
  exit 0
fi

settings=".claude/settings.json"
repo="$(sed -n 's/.*"repo"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$settings" | head -n 1)"
ref="$(sed -n 's/.*"ref"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{40\}\)".*/\1/p' "$settings" | head -n 1)"

if [ "$repo" != "cursor/plugins" ] || [ -z "$ref" ]; then
  log "${settings} must pin cursor/plugins to a full commit SHA."
  exit 1
fi

plugins_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins"

# Prints the commit SHA of the user-scope pstack install, or nothing.
installed_sha() {
  [ -f "$plugins_dir/installed_plugins.json" ] || return 0
  awk '
    /"pstack@cursor-plugins"/ { in_pstack = 1; next }
    !in_pstack { next }
    /^[[:space:]]*\]/ { exit }
    match($0, /"scope"[[:space:]]*:[[:space:]]*"[a-z]+"/) {
      scope = substr($0, RSTART, RLENGTH)
      sub(/.*:[[:space:]]*"/, "", scope)
      sub(/"$/, "", scope)
    }
    scope == "user" && match($0, /"gitCommitSha"[[:space:]]*:[[:space:]]*"[0-9a-f]+"/) {
      value = substr($0, RSTART, RLENGTH)
      sub(/.*:[[:space:]]*"/, "", value)
      sub(/"$/, "", value)
      print value
      exit
    }
  ' "$plugins_dir/installed_plugins.json"
}

# Run the plugin commands outside the repository so they never rewrite .claude/settings.json.
cd "$HOME"

current="$(installed_sha)"
if [ "$current" = "$ref" ]; then
  log "pstack is already installed at ${ref}."
  exit 0
fi

# Re-adding a known marketplace keeps its old ref, so drop it before pinning the new commit.
# Removing it also uninstalls every plugin from it, so stop when any plugin besides pstack uses it.
if [ -n "$current" ] || grep -q '"cursor-plugins"' "$plugins_dir/known_marketplaces.json" 2>/dev/null; then
  others="$(grep -o '"[^"]*@cursor-plugins"' "$plugins_dir/installed_plugins.json" 2>/dev/null \
    | tr -d '"' | grep -vx 'pstack@cursor-plugins' | sort -u | tr '\n' ' ' || true)"
  if [ -n "$others" ]; then
    log "cursor-plugins also provides ${others}; not replacing it. Re-pin it to ${ref} by hand."
    exit 1
  fi
  log "Replacing cursor-plugins at ${current:-unknown commit}..."
  claude plugin marketplace remove cursor-plugins --scope user || log "No user-scope cursor-plugins to remove."
fi

log "Adding marketplace ${repo}@${ref}..."
claude plugin marketplace add "${repo}#${ref}"

log "Installing pstack@cursor-plugins..."
claude plugin install pstack@cursor-plugins --scope user

current="$(installed_sha)"
if [ "$current" != "$ref" ]; then
  # An earlier install stays on its old commit until it is updated from the re-pinned marketplace.
  log "Updating pstack from ${current:-unknown commit}..."
  claude plugin update pstack@cursor-plugins --scope user
  current="$(installed_sha)"
fi
if [ "$current" != "$ref" ]; then
  log "pstack was installed at ${current:-unknown commit}, expected ${ref}."
  exit 1
fi

log "pstack is ready at ${ref}."
