/**
 * Result projection: machine context/evidence → RpcDelegateDetails, one
 * fact list for text + TUI, and static re-delegate guidance.
 */
import { matchFailureClass } from "./skills/model-routing/scripts/classes.mjs";
import {
	formatDuration,
	isCollected,
	runDurationMs,
	statusOf,
	summaryForSnapshot,
	totalDurationMs,
	type ArtifactEntry,
	type DelegateStatus,
	type RpcContext,
	type SessionStatsData,
} from "./machine.ts";

export interface RpcDelegateDetails {
	status: DelegateStatus;
	sessionId: string;
	/** Whether the caller requested a persisted child session JSONL. */
	persistSession: boolean;
	childSessionId: string | null;
	/** Handshake-reported session path (dedicated delegate session dir). */
	childSessionFile: string | null;
	/** Verified after child shutdown; null when no path / not checked. */
	childSessionFileExists: boolean | null;
	childModelId: string | null;
	/** Child provider as resolved (call-pinned or registry). */
	provider: string | null;
	childPid: number | null;
	childExit: number | null;
	childExitSignal: string | null;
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
	lastToolNames: string[];
	agentEndWillRetry: number;
	uiRequests: number;
	usage: SessionStatsData | null;
	/** Agent-run duration (prompt accepted → outcome decided) — pairs with
	 *  cost; null before run start / until the outcome is decided. */
	runDurationMs: number | null;
	/** Whole-delegation duration (BEGIN → terminal; ladders included). */
	totalDurationMs: number | null;
	deadlineHit: boolean;
	/** Stall detection fired (silent child) — distinct from the hard-cap deadline. */
	stallHit: boolean;
	failureDetail: string | null;
	/** Failure fact typing (never used for routing): thinking-map-400 /
	 *  access-403 / endpoint-410 / free-tier-403 / param-400 /
	 *  unavailable-400 / spawn-enoent / other. Null when no failure.
	 *  spawn-enoent = harness spawn failure (node/pi binary missing) —
	 *  never a model failure; the skill excludes it from re-rank stats. */
	failureClass: string | null;
	protoFatal: string | null;
	rejected?: string;
}

/** Classify a terminal failure from every
 *  textual surface we hold. Never used for routing. Patterns are
 *  single-sourced in ./skills/model-routing/scripts/classes.mjs. */
function classifyFailure(d: {
	status: DelegateStatus;
	failureDetail: string | null;
	stderr: string;
	lastAssistantError: string | null;
}): string | null {
	if (!/^(error|timeout|aborted)$/.test(d.status)) return null;
	const hay = `${d.failureDetail ?? ""}\n${d.stderr}\n${d.lastAssistantError ?? ""}`;
	return matchFailureClass(hay) ?? "other";
}

// ---------------------------------------------------------------------------
// Agent resolution
// ---------------------------------------------------------------------------

/** Single details projection: machine state + context (+ transport
 *  evidence) → RpcDelegateDetails. Rejections pass a blank initial context
 *  plus `opts.rejected` (null run facts mask through the same fields). */
export interface DetailsOptions {
	agentName?: string | null;
	rejected?: string;
}

