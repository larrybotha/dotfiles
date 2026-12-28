---
name: pane-show
description: >-
  Open an existing rendered image or text file in a new terminal pane (Rex
  split) with Kitty graphics. Use when the user asks to open or show an artifact
  in a Rex split or pane; not when the agent can inspect it directly.
compatibility: >-
  Requires just, rex, jq, and a TTY; image mode needs kitten with Kitty
  graphics, text mode needs less.
---

# pane-show

Show an already-rendered artifact in a new Rex split pane. Creating/rendering
and choosing the subject are upstream.

```sh
just -g pane-show image /abs/path/artifact.png [label]
just -g pane-show text  /abs/path/artifact.txt [label]
```

Use `image` for a raster image (PNG/JPEG; not SVG) and `text` for text. Pass
the artifact path; add a label when useful for identifying the pane.

Stdout is the new Rex block ID. Nonzero exit means the launcher failed and no
pane was created. The viewer runs inside the new pane, so a viewer failure
(missing Kitty support, etc.) appears there while the pane stays open; the
launcher has already returned the block ID.

Verification: a block ID proves only that the pane was created. For images do
not claim pixels are visible; report "pane created; image visibility
unverified — confirm visually or inspect a target-pane screenshot." `rex
capture` only shows text viewport/scrollback and may be stale or truncated. Do
not silently fall back to ASCII.

If Rex is unavailable or `$REX_BLOCK` anchoring fails, do not claim a pane
opened; follow the command's error output or run the viewer in a target TTY.
