# Pi Extensions

Custom extensions for [pi](https://github.com/earendil-works/pi-coding-agent).

## Setup

Requires `@earendil-works/pi-coding-agent` installed globally (e.g. `brew install pi`).
Pi's jiti resolves `@earendil-works/*` packages from its own installation — no local symlinks or `file:` devDependencies needed.

Extension executors run on the host (no Docker). Runtime dependencies are
owned per extension:

```sh
npm install
for dir in _viz filechanges journal mermaid pi-typesafe rpc-delegate \
           slide-deck smcat tmux web-browser web-search; do
  (cd "$dir" && npm ci)
done
```

The root install is dev-tooling only; `_viz` owns the shared Stately
inspector dependency, `_kit` has none.

Optional host tools:

- Mermaid rendering: Google Chrome/Chromium (auto-detected; override with `MERMAID_CHROME_PATH`)
- smcat PNG/PDF output: `brew install graphviz` (SVG works without it)
- Slide-deck HTML validation: `uv` (dependencies are declared inline in `validate.py`)
