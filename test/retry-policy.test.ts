/**
 * Unit tests for the pure retry-policy helpers in ``src/_retry.ts``
 * (ADR 0184 TS side, gonos#3431 A3 lane 2).
 *
 * End-to-end integration against ``fetch`` lives in
 * ``retry-loop-integration.test.ts``.
 */

import { describe, expect, test } from "vitest";

import {
  DEFAULT_RETRY_POLICY,
  IDEMPOTENT_OPS,
  RETRIABLE_STATUSES,
  UNCONDITIONAL_RETRY_METHODS,
  computeBackoffMs,
  getIdempotencyKey,
  isOpInIdempotentSet,
  isRetriableStatus,
  parseRetryAfterMs,
  pathMatchesTemplate,
  shouldRetryResponse,
  shouldRetryWrite,
  wouldExceedElapsed,
} from "../src/_retry.js";

describe("pathMatchesTemplate", () => {
  test("exact match", () => {
    expect(pathMatchesTemplate("/api/v1/checks", "/api/v1/checks")).toBe(true);
  });

  test("single param", () => {
    expect(
      pathMatchesTemplate("/api/v1/checks/abc-123", "/api/v1/checks/{check_id}"),
    ).toBe(true);
  });

  test("multi-segment template", () => {
    expect(
      pathMatchesTemplate(
        "/api/v1/adverse-actions/aa-1/complete",
        "/api/v1/adverse-actions/{action_id}/complete",
      ),
    ).toBe(true);
  });

  test("segment-count mismatch", () => {
    expect(
      pathMatchesTemplate(
        "/api/v1/checks/abc-123",
        "/api/v1/checks/{check_id}/submit",
      ),
    ).toBe(false);
    expect(
      pathMatchesTemplate(
        "/api/v1/checks/abc-123/submit",
        "/api/v1/checks/{check_id}",
      ),
    ).toBe(false);
  });

  test("different literal segment", () => {
    expect(pathMatchesTemplate("/api/v1/candidates", "/api/v1/checks")).toBe(
      false,
    );
  });

  test("empty segment cannot satisfy a parameter", () => {
    expect(
      pathMatchesTemplate(
        "/api/v1/checks//submit",
        "/api/v1/checks/{check_id}/submit",
      ),
    ).toBe(false);
  });
});

describe("isOpInIdempotentSet", () => {
  test("known writes", () => {
    expect(isOpInIdempotentSet("POST", "/api/v1/checks")).toBe(true);
    expect(isOpInIdempotentSet("POST", "/api/v1/candidates")).toBe(true);
    expect(
      isOpInIdempotentSet(
        "POST",
        "/api/v1/adverse-actions/aa-123/complete",
      ),
    ).toBe(true);
  });

  test("both versions", () => {
    expect(isOpInIdempotentSet("POST", "/api/v1/checks")).toBe(true);
    expect(isOpInIdempotentSet("POST", "/api/v2/checks")).toBe(true);
  });

  test("rejects unmarked routes", () => {
    // /drug-tests wires idempotency server-side but is NOT advertised
    // (in the server-side reverse allowlist — see gonos#3497).
    expect(isOpInIdempotentSet("POST", "/api/v1/drug-tests")).toBe(false);
    expect(isOpInIdempotentSet("POST", "/api/v1/checks/bulk")).toBe(false);
  });

  test("rejects wrong method", () => {
    expect(isOpInIdempotentSet("GET", "/api/v1/checks")).toBe(false);
    expect(isOpInIdempotentSet("DELETE", "/api/v1/checks")).toBe(false);
  });

  test("lowercase method accepted", () => {
    expect(isOpInIdempotentSet("post", "/api/v1/checks")).toBe(true);
  });
});

describe("getIdempotencyKey", () => {
  test("Headers instance, canonical case", () => {
    const h = new Headers();
    h.set("Idempotency-Key", "abc-123");
    expect(getIdempotencyKey(h)).toBe("abc-123");
  });

  test("Headers instance, any case (Headers normalises)", () => {
    const h = new Headers();
    h.set("idempotency-key", "abc-123");
    expect(getIdempotencyKey(h)).toBe("abc-123");
  });

  test("plain record, case-insensitive", () => {
    expect(getIdempotencyKey({ "Idempotency-Key": "k" })).toBe("k");
    expect(getIdempotencyKey({ "idempotency-key": "k" })).toBe("k");
    expect(getIdempotencyKey({ "IDEMPOTENCY-KEY": "k" })).toBe("k");
  });

  test("absent / empty / null", () => {
    expect(getIdempotencyKey(null)).toBeNull();
    expect(getIdempotencyKey(undefined)).toBeNull();
    expect(getIdempotencyKey({})).toBeNull();
    expect(getIdempotencyKey({ "Idempotency-Key": "" })).toBeNull();
  });
});

describe("shouldRetryWrite", () => {
  test("both conditions true", () => {
    expect(
      shouldRetryWrite("POST", "/api/v1/checks", { "Idempotency-Key": "k" }),
    ).toBe(true);
  });

  test("in set but no key", () => {
    expect(shouldRetryWrite("POST", "/api/v1/checks", null)).toBe(false);
    expect(shouldRetryWrite("POST", "/api/v1/checks", {})).toBe(false);
  });

  test("key but not in set", () => {
    // Caller supplying a key on a non-x-idempotent route gets no
    // SDK retry — the server has no replay cache for this route.
    expect(
      shouldRetryWrite("POST", "/api/v1/drug-tests", {
        "Idempotency-Key": "k",
      }),
    ).toBe(false);
  });

  test("empty key rejected", () => {
    expect(
      shouldRetryWrite("POST", "/api/v1/checks", { "Idempotency-Key": "" }),
    ).toBe(false);
  });
});

