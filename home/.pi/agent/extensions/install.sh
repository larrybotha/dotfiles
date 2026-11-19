#!/usr/bin/env bash
# Install every Pi extension's own dependencies.
#
# Each extension owns its runtime packages (package.json + package-lock.json)
# and may provide its own executable install.sh. This script only discovers
# packages and delegates; it never carries an extension list.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NPM_CACHE="${PI_EXTENSION_NPM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/pi-extensions/npm}"
mkdir -p "$NPM_CACHE"

install_dir() {
  local dir="$1"
  local lock="$dir/package-lock.json"
  local stamp="$dir/node_modules/.pi-install-stamp"

  [ -f "$dir/package.json" ] || return 0

  if [ -f "$stamp" ] && { [ ! -f "$lock" ] || [ "$stamp" -nt "$lock" ]; }; then
    echo "$(basename "$dir"): dependencies up to date"
    return 0
  fi

  echo "$(basename "$dir"): installing dependencies"
  (
    cd "$dir"
    if [ -f package-lock.json ]; then
      npm ci --cache "$NPM_CACHE" --prefer-offline --no-audit --no-fund
    else
      npm install --cache "$NPM_CACHE" --prefer-offline --no-audit --no-fund
    fi
    touch node_modules/.pi-install-stamp
  )
}

install_dir "$ROOT"

for pkg in "$ROOT"/*/package.json; do
  [ -f "$pkg" ] || continue
  dir="${pkg%/package.json}"
  if [ -x "$dir/install.sh" ]; then
    "$dir/install.sh"
  else
    install_dir "$dir"
  fi
done
