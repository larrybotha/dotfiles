/**
 * Machine tests — run without an LLM, child process, or watchdog:
 *   node test.ts
 *
 * Controllable stubs: services record
 * their inputs (evidence parity), observe their AbortSignal, and decide
 * outcomes. The lifecycle matrix is covered deterministically:
 * spawn/handshake/prompt failures, handled/started/queued dispositions, fast
 * settled race, provider error after accepted prompt, auto-retry then settle,
 * CHILD_DEAD in every state, deadline ladder, KILL in every legal state,
 * stall detection (STALL_DETECTED → ladder → timeout), artifact-policy
 * routing, evidence rings, terminal stability, duration evidence
 * (begin/run-start/run-end/terminal stamps, ordering, pre-run nullity,
 * formatters).
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createActor, type Actor, fromPromise, waitFor } from "xstate";
import {
	formatAgentList,
	loadAgentsFromDir,
	MAX_AGENT_BODY_BYTES,
	type AgentConfig,
} from "./agents.ts";
import { appendTelemetryRow, attemptFailed, buildResultText, codemodeWarning, newSessionId, RE_DELEGATE_GUIDANCE, RESULT_CAPS, resultFacts, resolveDelegation, toDetails } from "./index.ts";
import { collectArtifacts } from "./collector.ts";
import { DEFAULT_PERSIST_SESSION } from "./schema.ts";
import { childArgs, delegateSessionDir, ensureDelegateSessionDir } from "./spawn.ts";
import { parseHandshakeState, runStopService, sessionFileExists } from "./services.ts";
import {
	buildSummary,
	evaluateSuccess,
	formatDuration,
	initialContext,
	paramsViolation,
	rpcMachine,
	runDurationMs,
	depthViolation,
	statusOf,
	totalDurationMs,
	stopReasonFails,
	stoppingRoute,
	summaryForSnapshot,
	type ArtifactEntry,
	type CancelInput,
	type CancelOutput,
	type CollectInput,
	type CollectOutput,
	type HandshakeInput,
	type HandshakeOutput,
	type PromptInput,
	type PromptOutput,
	type RpcContext,
	type RpcEvent,
	type SpawnInput,
	type SpawnOutput,
	type StopInput,
	type StopOutput,
	type TransportEvidence,
	type TransportHandle,
} from "./machine.ts";

const tmpRoots: string[] = [];
function agentTmpDir(): string {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "rpc-agents-test-"));
	tmpRoots.push(d);
	return d;
}

// ---------------------------------------------------------------------------
// Controllable stubs
// ---------------------------------------------------------------------------

class FakeTransport implements TransportHandle {
	commands: { cmd: Record<string, unknown>; timeoutMs: number }[] = [];
	killed = false;
	private dead = false;
	private replies: Record<string, () => Record<string, unknown>>;
	constructor(replies: Record<string, () => Record<string, unknown>> = {}) {
		this.replies = replies;
	}
	async sendCommand(cmd: Record<string, unknown>, timeoutMs: number) {
		this.commands.push({ cmd, timeoutMs });
		const reply = this.replies[typeof cmd.type === "string" ? cmd.type : ""]?.() ?? {
			success: true,
			data: {},
		};
		return { ...reply } as { success: boolean; data?: Record<string, unknown>; error?: string };
	}
	alive() {
		return !this.dead;
	}
	closeStdin() {}
	killTerm() {
		this.killed = true;
	}
	killKill() {
		this.killed = true;
		this.dead = true;
	}
	killHard() {
		this.killed = true;
		this.dead = true;
	}
	childPid() {
		return 4242;
	}
	async waitForExit(ms: number): Promise<boolean> {
		return ms >= 0; // fake: exits immediately
	}
	exitCode() {
		return this.dead ? 137 : 0;
	}
	getEvidence(): TransportEvidence {
		return {
			stderrTail: "",
			assistantTextTail: "",
			logs: [],
			lastRecordAt: null,
			openTools: 0,
		};
	}
}

type StubState = {
	spawnInputs: SpawnInput[];
	handshakeInputs: HandshakeInput[];
	promptInputs: PromptInput[];
	collectInputs: CollectInput[];
	cancelInputs: CancelInput[];
	stopInputs: StopInput[];
	aborted: { spawn: boolean; handshake: boolean; prompt: boolean };
	transport: FakeTransport;
	spawnNext: (input: SpawnInput) => Promise<SpawnOutput>;
	handshakeNext: (input: HandshakeInput) => Promise<HandshakeOutput>;
	promptNext: (input: PromptInput) => Promise<PromptOutput>;
	collectNext: (input: CollectInput) => Promise<CollectOutput>;
	cancelNext: (input: CancelInput) => Promise<CancelOutput>;
	stopNext: (input: StopInput) => Promise<StopOutput>;
};

function makeStubs(
	over: Partial<{
		spawn: StubState["spawnNext"];
		handshake: StubState["handshakeNext"];
		prompt: StubState["promptNext"];
		collect: StubState["collectNext"];
		cancel: StubState["cancelNext"];
		stop: StubState["stopNext"];
		transport: FakeTransport;
	}> = {},
): StubState {
	const transport = over.transport ?? new FakeTransport();
	return {
		spawnInputs: [],
		handshakeInputs: [],
		promptInputs: [],
		collectInputs: [],
		cancelInputs: [],
		stopInputs: [],
		aborted: { spawn: false, handshake: false, prompt: false },
		transport,
		spawnNext:
			over.spawn ??
			(async () => ({ pid: 4242, transport })),
		handshakeNext:
			over.handshake ??
			(async () => ({ sessionId: "child-session-1", sessionFile: null, modelId: "fake/model" })),
		promptNext: over.prompt ?? (async () => ({ disposition: "started" })),
		collectNext:
			over.collect ??
			(async (input) => ({
				artifacts: input.artifactPaths.map((p) => ({
					path: p,
					content: `content of ${p}`,
					missing: false,
				})) as ArtifactEntry[],
			})),
		cancelNext: over.cancel ?? (async () => ({ exitCode: 137 })),
		stopNext: over.stop ?? (async () => ({ exitCode: 0, usage: null, childSessionFileExists: null })),
	};
}

function makeMachine(stub: StubState) {
	return rpcMachine.provide({
		actors: {
			spawnService: fromPromise<SpawnOutput, SpawnInput>(async ({ input, signal }) => {
				stub.spawnInputs.push(input);
				signal.addEventListener("abort", () => {
					stub.aborted.spawn = true;
				});
				return stub.spawnNext(input);
			}),
			handshakeService: fromPromise<HandshakeOutput, HandshakeInput>(async ({ input, signal }) => {
				stub.handshakeInputs.push(input);
				signal.addEventListener("abort", () => {
					stub.aborted.handshake = true;
				});
				return stub.handshakeNext(input);
			}),
			promptService: fromPromise<PromptOutput, PromptInput>(async ({ input, signal }) => {
				stub.promptInputs.push(input);
				signal.addEventListener("abort", () => {
					stub.aborted.prompt = true;
				});
				return stub.promptNext(input);
			}),
			collectService: fromPromise<CollectOutput, CollectInput>(async ({ input }) => {
				stub.collectInputs.push(input);
				return stub.collectNext(input);
			}),
			cancelService: fromPromise<CancelOutput, CancelInput>(async ({ input }) => {
				stub.cancelInputs.push(input);
				return stub.cancelNext(input);
			}),
			stopService: fromPromise<StopOutput, StopInput>(async ({ input }) => {
				stub.stopInputs.push(input);
				return stub.stopNext(input);
			}),
		},
	});
}

type M = ReturnType<typeof makeMachine>;
type A = Actor<M>;

function makeActor(stub: StubState = makeStubs()): A {
	const a = createActor(makeMachine(stub));
	a.start();
	return a;
}

function sinkFor(a: A): (ev: RpcEvent) => void {
	return (ev) => a.send(ev);
}

function begin(a: A, overrides: Record<string, unknown> = {}) {
	a.send({
		type: "BEGIN",
		sessionId: "rpc-delegate-1-abcd",
		persistSession: false,
		task: "Write results to out.txt",
		agentPrompt: null,
		provider: null,
		model: null,
		tools: null,
		extensions: null,
		depth: 0,
		maxDepth: 1,
		artifactPolicy: "stopReason",
		timeoutSecs: 300,
		workingDir: "/tmp/work",
		artifactPaths: ["out.txt"],
		launch: {
			pi: { command: "pi", args: [] },
			parentPid: 42,
			sink: sinkFor(a),
			watchdogPath: "/tmp/watchdog.mjs",
			stallGapMs: 180_000,
		},
		...overrides,
	} as never);
}

/** Settled: any final state (every path — spawn-fail included — ends in one).
 *  Drives the full happy-path event sequence so the run-deadline timer is
 *  cleared on state exit (lingering 300s timers would hang the process). */
