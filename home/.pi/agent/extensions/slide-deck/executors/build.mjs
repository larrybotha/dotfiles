#!/usr/bin/env node
/**
 * Build executor — copies templates/sidebar-deck.html, injects the deck
 * content, writes the output file. Replaces the manual agent copy step.
 *
 * In:  JSON on stdin — { title, subtitle, navHtml, slidesHtml, outPath }
 *      (deck content is large — stdin, not argv: ARG_MAX-safe)
 * Out: one-line JSON on stdout —
 *      { ok: true,  outPath, slideCount, bytes }
 *    | { ok: false, error }
 * Contract: exit 0 on both shapes (failure is data); parse/IO problems are
 * reported as ok:false, never a crash.
 *
 * Template resolved relative to this script (executors/../templates/),
 * overridable with SLIDE_DECK_TEMPLATE. Template anchors (stable contract):
 *   DECK_TITLE / DECK_SUBTITLE placeholders  — replaced everywhere
 *   <div class="nav-list" id="navList">      — navHtml inserted after
 *   <div class="main" id="mainContent">       — slidesHtml inserted after
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const out = (o) => {
	process.stdout.write(JSON.stringify(o) + "\n");
};

/** Escape plain text for HTML text content/attribute contexts. */
function escapeHtml(s) {
	return String(s)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

try {
	const input = JSON.parse(readFileSync(0, "utf8"));
	const { title, subtitle, navHtml, slidesHtml, outPath, overwrite } = input;
	if (!title || !subtitle || !navHtml || !slidesHtml || !outPath) {
		out({ ok: false, error: "build.mjs: missing title/subtitle/navHtml/slidesHtml/outPath" });
		process.exit(0);
	}
	const templatePath = resolve(
		process.env.SLIDE_DECK_TEMPLATE ?? resolve(here, "..", "templates", "sidebar-deck.html"),
	);

	let template;
	try {
		template = readFileSync(templatePath, "utf8");
	} catch (e) {
		out({ ok: false, error: `build.mjs: cannot read template ${templatePath}: ${e.message}` });
		process.exit(0);
	}

	// Anchor/placeholder checks — a changed template is a contract break,
	// reported up front.
	const NAV_ANCHOR = '<div class="nav-list" id="navList">';
	const MAIN_ANCHOR = '<div class="main" id="mainContent">';
	for (const anchor of [NAV_ANCHOR, MAIN_ANCHOR]) {
		if (!template.includes(anchor)) {
			out({ ok: false, error: `build.mjs: template ${templatePath} missing anchor ${anchor}` });
			process.exit(0);
		}
	}
	for (const placeholder of ["DECK_TITLE", "DECK_SUBTITLE"]) {
		if (!template.includes(placeholder)) {
			out({ ok: false, error: `build.mjs: template ${templatePath} missing ${placeholder} placeholder` });
			process.exit(0);
		}
	}

	// Single-pass replacement over the template only: content containing
	// `$` patterns, the other placeholder, or an anchor string is inserted
	// literally and never re-scanned.
	const PLACEHOLDER_RE = /DECK_(?:TITLE|SUBTITLE)|<div class="(?:nav-list|main)" id="(?:navList|mainContent)">/g;
	const html = template.replace(PLACEHOLDER_RE, (m) => {
		switch (m) {
			case "DECK_TITLE":
				return escapeHtml(title);
			case "DECK_SUBTITLE":
				return escapeHtml(subtitle);
			case NAV_ANCHOR:
				return `${NAV_ANCHOR}\n${navHtml}`;
			case MAIN_ANCHOR:
				return `${MAIN_ANCHOR}\n${slidesHtml}`;
			default:
				return m;
		}
	});

	// Count from the submitted slides (the template's HTML-comment placeholders
	// are not slides — validate.py parses with html5lib, which ignores comments)
	const slideCount =
		(slidesHtml.match(/<div[^>]*class="[^"]*\bslide\b[^"]*"/g) || []).length;

	// Silent-overwrite guard: an existing foreign file is never replaced
	// without the caller's explicit overwrite (the tool layer computes it)
	const outAbs = resolve(outPath);
	if (existsSync(outAbs) && !overwrite) {
		out({
			ok: false,
			error: `output exists: ${outAbs} — pass overwrite:true to replace it (a foreign file is never silently overwritten)`,
		});
		process.exit(0);
	}

	mkdirSync(dirname(outAbs), { recursive: true });
	writeFileSync(outAbs, html);

	out({ ok: true, outPath: outAbs, slideCount, bytes: Buffer.byteLength(html) });
} catch (e) {
	out({ ok: false, error: `build.mjs: ${e.message}` });
}
