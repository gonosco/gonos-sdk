/**
 * Integration tests for the SDK retry loop, driving the full client
 * against a stubbed ``fetchImpl``. Covers the forward and reverse
 * paths that unit tests of ``_retry.ts`` cannot: composition with
 * ``AbortController`` + per-attempt timeout, response-body draining
 * on retry, ``Retry-After`` interaction with ``maxElapsedMs``, and
 * ``AmbiguousOutcomeError`` on non-retry-safe writes.
 */

import { describe, expect, test } from "vitest";

import { GonosClient } from "../src/client.js";
import {
  AmbiguousOutcomeError,
  ApiError,
  RateLimitError,
  ServiceUnavailableError,
} from "../src/errors.js";

const API_KEY = "gn_test_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
const BASE_URL = "https://sandbox-api.gonos.co";

type FetchCall = { url: string; init: RequestInit };
type Responder = (call: FetchCall) => Response | Promise<Response>;

function makeFetch(
  responses: Responder[],
): { impl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const call: FetchCall = { url, init: init ?? {} };
    calls.push(call);
    const idx = Math.min(calls.length - 1, responses.length - 1);
    const responder = responses[idx]!;
    const resOrPromise = responder(call);
    return Promise.resolve(resOrPromise);
  }) as typeof fetch;
  return { impl, calls };
}

function okJson(): Response {
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function status503(retryAfter?: string): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (retryAfter) headers["Retry-After"] = retryAfter;
  return new Response(JSON.stringify({ error: "unavailable" }), {
    status: 503,
    headers,
  });
}

function makeClient(responses: Responder[], overrides: Record<string, unknown> = {}) {
  const { impl, calls } = makeFetch(responses);
  const client = new GonosClient({
    apiKey: API_KEY,
    baseUrl: BASE_URL,
    fetchImpl: impl,
    retryPolicy: { maxRetries: 3, baseBackoffMs: 1, maxElapsedMs: 30_000 },
    ...overrides,
  });
  return { client, calls };
}