async function drive(stub: StubState = makeStubs()): Promise<A> {
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "AGENT_START" });
	a.send({ type: "MESSAGE_END", stopReason: "stop", errorMessage: null });
	a.send({ type: "AGENT_SETTLED" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	return a;
}

function isFinal(s: ReturnType<A["getSnapshot"]>): boolean {
	return s.matches("success") || s.matches("error") || s.matches("timeout") || s.matches("aborted");
}

let passed = 0;
let failed = 0;
async function ok(name: string, fn: () => Promise<void> | void) {
	try {
		await fn();
		passed++;
		console.log(`✓ ${name}`);
	} catch (e) {
		failed++;
		console.error(`✗ ${name}\n${e instanceof Error ? e.stack : String(e)}`);
	}
}

// --- idle / begin -----------------------------------------------------------

await ok("idle: BEGIN legal; KILL illegal (nothing to abort)", () => {
	const a = makeActor();
	assert.equal(a.getSnapshot().can({ type: "KILL" }), false);
	begin(a);
	assert.equal(a.getSnapshot().value, "spawning");
	a.stop(); // abandoned actors would hold the loop with their deadline timers
});

await ok("idle: illegal BEGIN fails loudly into error (validator shared with the tool precheck)", async () => {
	const a = makeActor();
	a.send({
		type: "BEGIN",
		sessionId: "s",
		persistSession: false,
		task: "   ",
		agentPrompt: null,
		provider: null,
		model: null,
		tools: null,
		extensions: null,
		depth: 0,
		maxDepth: 1,
		artifactPolicy: "stopReason",
		timeoutSecs: 300,
		workingDir: "w",
		artifactPaths: [],
		launch: { pi: { command: "pi", args: [] }, parentPid: 1, sink: sinkFor(a), watchdogPath: "/w", stallGapMs: 180_000 },
	} as never);
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "error");
	assert.equal(a.getSnapshot().context.outcome, "error");
	assert.equal(a.getSnapshot().context.sessionId, "");
	assert.match(a.getSnapshot().context.failureDetail!, /Illegal BEGIN: .*task is empty/);
});

await ok("machine bug: stoppingRoute separates outcome === null from generic error", () => {
	assert.equal(stoppingRoute({ outcome: null, successVerdict: null }), "machine-bug");
	assert.equal(stoppingRoute({ outcome: "error", successVerdict: null }), "error");
	assert.equal(stoppingRoute({ outcome: "settled", successVerdict: false }), "error");
	assert.equal(stoppingRoute({ outcome: "settled", successVerdict: true }), "success");
	assert.equal(stoppingRoute({ outcome: "settled", successVerdict: null }), "error");
	assert.equal(stoppingRoute({ outcome: "timeout", successVerdict: null }), "timeout");
	assert.equal(stoppingRoute({ outcome: "aborted", successVerdict: null }), "aborted");
});

await ok("BEGIN stores params in context (launch stays out of the snapshot)", () => {
	const a = makeActor();
	begin(a);
	const c = a.getSnapshot().context;
	assert.equal(c.sessionId, "rpc-delegate-1-abcd");
	assert.equal(c.persistSession, false);
	assert.equal(c.task, "Write results to out.txt");
	assert.equal(c.timeoutSecs, 300);
	assert.deepEqual(c.artifactPaths, ["out.txt"]);
	assert.equal(c.workingDir, "/tmp/work");
	assert.equal(c.artifactPolicy, "stopReason");
	assert.equal(c.depth, 0);
	assert.equal(c.maxDepth, 1);
	assert.deepEqual(Object.keys(initialContext()).includes("launch"), false);
	a.stop(); // abandoned actors would hold the loop with their deadline timers
});

await ok("default persistSession is on; false opts into ephemeral", () => {
	assert.equal(DEFAULT_PERSIST_SESSION, true);
});

await ok("childArgs: persistSession false -> --no-session; true uses per-project --session-dir", () => {
	const base = {
		sessionId: "s",
		workingDir: "/tmp/work/project-a",
		provider: null,
		model: null,
		tools: null,
		extensions: null,
		agentPrompt: null,
	};
	const prev = process.env.RPC_DELEGATE_SESSION_DIR;
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const root = agentTmpDir();
	const expected = path.join(root, "--tmp-work-project-a--");
	try {
		process.env.RPC_DELEGATE_SESSION_DIR = root;
		assert.equal(delegateSessionDir("/tmp/work/project-a"), expected);
		assert.equal(delegateSessionDir("/Users/foo/bar:baz"), path.join(root, "--Users-foo-bar-baz--"));
		const ephemeral = childArgs({ ...base, persistSession: false });
		assert.ok(ephemeral.includes("--no-session"));
		assert.equal(ephemeral.includes("--session-dir"), false);
		const persisted = childArgs({ ...base, persistSession: true });
		assert.equal(persisted.includes("--no-session"), false);
		const i = persisted.indexOf("--session-dir");
		assert.notEqual(i, -1);
		assert.equal(persisted[i + 1], expected);
		assert.equal(fs.statSync(expected).isDirectory(), true);
		assert.equal(fs.statSync(expected).mode & 0o777, 0o700);
		fs.chmodSync(expected, 0o755);
		assert.equal(ensureDelegateSessionDir(base.workingDir), expected);
		assert.equal(fs.statSync(expected).mode & 0o777, 0o700);
		// relative override resolves to an absolute root independent of child cwd
		process.env.RPC_DELEGATE_SESSION_DIR = "rel-sessions";
		const cwd = process.cwd();
		const relRoot = agentTmpDir();
		try {
			process.chdir(relRoot);
			assert.equal(
				delegateSessionDir("/tmp/other-project"),
				path.join(process.cwd(), "rel-sessions", "--tmp-other-project--"),
			);
		} finally {
			process.chdir(cwd);
		}
		// tilde override expands
		process.env.RPC_DELEGATE_SESSION_DIR = "~/rpc-delegate-tilde-test";
		assert.equal(
			delegateSessionDir("/tmp/other-project"),
			path.join(os.homedir(), "rpc-delegate-tilde-test", "--tmp-other-project--"),
		);
		// PI_CODING_AGENT_DIR supplies default root when override absent
		delete process.env.RPC_DELEGATE_SESSION_DIR;
		process.env.PI_CODING_AGENT_DIR = root;
		assert.equal(
			delegateSessionDir("/tmp/other-project"),
			path.join(root, "rpc-delegate-sessions", "--tmp-other-project--"),
		);
	} finally {
		if (prev === undefined) delete process.env.RPC_DELEGATE_SESSION_DIR;
		else process.env.RPC_DELEGATE_SESSION_DIR = prev;
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	}
});

await ok("parseHandshakeState: sessionFile string accepted; empty/non-string/absent -> null", () => {
	assert.equal(parseHandshakeState({ sessionFile: "/tmp/x.jsonl" }).sessionFile, "/tmp/x.jsonl");
	assert.equal(parseHandshakeState({ sessionFile: "" }).sessionFile, null);
	assert.equal(parseHandshakeState({ sessionFile: "   " }).sessionFile, null);
	assert.equal(parseHandshakeState({ sessionFile: 42 }).sessionFile, null);
	assert.equal(parseHandshakeState({}).sessionFile, null);
	assert.equal(parseHandshakeState(null).sessionFile, null);
});

await ok("sessionFileExists + runStopService: null path -> null; existing/missing -> bool", async () => {
	const dir = agentTmpDir();
	const file = path.join(dir, "child.jsonl");
	assert.equal(sessionFileExists(null), null);
	assert.equal(sessionFileExists(file), false);
	fs.writeFileSync(file, "{}");
	assert.equal(sessionFileExists(file), true);
	const t = new FakeTransport();
	assert.equal((await runStopService({ transport: t, sessionId: "s", sessionFile: file })).childSessionFileExists, true);
	assert.equal((await runStopService({ transport: t, sessionId: "s", sessionFile: null })).childSessionFileExists, null);
	assert.equal(
		(await runStopService({ transport: t, sessionId: "s", sessionFile: path.join(dir, "missing.jsonl") }))
			.childSessionFileExists,
		false,
	);
});

