/**
 * RPC-delegate extension — state-machine-enforced RPC supervision.
 *
 * Delegate a task to an ephemeral child pi (`pi --mode rpc --no-session`)
 * supervised through the raw JSONL RPC protocol: mid-flight evidence (tool
 * activity, final assistant text), honest outcomes from the event stream
 * (agent_settled ≠ success — the final assistant stopReason decides), and
 * artifact-contract results.
 *
 * Architecture (machine owns legality / services own IO / tool is thin):
 *
 * - machine.ts — the lifecycle: spawn → handshake → prompt → run → collect →
 *   stop → outcome. Receives a small typed event set from the transport.
 * - transport.ts — raw JSONL: LF-split byte reader, pending-ID map,
 *   record → event conversion, extension-UI auto-cancel, backpressure,
 *   PROTOCOL_FATAL on well-defined violations only. External watchdog
 *   (watchdog.mjs) guards against parent-SIGKILL orphans.
 * - collector.ts — artifact read (honest accounting).
 * - index.ts (this file) — registers rpc_delegate_task, wires the real
 *   services around the machine, builds results from the snapshot.
 *
 * One child per call — `--no-session` (in-memory, never resumable), so
 * `agent_settled` attribution is unambiguous. No monitor/attach: debugging
 * is the bounded evidence in the result + optional session HTML export.
 * Deadline/abort outcomes DO collect artifacts (explicit policy — partial
 * work is evidence).
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as os from "node:os";
import * as path from "node:path";
import {
	getMarkdownTheme,
	type ExtensionAPI,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text, Spacer } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createActor, fromPromise, waitFor, type Actor } from "xstate";
import { DELEGATION_PATTERNS } from "model-routing-classes";
import {
	expandTilde,
	flattenCatalog,
	pickFallback,
	readJsonlSync,
	VISION_ARCHETYPE,
} from "./skills/model-routing/scripts/shared.mjs";
import {
	formatAgentList,
	loadAgentsFromDir,
	MAX_AGENT_BODY_BYTES,
	type AgentConfig,
} from "./agents.ts";
import { collectArtifacts } from "./collector.ts";
import {
	depthViolation,
	evaluateSuccess,
	formatDuration,
	isCollected,
	isRec,
	runDurationMs,
	totalDurationMs,
	type ArtifactEntry,
	type CancelInput,
	type CancelOutput,
	type DelegateStatus,
	type CollectInput,
	type CollectOutput,
	type HandshakeInput,
	type HandshakeOutput,
	type PromptInput,
	type PromptOutput,
	type RpcContext,
	type RpcEvent,
	type SessionStatsData,
	type SpawnInput,
	type SpawnOutput,
	type StopInput,
	type StopOutput,
	rpcMachine,
	paramsViolation,
	statusOf,
	summaryForSnapshot,
	type TransportHandle,
} from "./machine.ts";
import { resolveNodeBinary, RpcTransport } from "./transport.ts";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Hard cap for the whole delegation — a backstop, NOT the expected
 *  duration: the call returns as soon as the child settles, and a silent
 *  (hung) child is cancelled by stall detection long before this. */
const DEFAULT_TIMEOUT = 1800;
/** Stall supervision: silence window with no child tool open. Any protocol
 *  bytes reset the transport's liveness timer — a healthy agent streams
 *  continuously, so the gap is duration-agnostic. */
const STALL_GAP_MS = 180_000;
const STATUS_UPDATE_MS = 5000;

/** Status → (theme color, glyph) — one entry per DelegateStatus; renderResult keys into it. */
const STATUS_ICONS: Record<DelegateStatus, readonly [ThemeColor, string]> = {
	success: ["success", "✓"],
	running: ["dim", "⟳"],
	timeout: ["warning", "⏱"],
	aborted: ["warning", "⊘"],
	error: ["error", "✗"],
};

const EXEC_DIR = process.env.RPC_DELEGATE_DIR ?? path.dirname(fileURLToPath(import.meta.url));
const WATCHDOG = path.join(EXEC_DIR, "watchdog.mjs");

/** Env-parsed delegation lineage — set by an ancestor rpc_delegate_task in
 *  this process's spawn env (top-level pi: both unset). DEPTH = how many
 *  hops produced THIS process (0 = top-level); INHERITED_MAX_DEPTH = the
 *  ancestor-granted ceiling (null = no ancestor grant). */
function parseEnvInt(raw: string | undefined): number | null {
	if (raw == null || !/^\d+$/.test(raw.trim())) return null;
	const n = Number.parseInt(raw.trim(), 10);
	return Number.isSafeInteger(n) ? n : null;
}
const DEPTH = parseEnvInt(process.env.RPC_DELEGATE_DEPTH) ?? 0;
const INHERITED_MAX_DEPTH = parseEnvInt(process.env.RPC_DELEGATE_MAX_DEPTH);

// Command timeouts — each independent of the run deadline (plan: separate
// after/service timeouts per rung).
const SPAWN_TIMEOUT_MS = 15_000; // spawn + reader attach (service-internal)
const HANDSHAKE_TIMEOUT_MS = 30_000; // get_state response
const PROMPT_RESPONSE_TIMEOUT_MS = 60_000; // prompt acceptance response
const CLEAR_QUEUE_TIMEOUT_MS = 10_000;
const ABORT_TIMEOUT_MS = 15_000;
const STATS_TIMEOUT_MS = 5_000;
const STDIN_CLOSE_EXIT_MS = 10_000; // orderly shutdown after stdin close
const TERM_EXIT_MS = 5_000;
const KILL_EXIT_MS = 5_000;
/** Hard-deadline grace for the external watchdog: run timeout + this. */
const WATCHDOG_GRACE_MS = 120_000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RpcDelegateDetails {
	status: DelegateStatus;
	sessionId: string;
	childSessionId: string | null;
	childModelId: string | null;
	/** Child provider as resolved (call-pinned or registry; v2 telemetry). */
	provider: string | null;
	childPid: number | null;
	childExit: number | null;
	promptDisposition: string | null;
	stopReason: string | null;
	lastAssistantError: string | null;
	/** The prompt sent to the child — shown in the expanded result view (Ctrl+O). */
	task: string;
	agentPrompt: string | null;
	/** Resolved registry agent name, or null when the call named none. */
	agent: string | null;
	artifacts: ArtifactEntry[];
	summary: string;
	assistantTextTail: string;
	stderr: string;
	/** Capped transport diagnostic ring — surfaced on error results. */
	logs: string[];
	toolCalls: number;
	/** `codemode` outer tool calls observed (script runs). */
	codemodeUsed: boolean;
	/** `codemode` outer tool calls that ended in error. */
	codemodeErrors: number;
	lastToolNames: string[];
	agentEndWillRetry: number;
	uiRequests: number;
	usage: SessionStatsData | null;
	/** Sum of all attempt costs when fallback ran; null when no cost evidence. */
	totalCostUsd?: number | null;
	/** Agent-run duration (prompt accepted → outcome decided) — pairs with
	 *  cost; null before run start / until the outcome is decided. */
	runDurationMs: number | null;
	/** Whole-delegation duration (BEGIN → terminal; ladders included). */
	totalDurationMs: number | null;
	deadlineHit: boolean;
	/** Stall detection fired (silent child) — distinct from the hard-cap deadline. */
	stallHit: boolean;
	failureDetail: string | null;
	/** v2 fact-typing (never used for routing): thinking-map-400 /
	 *  access-403 / endpoint-410 / free-tier-403 / param-400 /
	 *  unavailable-400 / spawn-enoent / other. Null when no failure.
	 *  spawn-enoent = harness spawn failure (node/pi binary missing) —
	 *  never a model failure; the skill excludes it from re-rank stats. */
	failureClass: string | null;
	protoFatal: string | null;
	/** Model id this attempt fell back from (open-first escalation), or null. */
	fallbackFrom?: string | null;
	rejected?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Resolve the pi binary (must run inside
 *  the pi process — process.argv points at pi here). Re-resolved per
 *  delegation (never cached at startup): the node binary can vanish
 *  under a long-lived parent (`brew upgrade node` deletes the Cellar
 *  realpath) — resolveNodeBinary re-checks existence per call. */
function resolvePiBinary(): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtual = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtual && fs.existsSync(currentScript)) {
		// Per-spawn liveness: a vanished node execPath falls to the brew
		// shim; a vanished non-node runtime (bun) leaves the dead execPath
		// — fall through to `pi` on PATH rather than spawn a
		// wrong-runtime binary.
		const bin = resolveNodeBinary();
		if (fs.existsSync(bin)) return { command: bin, args: [currentScript] };
	}
	const exe = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(exe)) {
		return fs.existsSync(process.execPath)
			? { command: process.execPath, args: [] }
			: { command: "pi", args: [] };
	}
	return { command: "pi", args: [] };
}

