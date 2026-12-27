/**
 * Wired machine services — real IO around the machine (machine.ts ships typed
 * stubs; test.ts wires controlled stubs).
 */
import * as fs from "node:fs";
import { fromPromise } from "xstate";
import { collectArtifacts } from "./collector.ts";
import {
	isRec,
	rpcMachine,
	type CancelInput,
	type CancelOutput,
	type CollectInput,
	type CollectOutput,
	type HandshakeInput,
	type HandshakeOutput,
	type PromptInput,
	type PromptOutput,
	type SessionStatsData,
	type SpawnInput,
	type SpawnOutput,
	type StopInput,
	type StopOutput,
	type TransportHandle,
} from "./machine.ts";
import { RpcTransport } from "./transport.ts";
import { agentPromptPath, childArgs } from "./spawn.ts";

/** Hard-deadline grace for the external watchdog: run timeout + this. */
const WATCHDOG_GRACE_MS = 120_000;
const SPAWN_TIMEOUT_MS = 15_000; // spawn + reader attach (service-internal)
const HANDSHAKE_TIMEOUT_MS = 30_000; // get_state response
const PROMPT_RESPONSE_TIMEOUT_MS = 60_000; // prompt acceptance response
const CLEAR_QUEUE_TIMEOUT_MS = 10_000;
const ABORT_TIMEOUT_MS = 15_000;
const STATS_TIMEOUT_MS = 5_000;
const STDIN_CLOSE_EXIT_MS = 10_000; // orderly shutdown after stdin close
const TERM_EXIT_MS = 5_000;
const KILL_EXIT_MS = 5_000;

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
			// Explicit path so the watchdog removes the prompt temp file on
			// orphan paths even when stall supervision is disabled.
			promptPath: agentPromptPath(input.sessionId),
		},
		stall:
			input.launch.stallGapMs > 0
				? { gapMs: input.launch.stallGapMs }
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

/** Parse the get_state handshake payload; an empty sessionFile is treated as
 *  absent (pi may report a nominal path for an unwritten session). */
export function parseHandshakeState(data: unknown): HandshakeOutput {
	const rec = isRec(data) ? data : {};
	const model = isRec(rec.model) ? rec.model : null;
	const sessionFile =
		typeof rec.sessionFile === "string" && rec.sessionFile.trim() !== "" ? rec.sessionFile : null;
	return {
		sessionId: typeof rec.sessionId === "string" ? rec.sessionId : null,
		sessionFile,
		modelId: model && typeof model.id === "string" ? model.id : null,
	};
}

async function runHandshakeService(input: HandshakeInput): Promise<HandshakeOutput> {
	const r = await input.transport.sendCommand({ type: "get_state" }, HANDSHAKE_TIMEOUT_MS);
	if (!r.success) throw new Error(`get_state rejected: ${r.error ?? "unknown error"}`);
	return parseHandshakeState(r.data);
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

/** Availability check after shutdown: the path from get_state is only a
 *  locator until pi flushes the transcript. Null when no path was reported. */
export function sessionFileExists(file: string | null): boolean | null {
	return file ? fs.existsSync(file) : null;
}

async function stopChild(t: TransportHandle | null): Promise<{
	exitCode: number | null;
	usage: SessionStatsData | null;
}> {
	if (!t) return { exitCode: null, usage: null };
	if (!t.alive()) return { exitCode: t.exitCode(), usage: null };
	// Best-effort session stats (cost/usage evidence) before shutdown.
	let usage: SessionStatsData | null = null;
	try {
		const r = await t.sendCommand({ type: "get_session_stats" }, STATS_TIMEOUT_MS);
		if (r.success && isRec(r.data)) usage = r.data as SessionStatsData;
	} catch {
		/* best-effort */
	}
	return { exitCode: await shutdownTail(t), usage };
}

export async function runStopService(input: StopInput): Promise<StopOutput> {
	const result = await stopChild(input.transport);
	return { ...result, childSessionFileExists: sessionFileExists(input.sessionFile) };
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

