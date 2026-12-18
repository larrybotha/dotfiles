/**
 * Raw JSONL RPC transport for the rpc-delegate extension.
 *
 * Deliberately NOT the stock RpcClient: it owns ID correlation internally and
 * swallows parser failures and unmatched records — this transport must surface
 * those as PROTOCOL_FATAL. Owns the pending-ID map, the reader, and the
 * record → machine-event conversion:
 *
 * - Reader: byte-chunk LF splitter (never Node `readline` — U+2028/2029 are
 *   valid inside JSON strings and readline splits on them). Always-on: stdout
 *   is consumed continuously (a stalled reader stalls the child), evidence
 *   lives in capped rings, `message_update` deltas are never forwarded — the
 *   machine receives a small typed event set only.
 * - Pending map: command ids → {resolve, reject, settled}. A timed-out entry
 *   stays with `settled: true` so its late response is logged, not treated as
 *   an unmatched-id protocol violation.
 * - PROTOCOL_FATAL (well-defined violations only): malformed JSON, response
 *   without id (including the id-less `parse` failure response), response id
 *   not in the pending map. Unknown session event types are logged and
 *   ignored (forward compatibility) — never guessed at, never fatal.
 * - Extension UI policy: dialog requests (select/confirm/input/editor) are
 *   auto-cancelled (`cancelled: true`) — a headless child must never hang on
 *   a blocked dialog; fire-and-forget notifications are logged. The machine
 *   gets EXT_UI_REQUEST evidence either way.
 * - Stdin backpressure honored (write() false → await drain). Oversized
 *   records (>16MB without LF) are dropped and logged, not fatal.
 * - Watchdog: external runner (watchdog.mjs) holding parentPid + hard
 *   deadline, TERMed separately so it survives parent SIGKILL — direct
 *   spawn does not kill the child when the parent dies (orphan guard).
 * - Stall supervision: a liveness timer reset by ANY protocol bytes on
 *   stdout, suppressed while a child tool is open (a child bash may run
 *   silently for minutes). Silence beyond the gap → STALL_DETECTED. A
 *   throttled heartbeat file ({t, open} JSON) lets the external watchdog
 *   enforce the same policy if this process wedges. Hang detection is
 *   liveness-based, never duration-guessed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	isRec,
	type CommandResponse,
	type RpcEvent,
	type TransportEvidence,
	type TransportHandle,
} from "./machine.ts";

export class CommandTimeoutError extends Error {
	commandType: string;
	timeoutMs: number;
	constructor(commandType: string, timeoutMs: number) {
		super(`RPC command '${commandType}' timed out after ${timeoutMs}ms`);
		this.name = "CommandTimeoutError";
		this.commandType = commandType;
		this.timeoutMs = timeoutMs;
	}
}
export class ProtocolFatalError extends Error {
	constructor(reason: string) {
		super(`RPC protocol fatal: ${reason}`);
		this.name = "ProtocolFatalError";
	}
}
export class ChildDiedError extends Error {
	constructor(detail: string) {
		super(`RPC child died: ${detail}`);
		this.name = "ChildDiedError";
	}
}

const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_BYTES = 8 * 1024;
const ASSISTANT_TAIL_CHARS = 4000;
const LOG_RING_CAP = 20;
const KILL_TERM_TO_KILL_MS = 250;

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

/** Session event types with no supervisor-side effect — ignored, not counted as
 *  unknown (forward-compatibility). */
const IGNORED_EVENT_TYPES = new Set([
	"auto_retry_end",
	"summarization_retry_scheduled",
	"summarization_retry_attempt_start",
	"summarization_retry_finished",
	"bash_execution_update",
	"turn_start",
	"turn_end",
	"message_start",
	"queue_update",
	"session_info_changed",
	"thinking_level_changed",
	"entry_appended",
]);

/** Diagnostics counters (compaction/retry evidence — log-only, never machine events). */
export interface TransportDiagnostics {
	compactions: number;
	autoRetries: number;
	lateResponses: number;
	droppedRecords: number;
	unknownEventTypes: number;
}

