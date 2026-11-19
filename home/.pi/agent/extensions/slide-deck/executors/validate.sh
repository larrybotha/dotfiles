#!/bin/bash
# Validate slide-deck HTML using html5lib on the host.
# Mirrors browser DOM construction — catches misnested elements.
#
# Dependencies are declared inline in validate.py (PEP 723) and cached by uv
# on first run. No Docker image, no manual Python environment.
#
# Usage: validate.sh OUTPUT.html
# Exit codes (mermaid contract): 0 valid, 1 invalid deck, 2 infra
# (missing dependencies/parser and unexpected codes map to 2 — the deck
# content was never checked).
set -uo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <file.html>" >&2
  exit 2
fi

INPUT="$1"

if [ ! -f "$INPUT" ]; then
  echo "Error: File not found: $INPUT" >&2
  exit 2
fi

INPUT_ABS="$(cd "$(dirname "$INPUT")" && pwd)/$(basename "$INPUT")"

EXEC_DIR="$(cd "$(dirname "$0")" && pwd)"
VALIDATOR="$EXEC_DIR/validate.py"
TEMPLATE="$EXEC_DIR/../templates/sidebar-deck.html"

if [ ! -f "$TEMPLATE" ]; then
  echo "Error: template not found: $TEMPLATE (infra — the deck was NOT validated)" >&2
  exit 2
fi

if ! command -v uv >/dev/null 2>&1; then
  echo "Error: uv not found (required to run validate.py with its inline deps; install with 'brew install uv')" >&2
  exit 2
fi

SLIDE_DECK_TEMPLATE_PATH="$TEMPLATE" uv run --quiet --script "$VALIDATOR" "$INPUT_ABS"
RC=$?

case "$RC" in
0) exit 0 ;;
1) exit 1 ;;
*)
  echo "Error: validator exited $RC (infra failure — the deck was NOT validated)" >&2
  exit 2
  ;;
esac
