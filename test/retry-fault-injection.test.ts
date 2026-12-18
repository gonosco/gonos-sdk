/**
 * Fault-injection suite for the TS SDK retry loop (ADR 0184 A3 lane 4,
 * gonos#3431 bullet 4; gonos-sdk mirror of
 * ``tests/test_sdk/test_retry_fault_injection.py``).
 *
 * The ``retry-loop-integration.test.ts`` suite covers each ADR 0184
 * decision in isolation (one failure shape per test). This file adds
 * mixed-shape scenarios: failures of different kinds interleaved
 * across attempts, ``Retry-After`` accumulation across a retry chain,
 * and the statistical "retry storm" shape ADR 0184's Verification §3
 * cites as the specific failure the fault-injection suite is here to
 * catch ("503-returning upstream causes SDK to retry every <50ms until
 * max_retries, ignoring Retry-After").
 */

import { describe, expect, test } from "vitest";

import { GonosClient } from "../src/client.js";
import { AmbiguousOutcomeError } from "../src/errors.js";

const API_KEY = "gn_test_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
const BASE_URL = "https://sandbox-api.gonos.co";

type Responder = () => Response | Error;

function sequenceFetch(sequence: Responder[]): typeof fetch {
  const copy = sequence.slice();
  const impl = (async () => {
    if (copy.length === 0) {
      throw new Error("fault-injection sequence exhausted");
    }
    const factory = copy.shift()!;
    const result = factory();
    if (result instanceof Error) {
      throw result;
    }
    return result;
  }) as typeof fetch;
  return impl;
}

function makeClient(sequence: Responder[], maxRetries = 3) {
  return new GonosClient({
    apiKey: API_KEY,
    baseUrl: BASE_URL,
    fetchImpl: sequenceFetch(sequence),
    retryPolicy: { maxRetries, baseBackoffMs: 1, maxElapsedMs: 30_000 },
  });
}

const ok = (): Response =>
  new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

const status503 = (retryAfter?: string): (() => Response) => () =>
  new Response(JSON.stringify({ error: "unavailable" }), {
    status: 503,
    headers: {
      "Content-Type": "application/json",
      ...(retryAfter ? { "Retry-After": retryAfter } : {}),
    },
  });

const transportError = (): Error => new TypeError("network failure");

// ---------- Mixed-shape sequences across attempts ----------

describe("mixed-shape failure sequences", () => {
  test("write with key survives TypeError → 503 → TypeError → 200", async () => {
    const client = makeClient([
      transportError,
      status503(),
      transportError,
      ok,
    ]);
    const out = await client.request({
      method: "POST",
      path: "/api/v1/checks",
      body: { x: 1 },
      headers: { "Idempotency-Key": "k" },
    });
    expect(out).toEqual({ ok: true });
  });

  test("final-attempt transport error raises AmbiguousOutcomeError with chained cause", async () => {
    const client = makeClient(
      [status503(), transportError, status503(), transportError],
      3,
    );
    const err = (await client
      .request({
        method: "POST",
        path: "/api/v1/checks",
        body: { x: 1 },
        headers: { "Idempotency-Key": "k" },
      })
      .catch((e) => e)) as unknown;
    expect(err).toBeInstanceOf(AmbiguousOutcomeError);
    expect((err as Error & { cause?: unknown }).cause).toBeInstanceOf(TypeError);
  });
});

// ---------- Retry-After accumulation ----------

describe("Retry-After honoured across the whole chain", () => {
  test("two 503s with Retry-After:1 each → elapsed >= 2s", async () => {
    // ADR 0184 Verification §3: "503-returning upstream causes SDK to
    // retry every <50ms until max_retries, ignoring Retry-After". A
    // loop that honours Retry-After on attempt 0 but forgets on
    // attempt 1 produces that shape.
    const client = makeClient([status503("1"), status503("1"), ok], 2);
    const t0 = Date.now();
    const out = await client.request({
      method: "GET",
      path: "/api/v1/checks/abc",
    });
    const elapsed = Date.now() - t0;
    expect(out).toEqual({ ok: true });
    expect(
      elapsed,
      `Retry-After honoured once but not across the chain; elapsed=${elapsed}ms`,
    ).toBeGreaterThanOrEqual(2000);
  });
});

// ---------- Statistical: jitter distribution + no-storm property ----------

describe("jitter distribution — retry storm prevention", () => {
  // Load-bearing sample size: with N=40, P(all 40 gaps < base/2) is
  // 2**-40 ≈ 1e-12. Shrinking N to speed the test up weakens the
  // no-storm bound; at N=10 it rises to 1-in-1000, a real flake risk.
  // Keep ≥ 30. ADR 0184 Verification §3 cites exactly this property.
  const SAMPLE_SIZE = 40;

  test(
    "across many runs, backoff gaps sit inside full-jitter band and are not pathologically zero",
    { timeout: 15_000 },
    async () => {
    const baseBackoffMs = 50;
    const gapsAttempt0: number[] = [];
    const gapsAttempt1: number[] = [];

    for (let i = 0; i < SAMPLE_SIZE; i++) {
      const tAttempts: number[] = [];
      const timed = (resp: Response): Responder => () => {
        tAttempts.push(Date.now());
        return resp.clone();
      };
      const r503 = new Response(JSON.stringify({ error: "u" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
      const rOk = new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
      const client = new GonosClient({
        apiKey: API_KEY,
        baseUrl: BASE_URL,
        fetchImpl: sequenceFetch([timed(r503), timed(r503), timed(rOk)]),
        retryPolicy: { maxRetries: 2, baseBackoffMs, maxElapsedMs: 30_000 },
      });
      const out = await client.request({
        method: "GET",
        path: "/api/v1/checks/abc",
      });
      expect(out).toEqual({ ok: true });
      expect(tAttempts).toHaveLength(3);
      gapsAttempt0.push(tAttempts[1]! - tAttempts[0]!);
      gapsAttempt1.push(tAttempts[2]! - tAttempts[1]!);
    }

    const upper0 = baseBackoffMs; // ms
    const upper1 = baseBackoffMs * 2;
    const slack = 50; // scheduler jitter
    for (const g of gapsAttempt0) {
      expect(g).toBeGreaterThanOrEqual(0);
      expect(g).toBeLessThanOrEqual(upper0 + slack);
    }
    for (const g of gapsAttempt1) {
      expect(g).toBeGreaterThanOrEqual(0);
      expect(g).toBeLessThanOrEqual(upper1 + slack);
    }
    // No-storm property: at least one gap in the sample is >= base/2.
    // A pathological loop that produced ~0ms gaps would fail here.
    expect(Math.max(...gapsAttempt0)).toBeGreaterThanOrEqual(baseBackoffMs / 2);
    expect(
      gapsAttempt0.length,
      "sample size shrank — see the comment above about the no-storm bound",
    ).toBe(SAMPLE_SIZE);
    },
  );
});