export interface TransportOptions {
	/** Binary to run (pi resolution result). */
	command: string;
	/** Arguments BEFORE the transport's own flags (pi's own invocation args). */
	baseArgs: string[];
	cwd: string;
	/** Machine-event sink (typed events only — raw records never cross this). */
	sink: (ev: RpcEvent) => void;
	env?: Record<string, string>;
	/** External orphan watchdog; omit to skip (tests). */
	watchdog?: {
		scriptPath: string;
		parentPid: number;
		/** Hard deadline in ms from transport start (run timeout + grace). */
		graceMs: number;
		pollMs?: number;
		/** Prompt temp file the watchdog removes on orphan/not-settled exits
		 *  (passed via env so the positional watchdog args stay stable). */
		promptPath?: string;
	};
	/** Diagnostic log (evidence; defaults to no-op). */
	onLog?: (msg: string) => void;
	/** Stall supervision: the transport arms a liveness timer reset by any
	 *  protocol bytes; suppressed while child tools are open (a tool may
	 *  run silently for minutes); silence beyond gapMs → STALL_DETECTED.
	 *  The optional heartbeat file ({t, open} JSON, write-throttled) lets
	 *  the external watchdog enforce the same policy if this process wedges. */
	stall?: {
		gapMs: number;
		heartbeatPath?: string;
		heartbeatIntervalMs?: number;
	};
}

interface PendingEntry {
	commandType: string;
	resolve: (r: CommandResponse) => void;
	reject: (e: Error) => void;
	/** Timed-out (or otherwise settled) — a late response is logged, not fatal. */
	settled: boolean;
}

/** A node binary that still exists, for spawning pi (index.ts) or the
 *  watchdog (below). The running `process.execPath` is a captured
 *  realpath — Homebrew's Cellar path is DELETED by `brew upgrade node`
 *  while a long-lived parent pi survives it, so a delegation from any
 *  parent started before the upgrade dies with ENOENT (telemetry has the
 *  row). Re-check existence per spawn and fall back to the stable brew
 *  shim; never bare `node`/`which node` — nvm can resolve a different
 *  major than the pi bundle runs on. A vanished NON-node runtime (bun)
 *  has no substitute — the dead execPath passes through so callers fall
 *  back to `pi` on PATH or surface the failure as `spawn-enoent`; a
 *  wrong-runtime guess is never made. */
export function nodeShimBinary(): string | null {
	for (const c of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
		if (fs.existsSync(c)) return c;
	}
	return null;
}

export function resolveNodeBinary(execPath: string = process.execPath): string {
	if (fs.existsSync(execPath)) return execPath;
	if (/^node(\.exe)?$/.test(path.basename(execPath).toLowerCase())) {
		return nodeShimBinary() ?? execPath;
	}
	return execPath;
}
function str(v: unknown): string {
	return typeof v === "string" ? v : "";
}

export class RpcTransport implements TransportHandle {
	private child: ChildProcess | null = null;
	private watchdogPid: number | null = null;
	private pending = new Map<string, PendingEntry>();
	private seq = 0;
	private exited = false;
	private deadCode: number | null = null;
	private deadSignal: string | null = null;
	private fatalReason: string | null = null;
	private tail: Buffer = Buffer.alloc(0);
	private dropping = false;
	private stderrChunks: Buffer[] = [];
	private stderrBytes = 0;
	private logs: string[] = [];
	private assistantTail = "";
	private lastUsage: unknown = null;
	private uiAutoCancelled = 0;
	private started = false;
	// Stall supervision (liveness timer + watchdog heartbeat)
	private stallGapMs: number | null = null;
	private stallTimer: NodeJS.Timeout | null = null;
	private stallFired = false;
	/** Run over (agent_settled / fatal / exit) — post-settle silence is
	 *  not a stall, and a chunk-end re-arm must not defeat the disarm. */
	private runOver = false;
	private openTools = 0;
	private lastRecordAt: number | null = null;
	private hbPath: string | null = null;
	private hbIntervalMs = 1000;
	private hbLastWrite = 0;
	private hbLastOpen = -1;
	public readonly diagnostics: TransportDiagnostics = {
		compactions: 0,
		autoRetries: 0,
		lateResponses: 0,
		droppedRecords: 0,
		unknownEventTypes: 0,
	};

