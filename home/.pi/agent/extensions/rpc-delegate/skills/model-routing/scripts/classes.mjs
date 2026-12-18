/** Failure-class taxonomy — single source for the model-routing skill
 *  (scripts/check.mjs) and the rpc-delegate extension (relative import).
 *  Edit here; both consumers pick changes up on next run.
 *
 *  FAILURE_PATTERNS is the one ordered pattern list: first match wins.
 *  Entries with `probe: true` are used for probe output classification
 *  (case-insensitive; the probe route skips delegation-only classes such
 *  as spawn-enoent and thinking-map-400). Delegation surfaces use the
 *  full list in order. */

export const FAILURE_CLASSES = Object.freeze([
	'thinking-map-400',
	'access-403',
	'endpoint-410',
	'free-tier-403',
	'param-400',
	'unavailable-400',
	// Delegation-only (never probe-classifiable): the harness binary
	// (node/pi) itself failed to spawn — not a model failure. Probes
	// report spawn errors as 'indeterminate' + a spawnError flag.
	'spawn-enoent',
	'other',
]);

/** Ordered detection patterns (single source for probe + delegation).
 *  spawn-enoent sits first: a harness spawn failure makes every
 *  model-surface in the same text unknowable — harness state outranks
 *  model state. Its regexes are anchored to the machine-authored
 *  failureDetail prefixes ("Failed to spawn RPC child:" / the child-died
 *  exit signal "signal error: spawn …") — a child tool's own spawn ENOENT
 *  in stderr never matches. */
export const FAILURE_PATTERNS = Object.freeze([
	Object.freeze({
		cls: 'spawn-enoent',
		probe: false,
		pattern: /Failed to spawn RPC child:[^\n]{0,300}ENOENT|signal error: spawn[^\n]{0,300}ENOENT/i,
	}),
	Object.freeze({ cls: 'free-tier-403', probe: true, pattern: /FreeTierError|free tier/i }),
	Object.freeze({ cls: 'access-403', probe: true, pattern: /Model access is disabled/i }),
	Object.freeze({ cls: 'endpoint-410', probe: true, pattern: /Endpoint unavailable|has been deprecated|ModelDeprecated/i }),
	Object.freeze({ cls: 'param-400', probe: true, pattern: /does not support parameter|unsupported parameter|reasoningEffort/i }),
	Object.freeze({ cls: 'unavailable-400', probe: true, pattern: /Model is unavailable/i }),
	Object.freeze({ cls: 'thinking-map-400', probe: false, pattern: /thinking[^\n]{0,60}disabled|disabled[^\n]{0,60}thinking/i }),
]);

export const PROBE_CLASSES = Object.freeze([
	...new Set(FAILURE_PATTERNS.filter((e) => e.probe).map((e) => e.cls)),
]);

/** Classify a failure surface. `probe: true` restricts to probe-capable
 *  classes (skips delegation-only classes). Returns null when unmatched. */
export function matchFailureClass(text, { probe = false } = {}) {
	for (const { cls, probe: probeRoute, pattern } of FAILURE_PATTERNS) {
		if (probe && !probeRoute) continue;
		if (pattern.test(text)) return cls;
	}
	return null;
}
