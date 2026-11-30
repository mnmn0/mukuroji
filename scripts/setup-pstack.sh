#!/usr/bin/env bash
# Registers the pinned cursor-plugins marketplace from .claude/settings.json and installs pstack
# for Claude Code. Cloud containers start with an empty ~/.claude, so the setup script runs this
# on every new session. Installs at user scope because cloud sessions do not persist workspace
# trust, and Claude Code loads project-scope plugins only in a trusted workspace.
# Does nothing when the claude CLI is absent (Codex, Kiro).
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

log "Adding marketplace ${repo}@${ref}..."
claude plugin marketplace add "${repo}#${ref}"

log "Installing pstack@cursor-plugins..."
claude plugin install pstack@cursor-plugins --scope user

log "pstack is ready."