	private opts: TransportOptions;
	constructor(opts: TransportOptions) {
		this.opts = opts;
	}

	private log(msg: string): void {
		this.logs.push(msg);
		if (this.logs.length > LOG_RING_CAP) this.logs.shift();
		this.opts.onLog?.(msg);
	}

	// -- lifecycle -----------------------------------------------------------

	/** Spawn the child (own process group), attach readers + watchdog. Rejects
	 *  on spawn failure — the transport cleans up what it made. */
	async start(signal?: AbortSignal): Promise<void> {
		if (this.started) throw new Error("transport already started");
		this.started = true;
		const child = spawn(this.opts.command, this.opts.baseArgs, {
			cwd: this.opts.cwd,
			env: { ...process.env, ...this.opts.env },
			stdio: ["pipe", "pipe", "pipe"],
			detached: true, // own process group: kill(-pid) reaches the tree
		});
		this.child = child;

		// Reader + stderr attached synchronously — before any await.
		child.stdout?.on("data", (c: Buffer) => this.onStdoutChunk(c));
		child.stderr?.on("data", (c: Buffer) => this.onStderrChunk(c));
		child.on("exit", (code, signal) => this.handleExit(code, signal));
		child.on("error", (err) => {
			// Pre-spawn error (ENOENT…) → surface to the start() caller; post-spawn
			// runtime errors are handled by 'exit'.
			if (!this.exited && this.pending.size === 0 && !this.deadCode && !this.fatalReason) {
				this.handleExit(null, `error: ${err.message}`);
			}
		});

		await new Promise<void>((resolve, reject) => {
			const onSpawnError = (err: Error) => reject(err);
			child.once("error", onSpawnError);
			child.once("spawn", () => {
				child.off("error", onSpawnError);
				resolve();
			});
		});

		if (signal?.aborted) {
			this.killHard();
			throw new Error("spawn aborted");
		}

		// Stall supervision config (armed before the watchdog: the watchdog
		// consumes the heartbeat path + gap). The timer itself is NOT armed
		// here — it arms on the FIRST stdout byte (markAlive): silence before
		// the child has ever spoken is boot, not a mid-run stall — the
		// handshake command timeout and the watchdog deadline own that
		// window (and arming at spawn would race the child's boot time
		// against the gap).
		const stall = this.opts.stall;
		if (stall) {
			this.stallGapMs = stall.gapMs > 0 ? stall.gapMs : null;
			this.hbPath = stall.heartbeatPath ?? null;
			this.hbIntervalMs = stall.heartbeatIntervalMs ?? 1000;
		}

		// External watchdog — detached + unref so it survives parent SIGKILL.
		// With a heartbeat configured, it also enforces the stall policy
		// (belt-and-suspenders for a wedged extension process).
		const wd = this.opts.watchdog;
		if (wd) {
			const deadline = Date.now() + wd.graceMs;
			const wdArgs = [
				wd.scriptPath,
				String(wd.parentPid),
				String(child.pid),
				String(deadline),
				String(wd.pollMs ?? 5000),
			];
			if (this.hbPath && this.stallGapMs) {
				wdArgs.push(this.hbPath, String(this.stallGapMs));
			}
			const w = spawn(resolveNodeBinary(), wdArgs, {
				stdio: "ignore",
				detached: true,
				env: wd.promptPath
					? { ...process.env, RPC_DELEGATE_PROMPT_PATH: wd.promptPath }
					: process.env,
			});
			// Best-effort orphan guard: a missing binary must degrade the
			// watchdog, not crash the parent — an unhandled 'error' would.
			w.on("error", () => {});
			w.unref();
			this.watchdogPid = w.pid ?? null;
		}
	}