describe("shouldRetryResponse", () => {
  test("GET on 503 — retry", () => {
    expect(shouldRetryResponse("GET", "/api/v1/checks/abc", null, 503)).toBe(
      true,
    );
  });

  test("POST without key on 503 — no retry", () => {
    expect(shouldRetryResponse("POST", "/api/v1/checks", null, 503)).toBe(
      false,
    );
  });

  test("POST with key on 503 — retry", () => {
    expect(
      shouldRetryResponse(
        "POST",
        "/api/v1/checks",
        { "Idempotency-Key": "k" },
        503,
      ),
    ).toBe(true);
  });

  test("non-retriable statuses never retry", () => {
    expect(shouldRetryResponse("GET", "/api/v1/checks/abc", null, 404)).toBe(
      false,
    );
    // 501, 505 explicitly excluded.
    expect(shouldRetryResponse("GET", "/api/v1/checks/abc", null, 501)).toBe(
      false,
    );
  });

  test("RETRIABLE_STATUSES matches ADR", () => {
    expect([...RETRIABLE_STATUSES].sort((a, b) => a - b)).toEqual([
      408, 425, 429, 500, 502, 503, 504,
    ]);
  });

  test("UNCONDITIONAL_RETRY_METHODS matches ADR", () => {
    expect([...UNCONDITIONAL_RETRY_METHODS].sort()).toEqual([
      "GET",
      "HEAD",
      "OPTIONS",
    ]);
  });
});

describe("parseRetryAfterMs", () => {
  test("valid delta-seconds", () => {
    expect(parseRetryAfterMs("30")).toBe(30_000);
    expect(parseRetryAfterMs("1")).toBe(1_000);
  });

  test("whitespace tolerated", () => {
    expect(parseRetryAfterMs("  30  ")).toBe(30_000);
  });

  test("null / empty / unparseable", () => {
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs(undefined)).toBeNull();
    expect(parseRetryAfterMs("")).toBeNull();
    expect(parseRetryAfterMs("   ")).toBeNull();
    // HTTP-date form unsupported — return null rather than guess.
    expect(parseRetryAfterMs("Tue, 15 Nov 1994 08:12:31 GMT")).toBeNull();
    // Floats rejected.
    expect(parseRetryAfterMs("1.5")).toBeNull();
  });

  test("zero or negative treated as absent", () => {
    expect(parseRetryAfterMs("0")).toBeNull();
    expect(parseRetryAfterMs("-1")).toBeNull();
  });
});

describe("computeBackoffMs", () => {
  test("bounded by upper on every attempt", () => {
    const base = 500;
    for (let attempt = 0; attempt < 4; attempt++) {
      const upper = base * Math.pow(2, attempt);
      for (let i = 0; i < 50; i++) {
        const b = computeBackoffMs(attempt, base, null);
        expect(b).toBeGreaterThanOrEqual(0);
        expect(b).toBeLessThanOrEqual(upper);
      }
    }
  });

  test("Retry-After wins when longer", () => {
    // Many draws: a Retry-After longer than the upper bound of the
    // random backoff always wins.
    for (let i = 0; i < 50; i++) {
      const b = computeBackoffMs(0, 500, 10_000);
      expect(b).toBeGreaterThanOrEqual(10_000);
    }
  });
});

describe("wouldExceedElapsed", () => {
  test("under budget", () => {
    expect(wouldExceedElapsed(5_000, 1_000, 10_000)).toBe(false);
  });

  test("exactly at budget trips (>=)", () => {
    expect(wouldExceedElapsed(9_000, 1_000, 10_000)).toBe(true);
  });

  test("over budget", () => {
    expect(wouldExceedElapsed(29_000, 5_000, 30_000)).toBe(true);
  });
});

describe("DEFAULT_RETRY_POLICY", () => {
  test("defaults match ADR 0184", () => {
    expect(DEFAULT_RETRY_POLICY.maxRetries).toBe(3);
    expect(DEFAULT_RETRY_POLICY.baseBackoffMs).toBe(500);
    expect(DEFAULT_RETRY_POLICY.maxElapsedMs).toBe(30_000);
  });

  test("is frozen", () => {
    expect(Object.isFrozen(DEFAULT_RETRY_POLICY)).toBe(true);
  });
});

describe("IDEMPOTENT_OPS integrity", () => {
  test("exported via _retry.ts re-export", () => {
    // ``_retry`` re-exports from ``_idempotent_ops.generated``; both
    // must resolve to the SAME object. A stray local re-definition
    // would make ``IDEMPOTENT_OPS`` drift from the generator output.
    expect(IDEMPOTENT_OPS.length).toBeGreaterThan(20);
  });
});

describe("isRetriableStatus", () => {
  test("members", () => {
    for (const s of [408, 425, 429, 500, 502, 503, 504]) {
      expect(isRetriableStatus(s), `${s} should retry`).toBe(true);
    }
  });

  test("non-members", () => {
    for (const s of [400, 401, 403, 404, 409, 422, 501, 505]) {
      expect(isRetriableStatus(s), `${s} should NOT retry`).toBe(false);
    }
  });
});
