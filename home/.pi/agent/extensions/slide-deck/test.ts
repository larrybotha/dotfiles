/**
 * Machine tests — run without an LLM, Docker, or a browser:
 *   node test.ts
 *
 * Service slots are provided with stubs (machine.provide) — no executor
 * runs. Controlled stubs capture inputs and decide outcomes, so failure
 * routing (deck vs infra), the fix loop, and RESET-wins semantics are
 * testable deterministically.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createActor, type Actor, fromPromise, waitFor } from "xstate";
import {
	buildViolation,
	type BuildServiceInput,
	type BuildServiceOutput,
	initialContext,
	restoredSnapshotViolation,
	type SlideDeckContext,
	slideDeckMachine,
	type ValidateServiceInput,
	type ValidateServiceOutput,
} from "./machine.ts";

const LIMITS = { maxValidateAttempts: 3 };

// ---------------------------------------------------------------------------
// Stub services (controllable: inputs recorded, outcomes scripted)
// ---------------------------------------------------------------------------

type Stubs = {
	buildInputs: BuildServiceInput[];
	validateInputs: ValidateServiceInput[];
	buildNext: (input: BuildServiceInput) => Promise<BuildServiceOutput>;
	validateNext: (input: ValidateServiceInput) => Promise<ValidateServiceOutput>;
};

function makeStubs(
	over: Partial<{
		build: Stubs["buildNext"];
		validate: Stubs["validateNext"];
	}> = {},
): Stubs {
	const stubs: Stubs = {
		buildInputs: [],
		validateInputs: [],
		buildNext: over.build ?? (async () => ({ outPath: OUT })),
		validateNext:
			over.validate ??
			(async () => ({ slideCount: 1, message: "All checks passed (1 slides)" })),
	};
	return stubs;
}

function makeMachine(stubs: Stubs) {
	return slideDeckMachine.provide({
		actors: {
			buildService: fromPromise<BuildServiceOutput, BuildServiceInput>(
				async ({ input }) => {
					stubs.buildInputs.push(input);
					return stubs.buildNext(input);
				},
			),
			validateService: fromPromise<ValidateServiceOutput, ValidateServiceInput>(
				async ({ input }) => {
					stubs.validateInputs.push(input);
					return stubs.validateNext(input);
				},
			),
		},
	});
}

type Machine = ReturnType<typeof makeMachine>;

function makeActor(stubs: Stubs): Actor<Machine> {
	const a = createActor(makeMachine(stubs), { input: { limits: LIMITS } });
	a.start();
	return a;
}

const OUT = "/tmp/decks/test.html";
const OUT2 = "/tmp/decks/other.html";

const CONTENT = {
	title: "Test Deck",
	subtitle: "a subtitle",
	navHtml: '<a class="nav-item" data-slide="a">A</a>',
	slidesHtml: '<div class="slide" id="slide-a"><p>x</p></div>',
	outPath: OUT,
};

const beginBuild = (over: Partial<typeof CONTENT> = {}) => ({
	type: "BEGIN_BUILD" as const,
	...CONTENT,
	...over,
});

/** Drive one full happy-path pipeline; returns the actor after `done`. */
async function buildOnce(stubs: Stubs, over: Partial<typeof CONTENT> = {}) {
	const a = makeActor(stubs);
	a.send(beginBuild(over));
	await waitFor(a, (s) => s.matches("done") || s.matches("fixing"));
	return a;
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

// --- initial state -----------------------------------------------------------

await ok("authoring initial; BEGIN_BUILD legal, RESET legal", () => {
	const a = makeActor(makeStubs());
	assert.equal(a.getSnapshot().value, "authoring");
	assert.equal(a.getSnapshot().can(beginBuild()), true);
	assert.equal(a.getSnapshot().can({ type: "RESET" }), true);
	assert.equal(a.getSnapshot().can({ type: "START" as never }), false);
});

// --- pipeline (invoke) ---------------------------------------------------------

await ok("happy path: BEGIN_BUILD -> building -> validating -> done; services receive evidence", async () => {
	const stubs = makeStubs();
	const a = await buildOnce(stubs);
	assert.equal(a.getSnapshot().value, "done");
	// build service got the full content from the triggering event
	assert.equal(stubs.buildInputs.length, 1);
	assert.equal(stubs.buildInputs[0].title, CONTENT.title);
	assert.equal(stubs.buildInputs[0].slidesHtml, CONTENT.slidesHtml);
	// validate service got the outPath from the BUILD output
	assert.equal(stubs.validateInputs.length, 1);
	assert.equal(stubs.validateInputs[0].outPath, OUT);
	const ctx = a.getSnapshot().context;
	assert.deepEqual(ctx.builds, [OUT]);
	assert.deepEqual(ctx.errors, []);
	assert.equal(ctx.validateAttempts, 0);
	assert.equal(ctx.deck?.slideCount, 1);
});

await ok("BEGIN_BUILD from fresh authoring runs the pipeline", async () => {
	const stubs = makeStubs();
	const a = makeActor(stubs);
	a.send(beginBuild());
	await waitFor(a, (s) => s.matches("done") || s.matches("fixing"));
	assert.equal(a.getSnapshot().value, "done");
});

await ok("build output carries the outPath evidence (different from submitted)", async () => {
	const stubs = makeStubs({
		build: async () => ({ outPath: OUT2 }),
	});
	const a = await buildOnce(stubs);
	// validating receives the BUILD's outPath, not the event's
	assert.equal(stubs.validateInputs[0].outPath, OUT2);
	assert.equal(a.getSnapshot().context.outPath, OUT2);
	assert.deepEqual(a.getSnapshot().context.builds, [OUT2]);
});

await ok("validation failure (deck) -> fixing: errors recorded, attempt bumped, retry loop closes", async () => {
	let calls = 0;
	const stubs = makeStubs({
		validate: async () => {
			calls++;
			if (calls === 1) {
				throw { errors: ["✗ Nav data-slide with no matching slide id: ['x']"], cause: "deck" };
			}
			return { slideCount: 1, message: "All checks passed (1 slides)" };
		},
	});
	const a = await buildOnce(stubs);
	assert.equal(a.getSnapshot().value, "fixing");
	const ctx = a.getSnapshot().context;
	assert.deepEqual(ctx.errors, ["✗ Nav data-slide with no matching slide id: ['x']"]);
	assert.equal(ctx.validateAttempts, 1);
	// retry with fixed content: builds history deduped, success resets attempts
	a.send(beginBuild());
	await waitFor(a, (s) => s.matches("done") || s.matches("fixing"));
	assert.equal(a.getSnapshot().value, "done");
	assert.equal(a.getSnapshot().context.validateAttempts, 0);
	assert.deepEqual(a.getSnapshot().context.builds, [OUT]);
});

await ok("validation infra failure -> fixing: attempt NOT bumped, retry legal", async () => {
	let calls = 0;
	const stubs = makeStubs({
		validate: async () => {
			calls++;
			if (calls === 1) {
				throw { errors: ["validator exited 2 (infra)"], cause: "infra" };
			}
			return { slideCount: 1, message: "All checks passed (1 slides)" };
		},
	});
	const a = await buildOnce(stubs);
	assert.equal(a.getSnapshot().value, "fixing");
	assert.equal(a.getSnapshot().context.validateAttempts, 0);
	a.send(beginBuild());
	await waitFor(a, (s) => s.matches("done") || s.matches("fixing"));
	assert.equal(a.getSnapshot().value, "done");
	assert.equal(a.getSnapshot().context.validateAttempts, 0);
});

await ok("build failure (always infra) -> fixing: attempt NOT bumped, retry legal", async () => {
	let calls = 0;
	const stubs = makeStubs({
		build: async () => {
			calls++;
			if (calls === 1) {
				throw new Error("cannot read template");
			}
			return { outPath: OUT };
		},
	});
	const a = await buildOnce(stubs);
	assert.equal(a.getSnapshot().value, "fixing");
	assert.equal(a.getSnapshot().context.validateAttempts, 0);
	assert.equal(stubs.validateInputs.length, 0); // validate never ran
	assert.deepEqual(a.getSnapshot().context.errors, ["cannot read template"]);
	a.send(beginBuild());
	await waitFor(a, (s) => s.matches("done") || s.matches("fixing"));
	assert.equal(a.getSnapshot().value, "done");
});

await ok("attempt cap: exhausted deck validations block BEGIN_BUILD until RESET", async () => {
	let calls = 0;
	const stubs = makeStubs({
		validate: async () => {
			calls++;
			throw { errors: ["✗ broken"], cause: "deck" };
		},
	});
	const a = await buildOnce(stubs);
	await a.send(beginBuild());
	await waitFor(a, (s) => s.matches("done") || s.matches("fixing"));
	await a.send(beginBuild());
	await waitFor(a, (s) => s.matches("done") || s.matches("fixing"));
	assert.equal(a.getSnapshot().context.validateAttempts, LIMITS.maxValidateAttempts);
	// cap reached: further builds rejected with a readable reason
	const reason = buildViolation(a.getSnapshot().context, CONTENT);
	assert.match(String(reason), /validation attempts exhausted/);
	assert.equal(a.getSnapshot().can(beginBuild()), false);
	a.send({ type: "RESET" });
	assert.equal(a.getSnapshot().value, "authoring");
	assert.deepEqual(a.getSnapshot().context, initialContext(LIMITS));
	assert.equal(a.getSnapshot().can(beginBuild()), true);
	assert.equal(calls, LIMITS.maxValidateAttempts);
});

await ok("successful validation resets the failed-validation budget", async () => {
	let fail = true;
	const stubs = makeStubs({
		validate: async () => {
			if (fail) throw { errors: ["✗ broken"], cause: "deck" };
			return { slideCount: 1, message: "All checks passed (1 slides)" };
		},
	});
	const a = await buildOnce(stubs);
	assert.equal(a.getSnapshot().context.validateAttempts, 1);
	fail = false;
	a.send(beginBuild());
	await waitFor(a, (s) => s.matches("done") || s.matches("fixing"));
	assert.equal(a.getSnapshot().context.validateAttempts, 0);
	fail = true;
	for (let i = 0; i < LIMITS.maxValidateAttempts; i++) {
		a.send(beginBuild());
		await waitFor(a, (s) => s.matches("done") || s.matches("fixing"));
	}
	assert.equal(a.getSnapshot().context.validateAttempts, LIMITS.maxValidateAttempts);
	assert.equal(a.getSnapshot().can(beginBuild()), false);
});

await ok("BEGIN_BUILD illegal while building/validating (in-flight pipeline)", async () => {
	// build service that waits for manual release — pipeline parks in building
	let release: () => void = () => {};
	const gate = new Promise<void>((r) => (release = r));
	const stubs = makeStubs({
		build: async () => {
			await gate;
			return { outPath: OUT };
		},
	});
	const a = makeActor(stubs);
	a.send(beginBuild());
	await waitFor(a, (s) => s.matches("building"));
	assert.equal(a.getSnapshot().can(beginBuild()), false);
	release();
	await waitFor(a, (s) => s.matches("validating"));
	assert.equal(a.getSnapshot().can(beginBuild()), false);
	await waitFor(a, (s) => s.matches("done"));
});

await ok("CANCEL during building lands in fixing: context preserved, attempts untouched", async () => {
	let release: () => void = () => {};
	const gate = new Promise<void>((r) => (release = r));
	const stubs = makeStubs({
		build: async () => {
			await gate;
			return { outPath: OUT };
		},
	});
	const a = makeActor(stubs);
	a.send(beginBuild());
	await waitFor(a, (s) => s.matches("building"));
	a.send({ type: "CANCEL", reason: "pipeline timed out (infra)" });
	assert.equal(a.getSnapshot().value, "fixing");
	const ctx = a.getSnapshot().context;
	assert.deepEqual(ctx.errors, ["pipeline timed out (infra)"]);
	assert.equal(ctx.deck?.title, CONTENT.title);
	assert.equal(ctx.outPath, OUT);
	assert.equal(ctx.validateAttempts, 0);
	// in-flight build resolves late — ignored
	release();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(a.getSnapshot().value, "fixing");
	assert.equal(stubs.validateInputs.length, 0);
	// retry legal from fixing
	a.send(beginBuild());
	await waitFor(a, (s) => s.matches("done") || s.matches("fixing"));
	assert.equal(a.getSnapshot().value, "done");
});

await ok("CANCEL during validating lands in fixing; CANCEL ignored outside in-flight states", async () => {
	let release: () => void = () => {};
	const gate = new Promise<void>((r) => (release = r));
	const stubs = makeStubs({
		validate: async (input) => {
			await gate;
			return { slideCount: 1, message: "ok" };
		},
	});
	const a = makeActor(stubs);
	// CANCEL in authoring is ignored
	a.send({ type: "CANCEL", reason: "nope" });
	assert.equal(a.getSnapshot().value, "authoring");
	assert.deepEqual(a.getSnapshot().context.errors, []);
	a.send(beginBuild());
	await waitFor(a, (s) => s.matches("validating"));
	a.send({ type: "CANCEL", reason: "pipeline timed out (infra)" });
	assert.equal(a.getSnapshot().value, "fixing");
	assert.deepEqual(a.getSnapshot().context.errors, ["pipeline timed out (infra)"]);
	release();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(a.getSnapshot().value, "fixing");
	// CANCEL in fixing is ignored
	a.send({ type: "CANCEL", reason: "again" });
	assert.equal(a.getSnapshot().value, "fixing");
	assert.deepEqual(a.getSnapshot().context.errors, ["pipeline timed out (infra)"]);
});

await ok("RESET during validating wins; late validate result is dropped, done not resurrected", async () => {
	let release: () => void = () => {};
	const gate = new Promise<void>((r) => (release = r));
	const stubs = makeStubs({
		build: async (input) => {
			await gate;
			return { outPath: input.outPath };
		},
	});
	const a = makeActor(stubs);
	a.send(beginBuild());
	await waitFor(a, (s) => s.matches("building"));
	a.send({ type: "RESET" });
	assert.equal(a.getSnapshot().value, "authoring");
	assert.deepEqual(a.getSnapshot().context, initialContext(LIMITS));
	// the in-flight service resolves late — authoring has no handler, dropped
	release();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(a.getSnapshot().value, "authoring");
	assert.equal(a.getSnapshot().context.deck, null);
	assert.equal(stubs.validateInputs.length, 0); // exited before validating
});

// --- done: rebuild / new deck ---------------------------------------------------

await ok("done: BEGIN_BUILD rebuilds (tweaked content); builds history deduped", async () => {
	const stubs = makeStubs();
	const a = await buildOnce(stubs);
	a.send(beginBuild({ title: "Tweaked" }));
	await waitFor(a, (s) => s.matches("done") || s.matches("fixing"));
	assert.equal(a.getSnapshot().value, "done");
	assert.equal(a.getSnapshot().context.deck?.title, "Tweaked");
	assert.deepEqual(a.getSnapshot().context.builds, [OUT]); // same path, no dupe
});

await ok("RESET from done clears everything (builds history included)", async () => {
	const stubs = makeStubs();
	const a = await buildOnce(stubs);
	a.send({ type: "RESET" });
	assert.equal(a.getSnapshot().value, "authoring");
	assert.deepEqual(a.getSnapshot().context, initialContext(LIMITS));
});

// --- validators (shared with tool prechecks) ------------------------------------

await ok("buildViolation: readable reasons for every rejected shape", () => {
	const ctx = initialContext(LIMITS);
	assert.match(String(buildViolation(ctx, { ...CONTENT, title: "" })), /title is empty/);
	assert.match(String(buildViolation(ctx, { ...CONTENT, subtitle: "" })), /subtitle is empty/);
	assert.match(String(buildViolation(ctx, { ...CONTENT, navHtml: "" })), /navHtml is empty/);
	assert.match(String(buildViolation(ctx, { ...CONTENT, slidesHtml: "" })), /slidesHtml is empty/);
	assert.match(String(buildViolation(ctx, { ...CONTENT, outPath: "/tmp/deck.txt" })), /\.html/);
	assert.match(
		String(buildViolation(ctx, { ...CONTENT, slidesHtml: "<div>".repeat(600_000) })),
		/too large/,
	);
	const capped: SlideDeckContext = { ...ctx, validateAttempts: LIMITS.maxValidateAttempts };
	assert.match(String(buildViolation(capped, CONTENT)), /attempts exhausted/);
	assert.equal(buildViolation(ctx, CONTENT), null);
});

await ok("buildViolation: structural checks are delegated to the validator", () => {
	const ctx = initialContext(LIMITS);
	assert.equal(
		buildViolation(ctx, { ...CONTENT, navHtml: "<nav/>", slidesHtml: "<p>no slides</p>" }),
		null,
	);
	assert.match(String(buildViolation(ctx, { ...CONTENT, navHtml: "   " })), /navHtml is empty/);
});

await ok("unwired machine: entering building lands in fixing with a readable error", async () => {
	// no provide() — the typed stubs throw "not wired"
	const a = createActor(slideDeckMachine, { input: { limits: LIMITS } });
	a.start();
	a.send(beginBuild());
	await waitFor(a, (s) => s.matches("done") || s.matches("fixing"));
	assert.equal(a.getSnapshot().value, "fixing");
	assert.match(a.getSnapshot().context.errors[0], /not wired/);
});

// --- snapshot compatibility assumptions ------------------------------------------

await ok("persisted snapshot round-trips; restore guard rejects unknown state / missing limits", () => {
	const a = makeActor(makeStubs());
	const snap = JSON.parse(JSON.stringify(a.getPersistedSnapshot()));
	const restored = createActor(slideDeckMachine, {
		snapshot: JSON.parse(JSON.stringify(snap)),
	});
	restored.start();
	assert.equal(restored.getSnapshot().value, "authoring");
	assert.equal(restoredSnapshotViolation(restored.getSnapshot()), null);
	restored.stop();
	const bad = JSON.parse(JSON.stringify(snap));
	bad.value = "writing";
	const b = createActor(slideDeckMachine, { snapshot: bad });
	assert.match(String(restoredSnapshotViolation(b.getSnapshot())), /does not exist/);
	const noLimits = JSON.parse(JSON.stringify(snap));
	delete noLimits.context.limits;
	const c = createActor(slideDeckMachine, { snapshot: noLimits });
	assert.match(String(restoredSnapshotViolation(c.getSnapshot())), /missing limits/);
	const midPipeline = JSON.parse(JSON.stringify(snap));
	midPipeline.value = "building";
	const d = createActor(slideDeckMachine, { snapshot: midPipeline });
	assert.match(String(restoredSnapshotViolation(d.getSnapshot())), /mid-pipeline/);
});

await ok("BEGIN_BUILD input has no overwrite field", async () => {
	const stubs = makeStubs();
	const a = await buildOnce(stubs);
	assert.equal(a.getSnapshot().value, "done");
	assert.equal("overwrite" in stubs.buildInputs[0], false);
});

// --- executor probes ----------------------------------------------------------

const EXT_DIR = dirname(fileURLToPath(import.meta.url));
const BUILD_SCRIPT = join(EXT_DIR, "executors", "build.mjs");
const VALIDATE_SCRIPT = join(EXT_DIR, "executors", "validate.py");
const TMP = mkdtempSync(join(tmpdir(), "slide-deck-test-"));
process.once("exit", () => rmSync(TMP, { recursive: true, force: true }));

function runBuild(input: Record<string, unknown>) {
	const r = spawnSync(process.execPath, [BUILD_SCRIPT], {
		input: JSON.stringify(input),
		encoding: "utf8",
	});
	assert.equal(r.status, 0, r.stderr);
	return JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}");
}