	// -- TransportHandle ----------------------------------------------------

	async sendCommand(cmd: Record<string, unknown>, timeoutMs: number): Promise<CommandResponse> {
		if (this.fatalReason) throw new ProtocolFatalError(this.fatalReason);
		if (this.exited) throw new ChildDiedError(`exited (code ${this.deadCode}, signal ${this.deadSignal})`);
		const id = `rd-${++this.seq}`;
		const commandType = str(cmd.type) || "?";
		let timer: NodeJS.Timeout | undefined;
		const entry: PendingEntry = {
			commandType,
			settled: false,
			resolve: () => {},
			reject: () => {},
		};
		const promise = new Promise<CommandResponse>((resolve, reject) => {
			entry.resolve = (r) => {
				if (entry.settled) return;
				entry.settled = true;
				clearTimeout(timer);
				resolve(r);
			};
			entry.reject = (e) => {
				if (entry.settled) return;
				entry.settled = true;
				clearTimeout(timer);
				reject(e);
			};
		});
		// Settled entries STAY in the map (resolved, timed out, or failed):
		// a late or duplicate response is logged, never treated as an
		// unmatched-id violation. The map holds one small entry per command
		// issued and is cleared on fatal/exit. The resolve/reject wrappers own
		// the settled flag (idempotent) — callers never pre-set it.
		timer = setTimeout(() => {
			entry.reject(new CommandTimeoutError(commandType, timeoutMs));
		}, timeoutMs);
		timer.unref?.();
		this.pending.set(id, entry);
		try {
			await this.write({ ...cmd, id });
		} catch (err) {
			entry.reject(err instanceof Error ? err : new Error(String(err)));
		}
		return promise;
	}

	alive(): boolean {
		return this.child !== null && !this.exited;
	}

	closeStdin(): void {
		try {
			this.child?.stdin?.end();
		} catch {
			/* already closed */
		}
	}

	/** TERM the process group (and watchdog). */
	killTerm(): void {
		this.killWatchdog();
		if (this.child?.pid) {
			try {
				process.kill(-this.child.pid, "SIGTERM");
			} catch {
				/* already gone */
			}
		}
	}

	/** KILL the process group (and watchdog). */
	killKill(): void {
		this.killWatchdog();
		if (this.child?.pid) {
			try {
				process.kill(-this.child.pid, "SIGKILL");
			} catch {
				/* already gone */
			}
		}
	}

	/** Immediate TERM now + KILL shortly — for abort paths that must not wait. */
	killHard(): void {
		this.killTerm();
		const pid = this.child?.pid;
		if (pid) {
			const t = setTimeout(() => {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {
					/* already gone */
				}
			}, KILL_TERM_TO_KILL_MS);
			t.unref?.();
		}
	}

	async waitForExit(ms: number): Promise<boolean> {
		const deadline = Date.now() + ms;
		while (this.alive()) {
			if (Date.now() >= deadline) return false;
			await new Promise((r) => setTimeout(r, 50));
		}
		return true;
	}

	exitCode(): number | null {
		return this.deadCode;
	}

	childPid(): number | null {
		return this.child?.pid ?? null;
	}

	getEvidence(): TransportEvidence {
		return {
			stderrTail: Buffer.concat(this.stderrChunks).toString("utf8"),
			assistantTextTail: this.assistantTail,
			logs: [...this.logs],
			lastUsage: this.lastUsage,
			uiAutoCancelled: this.uiAutoCancelled,
			fatalReason: this.fatalReason,
			lastRecordAt: this.lastRecordAt,
			openTools: this.openTools,
		};
	}

	// -- stall supervision ----------------------------------------------------

