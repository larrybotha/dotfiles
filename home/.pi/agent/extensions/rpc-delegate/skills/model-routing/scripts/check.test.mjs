#!/usr/bin/env node
/**
 * Telemetry lint tests for check.mjs — run with:
 *   node scripts/check.test.mjs
 *
 * Exercises the soft-key adoption window and the modelSource value domain
 * against a fixture JSONL. The real telemetry log is never touched.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	FAILURE_CLASSES,
	FAILURE_PATTERNS,
	PROBE_CLASSES,
	matchFailureClass,
} from './classes.mjs';

const SCRIPT = fileURLToPath(new URL("./check.mjs", import.meta.url));

function baseRow() {
	return {
		ts: "2024-01-01T00:00:00Z",
		source: "rpc-delegate",
		provider: "p",
		model: "m",
		stopReason: "stop",
		artifactOk: true,
		artifactPolicy: "stopReason",
		failureClass: null,
		stallHit: false,
		tokensIn: null,
		tokensOut: null,
		costUsd: null,
		runSecs: null,
		note: "",
	};
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpc-check-test-"));
try {
	const log = path.join(dir, "telemetry.jsonl");
	const rows = [
		baseRow(), // legacy: no modelSource/agent yet
		{ ...baseRow(), modelSource: "pinned", agent: "scout" }, // adoption row
		baseRow(), // post-adoption, both keys missing -> problems
		{ ...baseRow(), modelSource: "bogus", agent: "x" }, // bad domain -> problem
	];
	fs.writeFileSync(log, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

	const res = spawnSync(
		process.execPath,
		[SCRIPT, "--lint", "--telemetry", log],
		{ encoding: "utf8" },
	);
	const out = `${res.stdout}\n${res.stderr}`;

	assert.equal(res.status, 1, `expected lint problems, got status ${res.status}\n${out}`);
	assert.match(out, /missing key\(s\) modelSource/);
	assert.match(out, /modelSource must be "pinned", "registry", or "default" \(got "bogus"\)/);
	// Adoption-window semantics: the legacy first row is summarized, not flagged.
	assert.match(out, /legacy rows .*modelSource=1/);

	// RPC_DELEGATE_TELEMETRY env override is honored (shared with writer).
	const envLog = path.join(dir, "env-telemetry.jsonl");
	const envRows = [
		baseRow(),
		{ ...baseRow(), fallbackFrom: "old-model", totalCostUsd: 0.1 }, // removed writer fields stay optional
		{ ...baseRow(), codemodeEnabled: false, codemodeUsed: null, codemodeErrors: null },
	];
	fs.writeFileSync(envLog, `${envRows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
	const envRes = spawnSync(process.execPath, [SCRIPT, "--lint"], {
		encoding: "utf8",
		env: { ...process.env, RPC_DELEGATE_TELEMETRY: envLog },
	});
	const envOut = `${envRes.stdout}\n${envRes.stderr}`;
	assert.equal(envRes.status, 0, `expected clean lint via env override, got ${envRes.status}\n${envOut}`);
	assert.match(envOut, /telemetry rows: 3/);

	// Failure-class parity: one ordered pattern list drives both routes.
	for (const entry of FAILURE_PATTERNS) {
		assert.ok(FAILURE_CLASSES.includes(entry.cls), `pattern class ${entry.cls} must be in FAILURE_CLASSES`);
	}
	const samples = {
		'access-403': 'Error: Model access is disabled',
		'endpoint-410': '410: endpoint unavailable',
		'free-tier-403': 'FreeTierError: free tier only',
		'param-400': 'request does not support parameter reasoningEffort',
		'unavailable-400': 'Model is unavailable',
	};
	assert.deepEqual([...PROBE_CLASSES].sort(), Object.keys(samples).sort());
	for (const cls of PROBE_CLASSES) {
		const sample = samples[cls];
		assert.equal(matchFailureClass(sample, { probe: true }), cls, `probe route: ${cls}`);
		assert.equal(matchFailureClass(sample), cls, `delegation route: ${cls}`);
	}
	assert.equal(matchFailureClass('Failed to spawn RPC child: spawn node ENOENT'), 'spawn-enoent');
	assert.equal(matchFailureClass('Failed to spawn RPC child: spawn node ENOENT', { probe: true }), null);
	assert.equal(matchFailureClass('400: thinking.type.disabled requires adaptive'), 'thinking-map-400');
	assert.equal(matchFailureClass('400: thinking.type.disabled requires adaptive', { probe: true }), null);
	console.log("✓ check.mjs: modelSource soft-key adoption + value domain + telemetry env override + class parity");
} finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
