# slide-deck

Machine-driven slide-deck build pipeline for pi: one event carries the deck
content, the machine runs the pipeline autonomously — copy the template,
inject the slides, validate the output, open the deck. The validation
pipeline (html5lib) ships with this extension in `executors/` —
a swappable implementation detail like web-search's backend; the workflow
itself lives in an XState machine with invoked services.

## Why

The pipeline lives in the machine, driven as invoked services after a
single `BEGIN_BUILD` — not as model-driven steps:

- **Deterministic (machine-owned):** content-shape prechecks
  (non-empty title/nav/slides, size caps, `.html` output), fix-loop
  attempt cap, state order, service invocation order (build → validate)
- **Judgment (model-owned, via legal events):** slide wording, nav
  structure, category tags, which sources to cite
- **IO (executors):** `build.mjs` (template copy + injection, stdin
  JSON), `validate.py` (html5lib validator via `uv`), browser open
  (tool-side, gated on `done`)

**Invoked services, not two-phase events:** the two-phase pattern
(`BEGIN_X → executor → X_DONE`) exists for model-driven IO; this pipeline
is machine-driven, so XState v5 `fromPromise` services in `building` /
`validating` run it autonomously after one `BEGIN_BUILD`. `machine.ts`
ships typed stubs only; `index.ts` provides the real executors via
`machine.provide()`, tests provide controlled stubs — machine logic stays
IO-free.

## States and tools

```
authoring → building → validating → done
         ↘ fixing (validation failure; BEGIN_BUILD retry loop)
```

`BEGIN_BUILD` is legal from `authoring`, `fixing`, and `done`; `RESET` from
any state. In-flight services are stopped by state exit (late results have
no handler and are dropped). The model tracks research and planning itself;
`slide_deck_build` is the only authoring input.

| Tool                | Effect                                                                    |
| ------------------- | ------------------------------------------------------------------------- |
| `slide_deck_build`  | One event, full content → machine drives build → validate → `done` (opens the deck in the browser); failure lands in `fixing` with readable errors — resubmit fixed content with the same tool |
| `slide_deck_status` | Snapshot + allowed next steps                                             |
| `slide_deck_reset`  | Clear state, start over                                                   |

Output defaults to `decks/{yyyy-mm-dd}-{slug}.html`; subdirectories such as
`scratch/x.html` are allowed under `decks/`. `outPath` is clamped to the
extension `decks/` dir:
relative paths resolve under `decks/`, absolute paths outside it are rejected.
The clamp is lexical (no symlink resolution); `decks/` is extension-owned,
single-user storage.

`/slidedeck` (or `/slidedeck status`) shows state; `/slidedeck footer` toggles
the live footer line (off by default, or `SLIDE_DECK_FOOTER=1`);
`/slidedeck viz` live-visualises the running
machine (port 8083: tmux 8080, web-browser 8081, mermaid 8082).
Rejected actions return a normal result explaining why and what is allowed
next — derived from the current machine state, never a hardcoded template.
A settle timeout or tool abort sends `CANCEL`: the in-flight service is
stopped (its child process aborted), the machine lands in `fixing` with the
reason as an infra error, and context is preserved. A branch swap mid-build
stops the old actor (its build tool reports "Build cancelled"). Diagnostics
log: `~/.cache/slide-deck/slide-deck.log`.

Tool-result `details` carries the machine snapshot, so deck state follows
the conversation branch.

## Failure taxonomy

Pipeline failures carry a cause — **deck** (the content failed validation)
or **infra** (missing validator runtime, template IO; the content was never
checked):

- validator exit codes: `0` valid, `3` invalid deck, `2` infra
  (template/usage; uv/dependency failures exit other codes and map to infra)
- machine: deck failures record the errors, bump the attempt count
  (capped per deck; a successful validation resets the count, `slide_deck_reset` clears it), land in `fixing`; infra
  failures record the errors but burn no attempt — retry is legal
  immediately
- build failures are always infra (the template/IO broke; the content was
  never validated)

## Determinism hardening (what is machine-checked)

**Pre-build (machine.ts validators — minimal content shape only):** non-empty
and size-capped title/subtitle/navHtml/slidesHtml, `.html` output path.
Structural checks live in the validator only.

**Authoritative post-build (validate.py — html5lib DOM truth):**

1. at least one slide; every `slide` div inside `main`
2. nav `data-slide` ↔ slide ids (bare-slug convention), duplicates rejected
3. no CSS `@import` inside `<style>`; no external `<link>`/`<script>` URLs
4. every nav-item carries `data-slide` and matching
   `onclick="goToSlide('<slug>')"` (dead-click prevention)
