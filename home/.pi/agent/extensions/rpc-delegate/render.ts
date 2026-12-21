/**
 * Tool result rendering (collapsed call line + expanded result card).
 */
import {
	getMarkdownTheme,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { Container, Markdown, Text, Spacer } from "@earendil-works/pi-tui";
import {
	formatDuration,
	isCollected,
	type DelegateStatus,
} from "./machine.ts";
import {
	RESULT_CAPS,
	capTail,
	capText,
	resultFacts,
	usageSummary,
	type RpcDelegateDetails,
} from "./result.ts";

/** Status → (theme color, glyph) — one entry per DelegateStatus. */
const STATUS_ICONS: Record<DelegateStatus, readonly [ThemeColor, string]> = {
	success: ["success", "✓"],
	running: ["dim", "⟳"],
	timeout: ["warning", "⏱"],
	aborted: ["warning", "⊘"],
	error: ["error", "✗"],
};

export function renderCall(args: any, theme: any) {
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
}

export function renderResult(result: any, { expanded }: { expanded?: boolean }, theme: any) {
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
			container.addChild(new Markdown(capText(d.assistantTextTail, RESULT_CAPS.assistant), 0, 0, getMarkdownTheme()));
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
					container.addChild(new Markdown(capText(art.content, RESULT_CAPS.artifact), 0, 0, getMarkdownTheme()));
				}
			}
		}

		const facts = resultFacts(d);
		const runFacts = facts.filter((f) => f.group === "run");
		if (runFacts.length > 0) {
			container.addChild(new Spacer(1));
			container.addChild(
				new Text(
					theme.fg("muted", `─── Run (${runFacts.map((f) => `${f.label}: ${f.value}`).join(" · ")}) ───`),
					0,
					0,
				),
			);
		}
		const activityFacts = facts.filter((f) => f.group === "activity");
		if (activityFacts.length > 0) {
			container.addChild(
				new Text(
					theme.fg("dim", activityFacts.map((f) => `${f.label}: ${f.value}`).join(" · ")),
					0,
					0,
				),
			);
		}
		const usageFacts = facts.filter((f) => f.group === "usage");
		if (usageFacts.length > 0) {
			container.addChild(
				new Text(
					theme.fg("dim", `usage: ${usageFacts.map((f) => `${f.label}: ${f.value}`).join(" · ")}`),
					0,
					0,
				),
			);
		}
		if (d.lastAssistantError && !d.summary.includes(d.lastAssistantError)) {
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Child error ───"), 0, 0));
			container.addChild(new Text(theme.fg("error", capTail(d.lastAssistantError, RESULT_CAPS.stderr)), 0, 0));
		}
		if (d.stderr && !d.summary.includes(d.stderr.trim())) {
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Stderr tail ───"), 0, 0));
			container.addChild(new Text(theme.fg("error", capTail(d.stderr, RESULT_CAPS.stderr)), 0, 0));
		}
		if (d.status !== "success" && d.logs.length > 0) {
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Diagnostics ───"), 0, 0));
			container.addChild(
				new Text(
					theme.fg("dim", capTail(d.logs.slice(-10).join("\n"), RESULT_CAPS.diagnostics)),
					0,
					0,
				),
			);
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
}