describe("retry loop — writes", () => {
  test("write with Idempotency-Key retries on 503 then succeeds", async () => {
    const { client, calls } = makeClient([() => status503(), () => okJson()]);
    const out = await client.request({
      method: "POST",
      path: "/api/v1/checks",
      body: { candidate_id: "c" },
      headers: { "Idempotency-Key": "abc-123" },
    });
    expect(out).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  test("write with key — eventual success after 2 retries", async () => {
    const { client, calls } = makeClient([
      () => status503(),
      () => status503(),
      () => okJson(),
    ]);
    const out = await client.request({
      method: "POST",
      path: "/api/v1/checks",
      body: { candidate_id: "c" },
      headers: { "Idempotency-Key": "abc-123" },
    });
    expect(out).toEqual({ ok: true });
    expect(calls).toHaveLength(3);
  });

  test("write with key — exhausts retries, raises ServiceUnavailableError", async () => {
    const { client, calls } = makeClient([() => status503()]);
    await expect(
      client.request({
        method: "POST",
        path: "/api/v1/checks",
        body: { candidate_id: "c" },
        headers: { "Idempotency-Key": "abc-123" },
      }),
    ).rejects.toThrow(ServiceUnavailableError);
    // maxRetries=3 → 4 attempts total
    expect(calls).toHaveLength(4);
  });

  test("write WITHOUT key does not retry on 503", async () => {
    const { client, calls } = makeClient([() => status503(), () => okJson()]);
    await expect(
      client.request({
        method: "POST",
        path: "/api/v1/checks",
        body: { candidate_id: "c" },
      }),
    ).rejects.toThrow(ServiceUnavailableError);
    expect(calls).toHaveLength(1);
  });

  test("write with key on non-x-idempotent route does not retry", async () => {
    // /drug-tests is NOT in IDEMPOTENT_OPS. A supplied key alone must
    // not opt in — server has no replay cache for this route.
    const { client, calls } = makeClient([() => status503(), () => okJson()]);
    await expect(
      client.request({
        method: "POST",
        path: "/api/v1/drug-tests",
        body: { candidate_id: "c" },
        headers: { "Idempotency-Key": "abc-123" },
      }),
    ).rejects.toThrow(ServiceUnavailableError);
    expect(calls).toHaveLength(1);
  });
});

describe("retry loop — GET/HEAD/OPTIONS", () => {
  test("GET retries on 503 without key", async () => {
    const { client, calls } = makeClient([() => status503(), () => okJson()]);
    const out = await client.request({ method: "GET", path: "/api/v1/checks/abc-123" });
    expect(out).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  test("GET does NOT retry on 404", async () => {
    const { client, calls } = makeClient([
      () =>
        new Response(JSON.stringify({ error: "not_found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
    ]);
    await expect(
      client.request({ method: "GET", path: "/api/v1/checks/abc-123" }),
    ).rejects.toThrow(ApiError);
    expect(calls).toHaveLength(1);
  });
});

describe("retry loop — Retry-After", () => {
  test("Retry-After pins a minimum wait", async () => {
    const { client } = makeClient(
      [() => status503("1"), () => okJson()],
      {
        retryPolicy: { maxRetries: 1, baseBackoffMs: 1, maxElapsedMs: 30_000 },
      },
    );
    const t0 = Date.now();
    const out = await client.request({ method: "GET", path: "/api/v1/checks/abc" });
    const elapsed = Date.now() - t0;
    expect(out).toEqual({ ok: true });
    expect(elapsed).toBeGreaterThanOrEqual(1000);
  });

  test("Retry-After past maxElapsedMs raises without sleep", async () => {
    const { client, calls } = makeClient(
      [() => status503("60"), () => okJson()],
      {
        retryPolicy: { maxRetries: 3, baseBackoffMs: 1, maxElapsedMs: 5_000 },
      },
    );
    await expect(
      client.request({ method: "GET", path: "/api/v1/checks/abc" }),
    ).rejects.toThrow(ServiceUnavailableError);
    expect(calls).toHaveLength(1);
  });
});

describe("retry loop — 429 terminal with default retry_after", () => {
  test("RateLimitError sets retry_after=60 when no header, maxRetries=0", async () => {
    const { client } = makeClient(
      [
        () =>
          new Response(JSON.stringify({ error: "rate_limited" }), {
            status: 429,
            headers: { "Content-Type": "application/json" },
          }),
      ],
      {
        retryPolicy: { maxRetries: 0, baseBackoffMs: 1, maxElapsedMs: 30_000 },
      },
    );
    try {
      await client.request({ method: "GET", path: "/api/v1/checks/abc" });
      expect.fail("expected RateLimitError");
    } catch (err) {
      expect(err).toBeInstanceOf(RateLimitError);
      expect((err as RateLimitError).retry_after).toBe(60);
    }
  });
});

describe("retry loop — transport errors", () => {
  test("TypeError on non-retry-safe write raises AmbiguousOutcomeError", async () => {
    const { client, calls } = makeClient([
      () => {
        throw new TypeError("network failure");
      },
    ]);
    const err = (await client
      .request({
        method: "POST",
        path: "/api/v1/checks",
        body: { candidate_id: "c" },
      })
      .catch((e) => e)) as unknown;
    expect(err).toBeInstanceOf(AmbiguousOutcomeError);
    expect((err as AmbiguousOutcomeError).request_description).toBe(
      "POST /api/v1/checks",
    );
    expect((err as AmbiguousOutcomeError).status_code).toBe(0);
    expect((err as AmbiguousOutcomeError).kind).toBe("ops");
    expect((err as Error & { cause?: unknown }).cause).toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(1);
  });

  test("retry-safe write with ONLY transport errors across all attempts raises AmbiguousOutcomeError", async () => {
    // Every attempt throws TypeError. The op is in IDEMPOTENT_OPS and
    // the caller supplied a key, so each attempt retries — but after
    // maxRetries is exhausted the final branch raises
    // AmbiguousOutcomeError rather than letting the original TypeError
    // escape (integrator debugging a duplicate check needs the typed
    // error, per ADR 0184).
    const { client, calls } = makeClient(
      Array.from({ length: 10 }, () => () => {
        throw new TypeError("network failure");
      }),
      {
        retryPolicy: { maxRetries: 2, baseBackoffMs: 1, maxElapsedMs: 30_000 },
      },
    );
    const err = (await client
      .request({
        method: "POST",
        path: "/api/v1/checks",
        body: { candidate_id: "c" },
        headers: { "Idempotency-Key": "abc-123" },
      })
      .catch((e) => e)) as unknown;
    expect(err).toBeInstanceOf(AmbiguousOutcomeError);
    expect((err as Error & { cause?: unknown }).cause).toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(3); // maxRetries=2 → 3 total attempts
  });

  test("TypeError on retry-safe write is retried", async () => {
    let count = 0;
    const { client, calls } = makeClient([
      () => {
        count++;
        if (count === 1) {
          throw new TypeError("network failure");
        }
        return okJson();
      },
    ]);
    const out = await client.request({
      method: "POST",
      path: "/api/v1/checks",
      body: { candidate_id: "c" },
      headers: { "Idempotency-Key": "abc-123" },
    });
    expect(out).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  test("TypeError on GET is re-raised (no ambiguous for reads)", async () => {
    let count = 0;
    const { client } = makeClient(
      [
        () => {
          count++;
          throw new TypeError("network failure");
        },
      ],
      // maxRetries=0 so we see the exhaust-retries case
      {
        retryPolicy: { maxRetries: 0, baseBackoffMs: 1, maxElapsedMs: 30_000 },
      },
    );
    await expect(
      client.request({ method: "GET", path: "/api/v1/checks/abc" }),
    ).rejects.toThrow(TypeError);
    expect(count).toBe(1);
  });

  test("AbortError-named Error on non-retry-safe write is ambiguous", async () => {
    const abortErr = new Error("aborted");
    abortErr.name = "AbortError";
    const { client } = makeClient([
      () => {
        throw abortErr;
      },
    ]);
    await expect(
      client.request({
        method: "POST",
        path: "/api/v1/checks",
        body: { candidate_id: "c" },
      }),
    ).rejects.toThrow(AmbiguousOutcomeError);
  });
});

describe("retry loop — non-retriable 4xx on write", () => {
  test("POST on 409 does not retry", async () => {
    const { client, calls } = makeClient([
      () =>
        new Response(JSON.stringify({ error: "conflict" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
    ]);
    await expect(
      client.request({
        method: "POST",
        path: "/api/v1/checks",
        body: { candidate_id: "c" },
        headers: { "Idempotency-Key": "k" },
      }),
    ).rejects.toThrow(ApiError);
    expect(calls).toHaveLength(1);
  });
});

describe("retry loop — maxRetries=0 opts out", () => {
  test("never retries", async () => {
    const { client, calls } = makeClient([() => status503()], {
      retryPolicy: { maxRetries: 0, baseBackoffMs: 1, maxElapsedMs: 30_000 },
    });
    await expect(
      client.request({
        method: "POST",
        path: "/api/v1/checks",
        body: { candidate_id: "c" },
        headers: { "Idempotency-Key": "k" },
      }),
    ).rejects.toThrow(ServiceUnavailableError);
    expect(calls).toHaveLength(1);
  });
});
