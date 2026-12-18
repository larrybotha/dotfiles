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
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createActor, waitFor, type Actor } from "xstate";
import {
	formatAgentList,
	loadAgentsFromDir,
	MAX_AGENT_BODY_BYTES,
	type AgentConfig,
} from "./agents.ts";
import {
	depthViolation,
	initialContext,
	type RpcContext,
	type RpcEvent,
	paramsViolation,
	statusOf,
} from "./machine.ts";
import { DEFAULT_TIMEOUT, STALL_GAP_MS, STATUS_UPDATE_MS, TOOL_DESCRIPTION, toolParameters } from "./schema.ts";
import { codemodeWarning, selfLoadWarnings, resolvePiBinary, WATCHDOG } from "./spawn.ts";
import { wiredMachine } from "./services.ts";
import {
	buildResultText,
	RE_DELEGATE_GUIDANCE,
	attemptFailed,
	toDetails,
	type RpcDelegateDetails,
} from "./result.ts";
import { appendTelemetryRow, type ModelSource } from "./telemetry.ts";
import { renderCall as renderCallView, renderResult as renderResultView } from "./render.ts";

export { appendTelemetryRow } from "./telemetry.ts";
export type { ModelSource } from "./telemetry.ts";
export {
	attemptFailed,
	buildResultText,
	RESULT_CAPS,
	resultFacts,
	toDetails,
	RE_DELEGATE_GUIDANCE,
} from "./result.ts";
export type { DetailsOptions, ResultFact, ResultFactGroup, RpcDelegateDetails } from "./result.ts";
export { codemodeWarning } from "./spawn.ts";
export { wiredMachine } from "./services.ts";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const MODEL_ROUTING_SKILL_DIR = fileURLToPath(new URL("./skills/model-routing", import.meta.url));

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

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Tool result builders — machine snapshot + transport evidence only
// ---------------------------------------------------------------------------

function resultFromSnapshot(
	a: Actor<typeof wiredMachine>,
	rejected?: string,
	warnings?: string[],
	agentName: string | null = null,
) {
	const snap = a.getSnapshot();
	const d = toDetails(String(snap.value), snap.context, { agentName, rejected });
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
		description: TOOL_DESCRIPTION,
		parameters: toolParameters(agentParamDescription),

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
			// failed they carry the resolved values.
			const reject = (
				violation: string,
				extra?: {
					agentPrompt?: string | null;
					agentName?: string | null;
					modelSource?: ModelSource | null;
				},
			) => {
				const d = toDetails(
					"error",
					{ ...initialContext(), task, agentPrompt: extra?.agentPrompt ?? null },
					{ agentName: extra?.agentName ?? null, rejected: violation },
				);
				appendTelemetryRow(d, {
					archetype: archetype ?? null,
					artifactPolicy,
					kind: "rejected",
					depth: DEPTH,
					parentSessionId,
					modelSource: extra?.modelSource ?? null,
					agent: extra?.agentName ?? null,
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
			const codemodeWarn = codemodeWarning(extensions ?? null, resolved.tools);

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
				...(codemodeWarn ? [codemodeWarn] : []),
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
							details: toDetails(String(a.getSnapshot().value), a.getSnapshot().context, { agentName: resolved.agentName }),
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
				const snap = a.getSnapshot();
				const d = toDetails(String(snap.value), snap.context, { agentName: resolved.agentName });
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
			appendTelemetryRow(result.details, {
				archetype: archetype ?? null,
				artifactPolicy,
				depth: DEPTH,
				parentSessionId,
				modelSource: attempt.modelSource,
				agent: resolved.agentName,
			});
			return result;
			};

			const result = await runAttempt({
				provider: resolved.provider,
				model: resolved.model,
				modelSource: resolved.modelSource,
			});
			if (attemptFailed(result.details)) {
				const text = result.content[0]?.text ?? "";
				result.content[0].text = `${text}\n\n${RE_DELEGATE_GUIDANCE}`;
			}
			return result;
		},

		// --- Collapsed call rendering ---
		renderCall(args, theme) {
			return renderCallView(args, theme);
		},

		// --- Result rendering ---
		renderResult(result, state, theme) {
			return renderResultView(result, state, theme);
		},
	});
}
