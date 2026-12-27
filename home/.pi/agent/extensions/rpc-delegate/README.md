# rpc-delegate

Delegate a task to a supervised child pi over the raw JSONL RPC protocol —
for hosts that can spawn `pi` directly. Children persist their session JSONL
in a dedicated directory by default; set `persistSession: false` to spawn
ephemeral `--no-session` children (see Session persistence below).

The parameter schema (defaults, pairing rules, per-param guidance) lives once
in `toolParameters` (`schema.ts`) — the descriptions callers see at
tool-use time.

After editing extension files (or the bundled skill), run `/reload` in the
current Pi session to load the updated code.

### Child extensions

Children spawn with `--no-extensions`, which turns off extension
_discovery_ (auto-loading) — this extension included — built-in extensions,
and project-local surprises. It does **not** block recursion at the capability level: a child
with `bash` can spawn a plain `pi` that rediscovers every user extension
(live-verified: a one-shot `pi --print` in bash reported `web_search`,
browser CDP tools, and `rpc_delegate_task` itself, unsupervised). What the
param buys is the _supervised_ route: extension tool calls run inside the
delegated child's loop, under the watchdog, stall timer, timeout, and
telemetry. The bash sub-spawn route adds a second model process no one
watches — and in a live A/B, research children improvising via bash errored
2/2 (no artifacts) while the explicit `-e …/web-search/index.ts` route
worked first try.

The `extensions` param opts in to loading specific extension files or a
`builtin:<name>` extension (live-verified: a child with
`-e …/web-search/index.ts` reports `web_search`, `web_fetch`, `web_report`,
`web_archive`, `web_reset`). Two footguns: a `tools` allowlist disables
extension tools unless their names are listed (a plain list replaces the
selection; `+name` / `-name` entries adjust the default selection), and
loading this extension's own path re-enables delegation in the child -
warn-not-block, depth-bounded.

Child codemode is off by default: `--no-extensions` disables
`builtin:codemode`, so opt in by passing `extensions: ["builtin:codemode"]`.
If `tools` is a plain list that omits `codemode` while the builtin extension
is loaded, the result surfaces a simple warning. Delta (`+`/`-`) tool lists
and glob patterns are not inferred; the child remains authoritative.

### Agent registry

The `agent` param names a reusable entry from `~/.pi/agent/agents/*.md`.
Frontmatter: `name` + `description` (required), optional `tools` (comma
string or YAML list), `provider`, `model`. The body is the appended system
prompt. Registry values are defaults — explicit call params win, per field.
`provider`/`model` resolve atomically: if the call sets either, the pair
comes wholly from the call; otherwise wholly from the agent. `provider` is
required whenever `model` is set. Unknown agent and duplicate names are
rejected before spawn. Malformed frontmatter, NUL bytes, and registry bodies
over 32 KiB are skipped per-file with warnings; a resolved call-side prompt
over 32 KiB is rejected. Per-call resolution without `agent` performs no
registry filesystem access; extension load scans the registry once for the
`agent` description. Agent descriptions are surfaced in the `agent` param once
at load (stale until `/reload`); per-call resolution reads the directory fresh
and is authoritative. The resolved prompt is delivered via
a 0600 temp file (`--append-system-prompt <path>`), removed on settle and by
the watchdog on orphan/not-settled paths.

### Session persistence

Default `persistSession: true` spawns with `--session-dir` pointing at
`<agent-dir>/rpc-delegate-sessions/--<cwd-slug>--` (agent dir defaults to
`~/.pi/agent`, honors `PI_CODING_AGENT_DIR`; override root with
`RPC_DELEGATE_SESSION_DIR`, relative and `~` values normalized to absolute).
The per-project slug mirrors pi's own `getDefaultSessionDirPath` strategy
(`--` + absolute cwd with leading slash stripped and separators/colons replaced
by `-` + `--`), keeping projects separate and isolated from pi's normal session
store so child transcripts never mix into `/resume`. Persisted sessions store
the full task, appended system prompt, tool calls/results and assistant
transcript on disk; the extension never deletes these files — retention and
cleanup belong to the caller. Set `persistSession: false` to spawn
`pi --mode rpc --no-session` (in-memory, never resumable). Manual
inspection/resume targets the project subdir explicitly (e.g.
`pi --session-dir ~/.pi/agent/rpc-delegate-sessions/--Users-larrybotha-projects-dotfiles-- --resume`);
resumability is not controlled by this tool.

Session dirs are chmod 0700 on every spawn; keep override roots private.
Prune old transcripts manually if desired (default: never deleted):
`find ~/.pi/agent/rpc-delegate-sessions -name '*.jsonl' -mtime +30 -delete`.
Legacy flat files from before per-project slugs sit at the root; move each
under the slug for its header `cwd` if you want them grouped. When `~/.pi` is
versioned (e.g. dotfiles symlink/hardlink), keep `rpc-delegate-sessions/`
gitignored. Symlinked cwds produce distinct slugs, matching pi's behavior.