5. per slide: `description` div (present, non-empty, direct child before
   other content blocks), `sources` div with ≥ 1 link, `ext-tag` span.
   Title-page slides (`class="slide slide-title-page"`: hero-icon +
   subtitle + feature-grid) are exempt from description/tag — the subtitle
   is the what+why
6. tag taxonomy: every `tag-*` class must be one the template CSS defines
   (curated set — safety, tool, command, ui, render, prompt, git, session,
   game, system, provider); each `ext-tag` span carries exactly one `tag-*`
   class; adding a colour to the template CSS extends the set automatically

Content rejected before the pipeline burns no validation attempt — only
failed native validations count.

## Content rules (editorial — prompt-side)

Structural validation is machine-side (validate.py: nav↔slide 1:1, slides
inside `main`, no external deps). The editorial rules stay prompt-side, in
the `slide_deck_build` tool description:

- The template CSS/JS is fixed; read the markup skeletons after
  `<!-- ===== SIDEBAR ===== -->` in `templates/sidebar-deck.html`
  (nav-category, regular slide, title page) and copy their class nesting
  exactly, invent nothing
- One `<div class="slide" id="slide-<slug>">` per topic; nav items use
  `data-slide="<slug>"` (bare slug; ids carry the `slide-` prefix) with a
  1:1 mapping and matching `onclick="goToSlide('<slug>')"`
- Every slide except title pages (`class="slide slide-title-page"`) opens
  with `<div class="description">` explaining what and why, before anything
  else, and carries one curated category tag
  `<span class="ext-tag tag-<category>">`
- Actionable examples in `<div class="prompts">`; real runnable code in
  `<div class="code-block">` (no ellipsis, escape `<` and `&` in samples);
  2-4 key takeaways in `<div class="key-points">`
- `<div class="sources">` with at least one `<a href>` link on every
  slide (title pages included)
- Classes outside the template CSS render unstyled — prefer the template's
  vocabulary (only `tag-*` categories are validated)
- No external dependencies of any kind (no CDN, `@import`, Google
  Fonts); no new CSS custom properties; strong highlights the noun, not
  the verb

## Executor contracts

`executors/` (override dir with `SLIDE_DECK_EXEC_DIR`; custom dirs must be a
sibling layout with `../templates/sidebar-deck.html`, and `validate.py` must
be a `uv`-runnable PEP 723 script):

- `build.mjs` — JSON on stdin `{title, subtitle, navHtml, slidesHtml,
  outPath}` → one-line JSON on stdout `{ok, outPath}` (or `{ok:false, error}`).
  Template anchors (stable contract): `DECK_TITLE` / `DECK_SUBTITLE`
  placeholders, `<div class="nav-list" id="navList">`,
  `<div class="main" id="mainContent">`. Template path fixed at
  `../templates/sidebar-deck.html` relative to the script
- `validate.py OUTPUT.html` — exit `0` valid, `3` invalid deck (readable
  `✗` errors on stdout), `2` infra. Invoked as
  `uv run --quiet --script validate.py OUTPUT.html`; uv caches the declared
  PEP 723 deps (beautifulsoup4 + html5lib, no image build). Parser mirrors
  browser DOM construction; checks above; data-slide values compare against
  slide ids through the `slide-` prefix (the template's own `goToSlide`
  convention). Template path for the tag whitelist is fixed relative to the
  script

## Env vars

| Var                                 | Default            | Effect                          |
| ----------------------------------- | ------------------ | ------------------------------- |
| `SLIDE_DECK_MAX_VALIDATE_ATTEMPTS`  | 8                  | Per-deck failed-validation cap  |
| `SLIDE_DECK_SCRIPT_TIMEOUT_MS`      | 300000             | Per-executor timeout            |
| `SLIDE_DECK_EXEC_DIR`               | `executors/`       | Executor dir (swappable)        |
| `SLIDE_DECK_INSPECT_PORT`           | 8083               | Stately inspector port          |
| `SLIDE_DECK_INSPECT`                | —                  | Attach inspector at session start |
| `SLIDE_DECK_FOOTER`                 | —                  | `1` enables the footer line     |

## Tests

```
node test.ts
```

After changing extension code, run `/reload` in the current Pi session to load
the new version.

25 tests (22 without `uv`; machine stubs + executor probes): authoring initial state, service
invocation inputs (evidence chain: build output → validate input),
deck-vs-infra failure routing, attempt cap + RESET, success resets the
attempt budget, CANCEL from in-flight states, in-flight illegality,
RESET-wins-during-pipeline, rebuild from `done`, unwired-stub guard,
minimal content checks, snapshot round-trip/unknown-state assumption,
no `overwrite` input; build.mjs injection safety + overwrite/retry;
validate.py single-quote/@import-prose acceptance, deck failures exit 3
(tag, nav mismatch, zero slides, external link), title-page exemption.
Validator probes skip with a note if `uv` is not installed. No LLM.
