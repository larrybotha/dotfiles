#!/bin/bash
# Render a state-machine-cat diagram to SVG, PNG, or PDF using host smcat
# (format follows the output file extension; Graphviz runs via WASM).
# Usage: svg.sh [-d direction] diagram.smcat output.svg|output.png|output.pdf
#   -d direction   top-down|bottom-top|left-right|right-left. Default: top-down
#
# Exit codes (executor contract):
#   0  rendered
#   1  invalid diagram (smcat parse errors on stderr)
#   2  infra error (missing tool, unsupported extension)
set -euo pipefail

DIRECTION="${SMCAT_DIRECTION:-top-down}"
while getopts "d:" opt; do
  case "$opt" in
  d) DIRECTION="$OPTARG" ;;
  *)
    echo "Usage: $0 [-d direction] diagram.smcat output.svg" >&2
    exit 2
    ;;
  esac
done
shift $((OPTIND - 1))

# Usage/file errors are caller-side, not diagram-side: exit 2 (infra), not 1.
if [ $# -lt 2 ]; then
  echo "Usage: $0 [-d direction] diagram.smcat output.svg" >&2
  exit 2
fi

INPUT="$1"
OUTPUT="$2"

if [ ! -f "$INPUT" ]; then
  echo "Error: File not found: $INPUT" >&2
  exit 2
fi

case "$OUTPUT" in
*.svg | *.png | *.pdf) ;;
*)
  echo "infra: unsupported output extension: $OUTPUT (use .svg, .png, or .pdf)" >&2
  exit 2
  ;;
esac

# state-machine-cat's WASM Graphviz handles svg/dot; png/pdf need native dot.
case "$OUTPUT" in
*.png | *.pdf)
  if ! command -v dot >/dev/null 2>&1; then
    echo "infra: PNG/PDF output needs native Graphviz 'dot' (brew install graphviz); render SVG instead" >&2
    exit 2
  fi
  ;;
esac

INPUT_ABS="$(cd "$(dirname "$INPUT")" && pwd)/$(basename "$INPUT")"

mkdir -p "$(dirname "$OUTPUT")"
OUTPUT_ABS="$(cd "$(dirname "$OUTPUT")" && pwd)/$(basename "$OUTPUT")"

EXEC_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$EXEC_DIR/../../_kit/native.sh"

SMCAT="$(pi_require_bin smcat "run 'npm install' in $PI_EXTENSION_ROOT")"

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

echo "Rendering: $INPUT" >&2

set +e
"$SMCAT" -T "${OUTPUT##*.}" -d "$DIRECTION" -o "$OUTPUT_ABS" "$INPUT_ABS" \
  >&2 2>"$TMP_DIR/smcat.err"
RC=$?
set -e

case "$RC" in
0)
  if [ ! -s "$OUTPUT_ABS" ]; then
    echo "infra: smcat exited 0 but produced no output" >&2
    exit 2
  fi
  ;;
1)
  cat "$TMP_DIR/smcat.err" >&2
  echo "✗ render failed" >&2
  exit 1
  ;;
*)
  cat "$TMP_DIR/smcat.err" >&2
  echo "infra: smcat failed (rc=$RC)" >&2
  exit 2
  ;;
esac

echo "Rendered to: $OUTPUT_ABS" >&2
