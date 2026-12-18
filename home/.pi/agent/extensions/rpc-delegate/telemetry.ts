/**
 * Telemetry writer: one JSONL row shape, null-masked facts, secret redaction.
 */
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { isCollected } from "./machine.ts";
import type { RpcDelegateDetails } from "./result.ts";

/** Where the resolved (provider, model) pair came from — telemetry fact. */
export type ModelSource = "pinned" | "registry" | "default";

const TELEMETRY_PATH =
	process.env.RPC_DELEGATE_TELEMETRY ??
	fileURLToPath(new URL("./telemetry.jsonl", import.meta.url));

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

/** One JSONL row shape per rpc_delegate_task return — terminal or
 *  param-rejected. Fact capture only — never read for routing; no task
 *  text logged; best-effort. Rejected rows use the blank-details null
 *  skeleton, so run facts mask to null through the same `?? null` path.
 *  `modelSource` / `agent` are required meta fields: a call site cannot
 *  forget them. On resolution-failure rejections both are null (no model
 *  was resolved — never `"default"`). */
export function appendTelemetryRow(
	d: RpcDelegateDetails,
	meta: {
		archetype: string | null;
		artifactPolicy: string;
		kind?: "rejected";
		depth: number;
		parentSessionId: string | null;
		modelSource: ModelSource | null;
		agent: string | null;
	},
	path = TELEMETRY_PATH,
): void {
	try {
		const row = {
			ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
			source: "rpc-delegate",
			depth: meta.depth,
			parentSessionId: meta.parentSessionId,
			archetype: meta.archetype,
			modelSource: meta.modelSource,
			agent: meta.agent,
			provider: d.provider ?? null,
			model: d.childModelId ?? null,
			stopReason: d.stopReason ?? null,
			stallHit: d.stallHit ?? false,
			failureClass: d.failureClass ?? null,
			tokensIn: d.usage?.tokens?.input ?? null,
			tokensOut: d.usage?.tokens?.output ?? null,
			costUsd: typeof d.usage?.cost === "number" ? d.usage.cost : null,
			runSecs: d.runDurationMs == null ? null : Math.round(d.runDurationMs / 1000),
			artifactOk:
				d.artifacts.length > 0 ? d.artifacts.every(isCollected) : null,
			artifactPolicy: meta.artifactPolicy,
			// On failures the note must be self-describing — F12: 15 of 18
			// flagged rows logged an empty note (provider errors leave
			// failureDetail null; the text lives in lastAssistantError/stderr)
			// and made the `other` bucket unclassifiable post-hoc.
			note:
				meta.kind === "rejected"
					? `rejected: ${noteText([d.failureDetail])}`
					: noteText([d.failureDetail, d.lastAssistantError, d.stderr]),
		};
		fs.appendFileSync(path, `${JSON.stringify(row)}\n`, "utf8");
	} catch {
		/* telemetry is best-effort — never fail a delegation for it */
	}
}

