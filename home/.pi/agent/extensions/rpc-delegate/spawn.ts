/**
 * Child spawn plumbing: binary/path resolution, child argv, prompt temp file,
 * self-load and codemode warnings.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveNodeBinary } from "./transport.ts";

const EXEC_DIR = process.env.RPC_DELEGATE_DIR ?? path.dirname(fileURLToPath(import.meta.url));
export const WATCHDOG = path.join(EXEC_DIR, "watchdog.mjs");

/** Resolve the pi binary (must run inside
 *  the pi process — process.argv points at pi here). Re-resolved per
 *  delegation (never cached at startup): the node binary can vanish
 *  under a long-lived parent (`brew upgrade node` deletes the Cellar
 *  realpath) — resolveNodeBinary re-checks existence per call. */
export function resolvePiBinary(): { command: string; args: string[] } {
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

/** Prompt temp file: 0600, path derived from sessionId so both the settle
 *  path here and the external watchdog can locate it without threading a new
 *  field through machine.ts / transport.ts. */
export function agentPromptPath(sessionId: string): string {
	return path.join(os.tmpdir(), `rpc-delegate-prompt-${sessionId}.md`);
}

export function writeAgentPromptFile(sessionId: string, prompt: string): string {
	const p = agentPromptPath(sessionId);
	fs.writeFileSync(p, prompt, { encoding: "utf8", mode: 0o600 });
	return p;
}

/** Expand a leading ~ and resolve relative paths so parent mkdir and child
 *  --session-dir agree regardless of process cwd. */
function normalizeDirInput(p: string): string {
	const trimmed = p.trim();
	if (trimmed === "~") return os.homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return path.resolve(os.homedir(), trimmed.slice(2));
	}
	return path.resolve(trimmed);
}

/** Dedicated directory for persisted child transcripts — isolated from the
 *  user's normal pi session store (never mixed into `/resume`). Uses pi's
 *  own cwd-slug grouping under the dedicated root so projects stay separate.
 *  The extension never deletes these files. Override root for tests/ops. */
export function delegateSessionDir(cwd: string): string {
	const override = process.env.RPC_DELEGATE_SESSION_DIR?.trim();
	const agentDir = normalizeDirInput(
		process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent"),
	);
	const base = override ? normalizeDirInput(override) : path.join(agentDir, "rpc-delegate-sessions");
	// Mirror pi's getDefaultSessionDirPath: leading separator stripped,
	// remaining path separators/colons -> '-', wrapped in '--'.
	const resolved = path.resolve(cwd);
	const slug = `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return path.join(base, slug);
}

export function ensureDelegateSessionDir(cwd: string): string {
	const dir = delegateSessionDir(cwd);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	// mkdir mode applies only on creation; re-assert private dir on reuse.
	fs.chmodSync(dir, 0o700);
	return dir;
}

export function childArgs(input: {
	sessionId: string;
	workingDir: string;
	provider: string | null;
	model: string | null;
	tools: string[] | null;
	extensions: string[] | null;
	agentPrompt: string | null;
	persistSession: boolean;
}): string[] {
	// Spawn flags: --no-extensions disables discovery while explicit
	// --extension paths still load; persistSession saves JSONL in the
	// dedicated directory, while false opts into ephemeral --no-session;
	// --name tags the child for debugging; provider/model are pinned when
	// supplied.
	const args = ["--mode", "rpc", "--no-extensions", "--name", input.sessionId];
	if (input.persistSession) {
		args.push("--session-dir", ensureDelegateSessionDir(input.workingDir));
	} else {
		args.push("--no-session");
	}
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

/** Simple advisory warning for the one unambiguous footgun: the built-in
 *  codemode extension is loaded, `tools` is a plain list, and it omits
 *  `codemode`. Delta/glob tool syntax and the reverse case (selecting
 *  codemode without the extension) are left to the child. */
export function codemodeWarning(
	extensions: string[] | null,
	tools: string[] | null,
): string | null {
	const builtinLoaded = (extensions ?? []).some((e) => e.trim() === CODEMODE_BUILTIN);
	if (!builtinLoaded || tools === null) return null;
	const entries = tools.map((t) => t.trim());
	if (entries.some((e) => e.startsWith("+") || e.startsWith("-"))) return null;
	if (entries.includes("codemode")) return null;
	return `⚠ extensions loads "${CODEMODE_BUILTIN}" but tools is a plain list without "codemode" — the child will not have the codemode tool`;
}

/** Warn-not-block: an `extensions` entry that resolves to this very extension
 *  re-enables delegation in the child — a deliberate choice (the bash
 *  sub-spawn route was never blocked; the depth budget still bounds it).
 *  Catch the honest mistake; never reject. */
export function selfLoadWarnings(extensions: string[], cwdForRelative: string): string[] {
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

