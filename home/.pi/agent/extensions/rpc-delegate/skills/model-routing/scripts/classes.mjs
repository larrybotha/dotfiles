/** Failure-class taxonomy — single source for the model-routing skill
 *  (scripts/check.mjs) and the rpc-delegate extension (imported as the
 *  `model-routing-classes` file: dependency from the extensions
 *  package.json). Edit here; both consumers pick changes up on next run.
 *
 *  PROBE_PATTERNS match lowercased combined probe stdout+stderr
 *  (check.mjs classifyVerdict). DELEGATION_PATTERNS match the
 *  extension's combined failure surfaces (classifyFailure); order
 *  matters — first match wins. Alternations must agree (lowercased)
 *  between the two sets for shared classes; check.mjs --lint enforces
 *  that. */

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

/** Probe-side substrings (lowercase). First matching class wins. */
export const PROBE_PATTERNS = Object.freeze({
	'access-403': Object.freeze(['model access is disabled']),
	'endpoint-410': Object.freeze(['endpoint unavailable', 'has been deprecated', 'modeldeprecated']),
	'free-tier-403': Object.freeze(['freetiererror', 'free tier']),
	'param-400': Object.freeze(['does not support parameter', 'unsupported parameter', 'reasoningeffort']),
	'unavailable-400': Object.freeze(['model is unavailable']),
});

/** Delegation-side regexes. The extension's classifyFailure iterates
 *  these in order; first match wins. spawn-enoent sits first: a harness
 *  spawn failure makes every model-surface in the same text unknowable —
 *  harness state outranks model state. Its regexes are anchored to the
 *  machine-authored failureDetail prefixes ("Failed to spawn RPC
 *  child:" / the child-died exit signal "signal error: spawn …") — a
 *  child tool's own spawn ENOENT in stderr never matches. */
export const DELEGATION_PATTERNS = Object.freeze([
	Object.freeze({
		cls: 'spawn-enoent',
		pattern: /Failed to spawn RPC child:[^\n]{0,300}ENOENT|signal error: spawn[^\n]{0,300}ENOENT/i,
	}),
	Object.freeze({ cls: 'free-tier-403', pattern: /FreeTierError|free tier/i }),
	Object.freeze({ cls: 'access-403', pattern: /Model access is disabled/i }),
	Object.freeze({ cls: 'endpoint-410', pattern: /Endpoint unavailable|has been deprecated|ModelDeprecated/i }),
	Object.freeze({ cls: 'param-400', pattern: /does not support parameter|unsupported parameter|reasoningEffort/i }),
	Object.freeze({ cls: 'unavailable-400', pattern: /Model is unavailable/i }),
	Object.freeze({ cls: 'thinking-map-400', pattern: /thinking[^\n]{0,60}disabled|disabled[^\n]{0,60}thinking/i }),
]);
