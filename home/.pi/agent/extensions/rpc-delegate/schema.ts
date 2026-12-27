/**
 * Tool schema + shared config constants for rpc_delegate_task.
 */
import { Type } from "typebox";

/** Hard cap for the whole delegation — a backstop, NOT the expected
 *  duration: the call returns as soon as the child settles, and a silent
 *  (hung) child is cancelled by stall detection long before this. */
export const DEFAULT_TIMEOUT = 1800;
/** Persist child session JSONL by default; set persistSession: false for ephemeral. */
export const DEFAULT_PERSIST_SESSION = true;
/** Stall supervision: silence window with no child tool open. Any protocol
 *  bytes reset the transport's liveness timer — a healthy agent streams
 *  continuously, so the gap is duration-agnostic. */
export const STALL_GAP_MS = 180_000;
export const STATUS_UPDATE_MS = 5000;

export const TOOL_DESCRIPTION = [
	"Delegate a task to a child pi supervised through the raw RPC protocol (persisted session JSONL in a dedicated dir by default, never auto-deleted; persistSession:false spawns ephemeral --no-session).",
	"Streaming evidence (tool activity, final assistant text) and honest outcomes (agent_settled ≠ success — the final stopReason decides).",
	"Stall detection cancels a silent child (no protocol activity for 180s with no child tool open) — timeout is a hard-cap backstop, not the expected duration; the call returns as soon as the child settles.",
	"Results are read from declared artifact files; deadline/abort outcomes still collect partial artifacts.",
].join(" ");

export function toolParameters(agentParamDescription: string) {
	return Type.Object({
		task: Type.String({
			description: "Task description for the child pi. Be specific about expected output files.",
		}),
		agent: Type.Optional(Type.String({ description: agentParamDescription })),
		cwd: Type.Optional(
			Type.String({ description: "Working directory (defaults to current session cwd)" }),
		),
		persistSession: Type.Optional(
			Type.Boolean({
				description:
					"Persist the child's session JSONL in ~/.pi/agent/rpc-delegate-sessions (override RPC_DELEGATE_SESSION_DIR). Default true; set false to spawn with --no-session (ephemeral, in-memory). Persisted sessions store the full task/tool transcript; the extension never deletes these files. Result reports childSessionFile from get_state and childSessionFileExists verified at shutdown.",
			}),
		),
		timeout: Type.Optional(
			Type.Number({
				description:
					"Hard cap in seconds for the whole delegation (default 1800) — a backstop, not the expected duration: the call returns as soon as the child settles, and a silent (hung) child is cancelled by stall detection well before this",
			}),
		),
		artifacts: Type.Optional(
			Type.Array(Type.String(), {
				description: "File paths to collect as results (relative to cwd or absolute)",
			}),
		),
		provider: Type.Optional(
			Type.String({ description: "Provider for the child pi (requires model)" }),
		),
		model: Type.Optional(
			Type.String({ description: "Model for the child pi (pinned explicitly, never silently inherited)" }),
		),
		tools: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Explicit tool allowlist for the child (default: child's default tools). A plain list replaces the child's selection.",
			}),
		),
		extensions: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Extension file paths or builtin:<name> entries to load into the child (`pi --extension`); explicit entries load under --no-extensions. builtin:codemode needs `codemode` in tools. CAUTION: a `tools` allowlist disables extension tools unless named.",
			}),
		),
		maxDepth: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 4,
				description:
				"Max delegation tree depth (default 1; clamped to the ancestor-granted ceiling — never raisable).",
			}),
		),
		agentPrompt: Type.Optional(
			Type.String({ description: "Additional system prompt text appended for the child pi" }),
		),
		archetype: Type.Optional(
			Type.String({
				description:
				"Task archetype label for model-routing telemetry (e.g. 'Greenfield code / big feature') — recorded verbatim in the telemetry row; omit when not routing-aware",
			}),
		),
		artifactPolicy: Type.Optional(
			Type.Union([Type.Literal("stopReason"), Type.Literal("artifacts")], {
				description:
					'When artifacts trump a bad final stopReason: "stopReason" (default — stop reason decides) or "artifacts" (collected artifacts forgive it)',
			}),
		),
	});
}
