/**
 * Slide-deck build machine — invoked build service.
 *
 * Deterministic control flow for the deck workflow:
 * - machine owns legality (attempt cap, state order) and runs the build
 *   pipeline autonomously via invoked services (XState v5 `fromPromise`):
 *   one BEGIN_BUILD event carries the deck content; the machine then drives
 *   copy/inject → validate → done without further model round-trips
 * - executors own IO (build.mjs: template copy + injection; validate.py:
 *   html5lib DOM validation; browser open happens tool-side, gated on
 *   `done`) and are injected via `machine.provide()` — machine.ts ships
 *   typed stubs only (throwing "not wired"), so tests run without host tools
 * - the model may only send legal events via tools; illegal events are
 *   rejected
 *
 * States:
 *   authoring -> building -> validating -> done
 *             \-> fixing (validation failure; retry loop)
 *
 * Events:
 *   BEGIN_BUILD {content}          authoring|fixing|done -> building (invoke buildService)
 *     buildService ok             building -> validating (outPath evidence)
 *     buildService error (infra)  building -> fixing (attempt untouched)
 *   validating: invoke validateService
 *     ok                          validating -> done (attempts reset, opens tool-side)
 *     fail cause "deck"           validating -> fixing (errors, attempt +1)
 *     fail cause "infra"          validating -> fixing (attempt untouched)
 *   CANCEL {reason}               building|validating -> fixing (errors set,
 *                                 context preserved; in-flight service stopped)
 *   RESET                         any -> authoring (context cleared; in-flight
 *                                 services are stopped by state exit, late
 *                                 results have no handler and are dropped)
 *
 * Failure taxonomy (mirrors mermaid): "deck" — the content itself failed
 * validation (bumped attempt, fix loop); "infra" — the pipeline broke
 * (missing validator runtime, template IO; attempt untouched, retry legal
 * immediately). Deck content flows through events into service inputs,
 * never into the snapshot — context records meta only (title, counts),
 * keeping persisted snapshots small.
 */
import { assign, fromPromise, setup } from "xstate";

import { normalizeServiceFailure } from "../_kit/machine-kit.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Deck content submitted with BEGIN_BUILD — flows into the build service input. */
export interface DeckContent {
  title: string;
  subtitle: string;
  /** Nav sidebar HTML: nav-category/nav-item blocks with data-slide attributes. */
  navHtml: string;
  /** Slide HTML: one <div class="slide"> per topic. */
  slidesHtml: string;
  /** Absolute output path for the built deck. */
  outPath: string;
}

export interface SlideDeckLimits {
  maxValidateAttempts: number;
}

export interface SlideDeckContext {
  /** Meta of the last submitted deck — full content lives in events, not context. */
  deck: { title: string; subtitle: string; slideCount: number } | null;
  outPath: string | null;
  /** Last problems (validation errors / pipeline failures); cleared on success. */
  errors: string[];
  /** Failed validations for the current deck; reset on success or RESET. */
  validateAttempts: number;
  /** Successfully validated output paths (history). */
  builds: string[];
  limits: SlideDeckLimits;
}

/** Why a pipeline step failed: the deck content, or the infrastructure around it. */
export type FailCause = "deck" | "infra";

/** Build service input: the submitted content (executor resolves template path itself). */
export type BuildServiceInput = DeckContent;
export interface BuildServiceOutput {
  outPath: string;
}

/** Validate service input: the built output (evidence carried from buildService output). */
export interface ValidateServiceInput {
  outPath: string;
}
export interface ValidateServiceOutput {
  slideCount: number;
  message: string;
}
export interface ValidateServiceFailure {
  errors: string[];
  cause: FailCause;
}

export type SlideDeckEvent =
  | ({ type: "BEGIN_BUILD" } & DeckContent)
  | { type: "CANCEL"; reason: string }
  | { type: "RESET" };

export function initialContext(limits: SlideDeckLimits): SlideDeckContext {
  return {
    deck: null,
    outPath: null,
    errors: [],
    validateAttempts: 0,
    builds: [],
    limits,
  };
}

// ---------------------------------------------------------------------------
// Pure validators — shared by guards and the tool precheck (single source
// of truth; readable reasons surface directly in tool rejections)
// ---------------------------------------------------------------------------

