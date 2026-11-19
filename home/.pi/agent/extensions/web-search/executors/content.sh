#!/bin/bash
# Extract readable content from a URL as markdown (host Node, no Docker).
# Usage: content.sh <url>
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <url>" >&2
  exit 1
fi

EXEC_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$EXEC_DIR/../../_kit/native.sh"

NODE="$(pi_node)"
"$NODE" "$EXEC_DIR/content.js" "$@"
