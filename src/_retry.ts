/**
 * Retry policy shared with the fetch loop in ``client.ts`` (ADR 0184,
 * gonos#3496 / gonos#3431 A3 lane 2).
 *
 * Pure decision functions + ``DEFAULT_RETRY_POLICY`` + ``RetryPolicy``
 * type. Written as a separate module so a reader can see the entire
 * policy in one place and so the TS SDK's invariants track the Python
 * SDK's: ``gonos_sdk._retry`` has the same helper names and the same
 * semantics (within the limits of fetch — see ``AmbiguousOutcomeError``
 * in ``errors.ts``).
 *
 * ## TS-specific contract (weaker than Python)
 *
 * ``fetch()`` raises ``TypeError`` (network / CORS / DNS) and
 * ``AbortError`` (explicit abort) without distinguishing bytes-sent
 * from pre-connect failure. Where the Python side can read
 * ``ConnectTimeout`` as pre-wire and ``ReadTimeout`` as on-wire, the
 * TS side cannot — so every transport error on a non-retry-safe write
 * is treated as ambiguous. Same rule as the Python ``on-wire`` branch,
 * applied to every transport error. This is a deliberately conservative
 * choice: a duplicate background-check creation is a FCRA §1681m dup,
 * so the SDK fails closed when it cannot prove the request never
 * reached the server.
 */

import { IDEMPOTENT_OPS } from "./_idempotent_ops.generated.js";

export { IDEMPOTENT_OPS };

/** HTTP methods that retry unconditionally on a retriable response. */
export const UNCONDITIONAL_RETRY_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
]);

/**
 * HTTP statuses the SDK will retry. Any other 4xx is terminal.
 *
 * - 408, 425 — rare but unambiguously retriable per RFC
 * - 429 — rate limit; retry after Retry-After
 * - 500 — generic server error
 * - 502, 504 — upstream provider failure
 * - 503 — intentional shed; retry after Retry-After
 *
 * 501 and 505 are deliberately absent: both are server-declared
 * refusals to implement, and a retry just repeats the same error.
 */
export const RETRIABLE_STATUSES: ReadonlySet<number> = new Set([
  408, 425, 429, 500, 502, 503, 504,
]);

/** Bounded retry-loop budget. Defaults match ADR 0184. */
export interface RetryPolicy {
  /** Number of retries AFTER the initial attempt. Default 3 (= 4 total). */
  maxRetries: number;
  /** Base backoff; the random upper bound is ``base * 2**attempt`` ms. Default 500. */
  baseBackoffMs: number;
  /** Wall-clock deadline across the whole retry chain. Default 30_000. */
  maxElapsedMs: number;
}

export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy> = Object.freeze({
  maxRetries: 3,
  baseBackoffMs: 500,
  maxElapsedMs: 30_000,
});

/**
 * Segment-wise match of a concrete request path against an openapi path
 * template. ``{name}`` matches any single non-empty segment.
 *
 * ``/api/v1/checks/abc-123/submit`` matches
 * ``/api/v1/checks/{check_id}/submit``. A concrete path with a
 * different segment count never matches, preventing shorter-prefix
 * false positives.
 */
export function pathMatchesTemplate(path: string, template: string): boolean {
  const pathSegs = path.split("/");
  const tmplSegs = template.split("/");
  if (pathSegs.length !== tmplSegs.length) return false;
  for (let i = 0; i < pathSegs.length; i++) {
    const p = pathSegs[i]!;
    const t = tmplSegs[i]!;
    if (t.startsWith("{") && t.endsWith("}")) {
      if (p === "") return false;
      continue;
    }
    if (p !== t) return false;
  }
  return true;
}

/**
 * True iff ``(method, path)`` matches any entry in ``IDEMPOTENT_OPS``
 * by segment-wise template matching. ``path`` is the resolved request
 * path (what the server sees in its access log), e.g. ``/api/v1/checks``.
 */
export function isOpInIdempotentSet(method: string, path: string): boolean {
  const m = method.toUpperCase();
  for (const [opMethod, template] of IDEMPOTENT_OPS) {
    if (opMethod === m && pathMatchesTemplate(path, template)) {
      return true;
    }
  }
  return false;
}