	/** Any protocol byte from the child is liveness: reset the timer, refresh
	 *  the watchdog heartbeat (write-throttled). Called on every stdout
	 *  chunk — records, deltas, responses, even dropped oversized noise. */
	private markAlive(): void {
		this.lastRecordAt = Date.now();
		this.writeHeartbeat();
		this.armStall();
	}

	/** (Re)arm the stall timer — cleared first, then armed only when the
	 *  child is running, no child tool is open (a tool may run silently for
	 *  minutes — its hang is the hard cap's job), and nothing ended the run. */
	private armStall(): void {
		if (this.stallTimer) {
			clearTimeout(this.stallTimer);
			this.stallTimer = null;
		}
		if (
			this.stallGapMs === null ||
			this.stallFired ||
			this.runOver ||
			this.exited ||
			this.fatalReason !== null ||
			this.openTools > 0
		) {
			return;
		}
		const t = setTimeout(() => this.onStall(), this.stallGapMs);
		t.unref?.();
		this.stallTimer = t;
	}

	private disarmStall(): void {
		if (this.stallTimer) {
			clearTimeout(this.stallTimer);
			this.stallTimer = null;
		}
	}

	private onStall(): void {
		this.stallTimer = null;
		if (this.exited || this.fatalReason !== null || this.openTools > 0) return;
		this.stallFired = true; // one-shot per transport (one child per call)
		this.log(
			`stall: no protocol activity for ${this.stallGapMs}ms (no child tool open) — STALL_DETECTED`,
		);
		this.opts.sink({ type: "STALL_DETECTED", stallMs: this.stallGapMs! });
	}

