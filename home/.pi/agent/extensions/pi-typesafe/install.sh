#!/usr/bin/env bash
# Install this extension's own dependencies (lockfile npm ci with install stamp).
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCK="$DIR/package-lock.json"
STAMP="$DIR/node_modules/.pi-install-stamp"
NPM_CACHE="${PI_EXTENSION_NPM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/pi-extensions/npm}"
mkdir -p "$NPM_CACHE"

if [ -f "$STAMP" ] && { [ ! -f "$LOCK" ] || [ "$STAMP" -nt "$LOCK" ]; }; then
  echo "$(basename "$DIR"): dependencies up to date"
  exit 0
fi

echo "$(basename "$DIR"): installing dependencies"
cd "$DIR"
if [ -f package-lock.json ]; then
  npm ci --cache "$NPM_CACHE" --prefer-offline --no-audit --no-fund
else
  npm install --cache "$NPM_CACHE" --prefer-offline --no-audit --no-fund
fi
touch node_modules/.pi-install-stamp