The handshake `get_state.sessionFile` is surfaced as `childSessionFile` in
result details and the run facts (`session file`). That path is a locator, not
a guarantee: pi writes the JSONL lazily, so early failure may report a path
that does not exist. After child shutdown the stop service verifies existence
and reports `childSessionFileExists` (run fact labels a missing file `(not
written)`; a requested session with no handshake path shows `unavailable
(requested)`). Result includes the per-project path in `childSessionFile`. `get_session_stats` usage/cost works for both modes. Persistent
children can be exported manually to HTML with `pi --export <childSessionFile>
[output.html]` (the extension itself only collects stats; `--no-session`
children cannot be exported — protocol limitation).

### Depth budget

Bounded by depth, not path identity — the `RPC_DELEGATE_DEPTH` /
`RPC_DELEGATE_MAX_DEPTH` env lineage (set in `index.ts`, gated by
`depthViolation` in `machine.ts`) rides process lineage through every load
route (`-e` paths, copies, symlinks, wrappers, bash sub-spawns), so a
delegated child can never raise its ceiling. Raise `maxDepth` in the
top-level call to grant one more level.

## Telemetry

One JSONL row per return in `telemetry.jsonl` — terminal or param-rejected.
`archetype` is optional free text recorded verbatim; the extension does not
validate or route on it. Schema and field semantics:
`skills/model-routing/references/model-routing.md`.
A failed attempt is never retried automatically. The result appends static
re-delegate guidance (`see route.mjs --archetype` in the model-routing
skill); choose an eligible model and re-delegate explicitly. Override the
log path with `RPC_DELEGATE_TELEMETRY` (tests).

## Architecture

| file           | owns                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------- |
| `machine.ts`   | XState v5 machine — lifecycle, legality, success evaluation; typed stubs, testable without a child |
| `transport.ts` | child process + raw JSONL protocol — reader, pending-ID map, stall supervision, ladders, watchdog  |
| `collector.ts` | honest artifact collection                                                                         |
| `watchdog.mjs` | external orphan watchdog                                                                           |
| `schema.ts`    | tool description, parameter schema, config constants                                               |
| `spawn.ts`     | binary/path resolution, child argv, prompt temp file, codemode/self-load warnings                   |
| `services.ts`  | wired machine services — transport spawn, handshake, prompt, collect, cancel/stop ladders           |
| `result.ts`    | details projection, result fact list, text result, re-delegate guidance                            |
| `render.ts`    | collapsed call + expanded result TUI rendering                                                     |
| `telemetry.ts` | JSONL telemetry writer + secret redaction                                                          |
| `index.ts`     | extension registration — agent resolution + single-attempt execution flow                          |

Lifecycle (state flow), stall policy, cancellation/stop ladders, and
duration evidence are documented at their code: the `machine.ts` and
`transport.ts` headers and the wired services in `services.ts`.

## Honest success

A finished child is not a successful child — the final assistant stopReason
decides. `evaluateSuccess` in `machine.ts` is the single source (run started,
settled, stopReason outside `{error, aborted, pending}`, no final-message
error); a rejected prompt fails earlier as a prompt-service error, no run at
all.

## Tests

```
node test.ts            # machine matrix — stub services, no child
node transport.test.ts  # protocol fidelity against fixtures/fake-child.mjs
node live.test.ts       # live: real pi child + real model (few cents, ~5 min)
```

Each file's header documents its coverage. `fixtures/fake-child.mjs` scripts
the protocol failure modes via `FAKE_MODE` (see its header).

## Streaming

Stream events (message/tool) are observed live from the RPC pipe.

## Bundled skill

`skills/model-routing/` ships inside this extension and is declared
through the `resources_discover` event (`skillPaths`) — it loads wherever
this extension loads: the parent (user extension dir, startup + reload)
and any delegated child given this file via the `extensions` param.

Ownership split: the extension owns supervision, transport, artifacts, the
telemetry *writer*, and failure-class typing; its hot path imports only
`skills/model-routing/scripts/classes.mjs` (relative path) and never reads
roster/verdicts/catalog/telemetry for routing. The bundled skill owns
roster rankings, per-machine verdicts, probe/check/derive/route scripts,
and the routing policy assets.

## Live-verified protocol facts

- **pi rewrites its argv** (`process.title` = `pi-rpc` for `--mode rpc`
  children) — a delegated child is invisible to `pgrep -f` by flag (`--name`
  included). Process identity is the child PID (`childPid()` on the
  transport); the watchdog (node) does not rewrite and stays greppable.
- **Raw RPC pipe + immediate stdin EOF kills a child mid-turn** — keep stdin
  open (the extension's transport never closes stdin early).
- **`get_session_stats` works on `--no-session` children** — usage/cost
  evidence (`tokens.totalTokens`, falling back to `tokens.total`); persistent
  children also report `sessionFile` in `get_state` (the file is written lazily
  on first turn, so existence is verified at shutdown).