export function buildViolation(
  ctx: SlideDeckContext,
  content: DeckContent,
): string | null {
  if (ctx.validateAttempts >= ctx.limits.maxValidateAttempts) {
    return `validation attempts exhausted (${ctx.validateAttempts}/${ctx.limits.maxValidateAttempts} failed validations) — the deck keeps failing; slide_deck_reset to start over or rethink the deck structure`;
  }
  if (!content.title.trim()) {
    return "deck title is empty";
  }
  if (content.title.length > 200) {
    return `deck title too long (${content.title.length} > 200 chars)`;
  }
  if (!content.subtitle.trim()) {
    return "deck subtitle is empty (sidebar tagline under the title)";
  }
  if (content.subtitle.length > 300) {
    return `deck subtitle too long (${content.subtitle.length} > 300 chars)`;
  }
  if (!content.navHtml.trim()) {
    return "navHtml is empty — write the sidebar nav (nav-category/nav-item blocks)";
  }
  if (content.navHtml.length > 128_000) {
    return `navHtml too large (${content.navHtml.length} > 128000 chars)`;
  }
  if (!content.slidesHtml.trim()) {
    return "slidesHtml is empty — write one <div class='slide'> per topic";
  }
  if (content.slidesHtml.length > 1_000_000) {
    return `slidesHtml too large (${content.slidesHtml.length} > 1000000 chars)`;
  }
  if (!/\.(html?|htm)$/i.test(content.outPath)) {
    return `outPath must end in .html (got ${content.outPath})`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Helpers for executor evidence in events
// ---------------------------------------------------------------------------

/** Check a snapshot created from persisted state before starting it. */
export function restoredSnapshotViolation(snapshot: unknown): string | null {
  const s = snapshot as {
    status?: string;
    error?: unknown;
    value?: unknown;
    context?: { limits?: { maxValidateAttempts?: unknown } };
  };
  if (s?.status === "error") {
    return s.error instanceof Error
      ? s.error.message
      : String(s.error ?? "invalid snapshot");
  }
  if (!Number.isInteger(s?.context?.limits?.maxValidateAttempts)) {
    return "snapshot context missing limits";
  }
  if (s?.value === "building" || s?.value === "validating") {
    return "snapshot captured mid-pipeline (unsettled)";
  }
  return null;
}

/** Normalize an unknown service-error output into readable failure data. */
export function failureOf(output: unknown): ValidateServiceFailure {
  // Only a shaped failure carrying a KNOWN cause is trusted: a non-shaped
  // rejection (e.g. an Error from an unwired stub), or a shaped one without
  // a known cause, is infra — the content was never checked.
  return normalizeServiceFailure(output, {
    causes: ["deck", "infra"],
    defaultCause: null,
    nonShapedCause: "infra",
  });
}

// ---------------------------------------------------------------------------
// Machine
// ---------------------------------------------------------------------------

export const slideDeckMachine = setup({
  types: {
    context: {} as SlideDeckContext,
    events: {} as SlideDeckEvent,
    input: {} as { limits: SlideDeckLimits } | undefined,
  },
  actors: {
    /**
     * Typed stubs only — real executors are injected via
     * `slideDeckMachine.provide({ actors: ... })` (index.ts wires the native
     * pipeline, test.ts wires stubs). Machine.ts stays IO-free; an unwired
     * machine that enters `building` lands in `fixing` with this error.
     */
    buildService: fromPromise<BuildServiceOutput, BuildServiceInput>(
      async () => {
        throw new Error(
          "buildService not wired — machine.provide() must inject the build executor",
        );
      },
    ),
    validateService: fromPromise<ValidateServiceOutput, ValidateServiceInput>(
      async () => {
        throw new Error(
          "validateService not wired — machine.provide() must inject the validate executor",
        );
      },
    ),
  },
  guards: {
    buildLegal: ({ context, event }) =>
      event.type === "BEGIN_BUILD" && buildViolation(context, event) === null,
  },
  actions: {
    beginBuild: assign(({ event }) => {
      if (event.type !== "BEGIN_BUILD") return {};
      return {
        deck: {
          title: event.title,
          subtitle: event.subtitle,
          slideCount: 0,
        },
        outPath: event.outPath,
        errors: [],
      };
    }),
    buildDone: assign(({ event }) => {
      // onDone of buildService — output carries outPath evidence
      if (!("output" in event)) return {};
      return {
        outPath: (event as { output: BuildServiceOutput }).output.outPath,
      };
    }),
    buildFailed: assign(({ event }) => {
      // Build failures are always infra (template/IO) — attempt untouched.
      // ErrorActorEvent carries `error` (DoneActorEvent carries `output`).
      if (!("error" in event)) return {};
      return { errors: failureOf((event as { error: unknown }).error).errors };
    }),
    validateDone: assign(({ context, event }) => {
      // onDone of validateService; outPath evidence already in context
      // (set by buildDone) — recorded into builds history. slideCount is
      // the validator's DOM count, not a regex estimate.
      if (!("output" in event)) return {};
      const outPath = context.outPath ?? "";
      const slideCount = (event as { output: ValidateServiceOutput }).output.slideCount;
      return {
        deck: context.deck ? { ...context.deck, slideCount } : context.deck,
        builds: context.builds.includes(outPath)
          ? context.builds
          : [...context.builds, outPath],
        errors: [],
        validateAttempts: 0,
      };
    }),
    validateFailed: assign(({ context, event }) => {
      // ErrorActorEvent carries `error` (DoneActorEvent carries `output`)
      if (!("error" in event)) return {};
      const failure = failureOf((event as { error: unknown }).error);
      return {
        errors: failure.errors,
        // "deck" failures burn an attempt (fix loop capped); "infra"
        // failures do not — the content was never checked.
        validateAttempts:
          failure.cause === "deck"
            ? context.validateAttempts + 1
            : context.validateAttempts,
      };
    }),
    pipelineAborted: assign(({ event }) => {
      if (event.type !== "CANCEL") return {};
      return { errors: [event.reason] };
    }),
    resetContext: assign(({ context }) => initialContext(context.limits)),
  },
}).createMachine({
  id: "slide-deck",
  context: ({ input }) =>
    initialContext(input?.limits ?? { maxValidateAttempts: 8 }),
  initial: "authoring",
  states: {
    authoring: {
      on: {
        BEGIN_BUILD: {
          guard: "buildLegal",
          target: "building",
          actions: "beginBuild",
        },
        RESET: { actions: "resetContext" },
      },
    },
    building: {
      invoke: {
        src: "buildService",
        input: ({ event }) => {
          if (event.type !== "BEGIN_BUILD") {
            throw new Error(`building entered by ${event.type}`);
          }
          return {
            title: event.title,
            subtitle: event.subtitle,
            navHtml: event.navHtml,
            slidesHtml: event.slidesHtml,
            outPath: event.outPath,
          };
        },
        onDone: { target: "validating", actions: "buildDone" },
        onError: { target: "fixing", actions: "buildFailed" },
      },
      // RESET wins over the in-flight build: exiting the state stops the
      // invoked service; a late result has no handler in authoring and is dropped.
      on: {
        CANCEL: { target: "fixing", actions: "pipelineAborted" },
        RESET: { target: "authoring", actions: "resetContext" },
      },
    },
    validating: {
      invoke: {
        src: "validateService",
        input: ({ context }) => {
          if (!context.outPath) {
            throw new Error(
              "validating without outPath — buildDone must set it",
            );
          }
          return { outPath: context.outPath };
        },
        onDone: { target: "done", actions: "validateDone" },
        onError: { target: "fixing", actions: "validateFailed" },
      },
      on: {
        CANCEL: { target: "fixing", actions: "pipelineAborted" },
        RESET: { target: "authoring", actions: "resetContext" },
      },
    },
    fixing: {
      on: {
        BEGIN_BUILD: {
          guard: "buildLegal",
          target: "building",
          actions: "beginBuild",
        },
        RESET: { target: "authoring", actions: "resetContext" },
      },
    },
    done: {
      on: {
        BEGIN_BUILD: {
          guard: "buildLegal",
          target: "building",
          actions: "beginBuild",
        },
        RESET: { target: "authoring", actions: "resetContext" },
      },
    },
  },
});