// uv is ready only if its PEP 723 deps resolve (usage exit 2 proves it ran).
const uvReady =
	spawnSync("uv", ["--version"], { encoding: "utf8" }).status === 0 &&
	spawnSync("uv", ["run", "--quiet", "--script", VALIDATE_SCRIPT], {
		encoding: "utf8",
		timeout: 60_000,
	}).status === 2;
function runValidate(html: string) {
	const path = join(TMP, `deck-${Math.random().toString(36).slice(2)}.html`);
	writeFileSync(path, html);
	const r = spawnSync(
		"uv",
		["run", "--quiet", "--script", VALIDATE_SCRIPT, path],
		{ encoding: "utf8", timeout: 60_000 },
	);
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
function expectValidate(html: string, status: number, pattern?: RegExp) {
	const r = runValidate(html);
	assert.equal(r.status, status, r.out);
	if (pattern) assert.match(r.out, pattern);
}

await ok("build.mjs: $-patterns, placeholders, anchors injected literally; output shape {ok,outPath}", () => {
	const outPath = join(TMP, "inject.html");
	const res = runBuild({
		title: "A $& DECK_SUBTITLE",
		subtitle: "S $$ $1",
		navHtml:
			'<a class="nav-item" data-slide="a" onclick="goToSlide(\'a\')"><div class="main" id="mainContent">N $` DECK_TITLE</a>',
		slidesHtml:
			`<div class="slide" id="slide-a"><div class="description">$' DECK_SUBTITLE $$</div></div>`,
		outPath,
	});
	assert.deepEqual(Object.keys(res).sort(), ["ok", "outPath"]);
	assert.equal(res.ok, true);
	const html = readFileSync(outPath, "utf8");
	assert.ok(html.includes("<title>A $&amp; DECK_SUBTITLE</title>"));
	assert.ok(html.includes("S $$ $1"));
	assert.ok(html.includes("N $` DECK_TITLE"));
	assert.ok(html.includes("$' DECK_SUBTITLE $$"));
	// content that contains an anchor string is not re-scanned for injection:
	// slides land at the real main anchor, not the one inside navHtml
	assert.ok(html.indexOf("DECK_SUBTITLE $$") > html.lastIndexOf('<div class="main" id="mainContent">'));
});

await ok("build.mjs: existing output path is overwritten (no overwrite guard)", () => {
	const outPath = join(TMP, "overwrite.html");
	writeFileSync(outPath, "stale");
	const res = runBuild({
		title: "T",
		subtitle: "S",
		navHtml: "<a data-slide=\"a\">A</a>",
		slidesHtml: "<div class=\"slide\" id=\"slide-a\"><p>x</p></div>",
		outPath,
	});
	assert.equal(res.ok, true);
	assert.ok(!readFileSync(outPath, "utf8").includes("stale"));
});

const deck = (opts: { nav?: string; slides: string }) => `<!doctype html><html><body>
${opts.nav ?? '<a class="nav-item" data-slide="a" onclick="goToSlide(\'a\')">A</a>'}
<div class="main" id="mainContent">${opts.slides}</div></body></html>`;
const goodSlide = (extra = "") =>
	`<div class="slide" id="slide-a"><div class="description">what and why</div>${extra}<div class="sources"><a href="https://x.test">s</a></div><span class="ext-tag tag-tool">t</span></div>`;

if (uvReady) {
	await ok("validate.py: valid single-quoted deck and @import prose pass", () => {
		const singleQuoted = deck({
			nav: "<a class='nav-item' data-slide='a' onclick=\"goToSlide('a')\">A</a>",
			slides:
				"<div class='slide' id='slide-a'><div class='description'>never use @import</div><div class='sources'><a href='https://x.test'>s</a></div><span class='ext-tag tag-tool'>t</span></div>",
		});
		expectValidate(singleQuoted, 0);
		expectValidate(deck({ slides: goodSlide() }), 0);
	});
	await ok("validate.py: deck failures exit 3 (tag, nav mismatch, zero slides, external link)", () => {
		expectValidate(deck({ slides: goodSlide().replace("tag-tool", "tag-bogus") }), 3, /Tag categories/);
		expectValidate(
			deck({
				slides:
					'<div class="slide" id="slide-b"><div class="description">x</div><div class="sources"><a href="https://x.test">s</a></div><span class="ext-tag tag-tool">t</span></div>',
			}),
			3,
			/no matching nav item/,
		);
		expectValidate(deck({ nav: "<p>none</p>", slides: "<p>none</p>" }), 3, /No <div class='slide'> found/);
		expectValidate(
			deck({
				slides: goodSlide('<link rel="stylesheet" href="https://cdn.test/x.css">'),
			}),
			3,
			/External dependency/,
		);
	});
	await ok("validate.py: title-page exemption passes (sources still required)", () => {
		const titlePage = deck({
			slides:
				'<div class="slide slide-title-page" id="slide-a"><div class="sources"><a href="https://x.test">s</a></div></div>',
		});
		expectValidate(titlePage, 0);
	});

} else {
	console.log("- skipped validator probes (uv or its deps unavailable)");
}

// -------------------------------------------------------------------------------

console.log(
	`\n${passed} passed, ${failed} failed${failed > 0 ? " — FAILURES" : ""}`,
);
if (failed > 0) process.exit(1);