await ok("persistSession + child sessionFile flow through spawn/context/details", async () => {
	const stub = makeStubs({
		handshake: async () => ({
			sessionId: "child-session-1",
			sessionFile: "/tmp/child-session.jsonl",
			modelId: "fake/model",
		}),
		stop: async () => ({ exitCode: 0, usage: null, childSessionFileExists: true }),
	});
	const a = makeActor(stub);
	begin(a, { persistSession: true });
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	assert.equal(stub.spawnInputs[0]!.persistSession, true);
	assert.equal(a.getSnapshot().context.childSessionFile, "/tmp/child-session.jsonl");
	assert.equal(a.getSnapshot().context.childSessionFileExists, null);
	a.send({ type: "AGENT_START" });
	a.send({ type: "AGENT_SETTLED" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	const c = a.getSnapshot().context;
	assert.equal(stub.stopInputs[0]!.sessionFile, "/tmp/child-session.jsonl");
	const d = toDetails("success", c);
	assert.equal(d.persistSession, true);
	assert.equal(d.childSessionFile, "/tmp/child-session.jsonl");
	assert.equal(d.childSessionFileExists, true);
	assert.ok(
		resultFacts(d).some(
			(f) => f.group === "run" && f.key === "sessionFile" && f.value === "/tmp/child-session.jsonl",
		),
	);
});

await ok("session persistence facts: not-written label + unavailable warning", () => {
	const missing = toDetails("success", {
		...initialContext(),
		persistSession: true,
		childSessionFile: "/tmp/none.jsonl",
		childSessionFileExists: false,
	});
	assert.ok(
		resultFacts(missing).some(
			(f) => f.key === "sessionFile" && f.value === "/tmp/none.jsonl (not written)",
		),
	);
	const absent = toDetails("error", {
		...initialContext(),
		persistSession: true,
		childSessionFile: null,
		childSessionFileExists: null,
	});
	assert.ok(
		resultFacts(absent).some(
			(f) => f.key === "sessionFile" && f.value === "unavailable (requested)",
		),
	);
	// ephemeral: no sessionFile fact
	const ephemeral = toDetails("success", initialContext());
	assert.equal(resultFacts(ephemeral).some((f) => f.key === "sessionFile"), false);
});

await ok("duration evidence: happy path stamps begin/run-start/run-end/ended in order (run ≤ total)", async () => {
	const a = await drive();
	const c = a.getSnapshot().context;
	assert.notEqual(c.beginAt, null);
	assert.notEqual(c.runStartedAt, null);
	assert.notEqual(c.runEndedAt, null);
	assert.notEqual(c.endedAt, null);
	assert.ok(c.beginAt! <= c.runStartedAt!, "begin ≤ run start");
	assert.ok(c.runStartedAt! <= c.runEndedAt!, "run start ≤ run end");
	assert.ok(c.runEndedAt! <= c.endedAt!, "run end ≤ terminal");
	assert.ok(runDurationMs(c)! <= totalDurationMs(c)!, "run ≤ total");
});

await ok("duration evidence: pre-run abort leaves runDuration null, total stamped", async () => {
	const a = makeActor();
	begin(a);
	a.send({ type: "KILL" }); // spawning → cancelling (aborted before any run)
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	const c = a.getSnapshot().context;
	assert.equal(c.outcome, "aborted");
	assert.equal(c.runStartedAt, null);
	assert.equal(runDurationMs(c), null);
	assert.notEqual(totalDurationMs(c), null);
});

await ok("duration helpers: formatDuration boundaries", () => {
	assert.equal(formatDuration(0), "1s");
	assert.equal(formatDuration(42_400), "42s");
	assert.equal(formatDuration(59_999), "59s");
	assert.equal(formatDuration(61_000), "1m 01s");
	assert.equal(formatDuration(3_725_000), "1h 02m 05s");
});

await ok("second BEGIN rejected — one delegation per actor", () => {
	const a = makeActor();
	begin(a);
	begin(a, { sessionId: "rpc-delegate-2-efgh" });
	assert.equal(a.getSnapshot().context.sessionId, "rpc-delegate-1-abcd");
	a.stop(); // abandoned actors would hold the loop with their deadline timers
});

await ok("agentPrompt travels at the event top level — context evidence + spawn input parity", async () => {
	const stub = makeStubs();
	const a = makeActor(stub);
	begin(a, { agentPrompt: "Prefer terse output" });
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "AGENT_START" });
	a.send({ type: "AGENT_SETTLED" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "success");
	assert.equal(a.getSnapshot().context.agentPrompt, "Prefer terse output");
	assert.equal(stub.spawnInputs[0]!.agentPrompt, "Prefer terse output");
	assert.equal("agentPrompt" in stub.spawnInputs[0]!.launch, false);
});

// --- pure helpers -------------------------------------------------------------

await ok("paramsViolation: task/timeout/artifacts/provider-model/tools/extensions/maxDepth/policy", () => {
	assert.match(paramsViolation("", 300, [], null, null, null, "stopReason")!, /task is empty/);
	assert.equal(paramsViolation("do work", 300, [], null, null, null, "stopReason"), null);
	assert.match(paramsViolation("t", 0, [], null, null, null, "stopReason")!, /positive number of seconds/);
	assert.match(paramsViolation("t", 10, ["", "a"], null, null, null, "stopReason")!, /non-empty strings/);
	assert.match(
		paramsViolation("t", 10, new Array(65).fill("f").map((_, i) => `f${i}`), null, null, null, "stopReason")!,
		/too many artifact paths/,
	);
	assert.match(paramsViolation("t", 10, ["a", "a"], null, null, null, "stopReason")!, /duplicate/);
	assert.match(paramsViolation("t", 10, [], "anthropic", null, null, "stopReason")!, /provider requires model/);
	assert.match(paramsViolation("t", 10, [], null, null, ["", "x"], "stopReason")!, /non-empty strings/);
	assert.match(paramsViolation("t", 10, [], null, null, new Array(33).fill("t"), "stopReason")!, /too many tools/);
	assert.match(paramsViolation("t", 10, [], null, null, null, "bogus")!, /artifactPolicy/);
	assert.match(paramsViolation("t", 10, [], null, null, null, "stopReason", [])!, /non-empty list of paths/);
	assert.match(paramsViolation("t", 10, [], null, null, null, "stopReason", [""])!, /non-empty strings/);
	assert.match(
		paramsViolation("t", 10, [], null, null, null, "stopReason", new Array(9).fill("/e.ts"))!,
		/too many extension/,
	);
	assert.match(paramsViolation("t", 10, [], null, null, null, "stopReason", ["/a.ts", "/a.ts"])!, /duplicate extension/);
	assert.match(paramsViolation("t", 10, [], null, null, null, "stopReason", null, 5)!, /maxDepth must be an integer in \[1, 4\]/);
	assert.match(paramsViolation("t", 10, [], null, null, null, "stopReason", null, 0)!, /maxDepth must be an integer in \[1, 4\]/);
	assert.equal(paramsViolation("t", 10, ["a"], "anthropic", "claude-x", ["read", "bash"], "artifacts", ["/e.ts"], 2), null);
	assert.equal(paramsViolation("t", 10, ["a"], "anthropic", "claude-x", ["read", "bash"], "artifacts"), null);
});

await ok("depthViolation: budget semantics (allowed iff depth < maxDepth — lineage-based, monotone)", () => {
	assert.equal(depthViolation(0, 1), null);
	assert.equal(depthViolation(1, 2), null);
	assert.equal(depthViolation(2, 3), null);
	assert.match(depthViolation(1, 1)!, /delegation depth exhausted/);
	assert.match(depthViolation(2, 2)!, /delegation depth exhausted/);
	assert.match(depthViolation(1, 1)!, /cannot be raised/);
	assert.match(depthViolation(-1, 1)!, /depth must be a non-negative integer/);
	assert.match(depthViolation(1.5, 2)!, /depth must be a non-negative integer/);
	assert.match(depthViolation(1, 0)!, /maxDepth must be an integer/);
	assert.match(depthViolation(1, 1.5)!, /maxDepth must be an integer/);
});

await ok("depth gate: BEGIN at depth >= maxDepth fails loudly (a delegated child with a spent budget cannot delegate)", () => {
	const a = makeActor();
	begin(a, { depth: 1, maxDepth: 1 });
	assert.equal(a.getSnapshot().value, "error");
	assert.equal(a.getSnapshot().context.sessionId, "");
	assert.match(a.getSnapshot().context.failureDetail!, /Illegal BEGIN: .*delegation depth exhausted/);
	a.stop();
});

await ok("depth gate: BEGIN at depth < maxDepth proceeds (granted budget spends one level)", () => {
	const a = makeActor();
	begin(a, { depth: 1, maxDepth: 2 });
	assert.equal(a.getSnapshot().value, "spawning");
	assert.equal(a.getSnapshot().context.depth, 1);
	assert.equal(a.getSnapshot().context.maxDepth, 2);
	a.stop();
});

const A_OK: ArtifactEntry = { path: "out.txt", content: "x", missing: false };

await ok("evaluateSuccess + stopReasonFails: settled semantics (not settled ≠ success)", () => {
	const base = initialContext();
	// happy
	assert.equal(
		evaluateSuccess({
			...base,
			promptDisposition: "started",
			runStartedSeen: true,
			agentSettledSeen: true,
			lastAssistantStopReason: "stop",
		}).ok,
		true,
	);
	// no run started
	assert.match(
		evaluateSuccess({ ...base, promptDisposition: "started", agentSettledSeen: true }).reason!,
		/no agent run started/,
	);
	// not settled
	assert.match(
		evaluateSuccess({ ...base, promptDisposition: "started", runStartedSeen: true }).reason!,
		/never settled/,
	);
	// provider error after accepted prompt → error, not success
	const errored = {
		...base,
		promptDisposition: "started",
		runStartedSeen: true,
		agentSettledSeen: true,
		lastAssistantStopReason: "error",
		lastAssistantError: "529 overloaded",
	};
	assert.equal(evaluateSuccess(errored).ok, false);
	assert.match(evaluateSuccess(errored).reason!, /529 overloaded/);
	// artifact policy trumps the bad stopReason only when artifacts collected
	assert.equal(evaluateSuccess({ ...errored, artifactPolicy: "artifacts", artifacts: [A_OK] }).ok, true);
	assert.equal(evaluateSuccess({ ...errored, artifacts: [A_OK] }).ok, false); // default stopReason wins
	// handled → never success
	assert.match(evaluateSuccess({ ...base, promptDisposition: "handled" }).reason!, /input handler/);
	// "length"/"deferred" are surfaced notes, not failures (error/abort only)
	assert.equal(stopReasonFails("length"), false);
	assert.equal(stopReasonFails("error"), true);
	assert.equal(stopReasonFails("aborted"), true);
	assert.equal(stopReasonFails("pending"), true);
});


await ok("statusOf: terminal names pass through; the rest collapse to running", () => {
	assert.equal(statusOf("success"), "success");
	assert.equal(statusOf("error"), "error");
	assert.equal(statusOf("timeout"), "timeout");
	assert.equal(statusOf("aborted"), "aborted");
	for (const s of ["idle", "spawning", "handshaking", "prompting", "running", "collecting", "cancelling", "stopping"]) {
		assert.equal(statusOf(s), "running");
	}
});

await ok("summaryForSnapshot: non-final states get a progress line, never a premature 'run failed'", () => {
	const c = { ...initialContext(), promptDisposition: "started", runStartedSeen: true };
	for (const state of ["handshaking", "prompting", "running", "cancelling", "collecting", "stopping"]) {
		const summary = summaryForSnapshot(state, c, "");
		assert.match(summary, new RegExp(`^in progress \\(${state}\\)`), `state ${state}: ${summary}`);
		assert.doesNotMatch(summary, /run failed/);
	}
});

await ok("summaryForSnapshot: terminal states — failureDetail, collect summary, tail, reason", () => {
	// failureDetail wins on every terminal
	assert.equal(summaryForSnapshot("timeout", { ...initialContext(), failureDetail: "boom" }, "x"), "boom");
	// collect summary (abort/deadline still collect — buildSummary text)
	assert.equal(
		summaryForSnapshot("aborted", { ...initialContext(), summary: "Collected 1/1 artifacts." }, ""),
		"Collected 1/1 artifacts.",
	);
	// settled success → assistant tail, else "run completed"
	const settledOk = {
		...initialContext(),
		promptDisposition: "started",
		runStartedSeen: true,
		agentSettledSeen: true,
		lastAssistantStopReason: "stop",
	};
	assert.equal(summaryForSnapshot("success", settledOk, "PONG."), "PONG.");
	assert.equal(summaryForSnapshot("success", settledOk, ""), "run completed");
	// settled-but-failed semantics → run failed: reason
	assert.match(
		summaryForSnapshot("error", { ...settledOk, lastAssistantStopReason: "error" }, ""),
		/run failed: final assistant stopReason 'error'/,
	);
});

// --- happy path ---------------------------------------------------------------

await ok("settled run → success; evidence parity across all service inputs", async () => {
	const stub = makeStubs();
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("prompting"), { timeout: 2000 });
	a.send({ type: "AGENT_START" });
	a.send({ type: "MESSAGE_END", stopReason: "stop", errorMessage: null });
	a.send({ type: "AGENT_SETTLED" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "success");
	const c = a.getSnapshot().context;
	assert.equal(c.childSessionId, "child-session-1");
	assert.equal(c.childSessionFile, null);
	assert.equal(c.childSessionFileExists, null);
	assert.equal(c.childModelId, "fake/model");
	assert.equal(c.promptDisposition, "started");
	assert.equal(c.lastAssistantStopReason, "stop");
	assert.equal(c.artifacts.length, 1);
	assert.equal(c.summary, "Collected 1/1 artifacts.");
	assert.equal(c.failureDetail, null);
	// parity: launch flows through the event into spawn input only
	assert.equal(stub.spawnInputs.length, 1);
	assert.equal(stub.spawnInputs[0]!.launch.parentPid, 42);
	assert.equal(stub.spawnInputs[0]!.launch.pi.command, "pi");
	// handshake input: the transport handle from spawn output via context
	assert.equal(stub.handshakeInputs.length, 1);
	assert.equal(stub.handshakeInputs[0]!.transport, stub.transport);
	// prompt input: task from context
	assert.equal(stub.promptInputs.length, 1);
	assert.equal(stub.promptInputs[0]!.task, "Write results to out.txt");
	// collect input: artifact paths + working dir + run-start timestamp
	assert.equal(stub.collectInputs.length, 1);
	assert.deepEqual(stub.collectInputs[0]!.artifactPaths, ["out.txt"]);
	assert.equal(stub.collectInputs[0]!.workingDir, "/tmp/work");
	assert.equal(stub.collectInputs[0]!.startedAt, c.beginAt);
	assert.notEqual(stub.collectInputs[0]!.startedAt, null);
	// stop input: usage best-effort (no session export — extension only collects stats)
	assert.equal(stub.stopInputs.length, 1);
	assert.equal(c.usage, null);
});

await ok("queued disposition → run path (logged suspicious, still runs)", async () => {
	const stub = makeStubs({ prompt: async () => ({ disposition: "queued" }) });
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "AGENT_START" });
	a.send({ type: "AGENT_SETTLED" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "success");
	assert.equal(a.getSnapshot().context.promptDisposition, "queued");
});