/** v2 (C-lite) fact-typing: classify a terminal failure from every
 *  textual surface we hold. Never used for routing. Patterns are
 *  single-sourced in model-routing-classes (./skills/model-routing/
 *  scripts/classes.mjs) — keep this a thin iterator. */
function classifyFailure(d: {
	status: DelegateStatus;
	failureDetail: string | null;
	stderr: string;
	lastAssistantError: string | null;
}): string | null {
	if (!/^(error|timeout|aborted)$/.test(d.status)) return null;
	const hay = `${d.failureDetail ?? ""}\n${d.stderr}\n${d.lastAssistantError ?? ""}`;
	for (const { cls, pattern } of DELEGATION_PATTERNS) {
		if (pattern.test(hay)) return cls;
	}
	return "other";
}

// ---------------------------------------------------------------------------
// Agent resolution
// ---------------------------------------------------------------------------

/** Where the resolved (provider, model) pair came from — telemetry fact. */
export type ModelSource = "pinned" | "registry" | "default";

export interface ResolveParams {
	agent?: string | null;
	provider?: string | null;
	model?: string | null;
	tools?: string[] | null;
	agentPrompt?: string | null;
}

export interface ResolvedDelegation {
	provider: string | null;
	model: string | null;
	tools: string[] | null;
	agentPrompt: string | null;
	agentName: string | null;
	modelSource: ModelSource;
}

/**
 * Resolve call params against an optional registry agent. Pure: no IO, no
 * discovery — the caller supplies the loaded agents.
 *
 * The (provider, model) pair is atomic: if the call sets either half, the
 * pair comes wholly from the call; otherwise wholly from the agent. This
 * stops a call-side `{provider}` from silently pairing with a registry model
 * and dodging `paramsViolation`'s provider-requires-model rule. `tools` and
 * `agentPrompt` resolve per field (call wins).
 */
export function resolveDelegation(
	params: ResolveParams,
	agents: AgentConfig[],
): ResolvedDelegation | { error: string } {
	let agent: AgentConfig | undefined;
	if (params.agent != null) {
		agent = agents.find((a) => a.name === params.agent);
		if (!agent) {
			const known = agents.map((a) => a.name).join(", ") || "none";
			return { error: `unknown agent "${params.agent}" (registry: ${known})` };
		}
	}

	const callPinsPair = params.provider != null || params.model != null;
	let provider: string | null;
	let model: string | null;
	let modelSource: ModelSource;
	if (callPinsPair) {
		provider = params.provider ?? null;
		model = params.model ?? null;
		modelSource = "pinned";
	} else if (agent && (agent.provider != null || agent.model != null)) {
		provider = agent.provider ?? null;
		model = agent.model ?? null;
		modelSource = "registry";
	} else {
		provider = null;
		model = null;
		modelSource = "default";
	}

	return {
		provider,
		model,
		tools: params.tools ?? agent?.tools ?? null,
		agentPrompt: params.agentPrompt ?? agent?.systemPrompt ?? null,
		agentName: agent?.name ?? null,
		modelSource,
	};
}

/** Delegation id — also the child's `--name` and the heartbeat/temp-file key. */
export function newSessionId(): string {
	return `rpc-delegate-${randomUUID()}`;
}

/** Prompt temp file: 0600, path derived from sessionId so both the settle
 *  path here and the external watchdog can locate it without threading a new
 *  field through machine.ts / transport.ts. */
function agentPromptPath(sessionId: string): string {
	return path.join(os.tmpdir(), `rpc-delegate-prompt-${sessionId}.md`);
}

function writeAgentPromptFile(sessionId: string, prompt: string): string {
	const p = agentPromptPath(sessionId);
	fs.writeFileSync(p, prompt, { encoding: "utf8", mode: 0o600 });
	return p;
}

function childArgs(input: {
	sessionId: string;
	provider: string | null;
	model: string | null;
	tools: string[] | null;
	extensions: string[] | null;
	agentPrompt: string | null;
}): string[] {
	// Security stance: --no-extensions disables extension DISCOVERY — rpc-
	// delegate does not auto-load in children, and project-local extension
	// surprises stay off. It is not a recursion capability block: a child with
	// bash can spawn a plain pi that rediscovers everything (unsupervised —
	// invisible to the watchdog/telemetry). Recursion is bounded by the depth
	// budget (RPC_DELEGATE_DEPTH/MAX_DEPTH env lineage — machine.ts
	// depthViolation), not by extension loading. An explicit `extensions` param
	// opts in to loading SPECIFIC extension files — pi loads explicit
	// --extension paths even under --no-extensions, so discovery stays off
	// while the listed files load; --no-session is the one-shot
	// lifecycle; --name tags the child for debugging. Provider/model are
	// pinned explicitly when given (never silently inherited env).
	const args = ["--mode", "rpc", "--no-session", "--no-extensions", "--name", input.sessionId];
	if (input.provider && input.model) {
		args.push("--provider", input.provider, "--model", input.model);
	} else if (input.model) {
		args.push("--model", input.model);
	}
	if (input.tools) {
		args.push("--tools", input.tools.join(","));
	}
	// Explicit extension loads — must come as-is; pi keeps --no-extensions
	// semantics for discovery while honoring explicit paths. NOTE: a --tools
	// allowlist above disables extension tools unless their names are listed.
	if (input.extensions) {
		for (const ext of input.extensions) {
			args.push("--extension", ext);
		}
	}
	if (input.agentPrompt) {
		// Deliver via a 0600 temp file: removes the hazard where pi treats an
		// inline value that resolves to a file as file contents, and removes
		// the ARG_MAX / E2BIG class for long prompts.
		args.push("--append-system-prompt", writeAgentPromptFile(input.sessionId, input.agentPrompt));
	}
	return args;
}

const CODEMODE_BUILTIN = "builtin:codemode";

function toolPatternMatches(pattern: string, name: string): boolean {
	const parts = pattern.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	return new RegExp(`^${parts.join(".*")}$`).test(name);
}