export function toDetails(
	stateName: string,
	c: RpcContext,
	opts: DetailsOptions = {},
): RpcDelegateDetails {
	const ev = c.transport?.getEvidence();
	const assistantTextTail = ev?.assistantTextTail ?? "";
	const d: RpcDelegateDetails = {
		status: statusOf(stateName),
		sessionId: c.sessionId,
		persistSession: c.persistSession,
		childSessionId: c.childSessionId,
		childSessionFile: c.childSessionFile,
		childSessionFileExists: c.childSessionFileExists,
		childModelId: c.childModelId,
		provider: c.provider,
		childPid: c.childPid,
		childExit: c.childExit,
		childExitSignal: c.childExitSignal,
		promptDisposition: c.promptDisposition,
		stopReason: c.lastAssistantStopReason,
		lastAssistantError: c.lastAssistantError,
		task: c.task,
		agentPrompt: c.agentPrompt,
		agent: opts.agentName ?? null,
		artifacts: c.artifacts,
		summary: opts.rejected ?? summaryForSnapshot(stateName, c, assistantTextTail),
		assistantTextTail,
		stderr: ev?.stderrTail ?? "",
		logs: ev?.logs ?? [],
		toolCalls: c.toolCalls,
		lastToolNames: c.lastToolNames,
		agentEndWillRetry: c.agentEndWillRetry,
		uiRequests: c.uiRequests,
		usage: c.usage,
		runDurationMs: runDurationMs(c),
		totalDurationMs: totalDurationMs(c),
		deadlineHit: c.deadlineHit,
		stallHit: c.stallHit,
		failureDetail: opts.rejected ?? c.failureDetail,
		protoFatal: c.protoFatal,
		failureClass: null,
		...(opts.rejected ? { rejected: opts.rejected } : {}),
	};
	d.failureClass = opts.rejected ? null : classifyFailure(d);
	if (!opts.rejected && /^(error|timeout|aborted)$/.test(d.status)) {
		d.summary = enrichFailureSummary(d);
		if (d.failureDetail !== null || d.status === "error") d.failureDetail = d.summary;
	}
	return d;
}

/** Append concrete child evidence (assistant error, stderr tail, non-zero
 *  exit/signal) to a failure summary verbatim when the base failure text does
 *  not already contain it. Caps only via the existing stderr tail cap. */
function enrichFailureSummary(d: RpcDelegateDetails): string {
	let text = d.summary;
	const append = (section: string, raw: string) => {
		if (!raw.trim() || text.includes(raw.trim())) return;
		text += `\n\n${section}:\n${raw}`;
	};
	if (d.lastAssistantError) append("Child error", d.lastAssistantError);
	if (d.stderr) append("Child stderr", capTail(d.stderr, RESULT_CAPS.stderr));
	const exitMissing =
		d.childExit !== null &&
		d.childExit !== 0 &&
		!new RegExp(`\\bexit\\s+${d.childExit}\\b`).test(text);
	if (exitMissing) {
		const sig = d.childExitSignal ? `, signal ${d.childExitSignal}` : "";
		text += `\n\nChild exit: code ${d.childExit}${sig}`;
	} else if (d.childExitSignal && !text.includes(d.childExitSignal)) {
		text += `\n\nChild exit: signal ${d.childExitSignal}`;
	}
	return text;
}

export const RESULT_CAPS = {
	stderr: 1000,
	diagnostics: 1000,
	assistant: 2000,
	artifact: 2000,
} as const;

export function capText(text: string, cap: number): string {
	return text.length > cap ? `${text.slice(0, cap)}…` : text;
}

export function capTail(text: string, cap: number): string {
	return text.length > cap ? text.slice(-cap) : text;
}

/** Raw usage/duration numbers shared by the text result and the TUI
 *  renderer — one source for the token/cost extraction. */
export function usageSummary(d: RpcDelegateDetails): {
	tokens: number;
	costUsd: number | null;
	runMs: number | null;
	totalMs: number | null;
} {
	return {
		tokens: d.usage?.tokens?.totalTokens ?? d.usage?.tokens?.total ?? 0,
		costUsd: typeof d.usage?.cost === "number" ? d.usage.cost : null,
		runMs: d.runDurationMs,
		totalMs: d.totalDurationMs,
	};
}

export type ResultFactGroup = "run" | "activity" | "usage";
export interface ResultFact {
	key: string;
	group: ResultFactGroup;
	label: string;
	value: string;
}