await ok("auto-retry then settle → success; willRetry counted", async () => {
	const stub = makeStubs();
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "AGENT_START" });
	a.send({ type: "AGENT_END", willRetry: true });
	a.send({ type: "AGENT_START" });
	a.send({ type: "AGENT_END", willRetry: false });
	a.send({ type: "MESSAGE_END", stopReason: "stop", errorMessage: null });
	a.send({ type: "AGENT_SETTLED" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "success");
	assert.equal(a.getSnapshot().context.agentEndWillRetry, 1);
});

await ok("tool + UI evidence rings: counts and last-N tool names", async () => {
	const stub = makeStubs();
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	for (let i = 0; i < 12; i++) {
		a.send({ type: "TOOL_START", toolName: `tool-${i}` });
		a.send({ type: "TOOL_END", toolName: `tool-${i}`, isError: false });
	}
	a.send({ type: "EXT_UI_REQUEST", method: "confirm", title: "Proceed?" });
	a.send({ type: "AGENT_SETTLED" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	const c = a.getSnapshot().context;
	assert.equal(c.toolCalls, 12);
	assert.equal(c.uiRequests, 1);
	assert.deepEqual(c.lastToolNames, ["tool-4", "tool-5", "tool-6", "tool-7", "tool-8", "tool-9", "tool-10", "tool-11"]);
});

// --- fast completion race -------------------------------------------------------

await ok("agent_settled arrives during prompting → running's always routes to collecting", async () => {
	const gate = { resolve: (_: PromptOutput) => {} };
	const stub = makeStubs({
		prompt: () =>
			new Promise<PromptOutput>((res) => {
				gate.resolve = res;
			}),
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("prompting"), { timeout: 2000 });
	// settled BEFORE the prompt response resolves — buffered evidence path
	a.send({ type: "AGENT_START" });
	a.send({ type: "MESSAGE_END", stopReason: "stop", errorMessage: null });
	a.send({ type: "AGENT_SETTLED" });
	gate.resolve({ disposition: "started" });
	// running is transient here (always fires in the same macrostep — snapshot
	// skips it): straight to final, no deadline burn
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "success");
	assert.equal(a.getSnapshot().context.agentSettledSeen, true);
});

// --- provider error after accepted prompt -----------------------------------------

await ok("LLM error + settled → error, not false success (stopReason decides)", async () => {
	const stub = makeStubs();
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "AGENT_START" });
	a.send({ type: "MESSAGE_END", stopReason: "error", errorMessage: "529 overloaded, gave up" });
	a.send({ type: "AGENT_SETTLED" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "error");
	const c = a.getSnapshot().context;
	assert.equal(c.lastAssistantStopReason, "error");
	assert.equal(c.lastAssistantError, "529 overloaded, gave up");
});

await ok("artifactPolicy=artifacts + collected artifacts forgive the bad stopReason", async () => {
	const stub = makeStubs();
	const a = makeActor(stub);
	begin(a, { artifactPolicy: "artifacts" });
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "AGENT_START" });
	a.send({ type: "MESSAGE_END", stopReason: "error", errorMessage: "boom" });
	a.send({ type: "AGENT_SETTLED" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "success");
	assert.equal(a.getSnapshot().context.artifactPolicy, "artifacts");
});

// --- handled / prompt failures -----------------------------------------------------