/**
 * Case-insensitive lookup of ``Idempotency-Key`` in a Headers / dict /
 * array-of-pairs. Returns the value, or ``null`` if absent or empty.
 *
 * ``Headers.get`` handles the case-insensitivity for a ``Headers``
 * instance; the helper also accepts a plain record so callers that
 * stage headers before building a ``Headers`` can pass them in.
 */
export function getIdempotencyKey(
  headers: Headers | Record<string, string> | null | undefined,
): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) {
    const v = headers.get("Idempotency-Key");
    return v && v.length > 0 ? v : null;
  }
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "idempotency-key" && value) {
      return value;
    }
  }
  return null;
}

/**
 * A write is retry-safe iff BOTH:
 *   1. The op is in ``IDEMPOTENT_OPS``.
 *   2. The caller supplied an ``Idempotency-Key`` header.
 *
 * GET/HEAD/OPTIONS are not writes; callers check that separately via
 * ``UNCONDITIONAL_RETRY_METHODS``.
 */
export function shouldRetryWrite(
  method: string,
  path: string,
  headers: Headers | Record<string, string> | null | undefined,
): boolean {
  if (!isOpInIdempotentSet(method, path)) return false;
  return getIdempotencyKey(headers) !== null;
}

/** True iff the HTTP status is in ``RETRIABLE_STATUSES``. */
export function isRetriableStatus(status: number): boolean {
  return RETRIABLE_STATUSES.has(status);
}

/**
 * Decide whether a received response should be retried.
 *
 * Combines the retry-safety gate with the status's retriability.
 */
export function shouldRetryResponse(
  method: string,
  path: string,
  headers: Headers | Record<string, string> | null | undefined,
  status: number,
): boolean {
  if (!isRetriableStatus(status)) return false;
  if (UNCONDITIONAL_RETRY_METHODS.has(method.toUpperCase())) return true;
  return shouldRetryWrite(method, path, headers);
}

/**
 * Parse ``Retry-After`` as whole milliseconds. Returns ``null`` for an
 * absent, unparseable, zero, or negative delta. Accepts the
 * delta-seconds form only; the HTTP-date form requires ``Date.parse``
 * which varies by engine and is rare on retry responses.
 *
 * Distinct from ``parseRetryAfter`` in ``client.ts`` which returns a
 * 60s default for ``RateLimitError.retry_after``. The retry loop
 * needs ``null`` when absent so it can fall through to computed
 * backoff.
 */
export function parseRetryAfterMs(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  // Reject anything that isn't a plain integer — "1.5" and "Wed, 21..."
  // both fall through here.
  if (!/^\d+$/.test(trimmed)) return null;
  const seconds = parseInt(trimmed, 10);
  if (seconds <= 0) return null;
  return seconds * 1000;
}

/**
 * Full-jitter backoff: ``random_uniform(0, base * 2**attempt)``, in
 * milliseconds. If the server published ``Retry-After``, sleep at
 * least that long.
 *
 * ``attempt`` is zero-indexed (first retry = attempt 0). AWS-paper
 * full-jitter shape to avoid retry storms. The longer of
 * ``retryAfterMs`` and the randomised backoff wins.
 */
export function computeBackoffMs(
  attempt: number,
  baseBackoffMs: number,
  retryAfterMs: number | null,
): number {
  const upper = baseBackoffMs * Math.pow(2, attempt);
  let backoff = Math.random() * upper;
  if (retryAfterMs !== null && retryAfterMs > backoff) {
    backoff = retryAfterMs;
  }
  return backoff;
}

/**
 * True iff ``elapsedMs + backoffMs`` would cross the budget. Used to
 * abort a retry chain whose next sleep alone pushes past the caller's
 * wall-clock budget — rather than truncating the sleep and firing a
 * doomed request, raise the current error so the caller sees a
 * bounded failure.
 */
export function wouldExceedElapsed(
  elapsedMs: number,
  backoffMs: number,
  maxElapsedMs: number,
): boolean {
  return elapsedMs + backoffMs >= maxElapsedMs;
}

/**
 * Small Promise-based sleep. Wrapped in a function so tests can
 * monkey-patch it, and so the retry loop's intent reads cleanly
 * (``await sleep(...)``) without a ``new Promise`` dance.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
