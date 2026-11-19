#!/bin/bash
# Validate a Mermaid diagram and render an ASCII preview (host tools).
# Usage: ascii.sh [-t theme] diagram.mmd
#   -t theme   Mermaid theme (default|dark|forest|neutral). Default: dark
#
# Exit codes (executor contract):
#   0  valid (ASCII preview on stdout; may be empty if preview failed)
#   1  invalid diagram (mmdc parse errors on stderr)
#   2  infra error (missing tool/browser — the diagram is not the problem)
set -euo pipefail

THEME="${MERMAID_THEME:-dark}"
while getopts "t:" opt; do
  case "$opt" in
  t) THEME="$OPTARG" ;;
  *)
    echo "Usage: $0 [-t theme] diagram.mmd" >&2
    exit 2
    ;;
  esac
done
shift $((OPTIND - 1))

# Usage/file errors are caller-side, not diagram-side: exit 2 (infra), not 1.
if [ $# -lt 1 ]; then
  echo "Usage: $0 [-t theme] diagram.mmd" >&2
  exit 2
fi

INPUT="$1"

if [ ! -f "$INPUT" ]; then
  echo "Error: File not found: $INPUT" >&2
  exit 2
fi

INPUT_ABS="$(cd "$(dirname "$INPUT")" && pwd)/$(basename "$INPUT")"
EXEC_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$EXEC_DIR/../../_kit/native.sh"

MMDC="$(pi_require_bin mmdc "run 'npm install' in $PI_EXTENSION_ROOT")"
NODE="$(pi_node)"

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

CFG="$TMP_DIR/puppeteer.json"
pi_puppeteer_config "$CFG" || exit 2

# stdout is the ASCII preview (tool-facing); status goes to stderr
echo "Validating: $INPUT" >&2

# Authoritative validation with mmdc (the same parser as SVG rendering).
set +e
"$MMDC" -i "$INPUT_ABS" -o "$TMP_DIR/validate.svg" -p "$CFG" -t "$THEME" \
  >&2 2>"$TMP_DIR/mmdc.err"
RC=$?
set -e

if [ "$RC" -ne 0 ]; then
  cat "$TMP_DIR/mmdc.err" >&2
  # mmdc exits 1 for both parse errors and browser/launch failures.
  if pi_browser_error "$TMP_DIR/mmdc.err"; then
    echo "infra: browser failed to render the diagram" >&2
    exit 2
  fi
  exit 1
fi

# Preview is best-effort: mmdc already validated. A preview crash is not
# an invalid diagram — note it on stderr and exit 0 (stdout stays empty).
if ! "$NODE" "$EXEC_DIR/ascii-preview.mjs" --theme "$THEME" "$INPUT_ABS"; then
  echo "note: ASCII preview failed (diagram is valid; mmdc passed)" >&2
  exit 0
fi
