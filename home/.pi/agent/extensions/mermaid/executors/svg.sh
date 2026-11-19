#!/bin/bash
# Render a Mermaid diagram as SVG or PNG using host mmdc (format follows the
# output file extension; mmdc infers it).
# Usage: svg.sh [-t theme] diagram.mmd output.svg|output.png
#   -t theme   Mermaid theme (default|dark|forest|neutral). Default: dark
#
# Exit codes (executor contract):
#   0  rendered
#   1  invalid diagram (mmdc parse errors on stderr)
#   2  infra error (missing tool/browser — the diagram is not the problem)
set -euo pipefail

THEME="${MERMAID_THEME:-dark}"
while getopts "t:" opt; do
  case "$opt" in
  t) THEME="$OPTARG" ;;
  *)
    echo "Usage: $0 [-t theme] diagram.mmd output.svg" >&2
    exit 2
    ;;
  esac
done
shift $((OPTIND - 1))

# Usage/file errors are caller-side, not diagram-side: exit 2 (infra), not 1.
if [ $# -lt 2 ]; then
  echo "Usage: $0 [-t theme] diagram.mmd output.svg" >&2
  exit 2
fi

INPUT="$1"
OUTPUT="$2"

if [ ! -f "$INPUT" ]; then
  echo "Error: File not found: $INPUT" >&2
  exit 2
fi

INPUT_ABS="$(cd "$(dirname "$INPUT")" && pwd)/$(basename "$INPUT")"

mkdir -p "$(dirname "$OUTPUT")"
OUTPUT_ABS="$(cd "$(dirname "$OUTPUT")" && pwd)/$(basename "$OUTPUT")"

EXEC_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$EXEC_DIR/../../_kit/native.sh"

MMDC="$(pi_require_bin mmdc "run 'npm install' in $PI_EXTENSION_ROOT")"

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

CFG="$TMP_DIR/puppeteer.json"
pi_puppeteer_config "$CFG" || exit 2

echo "Rendering SVG: $INPUT" >&2

set +e
"$MMDC" -i "$INPUT_ABS" -o "$OUTPUT_ABS" -p "$CFG" -t "$THEME" \
  >&2 2>"$TMP_DIR/mmdc.err"
RC=$?
set -e

case "$RC" in
0)
  if [ ! -s "$OUTPUT_ABS" ]; then
    echo "infra: mmdc exited 0 but produced no output" >&2
    exit 2
  fi
  ;;
1)
  cat "$TMP_DIR/mmdc.err" >&2
  if pi_browser_error "$TMP_DIR/mmdc.err"; then
    echo "infra: browser failed to render the diagram" >&2
    exit 2
  fi
  echo "✗ SVG rendering failed" >&2
  exit 1
  ;;
*)
  cat "$TMP_DIR/mmdc.err" >&2
  echo "infra: mmdc failed (rc=$RC)" >&2
  exit 2
  ;;
esac

echo "Rendered to: $OUTPUT_ABS" >&2
