default:
    ~/.scripts/deps/.brew
    ~/.scripts/deps/.nvim
    ~/.scripts/deps/.python
    just -g update::nnn-plugins

all:
    ~/.scripts/deps/.all

only file:
    ~/.scripts/deps/.{{ file }}

nnn-plugins:
    #!/usr/bin/env bash

    set -euo pipefail

    url="https://raw.githubusercontent.com/jarun/nnn/master/plugins/getplugs"

    if curl -fsSL --connect-timeout 5 --max-time 10 "$url" \
        -o /dev/null 2>&1; then
      echo "internet available to update nnn plugins..."
    else
      echo "cannot reach GitHub - check internet connection"
      exit 1
    fi

    rm -rf "$HOME/.config/nnn/plugins"
    curl -Ls "$url" | sh
