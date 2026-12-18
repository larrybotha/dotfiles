#!/usr/bin/env node
/**
 * External orphan watchdog for the rpc-delegate extension. Direct
 * child_process.spawn does not kill the child when
 * the parent pi is SIGKILLed — this detached process holds the contract:
 *
 *   node watchdog.mjs <parentPid> <childPid> <deadlineEpochMs> [pollMs]
 *
 * - child dies (normal end, ladder kill) → exit quietly (prompt temp file unlinked);
 * - parent dies (SIGKILL skips every cleanup path) → TERM the child's
 *   process group, then KILL after a short grace;
 * - hard deadline passes (run hard cap + grace — the parent hung past its
 *   own timeout + margin) → same TERM/KILL.
 *
 * Spawned detached + unref'd so it survives the parent's death; it must
 * never outlive the child it guards.
 */
import * as fs from "node:fs";

const [parentPid, childPid, deadlineMs, pollMsArg] = process.argv.slice(2).map(Number);
const pollMs = Number.isFinite(pollMsArg) && pollMsArg > 0 ? pollMsArg : 5000;

function alive(pid) {
	if (!Number.isFinite(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err.code === "EPERM"; // exists, just not ours
	}
}

/** Prompt temp file path, passed explicitly by the transport via env (keeps
 *  the positional watchdog args stable) — the watchdog removes it on
 *  orphan/not-settled exits. */
const promptPath = process.env.RPC_DELEGATE_PROMPT_PATH || null;

function cleanupPromptFile() {
	if (!promptPath) return;
	try {
		fs.unlinkSync(promptPath);
	} catch {
		/* already gone */
	}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function termGroup() {
	try {
		process.kill(-childPid, "SIGTERM");
	} catch {
		/* already gone */
	}
	const hard = Date.now() + 5000;
	while (Date.now() < hard) {
		if (!alive(childPid)) return;
		await sleep(250);
	}
	try {
		process.kill(-childPid, "SIGKILL");
	} catch {
		/* already gone */
	}
}

async function main() {
	for (;;) {
		if (!alive(childPid)) {
			cleanupPromptFile();
			return;
		}
		if (!alive(parentPid) || Date.now() >= deadlineMs) break;
		await sleep(pollMs);
	}
	await termGroup();
	cleanupPromptFile();
}

main().catch(() => {
	cleanupPromptFile();
	process.exit(0);
});
