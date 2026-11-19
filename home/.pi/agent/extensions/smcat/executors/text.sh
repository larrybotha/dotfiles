#!/bin/bash
# Validate a state-machine-cat diagram and emit its DOT source (host tools).
# Usage: text.sh [-d direction] diagram.smcat
#   -d direction   top-down|bottom-top|left-right|right-left. Default: top-down
#
# Exit codes (executor contract):
#   0  valid (DOT source on stdout)
#   1  invalid diagram (smcat parse errors on stderr)
#   2  infra error (missing tool — the diagram is not the problem)
set -euo pipefail

DIRECTION="${SMCAT_DIRECTION:-top-down}"
while getopts "d:" opt; do
  case "$opt" in
  d) DIRECTION="$OPTARG" ;;
  *)
    echo "Usage: $0 [-d direction] diagram.smcat" >&2
    exit 2
    ;;
  esac
done
shift $((OPTIND - 1))

# Usage/file errors are caller-side, not diagram-side: exit 2 (infra), not 1.
if [ $# -lt 1 ]; then
  echo "Usage: $0 [-d direction] diagram.smcat" >&2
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

SMCAT="$(pi_require_bin smcat "run 'npm install' in $PI_EXTENSION_ROOT")"

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

# stdout is the DOT preview (tool-facing); status goes to stderr
echo "Validating: $INPUT" >&2

set +e
"$SMCAT" -T dot -d "$DIRECTION" -o "$TMP_DIR/out.dot" "$INPUT_ABS" >&2 2>"$TMP_DIR/smcat.err"
RC=$?
set -e

if [ "$RC" -ne 0 ]; then
  cat "$TMP_DIR/smcat.err" >&2
  if [ "$RC" -eq 1 ]; then
    exit 1
  fi
  echo "infra: smcat failed (rc=$RC)" >&2
  exit 2
fi

cat "$TMP_DIR/out.dot"
