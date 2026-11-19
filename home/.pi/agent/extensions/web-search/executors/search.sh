#!/bin/bash
# Web search via Brave Search API (host Node, no Docker).
# Usage: search.sh <query> [-n <num>] [--content] [--country <code>] [--freshness <period>]
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <query> [-n <num>] [--content] [--country <code>] [--freshness <period>]" >&2
  exit 1
fi

EXEC_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$EXEC_DIR/../../_kit/native.sh"

NODE="$(pi_node)"

# API key from pass — never stored in the image, shell profile, or dotfiles
if ! BRAVE_API_KEY="$(pass brave-search/api-key/pi)"; then
  echo "Error: could not read Brave API key from pass (brave-search/api-key/pi)" >&2
  exit 1
fi

BRAVE_API_KEY="$BRAVE_API_KEY" "$NODE" "$EXEC_DIR/search.js" "$@"