await ok("disposition handled → collecting immediately (error, no-run); no settle wait", async () => {
	const stub = makeStubs({
		prompt: async () => ({ disposition: "handled" }),
		collect: async (input) => ({
			artifacts: input.artifactPaths.map((p) => ({ path: p, content: "", missing: true })) as ArtifactEntry[],
		}),
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "error");
	const c = a.getSnapshot().context;
	assert.equal(c.promptDisposition, "handled");
	assert.match(c.failureDetail!, /input handler/);
	assert.equal(c.collected, true); // collect ran (missing artifacts)
	assert.match(c.summary, /Collected 0\/1 artifacts\. Missing: out\.txt\./);
});

await ok("prompt rejected → cancelling ladder → collect → error", async () => {
	const stub = makeStubs({
		prompt: async () => {
			throw new Error("no model available");
		},
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "error");
	assert.match(a.getSnapshot().context.failureDetail!, /Prompt rejected or timed out: no model available/);
	assert.equal(stub.cancelInputs.length, 1); // the ladder ran
	assert.equal(stub.collectInputs.length, 1); // policy: cancel path collects
});

await ok("failed attempt settles once — no automatic re-run (single spawn)", async () => {
	const stub = makeStubs({
		prompt: async () => {
			throw new Error("Model access is disabled for this account");
		},
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => isFinal(s), { timeout: 3000 });
	assert.equal(a.getSnapshot().value, "error");
	assert.equal(stub.spawnInputs.length, 1);
	assert.equal(stub.promptInputs.length, 1);
	assert.equal(stub.cancelInputs.length, 1);
	assert.equal(stub.stopInputs.length, 1);
	assert.match(a.getSnapshot().context.failureDetail!, /Prompt rejected or timed out: Model access is disabled/);
});

await ok("handshake fail → cancelling → collect → error (readable failureDetail)", async () => {
	const stub = makeStubs({
		handshake: async () => {
			throw new Error("get_state timed out");
		},
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("cancelling"), { timeout: 2000 });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "error");
	assert.match(a.getSnapshot().context.failureDetail!, /Handshake failed/);
});

await ok("spawn fail → error directly; NO collect, NO stop (nothing ran, self-cleaned)", async () => {
	const stub = makeStubs({
		spawn: async () => {
			throw new Error("ENOENT: pi binary missing");
		},
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "error");
	const c = a.getSnapshot().context;
	assert.match(c.failureDetail!, /Failed to spawn RPC child: ENOENT/);
	assert.equal(c.transport, null);
	assert.equal(c.collected, false);
	assert.equal(stub.collectInputs.length, 0);
	assert.equal(stub.stopInputs.length, 0);
});

// --- CHILD_DEAD in every non-final state ----------------------------------------

await ok("CHILD_DEAD during spawning → error directly (no collect)", async () => {
	const gate = { resolve: (_: SpawnOutput) => {} };
	const stub = makeStubs({
		spawn: () =>
			new Promise<SpawnOutput>((res) => {
				gate.resolve = res;
			}),
	});
	const a = makeActor(stub);
	begin(a);
	a.send({ type: "CHILD_DEAD", code: 3, signal: null });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "error");
	assert.match(a.getSnapshot().context.failureDetail!, /child process died/);
	assert.equal(a.getSnapshot().context.collected, false);
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(stub.aborted.spawn, true); // exiting spawning aborted the service
	gate.resolve({ pid: 99, transport: stub.transport }); // late spawn result dropped
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(a.getSnapshot().value, "error");
	assert.equal(a.getSnapshot().context.transport, null);
});

await ok("CHILD_DEAD during handshaking → collecting (error); collect runs", async () => {
	const gate = { resolve: (_: HandshakeOutput) => {} };
	const stub = makeStubs({
		handshake: () =>
			new Promise<HandshakeOutput>((res) => {
				gate.resolve = res;
			}),
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("handshaking"), { timeout: 2000 });
	a.send({ type: "CHILD_DEAD", code: 1, signal: "SIGKILL" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "error");
	const c = a.getSnapshot().context;
	assert.match(c.failureDetail!, /child process died/);
	assert.equal(c.childExitSignal, "SIGKILL");
	assert.equal(c.collected, true);
	gate.resolve({ sessionId: null, sessionFile: null, modelId: null }); // dropped
});

await ok("CHILD_DEAD during prompting → collecting (error)", async () => {
	const gate = { resolve: (_: PromptOutput) => {} };
	const stub = makeStubs({
		prompt: () =>
			new Promise<PromptOutput>((res) => {
				gate.resolve = res;
			}),
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("prompting"), { timeout: 2000 });
	a.send({ type: "CHILD_DEAD", code: 2, signal: null });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "error");
	assert.match(a.getSnapshot().context.failureDetail!, /child process died/);
});

await ok("CHILD_DEAD during running → collecting (error)", async () => {
	const stub = makeStubs();
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "CHILD_DEAD", code: 9, signal: null });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "error");
	assert.match(a.getSnapshot().context.failureDetail!, /child process died/);
	assert.equal(a.getSnapshot().context.collected, true);
});

await ok("CHILD_DEAD during collecting → collect finishes, exit recorded, routes by outcome", async () => {
	const gate = { resolve: (_: CollectOutput) => {} };
	const stub = makeStubs({
		collect: () =>
			new Promise<CollectOutput>((res) => {
				gate.resolve = res;
			}),
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "AGENT_SETTLED" }); // outcome settled on the way into collecting
	await waitFor(a, (s) => s.matches("collecting"), { timeout: 2000 });
	a.send({ type: "CHILD_DEAD", code: 0, signal: null }); // ignored for outcome
	gate.resolve({ artifacts: [A_OK] });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "success"); // settled outcome kept
	assert.equal(a.getSnapshot().context.childExit, 0);
});

await ok("CHILD_DEAD during stopping → exit recorded; stopService output routes the final", async () => {
	const gate = { resolve: (_: StopOutput) => {} };
	const stub = makeStubs({
		stop: () =>
			new Promise<StopOutput>((res) => {
				gate.resolve = res;
			}),
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "AGENT_SETTLED" });
	await waitFor(a, (s) => s.matches("stopping"), { timeout: 2000 });
	// exit usually beats stopService's bounded wait: evidence recorded, no
	// routing — stopService's onDone carries usage + session-file check
	a.send({ type: "CHILD_DEAD", code: 0, signal: null });
	assert.equal(a.getSnapshot().value, "stopping");
	assert.equal(a.getSnapshot().context.childExit, 0);
	gate.resolve({
		exitCode: 0,
		usage: { tokens: { totalTokens: 7 }, cost: 0.001 },
		childSessionFileExists: null,
	});
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "success");
	assert.equal(a.getSnapshot().context.usage?.tokens?.totalTokens, 7);
});

// --- deadline ------------------------------------------------------------------

await ok("deadline → cancelling (ladder) → timeout; deadlineHit + failureDetail", async () => {
	const stub = makeStubs();
	const a = makeActor(stub);
	begin(a, { timeoutSecs: 0.05 });
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	await waitFor(a, (s) => s.matches("cancelling"), { timeout: 2000 });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "timeout");
	const c = a.getSnapshot().context;
	assert.equal(c.deadlineHit, true);
	assert.match(c.failureDetail!, /run hard cap exceeded/);
	assert.equal(stub.cancelInputs.length, 1); // ladder ran before collect
	assert.equal(stub.collectInputs.length, 1); // deadline collects (explicit policy)
});

// --- stall detection (transport liveness timer; machine receives STALL_DETECTED) ---

await ok("stall during running → cancelling (ladder) → timeout; stallHit + readable failureDetail", async () => {
	const stub = makeStubs();
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "STALL_DETECTED", stallMs: 180_000 });
	await waitFor(a, (s) => s.matches("cancelling"), { timeout: 2000 });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "timeout");
	const c = a.getSnapshot().context;
	assert.equal(c.stallHit, true);
	assert.equal(c.deadlineHit, false); // stall, not the hard cap
	assert.match(c.failureDetail!, /stalled/);
	assert.match(c.failureDetail!, /no child tool running/);
	assert.equal(stub.cancelInputs.length, 1); // ladder ran before collect
	assert.equal(stub.collectInputs.length, 1); // stall outcome collects (explicit policy)
});

await ok("STALL_DETECTED during prompting → ignored (command timeouts own pre-run silence)", async () => {
	const gate = { resolve: (_: PromptOutput) => {} };
	const stub = makeStubs({
		prompt: () =>
			new Promise<PromptOutput>((res) => {
				gate.resolve = res;
			}),
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("prompting"), { timeout: 2000 });
	a.send({ type: "STALL_DETECTED", stallMs: 180_000 });
	assert.equal(a.getSnapshot().value, "prompting"); // dropped, no cancellation
	gate.resolve({ disposition: "started" });
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "AGENT_SETTLED" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "success");
	assert.equal(a.getSnapshot().context.stallHit, false);
});

await ok("late STALL_DETECTED after terminal is dropped", async () => {
	const a = await drive();
	a.send({ type: "STALL_DETECTED", stallMs: 180_000 });
	assert.equal(a.getSnapshot().value, "success");
	assert.equal(a.getSnapshot().context.stallHit, false);
});

// --- KILL (user abort) ------------------------------------------------------------

await ok("KILL during running → cancelled: ladder → collect (policy difference) → stop → aborted", async () => {
	const gate = { resolve: (_: PromptOutput) => {} };
	const stub = makeStubs({
		prompt: () =>
			new Promise<PromptOutput>((res) => {
				gate.resolve = res;
			}),
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("prompting"), { timeout: 2000 });
	gate.resolve({ disposition: "started" });
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "KILL" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "aborted");
	// abort/deadline DO collect
	assert.equal(stub.collectInputs.length, 1);
	assert.equal(stub.stopInputs.length, 1);
});