	/** Watchdog heartbeat ({t, open} JSON), throttled to one write/interval —
	 *  the external watchdog reaps on staleness only when open === 0. */
	private writeHeartbeat(): void {
		if (!this.hbPath) return;
		const now = Date.now();
		// Throttled — EXCEPT on open-count changes: a transition write must
		// never be throttled away, or the watchdog would see a stale open:0
		// while a child tool legitimately runs (and reap it on staleness).
		if (now - this.hbLastWrite < this.hbIntervalMs && this.openTools === this.hbLastOpen) {
			return;
		}
		this.hbLastWrite = now;
		this.hbLastOpen = this.openTools;
		try {
			fs.writeFileSync(this.hbPath, JSON.stringify({ t: now, open: this.openTools }));
		} catch (err) {
			this.log(`heartbeat write failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	// -- internals -----------------------------------------------------------

	private killWatchdog(): void {
		if (this.watchdogPid) {
			try {
				process.kill(this.watchdogPid, "SIGTERM");
			} catch {
				/* already gone */
			}
		}
	}

	/** Stdin write honoring backpressure (write() false → await drain). */
	private async write(record: object): Promise<void> {
		const stdin = this.child?.stdin;
		if (!stdin || stdin.destroyed || this.exited) {
			throw new ChildDiedError("stdin unavailable");
		}
		const ok = stdin.write(JSON.stringify(record) + "\n");
		if (!ok) {
			await new Promise<void>((resolve) => stdin.once("drain", () => resolve()));
		}
	}

	/** Always-on reader: byte-chunk LF splitter (never readline). An
	 *  oversized record (no LF within MAX_RECORD_BYTES) enters drop-until-LF
	 *  mode — its remainder (still huge, still LF-less) is discarded whole,
	 *  never parsed as a malformed record; parsing resumes at the next LF. */
	private onStdoutChunk(chunk: Buffer): void {
		let data = this.tail.length ? Buffer.concat([this.tail, chunk]) : chunk;
		if (this.dropping) {
			const idx = data.indexOf(0x0a);
			if (idx === -1) {
				this.diagnostics.droppedRecords++;
				this.log(`discarding oversized stdout remainder (${data.length} bytes, still no LF)`);
				this.tail = Buffer.alloc(0);
				return;
			}
			this.diagnostics.droppedRecords++;
			this.log(`dropped oversized stdout record (resuming at next LF)`);
			data = data.subarray(idx + 1);
			this.dropping = false;
		}
		let start = 0;
		while (true) {
			const idx = data.indexOf(0x0a, start);
			if (idx === -1) break;
			let line = data.subarray(start, idx);
			if (line.length > 0 && line[line.length - 1] === 0x0d) {
				line = line.subarray(0, line.length - 1);
			}
			if (line.length > 0) this.handleLine(line);
			start = idx + 1;
		}
		this.tail = data.subarray(start);
		if (this.tail.length > MAX_RECORD_BYTES) {
			this.diagnostics.droppedRecords++;
			this.log(`dropped oversized stdout record (${this.tail.length} bytes without LF)`);
			this.tail = Buffer.alloc(0);
			this.dropping = true;
		}
		// Bytes on the protocol pipe = the child is doing something — liveness.
		// At chunk END so record effects (openTools) are reflected in the same
		// heartbeat: a heartbeat written at chunk start would show open:0 while
		// a child tool runs (incremented later in this chunk) — the watchdog
		// would reap a legitimately-running tool on staleness.
		this.markAlive();
	}

	private handleLine(line: Buffer): void {
		let record: unknown;
		try {
			record = JSON.parse(line.toString("utf8"));
		} catch (err) {
			this.fatal(`malformed JSON record: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}
		if (!isRec(record)) {
			this.fatal("non-object JSON record on stdout");
			return;
		}
		this.routeRecord(record);
	}

	private routeRecord(r: Record<string, unknown>): void {
		const type = str(r.type);

		if (type === "response") {
			const id = typeof r.id === "string" ? r.id : null;
			if (id === null) {
				const cmd = str(r.command) || "?";
				const err = str(r.error);
				this.fatal(
					`response without id (command '${cmd}')${err ? `: ${err}` : ""} — malformed command or protocol break`,
				);
				return;
			}
			const entry = this.pending.get(id);
			if (!entry) {
				this.fatal(`response id '${id}' does not match any pending command`);
				return;
			}
			if (entry.settled) {
				this.diagnostics.lateResponses++;
				this.log(`late response for settled command '${entry.commandType}' (${id}) — ignored`);
				return;
			}
			entry.resolve(this.toCommandResponse(r));
			return;
		}

		if (type === "extension_ui_request") {
			this.handleUiRequest(r);
			return;
		}

		switch (type) {
			case "agent_start":
				this.opts.sink({ type: "AGENT_START" });
				return;
			case "agent_end":
				this.opts.sink({ type: "AGENT_END", willRetry: r.willRetry === true });
				return;
			case "agent_settled":
				// Run over — post-settle silence is not a stall (the stop ladder
				// owns shutdown; it is bounded and conversational on the pipe).
				// runOver (not just disarmStall): markAlive at chunk end would
				// otherwise re-arm the timer past this disarm.
				this.runOver = true;
				this.disarmStall();
				this.opts.sink({ type: "AGENT_SETTLED" });
				return;
			case "message_end":
				this.handleMessageEnd(r);
				return;
			case "message_update":
				// Deltas are never forwarded; keep only the cumulative usage.
				if (r.usage) this.lastUsage = r.usage;
				return;
			case "tool_execution_start":
				this.openTools++;
				this.armStall(); // suppressed while open — a tool may run silently
				this.opts.sink({ type: "TOOL_START", toolName: str(r.toolName) });
				return;
			case "tool_execution_end":
				this.openTools = Math.max(0, this.openTools - 1);
				this.armStall(); // re-armed if this was the last open tool
				this.opts.sink({
					type: "TOOL_END",
					toolName: str(r.toolName),
					isError: r.isError === true,
				});
				return;
			case "compaction_start":
			case "compaction_end":
				this.diagnostics.compactions++;
				return;
			case "auto_retry_start":
				this.diagnostics.autoRetries++;
				return;
			case "extension_error":
				this.log(
					`extension_error in child: ${str(r.extensionPath)} ${str(r.event)}: ${str(r.error)}`,
				);
				return;
			default:
				if (IGNORED_EVENT_TYPES.has(type)) return;
				// Unknown session event: logged, never fatal (forward compatibility).
				this.diagnostics.unknownEventTypes++;
				this.log(`unrecognized session event type '${type || "(none)"}' — ignored`);
				return;
		}
	}

	private toCommandResponse(r: Record<string, unknown>): CommandResponse {
		return {
			success: r.success === true,
			data: isRec(r.data) ? r.data : null,
			error: typeof r.error === "string" ? r.error : null,
		};
	}

	private handleMessageEnd(r: Record<string, unknown>): void {
		const m = isRec(r.message) ? r.message : null;
		if (!m || m.role !== "assistant") return;
		if (m.usage) this.lastUsage = m.usage;
		if (Array.isArray(m.content)) {
			const texts: string[] = [];
			for (const b of m.content) {
				if (isRec(b) && b.type === "text" && typeof b.text === "string") texts.push(b.text);
			}
			if (texts.length > 0) {
				let tail = texts.join("\n");
				if (tail.length > ASSISTANT_TAIL_CHARS) tail = tail.slice(tail.length - ASSISTANT_TAIL_CHARS);
				this.assistantTail = tail;
			}
		}
		this.opts.sink({
			type: "MESSAGE_END",
			stopReason: typeof m.stopReason === "string" ? m.stopReason : null,
			errorMessage: typeof m.errorMessage === "string" ? m.errorMessage : null,
		});
	}

	private handleUiRequest(r: Record<string, unknown>): void {
		const id = typeof r.id === "string" ? r.id : null;
		const method = str(r.method) || "?";
		const title = str(r.title);
		if (DIALOG_METHODS.has(method)) {
			// Headless child: a blocked dialog is a hang — auto-cancel, log.
			if (id) {
				this.write({ type: "extension_ui_response", id, cancelled: true }).catch(() => {
					/* child dying — the exit path reports it */
				});
				this.uiAutoCancelled++;
			}
			this.log(`auto-cancelled extension UI dialog '${method}' (${title || id || "no id"})`);
		} else {
			this.log(`extension UI notification '${method}' (${title}) — logged fire-and-forget`);
		}
		this.opts.sink({ type: "EXT_UI_REQUEST", method, title });
	}

	/** Well-defined protocol violations only. */
	private fatal(reason: string): void {
		if (this.fatalReason) return;
		this.runOver = true;
		this.disarmStall();
		this.fatalReason = reason;
		this.log(`PROTOCOL_FATAL: ${reason}`);
		for (const [id, e] of this.pending) {
			if (e.settled) continue;
			e.reject(new ProtocolFatalError(reason));
		}
		this.pending.clear();
		this.opts.sink({ type: "PROTOCOL_FATAL", reason });
	}

	private handleExit(code: number | null, signal: string | null): void {
		if (this.exited) return;
		this.runOver = true;
		this.disarmStall();
		this.exited = true;
		this.deadCode = code;
		this.deadSignal = signal;
		for (const [id, e] of this.pending) {
			if (e.settled) continue;
			e.reject(new ChildDiedError(`exited (code ${code}, signal ${signal})`));
		}
		this.pending.clear();
		this.opts.sink({ type: "CHILD_DEAD", code, signal });
	}

	private onStderrChunk(chunk: Buffer): void {
		if (chunk.length >= STDERR_TAIL_BYTES) {
			this.stderrChunks = [chunk.subarray(chunk.length - STDERR_TAIL_BYTES)];
			this.stderrBytes = STDERR_TAIL_BYTES;
			return;
		}
		this.stderrChunks.push(chunk);
		this.stderrBytes += chunk.length;
		while (this.stderrBytes > STDERR_TAIL_BYTES && this.stderrChunks.length > 1) {
			this.stderrBytes -= this.stderrChunks[0]!.length;
			this.stderrChunks.shift();
		}
	}
}