/** Codemode opt-in facts: the built-in extension loads under the child's
 *  `--no-extensions`, and the tool selection must keep the codemode tool.
 *  `tools: null` leaves selection to the child's defaults. */
export function codemodeConfig(
	extensions: string[] | null,
	tools: string[] | null,
): { enabled: boolean; warnings: string[] } {
	const builtinLoaded = (extensions ?? []).some((e) => e.trim() === CODEMODE_BUILTIN);
	let selected: boolean | null = null;
	if (tools !== null) {
		const entries = tools.map((t) => t.trim());
		const delta = entries.length > 0 && entries.every((t) => t.startsWith("+") || t.startsWith("-"));
		if (delta) {
			for (const entry of entries) {
				const pattern = entry.slice(1);
				if (!toolPatternMatches(pattern, "codemode")) continue;
				selected = entry.startsWith("+");
			}
		} else {
			selected = entries.some((entry) => toolPatternMatches(entry, "codemode"));
		}
	}

	const warnings: string[] = [];
	if (selected === false && builtinLoaded) {
		warnings.push(
			`⚠ extensions loads "${CODEMODE_BUILTIN}" but the tools selection excludes codemode — the extension is inactive, so the child has no codemode tool`,
		);
	}
	if (selected === true && !builtinLoaded) {
		warnings.push(
			`⚠ tools selects codemode but extensions does not load "${CODEMODE_BUILTIN}" — the child's --no-extensions disables the built-in codemode extension, so the tool is unavailable`,
		);
	}
	return { enabled: builtinLoaded && selected !== false, warnings };
}

/** Warn-not-block: an `extensions` entry that resolves to this very extension
 *  re-enables delegation in the child — a deliberate choice (the bash
 *  sub-spawn route was never blocked; the depth budget still bounds it).
 *  Catch the honest mistake; never reject. */
