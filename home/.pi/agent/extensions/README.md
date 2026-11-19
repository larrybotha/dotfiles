# Pi Extensions

Custom extensions for [pi](https://github.com/earendil-works/pi-coding-agent).

## Setup

Requires `@earendil-works/pi-coding-agent` installed globally (e.g. `brew install pi`).
Pi's jiti resolves `@earendil-works/*` packages from its own installation — no local symlinks or `file:` devDependencies needed.

Extension executors run on the host (no Docker). Runtime dependencies are
owned per extension:

```sh
./install.sh
```

`install.sh` discovers package directories and delegates to each
extension's own `install.sh` (lockfile-based `npm ci` with an install stamp).
There is no extension list to maintain. The root install is dev-tooling
only; `_viz` owns the shared Stately inspector dependency, `_kit` has none.

Host tools are provisioned by `home/.scripts/deps/.brew`:

- Mermaid rendering: Google Chrome/Chromium (auto-detected; override with `MERMAID_CHROME_PATH`)
- smcat PNG/PDF output: `brew install graphviz` (SVG works without it)
- Slide-deck HTML validation: `uv` (dependencies are declared inline in `validate.py`)