/** One fact list for both the text result and the TUI renderer. */
export function resultFacts(d: RpcDelegateDetails): ResultFact[] {
	const facts: ResultFact[] = [];
	const add = (group: ResultFactGroup, key: string, label: string, value: string) => {
		facts.push({ group, key, label, value });
	};
	if (d.agent) add("run", "agent", "agent", d.agent);
	if (d.promptDisposition) add("run", "disposition", "disposition", d.promptDisposition);
	if (d.stopReason) add("run", "stopReason", "stop reason", d.stopReason);
	if (d.failureClass) add("run", "failureClass", "failure class", d.failureClass);
	if (d.stallHit) add("run", "stall", "stall", "cancelled");
	if (d.deadlineHit) add("run", "deadline", "deadline", "hit");
	if (d.childExit !== null) add("run", "childExit", "child exit", String(d.childExit));
	if (d.childExitSignal) add("run", "childExitSignal", "child signal", d.childExitSignal);
	if (d.childSessionFile) {
		const suffix = d.childSessionFileExists === false ? " (not written)" : "";
		add("run", "sessionFile", "session file", `${d.childSessionFile}${suffix}`);
	} else if (d.persistSession) {
		add("run", "sessionFile", "session file", "unavailable (requested)");
	}
	if (d.childModelId) add("run", "model", "model", d.childModelId);
	if (d.provider) add("run", "provider", "provider", d.provider);

	if (d.toolCalls > 0) add("activity", "toolCalls", "tool calls", String(d.toolCalls));
	if (d.lastToolNames.length > 0) add("activity", "lastTools", "last tools", d.lastToolNames.join(", "));
	if (d.agentEndWillRetry > 0) add("activity", "retries", "retry-continue ends", String(d.agentEndWillRetry));
	if (d.uiRequests > 0) add("activity", "ui", "UI requests (auto-handled)", String(d.uiRequests));

	const u = usageSummary(d);
	if (d.usage || u.costUsd !== null) {
		add("usage", "tokens", "tokens", u.tokens ? `${u.tokens.toLocaleString()} tokens` : "tokens unavailable");
		if (u.costUsd !== null) add("usage", "cost", "cost", `$${u.costUsd.toFixed(4)}`);
	}
	if (u.runMs !== null) add("usage", "run", "run", formatDuration(u.runMs));
	if (u.totalMs !== null) add("usage", "total", "total", formatDuration(u.totalMs));
	return facts;
}

export function buildResultText(d: RpcDelegateDetails): string {
	const facts = resultFacts(d);
	const byGroup = (group: ResultFactGroup) => facts.filter((f) => f.group === group);
	let text = `## rpc_delegate_task — ${d.status}\n\n${d.summary}`;

	if (d.promptDisposition === "queued") {
		text += `\n\nNote: disposition was "queued" — unexpected on a one-shot child (no prior run).`;
	}

	const runFacts = byGroup("run");
	if (runFacts.length > 0) {
		text += `\n\n### Run\n`;
		for (const f of runFacts) text += `\n- ${f.label}: ${f.value}`;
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

	const activityFacts = byGroup("activity");
	if (activityFacts.length > 0) {
		text += `\n\n### Child activity\n\n${activityFacts.map((f) => `${f.label}: ${f.value}`).join(" · ")}`;
	}

	const usageFacts = byGroup("usage");
	if (usageFacts.length > 0) {
		text += `\n\n### Usage\n\n${usageFacts.map((f) => `${f.label}: ${f.value}`).join(" · ")}`;
	}

	if (d.lastAssistantError && !d.summary.includes(d.lastAssistantError)) {
		text += `\n\n### Child error\n\n\`\`\`\n${capTail(d.lastAssistantError, RESULT_CAPS.stderr)}\n\`\`\``;
	}

	if (d.stderr && !d.summary.includes(d.stderr.trim())) {
		text += `\n\n### Stderr tail\n\n\`\`\`\n${capTail(d.stderr, RESULT_CAPS.stderr)}\n\`\`\``;
	}

	if (d.status !== "success" && d.logs.length > 0) {
		const tail = capTail(d.logs.slice(-10).join("\n"), RESULT_CAPS.diagnostics);
		text += `\n\n### Diagnostics\n\n\`\`\`\n${tail}\n\`\`\``;
	}

	return text;
}

/** Static guidance on a failed attempt (no automatic re-delegation: the
 *  caller re-delegates explicitly after choosing a model via the skill). */
export const RE_DELEGATE_GUIDANCE =
	"No automatic fallback was attempted. To re-delegate with an eligible model, see route.mjs --archetype \"<archetype>\" in the model-routing skill.";

export function attemptFailed(d: RpcDelegateDetails): boolean {
	if (d.status === "aborted" || d.status === "timeout") return false;
	if (d.failureClass === "spawn-enoent") return false;
	if (d.status === "error") return true;
	return d.artifacts.length > 0 && d.artifacts.some((a) => !isCollected(a));
}

