#!/bin/bash
# Shared host-tool resolution for extension executors (no Docker).
#
# Source this file from an executor script:
#   . "$(cd "$(dirname "$0")/../.." && pwd)/_kit/native.sh"
#
# Each extension owns its dependencies (`npm install` in the extension dir).
# Browsers are host applications — no downloaded Chrome.

# Extension root = parent of the caller's executor directory. BASH_SOURCE[1]
# is the sourcing executor; fall back to $0 outside a sourced context.
PI_CALLER="${BASH_SOURCE[1]:-$0}"
PI_EXTENSION_ROOT="$(cd "$(dirname "$PI_CALLER")/.." && pwd)"
export PI_EXTENSION_ROOT

# Prefer the extension-local binary, then PATH. Never walk up to the shared
# extensions/node_modules: each extension owns its runtime dependencies.
pi_bin() {
  local name="$1"
  local candidate="$PI_EXTENSION_ROOT/node_modules/.bin/$name"
  if [ -x "$candidate" ]; then
    printf '%s\n' "$candidate"
    return 0
  fi
  command -v "$name" 2>/dev/null
}

pi_require_bin() {
  local name="$1"
  local hint="${2:-run 'npm install' in $PI_EXTENSION_ROOT}"
  local found
  found="$(pi_bin "$name" || true)"
  if [ -z "$found" ]; then
    echo "infra: $name not found ($hint)" >&2
    exit 2
  fi
  printf '%s\n' "$found"
}

pi_node() {
  pi_require_bin node "install Node.js"
}

# Host Chromium/Chrome executable for Puppeteer. Env overrides win:
#   MERMAID_CHROME_PATH / PUPPETEER_EXECUTABLE_PATH / CHROME_PATH
pi_chrome_path() {
  local candidate
  for candidate in \
    "${MERMAID_CHROME_PATH:-}" \
    "${PUPPETEER_EXECUTABLE_PATH:-}" \
    "${CHROME_PATH:-}" \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "/Applications/Chromium.app/Contents/MacOS/Chromium" \
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  for candidate in chromium chromium-browser google-chrome google-chrome-stable; do
    if candidate_path="$(command -v "$candidate" 2>/dev/null)"; then
      printf '%s\n' "$candidate_path"
      return 0
    fi
  done
  return 1
}

# Write a Puppeteer config for the host browser. Args are required for
# containers/rootless environments and harmless on macOS.
pi_puppeteer_config() {
  local out="$1"
  local chrome
  if ! chrome="$(pi_chrome_path)"; then
    echo "infra: no Chrome/Chromium found (set MERMAID_CHROME_PATH)" >&2
    return 1
  fi
  # Escape backslashes and double quotes for JSON (spaces are fine).
  chrome="${chrome//\\/\\\\}"
  chrome="${chrome//\"/\\\"}"
  printf '{"executablePath":"%s","args":["--no-sandbox","--disable-setuid-sandbox"]}\n' "$chrome" >"$out"
}

# Browser/daemon failures are infra, not invalid diagram content. mmdc exits 1
# for both parse errors and missing/broken browsers — inspect stderr.
pi_browser_error() {
  local file="$1"
  grep -Eqi \
    'Failed to launch|Could not find (Chrome|Chromium|browser)|Browser was not found|spawn .*ENOENT|Target closed|Protocol error|browser process' \
    "$file"
}