await ok("KILL during spawning → aborted; null transport tolerated by ladder", async () => {
	const gate = { resolve: (_: SpawnOutput) => {} };
	const stub = makeStubs({
		spawn: () =>
			new Promise<SpawnOutput>((res) => {
				gate.resolve = res;
			}),
	});
	const a = makeActor(stub);
	begin(a);
	a.send({ type: "KILL" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "aborted");
	assert.equal(stub.cancelInputs.length, 1);
	assert.equal(stub.cancelInputs[0]!.transport, null); // spawn never resolved
	gate.resolve({ pid: 99, transport: stub.transport }); // dropped
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(a.getSnapshot().value, "aborted");
});

await ok("KILL during handshaking → aborted; handshake aborted", async () => {
	const gate = { resolve: (_: HandshakeOutput) => {} };
	const stub = makeStubs({
		handshake: () =>
			new Promise<HandshakeOutput>((res) => {
				gate.resolve = res;
			}),
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("handshaking"), { timeout: 2000 });
	a.send({ type: "KILL" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "aborted");
	assert.equal(stub.aborted.handshake, true);
});

await ok("KILL during prompting → aborted; prompt aborted, late response dropped", async () => {
	const gate = { resolve: (_: PromptOutput) => {} };
	const stub = makeStubs({
		prompt: () =>
			new Promise<PromptOutput>((res) => {
				gate.resolve = res;
			}),
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("prompting"), { timeout: 2000 });
	a.send({ type: "KILL" });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	assert.equal(a.getSnapshot().value, "aborted");
	assert.equal(stub.aborted.prompt, true);
	gate.resolve({ disposition: "started" });
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(a.getSnapshot().value, "aborted");
});

await ok("KILL during collecting (post-settle) → success; late abort dropped, artifacts kept", async () => {
	const gate = { resolve: (_: CollectOutput) => {} };
	const stub = makeStubs({
		collect: () =>
			new Promise<CollectOutput>((res) => {
				gate.resolve = res;
			}),
	});
	const a = makeActor(stub);
	begin(a);
	await waitFor(a, (s) => s.matches("running"), { timeout: 2000 });
	a.send({ type: "AGENT_SETTLED" }); // outcome settled on entering collecting
	await waitFor(a, (s) => s.matches("collecting"), { timeout: 2000 });
	a.send({ type: "KILL" }); // late abort during collect — run already settled
	gate.resolve({ artifacts: [A_OK] });
	await waitFor(a, (s) => isFinal(s), { timeout: 2000 });
	// policy: a post-settle abort does not retro-flip
	// a completed run; the artifacts are kept and the run reports success
	assert.equal(a.getSnapshot().value, "success");
	assert.equal(a.getSnapshot().context.artifacts.length, 1);
});

await ok("late KILL after terminal is dropped; terminal is final", async () => {
	const a = await drive();
	a.send({ type: "KILL" });
	assert.equal(a.getSnapshot().value, "success");
});

// --- collect failure ------------------------------------------------------------

await ok("collect fail → empty artifacts + failure summary; outcome routes (settled → success)", async () => {
	const stub = makeStubs({
		collect: async () => {
			throw new Error("EACCES on working dir");
		},
	});
	const a = await drive(stub);
	assert.equal(a.getSnapshot().value, "success"); // the run succeeded; only collection failed
	const c = a.getSnapshot().context;
	assert.equal(c.collected, true);
	assert.equal(c.artifacts.length, 0);
	assert.match(c.summary, /Collection failed: EACCES/);
});

await ok("collect with missing artifacts → summary names them (honest accounting)", async () => {
	const stub = makeStubs({
		collect: async (input) => ({
			artifacts: input.artifactPaths.map((p) => ({ path: p, content: "", missing: true })) as ArtifactEntry[],
		}),
	});
	const a = await drive(stub);
	assert.equal(a.getSnapshot().value, "success");
	assert.match(a.getSnapshot().context.summary, /Collected 0\/1 artifacts\. Missing: out\.txt\./);
});

// --- stop output ------------------------------------------------------------------

await ok("stopService output recorded: usage (best-effort stop output)", async () => {
	const stub = makeStubs({
		stop: async () => ({
			exitCode: 0,
			usage: { tokens: { totalTokens: 1234 }, cost: 0.05 },
			childSessionFileExists: null,
		}),
	});
	const a = await drive(stub);
	assert.equal(a.getSnapshot().value, "success");
	const c = a.getSnapshot().context;
	assert.equal(c.usage?.tokens?.totalTokens, 1234);
});

await ok("stopService rejection routes finals through the shared route list", async () => {
	const stub = makeStubs({
		stop: async () => {
			throw new Error("stop ladder failed");
		},
	});
	const a = await drive(stub);
	assert.equal(a.getSnapshot().value, "success");
	assert.equal(stub.stopInputs.length, 1);
});

await ok("buildSummary: collected/missing/unreadable counts", () => {
	const arts: ArtifactEntry[] = [
		{ path: "a.txt", content: "x", missing: false },
		{ path: "b.txt", content: "", missing: true },
		{ path: "c.txt", content: "", missing: false, readError: "EISDIR" },
	];
	assert.equal(buildSummary(["a.txt", "b.txt", "c.txt"], arts), "Collected 1/3 artifacts. Missing: b.txt. Unreadable: c.txt.");
});

// --- unwired machine ---------------------------------------------------------------

await ok("unwired machine: entering spawning lands in error with a readable reason", async () => {
	const a = createActor(rpcMachine);
	a.start();
	begin(a);
	await waitFor(a, (s) => s.matches("error"), { timeout: 2000 });
	assert.match(a.getSnapshot().context.failureDetail ?? "", /spawnService not wired/);
});

// --- terminal stability --------------------------------------------------------------

await ok("terminal states are final: begin/kill/lifecycle events dropped", async () => {
	const a = await drive();
	begin(a, { sessionId: "again" });
	a.send({ type: "KILL" });
	a.send({ type: "AGENT_SETTLED" });
	a.send({ type: "CHILD_DEAD", code: 1, signal: null });
	assert.equal(a.getSnapshot().value, "success");
	assert.equal(a.getSnapshot().context.sessionId, "rpc-delegate-1-abcd");
	assert.equal(a.getSnapshot().context.outcome, "settled");
});

// --- agent registry ---------------------------------------------------------------

function writeAgentFile(dir: string, file: string, content: string): void {
	fs.writeFileSync(path.join(dir, file), content, "utf8");
}

await ok("agents: comma-string tools + provider/model parse", () => {
	const dir = agentTmpDir();
	writeAgentFile(
		dir,
		"scout.md",
		"---\nname: scout\ndescription: Fast recon\ntools: read, bash\nprovider: openai\nmodel: gpt-5\n---\nYou are a scout.\n",
	);
	const r = loadAgentsFromDir(dir);
	assert.deepEqual(r.errors, []);
	assert.equal(r.agents.length, 1);
	assert.deepEqual(r.agents[0].tools, ["read", "bash"]);
	assert.equal(r.agents[0].provider, "openai");
	assert.equal(r.agents[0].model, "gpt-5");
	assert.equal(r.agents[0].systemPrompt, "You are a scout.");
});

await ok("agents: YAML-list tools + BOM + CRLF + blank body -> null", () => {
	const dir = agentTmpDir();
	writeAgentFile(
		dir,
		"listy.md",
		"\uFEFF---\r\nname: listy\r\ndescription: List tools\r\ntools: [read, bash]\r\n---\r\n   \r\n",
	);
	const r = loadAgentsFromDir(dir);
	assert.deepEqual(r.errors, []);
	assert.deepEqual(r.agents[0].tools, ["read", "bash"]);
	assert.equal(r.agents[0].systemPrompt, null);
});

await ok("agents: missing name/description silently skipped", () => {
	const dir = agentTmpDir();
	writeAgentFile(dir, "noname.md", "---\ndescription: no name\n---\nbody");
	writeAgentFile(dir, "nodesc.md", "---\nname: nodesc\n---\nbody");
	const r = loadAgentsFromDir(dir);
	assert.deepEqual(r.errors, []);
	assert.equal(r.agents.length, 0);
});

await ok("agents: malformed YAML is a per-file error, not fatal", () => {
	const dir = agentTmpDir();
	writeAgentFile(dir, "bad.md", "---\nname: [unclosed\n---\nbody");
	writeAgentFile(dir, "good.md", "---\nname: good\ndescription: ok\n---\nbody");
	const r = loadAgentsFromDir(dir);
	assert.equal(r.skipped.length, 1);
	assert.match(r.skipped[0], /bad\.md/);
	assert.deepEqual(r.errors, []); // per-file problem is not fatal
	assert.equal(r.agents.length, 1);
	assert.equal(r.agents[0].name, "good");
});

await ok("agents: duplicate name is an error, not last-wins", () => {
	const dir = agentTmpDir();
	writeAgentFile(dir, "a.md", "---\nname: scout\ndescription: one\n---\nbody");
	writeAgentFile(dir, "b.md", "---\nname: scout\ndescription: two\n---\nbody");
	const r = loadAgentsFromDir(dir);
	assert.equal(r.errors.length, 1);
	assert.match(r.errors[0], /agent `scout` defined in a\.md and b\.md/);
	assert.equal(r.agents.length, 1);
});

await ok("agents: model without provider is an error", () => {
	const dir = agentTmpDir();
	writeAgentFile(dir, "pin.md", "---\nname: pin\ndescription: pin\nmodel: gpt-5\n---\nbody");
	const r = loadAgentsFromDir(dir);
	assert.equal(r.skipped.length, 1);
	assert.match(r.skipped[0], /model requires provider/);
	assert.deepEqual(r.errors, []);
	assert.equal(r.agents.length, 0);
});

await ok("agents: NUL byte and oversized body rejected", () => {
	const dir = agentTmpDir();
	writeAgentFile(dir, "nul.md", "---\nname: nul\ndescription: nul\n---\nbody\u0000here");
	writeAgentFile(
		dir,
		"big.md",
		`---\nname: big\ndescription: big\n---\n${"a".repeat(MAX_AGENT_BODY_BYTES + 1)}`,
	);
	const r = loadAgentsFromDir(dir);
	assert.equal(r.agents.length, 0);
	assert.equal(r.skipped.length, 2);
	assert.deepEqual(r.errors, []);
	assert.ok(r.skipped.some((e) => /NUL byte/.test(e)));
	assert.ok(r.skipped.some((e) => /max 32768/.test(e)));
});

await ok("agents: symlink-to-dir and dangling symlink skipped", () => {
	const dir = agentTmpDir();
	fs.mkdirSync(path.join(dir, "sub"));
	fs.symlinkSync(path.join(dir, "sub"), path.join(dir, "dirlink.md"));
	fs.symlinkSync(path.join(dir, "missing.md"), path.join(dir, "dangling.md"));
	const r = loadAgentsFromDir(dir);
	assert.deepEqual(r.errors, []);
	assert.equal(r.agents.length, 0);
});

await ok("agents: ignored keys warn; formatAgentList caps + flattens", () => {
	const dir = agentTmpDir();
	writeAgentFile(
		dir,
		"warn.md",
		"---\nname: warn\ndescription: warn agent\nextensions: [a]\nmaxDepth: 3\n---\nbody",
	);
	const r = loadAgentsFromDir(dir);
	assert.equal(r.warnings.length, 2);
	const many: AgentConfig[] = Array.from({ length: 5 }, (_, i) => ({
		name: `a${i}`,
		description: `desc\n${i}`,
		systemPrompt: null,
		filePath: `${i}.md`,
	}));
	const list = formatAgentList(many, 3);
	assert.equal(list.remaining, 2);
	assert.equal(list.text.split("; ").length, 3);
	assert.ok(!list.text.includes("\n"));
});

await ok("agents: loadAgentsFromDir(missing dir) is empty, no error", () => {
	const r = loadAgentsFromDir(path.join(os.tmpdir(), "rpc-agents-does-not-exist"));
	assert.equal(r.agents.length, 0);
	assert.deepEqual(r.errors, []);
});

// --- resolveDelegation ------------------------------------------------------------

const agentScout: AgentConfig = {
	name: "scout",
	description: "recon",
	tools: ["read"],
	provider: "openai",
	model: "gpt-5",
	systemPrompt: "SCOUT PROMPT",
	filePath: "scout.md",
};
const agentNoPin: AgentConfig = {
	name: "plain",
	description: "no pin",
	systemPrompt: "PLAIN PROMPT",
	filePath: "plain.md",
};

await ok("resolveDelegation: agent pair used when call pins neither", () => {
	const r = resolveDelegation({ agent: "scout" }, [agentScout]);
	assert.ok(!("error" in r));
	if ("error" in r) return;
	assert.deepEqual(r, {
		provider: "openai",
		model: "gpt-5",
		tools: ["read"],
		agentPrompt: "SCOUT PROMPT",
		agentName: "scout",
		modelSource: "registry",
	});
});

await ok("resolveDelegation: call model-only takes the pair from the call", () => {
	const r = resolveDelegation({ agent: "scout", model: "m" }, [agentScout]);
	assert.ok(!("error" in r));
	if ("error" in r) return;
	assert.equal(r.provider, null);
	assert.equal(r.model, "m");
	assert.equal(r.modelSource, "pinned");
	assert.equal(r.tools?.[0], "read"); // per-field agent default survives
});

await ok("resolveDelegation: call provider-only does NOT borrow the agent model", () => {
	const r = resolveDelegation({ agent: "scout", provider: "cp" }, [agentScout]);
	assert.ok(!("error" in r));
	if ("error" in r) return;
	assert.equal(r.provider, "cp");
	assert.equal(r.model, null);
	assert.equal(r.modelSource, "pinned");
});

await ok("resolveDelegation: call pair wins over agent pair", () => {
	const r = resolveDelegation({ agent: "scout", provider: "cp", model: "cm" }, [agentScout]);
	assert.ok(!("error" in r));
	if ("error" in r) return;
	assert.equal(r.provider, "cp");
	assert.equal(r.model, "cm");
	assert.equal(r.modelSource, "pinned");
});

await ok("resolveDelegation: call tools/prompt win per field", () => {
	const r = resolveDelegation(
		{ agent: "scout", tools: ["bash"], agentPrompt: "CALL" },
		[agentScout],
	);
	assert.ok(!("error" in r));
	if ("error" in r) return;
	assert.deepEqual(r.tools, ["bash"]);
	assert.equal(r.agentPrompt, "CALL");
});

await ok("resolveDelegation: no agent, no pins -> default/null", () => {
	const r = resolveDelegation({}, []);
	assert.ok(!("error" in r));
	if ("error" in r) return;
	assert.equal(r.provider, null);
	assert.equal(r.model, null);
	assert.equal(r.agentName, null);
	assert.equal(r.modelSource, "default");
});

await ok("resolveDelegation: agent without pin -> default source, prompt kept", () => {
	const r = resolveDelegation({ agent: "plain" }, [agentNoPin]);
	assert.ok(!("error" in r));
	if ("error" in r) return;
	assert.equal(r.modelSource, "default");
	assert.equal(r.agentName, "plain");
	assert.equal(r.agentPrompt, "PLAIN PROMPT");
});

await ok("resolveDelegation: unknown agent -> error", () => {
	const r = resolveDelegation({ agent: "ghost" }, [agentScout]);
	assert.ok("error" in r);
	if ("error" in r) assert.match(r.error, /unknown agent "ghost"/);
});

// --- session id + telemetry -------------------------------------------------------

await ok("codemodeWarning: simple builtin + plain-list warning", () => {
	assert.match(
		codemodeWarning(["builtin:codemode"], ["read"])!,
		/plain list without "codemode"/,
	);
	assert.match(
		codemodeWarning(["builtin:codemode"], ["read", "code*"])!,
		/plain list without "codemode"/,
	);
	assert.equal(codemodeWarning(["builtin:codemode"], ["read", "codemode"]), null);
	assert.equal(codemodeWarning(["builtin:codemode"], null), null);
	assert.equal(codemodeWarning(null, ["codemode"]), null);
	assert.equal(codemodeWarning(["builtin:codemode"], ["+read", "-codemode"]), null);
});

await ok("newSessionId: rpc-delegate-<uuid> shape", () => {
	const a = newSessionId();
	const b = newSessionId();
	assert.match(a, /^rpc-delegate-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
	assert.notEqual(a, b);
});

function fakeDetails(): Parameters<typeof appendTelemetryRow>[0] {
	return {
		status: "success",
		sessionId: "rpc-delegate-x",
		persistSession: false,
		childSessionId: null,
		childSessionFile: null,
		childSessionFileExists: null,
		childModelId: "gpt-child",
		provider: "openai",
		childPid: null,
		childExit: null,
		childExitSignal: null,
		promptDisposition: "started",
		stopReason: "stop",
		lastAssistantError: null,
		task: "t",
		agentPrompt: null,
		agent: null,
		artifacts: [],
		summary: "",
		assistantTextTail: "",
		stderr: "",
		logs: [],
		toolCalls: 0,
		lastToolNames: [],
		agentEndWillRetry: 0,
		uiRequests: 0,
		usage: null,
		runDurationMs: null,
		totalDurationMs: null,
		deadlineHit: false,
		stallHit: false,
		failureDetail: null,
		protoFatal: null,
		failureClass: null,
	};
}

await ok("appendTelemetryRow: one row shape + null mask + bounded note", () => {
	const dir = agentTmpDir();
	const log = path.join(dir, "telemetry.jsonl");
	const meta = {
		archetype: null,
		artifactPolicy: "stopReason",
		depth: 0,
		parentSessionId: null,
	};
	appendTelemetryRow(fakeDetails(), { ...meta, modelSource: "registry", agent: "scout" }, log);
	appendTelemetryRow(
		fakeDetails(),
		{ ...meta, kind: "rejected" as const, modelSource: null, agent: null },
		log,
	);
	appendTelemetryRow(
		{ ...fakeDetails(), status: "error", failureDetail: "x".repeat(200) },
		{ ...meta, modelSource: "pinned", agent: null },
		log,
	);
	const rows = fs
		.readFileSync(log, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l));
	assert.equal(rows.length, 3);
	const keys = Object.keys(rows[0]).sort();
	assert.deepEqual(Object.keys(rows[1]).sort(), keys);
	assert.deepEqual(Object.keys(rows[2]).sort(), keys);
	assert.ok(rows[2].note.length <= 140);
	assert.equal(rows[1].note.startsWith("rejected:"), true);
	for (const row of rows) {
		for (const removed of ["fallbackFrom", "totalCostUsd", "codemodeEnabled", "codemodeUsed", "codemodeErrors"]) {
			assert.equal(removed in row, false, `unexpected removed field ${removed}`);
		}
	}
	assert.equal(rows[0].modelSource, "registry");
	assert.equal(rows[0].agent, "scout");
	assert.equal(rows[0].persistSession, false);
	assert.equal(rows[0].childSessionFileExists, null);
	assert.equal(rows[1].modelSource, null);
	assert.equal(rows[1].agent, null);
	assert.equal(rows[1].artifactOk, null); // rejected row null-masked via blank details
	assert.equal(rows[2].modelSource, "pinned");
	appendTelemetryRow(
		{
			...fakeDetails(),
			persistSession: true,
			childSessionFile: "/tmp/child.jsonl",
			childSessionFileExists: true,
		},
		{ ...meta, modelSource: "pinned", agent: null },
		log,
	);
	const persistedRow = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").at(-1)!);
	assert.equal(persistedRow.persistSession, true);
	assert.equal(persistedRow.childSessionFileExists, true);
});

await ok("toDetails: single context + evidence projection; rejection nulls run facts", () => {
	const ctx = {
		...initialContext(),
		task: "t",
		provider: "openai",
		childModelId: "gpt-child",
		failureDetail: "Model access is disabled",
		transport: {
			getEvidence: () => ({
				stderrTail: "stderr-surf",
				assistantTextTail: "tail-surf",
				logs: ["log-surf"],
				lastRecordAt: 1,
				openTools: 0,
			}),
		} as unknown as TransportHandle,
	};
	const d = toDetails("error", ctx, { agentName: "scout" });
	assert.equal(d.status, "error");
	assert.equal(d.agent, "scout");
	assert.equal(d.stderr, "stderr-surf");
	assert.equal(d.assistantTextTail, "tail-surf");
	assert.deepEqual(d.logs, ["log-surf"]);
	assert.equal(d.failureClass, "access-403");
	assert.match(d.summary, /Model access is disabled/);

	const rejected = toDetails(
		"error",
		{ ...initialContext(), task: "t" },
		{ rejected: "bad params", agentName: null },
	);
	assert.equal(rejected.rejected, "bad params");
	assert.equal(rejected.summary, "bad params");
	assert.equal(rejected.failureDetail, "bad params");
	assert.equal(rejected.failureClass, null);
	assert.equal(rejected.agent, null);
});

await ok("failure propagation: child error/stderr/exit/signal verbatim in summary and result text", () => {
	const ctx = {
		...initialContext(),
		task: "t",
		childExit: 1,
		childExitSignal: "SIGTERM",
		failureDetail: "RPC child process died (exit 1, signal SIGTERM) — run lost",
		lastAssistantError: "529 overloaded: provider gave up after 3 attempts",
		transport: {
			getEvidence: () => ({
				stderrTail: "TypeError: cannot read properties of undefined\n    at child.js:10:5",
				assistantTextTail: "",
				logs: ["auto_retry_end failed after 3 attempt(s): 529 overloaded"],
				lastRecordAt: 1,
				openTools: 0,
			}),
		} as unknown as TransportHandle,
	};
	const d = toDetails("error", ctx);
	assert.match(d.summary, /529 overloaded: provider gave up after 3 attempts/);
	assert.match(d.summary, /TypeError: cannot read properties of undefined/);
	assert.equal(d.failureDetail, d.summary);
	const text = buildResultText(d);
	assert.ok(text.includes("529 overloaded: provider gave up after 3 attempts"));
	assert.ok(text.includes("TypeError: cannot read properties of undefined"));
	assert.ok(text.includes("child exit: 1"));
	assert.ok(text.includes("child signal: SIGTERM"));
	assert.ok(text.includes("auto_retry_end failed after 3 attempt(s): 529 overloaded"));
	// evidence already present in summary is not duplicated as a separate section
	assert.equal(text.includes("### Stderr tail"), false);
	assert.equal(text.includes("### Child error"), false);
});

await ok("failure propagation: generic early-termination reason gets stderr + exit verbatim", () => {
	const ctx = {
		...initialContext(),
		task: "t",
		promptDisposition: "started",
		childExit: 2,
		transport: {
			getEvidence: () => ({
				stderrTail: "Error: ENOENT opening required config.yml\n",
				assistantTextTail: "",
				logs: [],
				lastRecordAt: 1,
				openTools: 0,
			}),
		} as unknown as TransportHandle,
	};
	const d = toDetails("error", ctx);
	assert.match(d.summary, /run failed: no agent run started/);
	assert.match(d.summary, /Error: ENOENT opening required config\.yml/);
	assert.match(d.summary, /Child exit: code 2/);
	assert.match(buildResultText(d), /Child exit: code 2/);
});

await ok("failure propagation: non-zero child exit fact + legacy details unaffected on success", () => {
	const d = toDetails("success", {
		...initialContext(),
		task: "t",
		promptDisposition: "started",
		runStartedSeen: true,
		agentSettledSeen: true,
		lastAssistantStopReason: "stop",
		childExit: 0,
	});
	assert.equal(d.childExit, 0);
	assert.equal(d.childExitSignal, null);
	assert.equal(d.failureDetail, null);
	assert.equal(buildResultText(d).includes("### Stderr tail"), false);
});

await ok("resultFacts + buildResultText: one fact list, consistent caps", () => {
	const d = {
		...fakeDetails(),
		status: "timeout" as const,
		agent: "scout",
		provider: "openai",
		childModelId: "gpt-child",
		stopReason: "error",
		failureClass: "other",
		stallHit: true,
		deadlineHit: true,
		childExit: 1,
		toolCalls: 2,
		lastToolNames: ["bash", "read"],
		agentEndWillRetry: 1,
		uiRequests: 1,
		usage: { tokens: { totalTokens: 1234 }, cost: 0.12 },
		runDurationMs: 61_000,
		totalDurationMs: 125_000,
		stderr: "e".repeat(2000),
		logs: ["x".repeat(2000)],
	};
	const facts = resultFacts(d);
	assert.ok(facts.some((f) => f.group === "run" && f.key === "failureClass" && f.value === "other"));
	assert.ok(facts.some((f) => f.group === "activity" && f.key === "toolCalls" && f.value === "2"));
	assert.ok(facts.some((f) => f.group === "usage" && f.key === "tokens"));
	const text = buildResultText(d);
	for (const f of facts) assert.ok(text.includes(`${f.label}: ${f.value}`), `missing fact ${f.label}`);
	assert.ok(text.includes("e".repeat(RESULT_CAPS.stderr)));
	assert.equal(text.includes("e".repeat(RESULT_CAPS.stderr + 1)), false);
	assert.ok(text.includes("x".repeat(RESULT_CAPS.diagnostics)));
	assert.equal(text.includes("x".repeat(RESULT_CAPS.diagnostics + 1)), false);
});

await ok("archetype contract: free-text recorded verbatim, never validated or routed", () => {
	const dir = agentTmpDir();
	const log = path.join(dir, "archetype.jsonl");
	const raw = "  Custom archetype / anything ✨  ";
	appendTelemetryRow(
		fakeDetails(),
		{
			archetype: raw,
			artifactPolicy: "stopReason",
			depth: 0,
			parentSessionId: null,
			modelSource: "pinned",
			agent: null,
		},
		log,
	);
	const row = JSON.parse(fs.readFileSync(log, "utf8").trim());
	assert.equal(row.archetype, raw);
});

await ok("buildResultText: diagnostics ring surfaced on error, hidden on success", () => {
	const err = buildResultText({
		...fakeDetails(),
		status: "error",
		logs: ["PROTOCOL_FATAL: bad record", "stall: no protocol activity"],
	});
	assert.match(err, /### Diagnostics/);
	assert.match(err, /PROTOCOL_FATAL: bad record/);
	const okText = buildResultText({
		...fakeDetails(),
		status: "success",
		logs: ["should stay hidden"],
	});
	assert.equal(okText.includes("### Diagnostics"), false);
});

await ok("collector: freshness guard rejects stale, accepts rewritten, keeps missing", () => {
	const dir = agentTmpDir();
	const stale = path.join(dir, "stale.txt");
	fs.writeFileSync(stale, "old");
	const oldTime = new Date(Date.now() - 60_000);
	fs.utimesSync(stale, oldTime, oldTime);

	const start = Date.now();
	const rewritten = path.join(dir, "rewritten.txt");
	fs.writeFileSync(rewritten, "old");
	fs.utimesSync(rewritten, oldTime, oldTime);
	fs.writeFileSync(rewritten, "new");
	const future = new Date(start + 5000);
	fs.utimesSync(rewritten, future, future);

	const res = collectArtifacts(["stale.txt", "rewritten.txt", "missing.txt"], dir, { startedAt: start });
	assert.equal(res[0].missing, true);
	assert.equal(res[0].stale, true);
	assert.equal(res[0].content, "");
	assert.equal(res[1].missing, false);
	assert.equal(res[1].stale, undefined);
	assert.equal(res[1].content, "new");
	assert.equal(res[2].missing, true);
	assert.equal(res[2].stale, undefined);

	// guard disabled when no run start is supplied (legacy behavior)
	const loose = collectArtifacts(["stale.txt"], dir);
	assert.equal(loose[0].missing, false);
	assert.equal(loose[0].content, "old");
});

await ok("buildResultText: stale artifact is labelled stale, not plain missing", () => {
	const text = buildResultText({
		...fakeDetails(),
		status: "error",
		artifacts: [{ path: "out.txt", content: "", missing: true, stale: true }],
	});
	assert.match(text, /out\.txt` \(stale — older than delegation start\)/);
});

await ok("attemptFailed: static re-delegate guidance only (no automatic re-run)", () => {
	assert.equal(attemptFailed({ ...fakeDetails(), status: "error", failureClass: "other" }), true);
	assert.equal(attemptFailed({ ...fakeDetails(), status: "success", artifacts: [{ path: "x", content: "", missing: true }] }), true);
	assert.equal(attemptFailed({ ...fakeDetails(), status: "success", artifacts: [{ path: "x", content: "ok", missing: false }] }), false);
	assert.equal(attemptFailed({ ...fakeDetails(), status: "error", failureClass: "spawn-enoent" }), false);
	assert.equal(attemptFailed({ ...fakeDetails(), status: "timeout" }), false);
	assert.equal(attemptFailed({ ...fakeDetails(), status: "aborted" }), false);
	assert.match(RE_DELEGATE_GUIDANCE, /No automatic fallback/);
	assert.match(RE_DELEGATE_GUIDANCE, /route\.mjs --archetype/);
});

for (const d of tmpRoots) {
	try {
		fs.rmSync(d, { recursive: true, force: true });
	} catch {
		/* best-effort */
	}
}

console.log(`\n${passed} tests passed${failed > 0 ? `, ${failed} failed` : ""}`);
if (failed > 0) process.exit(1);