function selfLoadWarnings(extensions: string[], cwdForRelative: string): string[] {
	const resolve = (p: string): string | null => {
		try {
			return fs.realpathSync(path.isAbsolute(p) ? p : path.resolve(cwdForRelative, p));
		} catch {
			return null;
		}
	};
	const selfDir = resolve(EXEC_DIR);
	const selfIndex = resolve(path.join(EXEC_DIR, "index.ts"));
	const out: string[] = [];
	for (const e of extensions) {
		const r = resolve(e);
		if (r !== null && (r === selfDir || r === selfIndex)) {
			out.push(
				`⚠ extensions entry "${e}" is this rpc-delegate extension — the child gains rpc_delegate_task (its further delegation is still depth-bounded); deliberate recursion choice?`,
			);
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// Wired services — real IO around the machine (machine.ts ships typed
// stubs; test.ts wires controlled stubs).
// ---------------------------------------------------------------------------

async function runSpawnService(input: SpawnInput, signal: AbortSignal): Promise<SpawnOutput> {
	const transport = new RpcTransport({
		command: input.launch.pi.command,
		baseArgs: [...input.launch.pi.args, ...childArgs(input)],
		cwd: input.workingDir,
		env: {
			// Depth lineage — rides process env through every load route
			// (-e paths, copies, symlinks, bash sub-spawns): lineage, not identity.
			RPC_DELEGATE_DEPTH: String(input.depth + 1),
			RPC_DELEGATE_MAX_DEPTH: String(input.maxDepth),
		},
		sink: input.launch.sink,
		watchdog: {
			scriptPath: input.launch.watchdogPath,
			parentPid: input.launch.parentPid,
			graceMs: input.timeoutSecs * 1000 + WATCHDOG_GRACE_MS,
			// Explicit path (not reconstructed from the heartbeat name) so the
			// watchdog removes the prompt temp file on orphan paths even when
			// stall supervision is disabled.
			promptPath: agentPromptPath(input.sessionId),
		},
		stall:
			input.launch.stallGapMs > 0
				? {
					gapMs: input.launch.stallGapMs,
					heartbeatPath: input.launch.heartbeatPath ?? undefined,
				}
				: undefined,
	});
	try {
		// spawn() resolves on the 'spawn' event (fast); the cap is insurance
		// against a wedged binary
		const deadline = new Promise<never>((_, reject) => {
			const t = setTimeout(
				() => reject(new Error(`spawn timed out after ${SPAWN_TIMEOUT_MS}ms`)),
				SPAWN_TIMEOUT_MS,
			);
			t.unref?.();
		});
		await Promise.race([transport.start(signal), deadline]);
	} catch (err) {
		transport.killHard(); // self-clean what was made (maybe nothing)
		throw err instanceof Error ? err : new Error(String(err));
	}
	if (signal.aborted) {
		transport.killHard();
		throw new Error("spawn aborted");
	}
	return { pid: transport.childPid() ?? -1, transport };
}

async function runHandshakeService(input: HandshakeInput): Promise<HandshakeOutput> {
	const r = await input.transport.sendCommand({ type: "get_state" }, HANDSHAKE_TIMEOUT_MS);
	if (!r.success) throw new Error(`get_state rejected: ${r.error ?? "unknown error"}`);
	const data = isRec(r.data) ? r.data : {};
	const model = isRec(data.model) ? data.model : null;
	return {
		sessionId: typeof data.sessionId === "string" ? data.sessionId : null,
		modelId: model && typeof model.id === "string" ? model.id : null,
	};
}

async function runPromptService(input: PromptInput): Promise<PromptOutput> {
	const r = await input.transport.sendCommand(
		{ type: "prompt", message: input.task },
		PROMPT_RESPONSE_TIMEOUT_MS,
	);
	if (!r.success) throw new Error(`prompt rejected: ${r.error ?? "unknown error"}`);
	const disposition = isRec(r.data) && typeof r.data.disposition === "string" ? r.data.disposition : "unknown";
	return { disposition };
}

/** Orderly shutdown tail shared by the cancel and stop ladders: stdin
 *  close → wait → TERM pg → wait → KILL pg → wait → exit code. Every rung
 *  tolerant of a dead child — a rung failure is logged evidence, never a
 *  thrown error. One ladder, both paths (a duplicated ladder drifts apart). */
async function shutdownTail(t: TransportHandle): Promise<number | null> {
	t.closeStdin();
	if (await t.waitForExit(STDIN_CLOSE_EXIT_MS)) return t.exitCode();
	t.killTerm();
	if (await t.waitForExit(TERM_EXIT_MS)) return t.exitCode();
	t.killKill();
	await t.waitForExit(KILL_EXIT_MS);
	return t.exitCode();
}

async function runCancelService(input: CancelInput): Promise<CancelOutput> {
	const t = input.transport;
	if (!t || !t.alive()) return { exitCode: t ? t.exitCode() : null };
	// Ladder: clear_queue (abort alone leaves queued steering/follow-ups) →
	// abort → shared shutdown tail. Every rung tolerant of a dead child — a
	// rung failure is logged evidence, never a thrown error.
	try {
		await t.sendCommand({ type: "clear_queue" }, CLEAR_QUEUE_TIMEOUT_MS);
	} catch {
		/* child dead/fatal — escalate */
	}
	try {
		await t.sendCommand({ type: "abort" }, ABORT_TIMEOUT_MS);
	} catch {
		/* child dead/fatal — escalate */
	}
	return { exitCode: await shutdownTail(t) };
}

async function runStopService(input: StopInput): Promise<StopOutput> {
	const t = input.transport;
	if (!t) return { exitCode: null, usage: null };
	if (!t.alive()) return { exitCode: t.exitCode(), usage: null };
	// Best-effort session stats (cost/usage evidence) before shutdown.
	// Note: export_html cannot export a --no-session child (in-memory
	// session) — no session export on any outcome, by protocol limitation.
	let usage: SessionStatsData | null = null;
	try {
		const r = await t.sendCommand({ type: "get_session_stats" }, STATS_TIMEOUT_MS);
		if (r.success && isRec(r.data)) usage = r.data as SessionStatsData;
	} catch {
		/* best-effort */
	}
	return { exitCode: await shutdownTail(t), usage };
}

export const wiredMachine = rpcMachine.provide({
	actors: {
		spawnService: fromPromise<SpawnOutput, SpawnInput>(({ input, signal }) =>
			runSpawnService(input, signal),
		),
		handshakeService: fromPromise<HandshakeOutput, HandshakeInput>(({ input }) =>
			runHandshakeService(input),
		),
		promptService: fromPromise<PromptOutput, PromptInput>(({ input }) =>
			runPromptService(input),
		),
		collectService: fromPromise<CollectOutput, CollectInput>(({ input }) =>
			Promise.resolve({
				artifacts: collectArtifacts(input.artifactPaths, input.workingDir, {
					startedAt: input.startedAt,
				}),
			}),
		),
		cancelService: fromPromise<CancelOutput, CancelInput>(({ input }) =>
			runCancelService(input),
		),
		stopService: fromPromise<StopOutput, StopInput>(({ input }) => runStopService(input)),
	},
});

// ---------------------------------------------------------------------------
// Tool result builders — machine snapshot + transport evidence only
// ---------------------------------------------------------------------------

/** Null skeleton for a pre-spawn rejection — no actor, no run facts. One
 *  definition so a new RpcDelegateDetails field is added once, not twice. */
function blankDetails(task: string): RpcDelegateDetails {
	return {
		status: "error",
		sessionId: "",
		childSessionId: null,
		childModelId: null,
		provider: null,
		childPid: null,
		childExit: null,
		promptDisposition: null,
		stopReason: null,
		lastAssistantError: null,
		task,
		agentPrompt: null,
		agent: null,
		artifacts: [],
		summary: "",
		assistantTextTail: "",
		stderr: "",
		logs: [],
		toolCalls: 0,
		codemodeUsed: false,
		codemodeErrors: 0,
		lastToolNames: [],
		agentEndWillRetry: 0,
		uiRequests: 0,
		usage: null,
		totalCostUsd: null,
		runDurationMs: null,
		totalDurationMs: null,
		deadlineHit: false,
		stallHit: false,
		failureDetail: null,
		protoFatal: null,
		failureClass: null,
		fallbackFrom: null,
	};
}

function detailsFromSnapshot(
	a: Actor<typeof wiredMachine>,
	assistantTextTail: string,
	stderr: string,
	agentName: string | null = null,
	logs: string[] = [],
): RpcDelegateDetails {
	const snap = a.getSnapshot();
	const c: RpcContext = snap.context;
	const stateName = String(snap.value);
	const summary = summaryForSnapshot(stateName, c, assistantTextTail);
	const d: RpcDelegateDetails = {
		status: statusOf(stateName),
		sessionId: c.sessionId,
		childSessionId: c.childSessionId,
		childModelId: c.childModelId,
		provider: c.provider,
		childPid: c.childPid,
		childExit: c.childExit,
		promptDisposition: c.promptDisposition,
		stopReason: c.lastAssistantStopReason,
		lastAssistantError: c.lastAssistantError,
		task: c.task,
		agentPrompt: c.agentPrompt,
		agent: agentName,
		artifacts: c.artifacts,
		summary,
		assistantTextTail,
		stderr,
		logs,
		toolCalls: c.toolCalls,
		codemodeUsed: c.codemodeCalls > 0,
		codemodeErrors: c.codemodeErrors,
		lastToolNames: c.lastToolNames,
		agentEndWillRetry: c.agentEndWillRetry,
		uiRequests: c.uiRequests,
		usage: c.usage,
		totalCostUsd: null,
		runDurationMs: runDurationMs(c),
		totalDurationMs: totalDurationMs(c),
		deadlineHit: c.deadlineHit,
		stallHit: c.stallHit,
		failureDetail: c.failureDetail,
		protoFatal: c.protoFatal,
		failureClass: null, // set below from the full failure surfaces
		fallbackFrom: null,
	};
	d.failureClass = classifyFailure(d);
	return d;
}

/** Raw usage/duration numbers shared by the text result and the TUI
 *  renderer — one source for the token/cost extraction. */
function usageSummary(d: RpcDelegateDetails): {
	tokens: number;
	costUsd: number | null;
	runMs: number | null;
	totalMs: number | null;
} {
	return {
		tokens: d.usage?.tokens?.totalTokens ?? d.usage?.tokens?.total ?? 0,
		costUsd: d.totalCostUsd ?? (typeof d.usage?.cost === "number" ? d.usage.cost : null),
		runMs: d.runDurationMs,
		totalMs: d.totalDurationMs,
	};
}

export function buildResultText(d: RpcDelegateDetails): string {
	let text = `## rpc_delegate_task — ${d.status}\n\n${d.summary}`;

	if (d.promptDisposition === "queued") {
		text += `\n\nNote: disposition was "queued" — unexpected on a one-shot child (no prior run).`;
	}
	if (d.promptDisposition) {
		text += `\n\nDisposition: ${d.promptDisposition}`;
	}
	if (d.stopReason) {
		text += `\nFinal assistant stopReason: ${d.stopReason}`;
	}
	if (d.failureClass) {
		text += `\nFailure class: ${d.failureClass}`;
	}
	if (d.fallbackFrom) {
		text += `\nFallback from: ${d.fallbackFrom} (previous attempt failed)`;
	}
	if (d.status === "error" && d.childExit !== null && d.childExit !== 0) {
		text += `\nChild exit code: ${d.childExit}`;
	}

	if (d.artifacts.length > 0) {
		text += "\n\n### Artifacts\n";
		for (const a of d.artifacts) {
			if (a.missing) {
				text += `\n- ✗ \`${a.path}\` (${a.stale ? "stale — older than delegation start" : "missing"})`;
			} else if (a.readError) {
				text += `\n- ✗ \`${a.path}\` (read error: ${a.readError})`;
			} else {
				const lines = a.content.split("\n").length;
				text += `\n- ✓ \`${a.path}\` (${lines} lines)`;
				if (a.truncated) text += " (truncated)";
			}
		}
	}

	const toolBits: string[] = [];
	if (d.toolCalls > 0) toolBits.push(`${d.toolCalls} tool call(s)`);
	if (d.lastToolNames.length > 0) toolBits.push(`last: ${d.lastToolNames.join(", ")}`);
	if (d.agentEndWillRetry > 0) toolBits.push(`${d.agentEndWillRetry} retry-continue agent end(s)`);
	if (d.uiRequests > 0) toolBits.push(`${d.uiRequests} extension UI request(s) (auto-handled)`);
	if (toolBits.length > 0) {
		text += `\n\n### Child activity\n\n${toolBits.join(" · ")}`;
	}

	const durBits: string[] = [];
	if (d.runDurationMs !== null) durBits.push(`run ${formatDuration(d.runDurationMs)}`);
	if (d.totalDurationMs !== null) durBits.push(`total ${formatDuration(d.totalDurationMs)}`);
	const usage = usageSummary(d);
	if (d.usage || usage.costUsd !== null) {
		const cost = usage.costUsd !== null ? ` · $${usage.costUsd.toFixed(4)}` : "";
		const dur = durBits.length > 0 ? ` · ${durBits.join(" · ")}` : "";
		text += `\n\n### Usage\n\n${usage.tokens ? `${usage.tokens.toLocaleString()} tokens` : "tokens unavailable"}${cost}${dur}`;
	} else if (durBits.length > 0) {
		text += `\n\n### Usage\n\n${durBits.join(" · ")}`;
	}

	if (d.stderr) {
		text += `\n\n### Stderr tail\n\n\`\`\`\n${d.stderr.slice(0, 1000)}\n\`\`\``;
	}

	if (d.status !== "success" && d.logs.length > 0) {
		const tail = d.logs.slice(-10).join("\n").slice(-1000);
		text += `\n\n### Diagnostics\n\n\`\`\`\n${tail}\n\`\`\``;
	}

	return text;
}

const TELEMETRY_PATH =
	process.env.RPC_DELEGATE_TELEMETRY ??
	fileURLToPath(new URL("./telemetry.jsonl", import.meta.url));

/** Bundled skill (extension-local): model-routing ships inside this
 *  extension dir and is declared through resources_discover — it loads
 *  wherever this extension loads (user extension dir at startup, or a
 *  delegated child given this file via the `extensions` param).
 *  Module-relative path: survives the symlinked agent-dir layout. */
const MODEL_ROUTING_SKILL_DIR = fileURLToPath(new URL("./skills/model-routing", import.meta.url));

/** Fallback candidate for open-first escalation. Reads the skill's tracked
 *  roster + per-machine verdicts/telemetry, never writes. Returns null unless
 *  the failed model is open-weight and the policy allows frontier fallback. */
interface FallbackCandidate {
	provider: string;
	model: string;
}

function readJsonSync(file: string): any | null {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

function nextFallbackCandidate(input: {
	archetype: string | null;
	currentModel: string | null;
	attempted: Set<string>;
}): FallbackCandidate | null {
	if (!input.archetype || !input.currentModel) return null;
	const roster = readJsonSync(path.join(MODEL_ROUTING_SKILL_DIR, "assets/roster.json"));
	const verdicts = readJsonSync(path.join(MODEL_ROUTING_SKILL_DIR, "assets/verdicts.json"));
	const pathsCfg = readJsonSync(path.join(MODEL_ROUTING_SKILL_DIR, "assets/paths.json"));
	if (!roster || !verdicts || !pathsCfg) return null;
	const catalogRaw = readJsonSync(expandTilde(pathsCfg.catalog));
	if (!catalogRaw) return null;
	const { map: catalog } = flattenCatalog(catalogRaw);
	const telemetryPath = process.env.RPC_DELEGATE_TELEMETRY ?? (pathsCfg.telemetry ? expandTilde(pathsCfg.telemetry) : null);
	return pickFallback({
		roster,
		verdicts,
		catalog,
		telemetryRows: telemetryPath ? readJsonlSync(telemetryPath) : [],
		archetype: input.archetype,
		currentModel: input.currentModel,
		attempted: input.attempted,
		needsImage: input.archetype === VISION_ARCHETYPE,
	});
}

export function attemptFailed(d: RpcDelegateDetails): boolean {
	if (d.status === "aborted" || d.status === "timeout") return false;
	if (d.failureClass === "spawn-enoent") return false;
	if (d.status === "error") return true;
	return d.artifacts.length > 0 && d.artifacts.some((a) => !isCollected(a));
}

/** Redact credential-shaped substrings before anything reaches the
 *  persistent telemetry log (F12 hardening: lastAssistantError/stderr are
 *  provider/child surfaces we do not control). Narrow, structural shapes
 *  only — prose about tokens survives. */
function redactSecrets(t: string): string {
	return t
		.replace(/authorization[^\n]{0,120}/gi, "authorization [redacted]")
		.replace(/bearer\s+\S+/gi, "bearer [redacted]")
		.replace(/api[-_]?key[^\n]{0,80}/gi, "api-key [redacted]")
		.replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{8,}\b/g, "[redacted]");
}

/** Telemetry note: first non-blank surface (failureDetail → last
 *  assistant error → stderr tail), CR/LF-flattened, secrets redacted,
 *  ≤140 chars. An empty note on a failure row means every surface was
 *  blank (F12: 15 of 18 flagged rows were like that — the detail lived
 *  in lastAssistantError/stderr, now captured). */
function noteText(parts: (string | null)[]): string {
	for (const p of parts) {
		if (typeof p === "string" && p.trim()) {
			return redactSecrets(p).slice(0, 140).replace(/[\r\n]+/g, " ");
		}
	}
	return "";
}

/** v2 (C-lite): one JSONL row per rpc_delegate_task return — settled,
 *  param-rejected, or still-in-flight. Fact capture only — never
 *  read for routing; no task text logged; best-effort.
 *
 *  `modelSource` / `agent` are required meta fields: a call site cannot
 *  forget them. On resolution-failure rejections both are null (no model
 *  was resolved — never `"default"`). */
export function appendTelemetryRow(
	d: RpcDelegateDetails,
	meta: {
		archetype: string | null;
		artifactPolicy: string;
		kind?: "rejected" | "inFlight";
		depth: number;
		parentSessionId: string | null;
		modelSource: ModelSource | null;
		agent: string | null;
		codemodeEnabled: boolean | null;
	},
	path = TELEMETRY_PATH,
): void {
	const early = meta.kind != null; // rejected / in-flight: no run facts to log
	try {
		const row = {
			ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
			source: "rpc-delegate",
			depth: meta.depth,
			parentSessionId: meta.parentSessionId,
			archetype: meta.archetype,
			modelSource: meta.modelSource,
			agent: meta.agent,
			provider: d.provider,
			model: d.childModelId,
			stopReason: d.stopReason,
			stallHit: d.stallHit,
			failureClass: early ? null : d.failureClass,
			tokensIn: early ? null : (d.usage?.tokens?.input ?? null),
			tokensOut: early ? null : (d.usage?.tokens?.output ?? null),
			costUsd: early || typeof d.usage?.cost !== "number" ? null : d.usage.cost,
			runSecs: early || d.runDurationMs == null ? null : Math.round(d.runDurationMs / 1000),
			artifactOk: early
				? null
				: d.artifacts.length > 0
					? d.artifacts.every(isCollected)
					: null,
			artifactPolicy: meta.artifactPolicy,
			codemodeEnabled: meta.codemodeEnabled,
			codemodeUsed: early ? null : d.codemodeUsed,
			codemodeErrors: early ? null : d.codemodeErrors,
			// On failures the note must be self-describing — F12: 15 of 18
			// flagged rows logged an empty note (provider errors leave
			// failureDetail null; the text lives in lastAssistantError/stderr)
			// and made the `other` bucket unclassifiable post-hoc.
			note: (() => {
				const base =
					meta.kind === "rejected"
						? `rejected: ${noteText([d.failureDetail])}`
						: meta.kind === "inFlight"
							? `tool return in flight (status ${d.status}) — no terminal row`
							: noteText([d.failureDetail, d.lastAssistantError, d.stderr]);
				const fallback = meta.kind == null && d.fallbackFrom ? `fallbackFrom=${d.fallbackFrom}` : "";
				if (!fallback) return base;
				return `${fallback}${base ? ` ${base}` : ""}`.slice(0, 140);
			})(),
		};
		fs.appendFileSync(path, `${JSON.stringify(row)}\n`, "utf8");
	} catch {
		/* telemetry is best-effort — never fail a delegation for it */
	}
}

function resultFromSnapshot(
	a: Actor<typeof wiredMachine>,
	rejected?: string,
	warnings?: string[],
	agentName: string | null = null,
) {
	const ev = a.getSnapshot().context.transport?.getEvidence();
	const d = detailsFromSnapshot(a, ev?.assistantTextTail ?? "", ev?.stderrTail ?? "", agentName, ev?.logs ?? []);
	if (rejected) d.rejected = rejected;
	const text =
		buildResultText(d) + (warnings && warnings.length > 0 ? `\n\n${warnings.join("\n")}` : "");
	return {
		content: [{ type: "text" as const, text }],
		details: d,
		isError: d.status !== "success",
	};
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	// Bundled skill: contribute the extension-local model-routing skill.
	// Fired by pi after session_start on startup and every reload.
	pi.on("resources_discover", () => ({ skillPaths: [MODEL_ROUTING_SKILL_DIR] }));

	// Registry descriptions are surfaced once at load (stale until /reload);
	// per-call resolution reads the directory fresh and is authoritative.
	const loadedAgents = loadAgentsFromDir();
	const agentList = formatAgentList(loadedAgents.agents, 20);
	const agentParamDescription =
		agentList.text === "none"
			? "Name of a registry agent from ~/.pi/agent/agents/ (none installed) — provides model/provider/tools/system-prompt defaults; explicit call params override"
			: `Name of a registry agent from ~/.pi/agent/agents/ — provides model/provider/tools/system-prompt defaults; explicit call params override. Available: ${agentList.text}${agentList.remaining > 0 ? ` (+${agentList.remaining} more)` : ""}`;

	pi.registerTool({
		name: "rpc_delegate_task",
		label: "RPC Delegate",
		exposure: "deferred",
		namespace: { name: "rpc-delegate", description: "Delegate a task to an ephemeral child pi over RPC" },
		description: [
			"Delegate a task to an ephemeral child pi supervised through the raw RPC protocol.",
			"Streaming evidence (tool activity, final assistant text) and honest outcomes (agent_settled ≠ success — the final stopReason decides).",
			"Stall detection cancels a silent child (no protocol activity for 180s with no child tool open) — timeout is a hard-cap backstop, not the expected duration; the call returns as soon as the child settles.",
			"Results are read from declared artifact files; deadline/abort outcomes still collect partial artifacts.",
		].join(" "),
		parameters: Type.Object({
			task: Type.String({
				description: "Task description for the child pi. Be specific about expected output files.",
			}),
			agent: Type.Optional(Type.String({ description: agentParamDescription })),
			cwd: Type.Optional(
				Type.String({ description: "Working directory (defaults to current session cwd)" }),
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
						"Explicit tool allowlist for the child (default: child's default tools). A plain list replaces the child's selection; include 'codemode' to keep the codemode tool when the builtin extension is loaded",
				}),
			),
			extensions: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Extension file paths or builtin:<name> entries to load into the child (pi --extension). Explicit entries load even under the child's --no-extensions default, so auto-loading (including this extension) stays off — this is NOT a recursion block: a child with bash can spawn plain pi and rediscover everything. builtin:codemode loads codemode; the tool selection must also include codemode. CAUTION: a `tools` allowlist disables extension tools unless their names are included (e.g. web_search, web_fetch, codemode)",
				}),
			),
			maxDepth: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: 4,
					description:
					"Max delegation tree depth (default 1 — the child cannot delegate further; 2 = the child may spawn delegated children, grandchildren may not). Monotone budget: clamped to the ancestor-granted ceiling and passed down — a delegated child can never raise it",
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
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const {
				task,
				cwd: taskCwd,
				timeout = DEFAULT_TIMEOUT,
				artifacts = [],
				agent,
				provider,
				model,
				tools,
				extensions,
				maxDepth,
				agentPrompt,
				archetype,
				artifactPolicy = "stopReason",
			} = params;

			const workingDir = taskCwd ?? ctx.cwd;
			const parentSessionId = ctx.sessionManager?.getSessionId() ?? null;

			// Depth budget is monotone: the per-call request is clamped to the
			// ancestor-granted ceiling (env lineage — survives -e paths, copies,
			// symlinks, bash sub-spawns; a delegated child can never raise it).
			const effectiveMaxDepth = Math.min(
				maxDepth ?? INHERITED_MAX_DEPTH ?? 1,
				INHERITED_MAX_DEPTH ?? Number.POSITIVE_INFINITY,
			);

			// Rejection path — no actor. `modelSource`/`agent` are null on
			// resolution failures; when resolution succeeded but validation
			// failed they carry the resolved values. Codemode config follows the
			// same rule: null before tool/extension resolution.
			let resolvedCodemodeEnabled: boolean | null = null;
			const reject = (
				violation: string,
				extra?: {
					agentPrompt?: string | null;
					agentName?: string | null;
					modelSource?: ModelSource | null;
				},
			) => {
				const d: RpcDelegateDetails = {
					...blankDetails(task),
					agentPrompt: extra?.agentPrompt ?? null,
					agent: extra?.agentName ?? null,
					summary: violation,
					failureDetail: violation,
					rejected: violation,
				};
				appendTelemetryRow(d, {
					archetype: archetype ?? null,
					artifactPolicy,
					kind: "rejected",
					depth: DEPTH,
					parentSessionId,
					modelSource: extra?.modelSource ?? null,
					agent: extra?.agentName ?? null,
					codemodeEnabled: resolvedCodemodeEnabled,
				});
				return {
					content: [{ type: "text" as const, text: `Rejected: ${violation}` }],
					details: d,
					isError: true,
				};
			};

			// An explicit but blank call-side prompt is a mistake, not "no prompt"
			// — without this it silently shadows the registry body.
			if (agentPrompt != null && !agentPrompt.trim()) {
				return reject("agentPrompt must be non-empty when provided");
			}

			// Cheap first: a depth-exhausted child must not pay for a registry
			// filesystem scan.
			const depthErr = depthViolation(DEPTH, effectiveMaxDepth);
			if (depthErr) return reject(depthErr);

			// Discovery is skipped entirely when `agent` is absent — a call that
			// does not use the registry performs no filesystem access.
			let registryWarnings: string[] = [];
			let resolved: ResolvedDelegation | { error: string };
			if (agent !== undefined && agent !== null) {
				const discovery = loadAgentsFromDir();
				// Per-file problems are skips, not fatal — the rest of the registry
				// stays usable. Only duplicate names are fatal-to-call (ambiguous).
				registryWarnings = [...discovery.warnings, ...discovery.skipped];
				if (discovery.errors.length > 0) {
					return reject(`agent registry error: ${discovery.errors.join("; ")}`);
				}
				resolved = resolveDelegation(
					{ agent, provider, model, tools, agentPrompt },
					discovery.agents,
				);
			} else {
				resolved = resolveDelegation({ provider, model, tools, agentPrompt }, []);
			}
			if ("error" in resolved) return reject(resolved.error);
			const codemode = codemodeConfig(extensions ?? null, resolved.tools);
			resolvedCodemodeEnabled = codemode.enabled;

			// `paramsViolation` does not cover `agentPrompt`; the resolved prompt
			// (from call or registry) is capped here, byte-measured.
			const promptBytes = Buffer.byteLength(resolved.agentPrompt ?? "", "utf8");
			const violation =
				paramsViolation(
					task,
					timeout,
					artifacts,
					resolved.provider,
					resolved.model,
					resolved.tools,
					artifactPolicy,
					extensions ?? null,
					maxDepth ?? null,
				) ??
				(promptBytes > MAX_AGENT_BODY_BYTES
					? `agent prompt is ${promptBytes} bytes (max ${MAX_AGENT_BODY_BYTES})`
					: null);
			if (violation) {
				return reject(violation, {
					agentPrompt: resolved.agentPrompt,
					agentName: resolved.agentName,
					modelSource: resolved.modelSource,
				});
			}

			const runAttempt = async (attempt: {
				provider: string | null;
				model: string | null;
				modelSource: ModelSource;
				fallbackFrom: string | null;
			}): Promise<{
				content: { type: "text"; text: string }[];
				details: RpcDelegateDetails;
				isError: boolean;
			}> => {
			const a = createActor(wiredMachine);
			a.start();

			const sessionId = newSessionId();
			// Warn-not-block: an extensions entry pointing back at this very
			// extension re-enables delegation in the child (deliberate choice —
			// the bash route was never blocked; the depth budget still bounds it).
			const selfWarnings = [
				...registryWarnings,
				...codemode.warnings,
				...(extensions == null ? [] : selfLoadWarnings(extensions, workingDir)),
			];
			// Watchdog heartbeat file — the external orphan watchdog enforces
			// the same stall policy if this process wedges; unlinked on settle
			// here and by the watchdog on every exit path.
			const heartbeatPath = path.join(os.tmpdir(), `rpc-delegate-hb-${sessionId}.json`);
			// Prompt temp file (written by childArgs at spawn): removed on the
			// settled path here, and by the watchdog on orphan/not-settled paths.
			const promptPath = agentPromptPath(sessionId);
			// Machine-event sink: the transport forwards typed events here.
			const sink = (ev: RpcEvent) => a.send(ev);

			// Abort always wins: the tool's signal → KILL (legal in every
			// non-final pre-collect state; late KILL after terminal is dropped).
			const startTime = Date.now();
			signal?.addEventListener("abort", () => a.send({ type: "KILL" }), { once: true });

			a.send({
				type: "BEGIN",
				startedAtMs: startTime,
				sessionId,
				task,
				agentPrompt: resolved.agentPrompt,
				provider: attempt.provider,
				model: attempt.model,
				tools: resolved.tools,
				extensions: extensions ?? null,
				depth: DEPTH,
				maxDepth: effectiveMaxDepth,
				artifactPolicy,
				timeoutSecs: timeout,
				workingDir,
				artifactPaths: artifacts,
				launch: {
					pi: resolvePiBinary(),
					parentPid: process.pid,
					sink,
					watchdogPath: WATCHDOG,
					stallGapMs: STALL_GAP_MS,
					heartbeatPath,
				},
			});

			// Progress: tool-side UX from the machine snapshot (state, elapsed,
			// child tool activity) — no raw record content crosses to the parent.
			const progress = onUpdate
				? setInterval(() => {
						const elapsed = Math.round((Date.now() - startTime) / 1000);
						const c = a.getSnapshot().context;
						const bits = [`Running… (${elapsed}s / ${timeout}s hard cap)`];
						// Liveness UX: silence is visible (and distinguished from a
						// silently-running child tool) — no duration guessing.
						const ev = c.transport?.getEvidence();
						if (ev?.lastRecordAt != null) {
							const silent = Math.round((Date.now() - ev.lastRecordAt) / 1000);
							if (silent >= 30) {
								bits.push(
									ev.openTools > 0 ? `child tool running (${silent}s)` : `silent ${silent}s`,
								);
							}
						}
						if (c.toolCalls > 0) {
							bits.push(`${c.toolCalls} tool call(s)`);
							if (c.lastToolNames.length > 0) {
								bits.push(`last: ${c.lastToolNames[c.lastToolNames.length - 1]}`);
							}
						}
						if (c.agentEndWillRetry > 0) bits.push("retrying");
						onUpdate({
							content: [{ type: "text", text: bits.join(" · ") }],
							details: detailsFromSnapshot(a, "", "", resolved.agentName),
						});
					}, STATUS_UPDATE_MS)
				: null;

			// Wait for the machine to drive itself out: spawn (≤15s) +
			// handshake (≤30s) + prompt response (≤60s) + run (≤ timeoutSecs
			// hard cap — stall detection usually ends a hung run far sooner) +
			// ladder (≤~30s) + collect (fast) + stop (≤~40s). Every path ends
			// in a final state (spawn-fail `error` included).
			let settled: boolean;
			try {
				await waitFor(
					a,
					(s) =>
						s.matches("success") || s.matches("error") || s.matches("timeout") || s.matches("aborted"),
					{ timeout: timeout * 1000 + 180_000 },
				);
				settled = true;
			} catch {
				settled = false;
			} finally {
				if (progress) clearInterval(progress);
			}
			if (!settled) {
				// honest state — the machine keeps driving in the background
				const transport = a.getSnapshot().context.transport;
				const ev = transport?.getEvidence();
				const d = detailsFromSnapshot(
					a,
					ev?.assistantTextTail ?? "",
					ev?.stderrTail ?? "",
					resolved.agentName,
					ev?.logs ?? [],
				);
				d.fallbackFrom = attempt.fallbackFrom;
				appendTelemetryRow(d, {
					archetype: archetype ?? null,
					artifactPolicy,
					kind: "inFlight",
					depth: DEPTH,
					parentSessionId,
					modelSource: attempt.modelSource,
					agent: resolved.agentName,
					codemodeEnabled: codemode.enabled,
				});
				return {
					content: [
						{
							type: "text",
							text: `Delegation still in flight (${statusOf(String(a.getSnapshot().value))}) after ${Math.round((Date.now() - startTime) / 1000)}s — the machine continues in the background; the watchdog reaps the child at ${timeout + 120}s`,
						},
					],
					details: d,
					isError: true,
				};
			}

			// Hygiene: every completed path stopped the child (stop/cancel
			// ladders are idempotent); belt-and-suspenders for wedge cases.
			const transport = a.getSnapshot().context.transport;
			if (transport?.alive()) transport.killHard();
			a.stop();

			// Heartbeat + prompt temp-file cleanup — the settled path owns both;
			// the watchdog unlinks them on the orphan/not-settled paths.
			try {
				fs.rmSync(heartbeatPath, { force: true });
			} catch {
				/* best-effort */
			}
			try {
				fs.rmSync(promptPath, { force: true });
			} catch {
				/* best-effort */
			}

			const result = resultFromSnapshot(a, undefined, selfWarnings, resolved.agentName);
			result.details.fallbackFrom = attempt.fallbackFrom;
			appendTelemetryRow(result.details, {
				archetype: archetype ?? null,
				artifactPolicy,
				depth: DEPTH,
				parentSessionId,
				modelSource: attempt.modelSource,
				agent: resolved.agentName,
				codemodeEnabled: codemode.enabled,
			});
			return result;
			};

			const attemptedModels = new Set<string>();
			let attempt = {
				provider: resolved.provider,
				model: resolved.model,
				modelSource: resolved.modelSource,
				fallbackFrom: null as string | null,
			};
			let totalCostUsd: number | null = null;
			const accrue = (r: Awaited<ReturnType<typeof runAttempt>>) => {
				const cost = r.details.usage?.cost;
				if (typeof cost === "number") totalCostUsd = (totalCostUsd ?? 0) + cost;
			};
			let result = await runAttempt(attempt);
			accrue(result);
			attemptedModels.add(attempt.model ?? "");
			attemptedModels.add(result.details.childModelId ?? "");
			if (attemptFailed(result.details)) {
				const currentModel = result.details.childModelId ?? attempt.model;
				const next = nextFallbackCandidate({ archetype: archetype ?? null, currentModel, attempted: attemptedModels });
				if (next) {
					attempt = {
						provider: next.provider,
						model: next.model,
						modelSource: "pinned",
						fallbackFrom: currentModel ?? "unknown",
					};
					attemptedModels.add(next.model);
					result = await runAttempt(attempt);
					accrue(result);
				}
			}
			result.details.totalCostUsd = totalCostUsd;
			return result;
		},

		// --- Collapsed call rendering ---
		renderCall(args, theme) {
			const preview = args.task
				? args.task.length > 60
					? `${args.task.slice(0, 60)}…`
					: args.task
				: "…";
			const cwdLabel = args.cwd ? ` in ${path.basename(args.cwd)}` : "";
			const timeoutLabel = args.timeout ? ` (${args.timeout}s)` : "";
			let text =
				theme.fg("toolTitle", theme.bold("rpc_delegate_task ")) +
				theme.fg("dim", preview + cwdLabel + timeoutLabel);
			if (args.agent) text += theme.fg("dim", ` [agent:${args.agent}]`);
			else if (args.model) text += theme.fg("dim", ` [${args.model}]`);
			return new Text(text, 0, 0);
		},

		// --- Result rendering ---
		renderResult(result, { expanded }, theme) {
			const d = result.details as RpcDelegateDetails | undefined;
			if (!d) {
				const t = result.content[0];
				return new Text(t?.type === "text" ? t.text : "(no output)", 0, 0);
			}

			const [iconColor, iconGlyph] = STATUS_ICONS[d.status];
			const icon = theme.fg(iconColor, iconGlyph);

			if (expanded) {
				const container = new Container();
				container.addChild(
					new Text(
						`${icon} ${theme.fg("toolTitle", theme.bold("rpc_delegate_task"))} — ${d.status}`,
						0,
						0,
					),
				);

				if (d.task) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Markdown(d.task, 0, 0, getMarkdownTheme()));
				}
				if (d.agentPrompt) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Agent prompt ───"), 0, 0));
					container.addChild(new Markdown(d.agentPrompt, 0, 0, getMarkdownTheme()));
				}

				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("muted", "─── Summary ───"), 0, 0));
				container.addChild(new Markdown(d.summary, 0, 0, getMarkdownTheme()));

				if (d.assistantTextTail && d.assistantTextTail !== d.summary) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Final assistant text (tail) ───"), 0, 0));
					container.addChild(new Markdown(d.assistantTextTail.slice(0, 2000), 0, 0, getMarkdownTheme()));
				}

				if (d.artifacts.length > 0) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Artifacts ───"), 0, 0));
					for (const art of d.artifacts) {
						if (art.missing) {
							container.addChild(
								new Text(
									theme.fg("warning", `✗ ${art.path} (${art.stale ? "stale" : "missing"})`),
									0,
									0,
								),
							);
						} else if (art.readError) {
							container.addChild(
								new Text(theme.fg("warning", `✗ ${art.path} (read error: ${art.readError})`), 0, 0),
							);
						} else {
							const lines = art.content.split("\n").length;
							container.addChild(
								new Text(
									theme.fg("accent", `✓ ${art.path}`) +
										theme.fg("dim", ` (${lines} lines)`),
									0,
									0,
								),
							);
							container.addChild(new Markdown(art.content, 0, 0, getMarkdownTheme()));
						}
					}
				}

				const bits: string[] = [];
				if (d.agent) bits.push(`agent: ${d.agent}`);
				if (d.promptDisposition) bits.push(`disposition: ${d.promptDisposition}`);
				if (d.stopReason) bits.push(`stopReason: ${d.stopReason}`);
				if (d.stallHit) bits.push("stall-cancelled");
				if (d.deadlineHit) bits.push("hard-cap");
				if (d.childExit !== null) bits.push(`child exit: ${d.childExit}`);
				if (d.childModelId) bits.push(`model: ${d.childModelId}`);
				if (d.provider) bits.push(`provider: ${d.provider}`);
				if (d.failureClass) bits.push(`failure: ${d.failureClass}`);
				if (bits.length > 0) {
					container.addChild(new Spacer(1));
					container.addChild(
						new Text(theme.fg("muted", `─── Run (${bits.join(" · ")}) ───`), 0, 0),
					);
				}
				if (d.toolCalls > 0) {
					container.addChild(
						new Text(
							theme.fg("dim", `${d.toolCalls} tool call(s) · last: ${d.lastToolNames.join(", ")}`),
							0,
							0,
						),
					);
				}

				const u = usageSummary(d);
				if (d.usage || u.costUsd !== null) {
					const cost = u.costUsd !== null ? ` · $${u.costUsd.toFixed(4)}` : "";
					container.addChild(
						new Text(
							theme.fg("dim", `usage: ${u.tokens.toLocaleString()} tokens${cost}`),
							0,
							0,
						),
					);
				}
				const durBits: string[] = [];
				if (u.runMs !== null) durBits.push(`run: ${formatDuration(u.runMs)}`);
				if (u.totalMs !== null) durBits.push(`total: ${formatDuration(u.totalMs)}`);
				if (durBits.length > 0) {
					container.addChild(new Text(theme.fg("dim", `duration: ${durBits.join(" · ")}`), 0, 0));
				}
				if (d.stderr) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Stderr tail ───"), 0, 0));
					container.addChild(new Text(theme.fg("error", d.stderr.slice(0, 500)), 0, 0));
				}
				if (d.status !== "success" && d.logs.length > 0) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Diagnostics ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", d.logs.slice(-10).join("\n").slice(-500)), 0, 0));
				}

				return container;
			}

			// Collapsed
			let text = `${icon} ${theme.fg("toolTitle", theme.bold("rpc_delegate_task"))} — ${d.status}`;
			const collected = d.artifacts.filter(isCollected).length;
			if (collected > 0) text += ` · ${collected} artifact(s)`;
			if (d.runDurationMs !== null) {
				text += theme.fg("dim", ` · ${formatDuration(d.runDurationMs)}`);
			}
			const collapsedUsage = usageSummary(d);
			if (d.status === "success" && collapsedUsage.costUsd !== null) {
				text += theme.fg("dim", ` · $${collapsedUsage.costUsd.toFixed(4)}`);
			}
			const missingCount = d.artifacts.filter((x) => x.missing).length;
			if (missingCount > 0) text += theme.fg("warning", ` · ${missingCount} missing`);
			if (d.failureDetail) text += `\n${theme.fg("dim", d.failureDetail)}`;
			else if (d.assistantTextTail) {
				const tail =
					d.assistantTextTail.length > 120
						? `${d.assistantTextTail.slice(0, 120)}…`
						: d.assistantTextTail;
				text += `\n${theme.fg("dim", tail.replace(/\n/g, " "))}`;
			}
			text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
			return new Text(text, 0, 0);
		},
	});
}
