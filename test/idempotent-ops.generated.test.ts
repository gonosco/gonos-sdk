/**
 * Guard: ``src/_idempotent_ops.generated.ts`` must match a fresh
 * regeneration from ``openapi.json``.
 *
 * TypeScript mirror of ``gonos#3498``'s Python drift guard at
 * ``tests/test_sdk/test_idempotent_ops_generated.py``. ADR 0184 defines
 * the SDK retry policy: writes are auto-retried only when the operation
 * is in ``IDEMPOTENT_OPS``. That set is vendored from the server's
 * ``openapi.json``; a drift gate refuses any commit where the committed
 * set and a fresh regeneration disagree.
 *
 * Same discipline as ``errors.generated.test.ts`` (gonos#3065) and
 * ``statuses.generated.test.ts`` (gonos#3477).
 */

import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";

import { IDEMPOTENT_OPS } from "../src/_idempotent_ops.generated.js";
import {
  OUTPUT_PATH,
  collectOps,
  render,
} from "../scripts/generate-idempotent-ops.mjs";

describe("IDEMPOTENT_OPS drift gate", () => {
  test("committed file matches a fresh regeneration", async () => {
    const committed = await readFile(OUTPUT_PATH, "utf-8");
    const fresh = render(await collectOps());
    expect(committed).toBe(fresh);
  });

  test("set is non-empty", () => {
    // Regression guard: an empty frozenset would make every retry-gate
    // test pass vacuously (nothing retried → pre-A3 behaviour).
    expect(IDEMPOTENT_OPS.length).toBeGreaterThan(20);
  });

  test("both v1 and v2 halves are emitted", () => {
    // The server mounts v2 as a re-export of v1 via include_router, so
    // a route marked x-idempotent: true always produces two openapi
    // entries. A generator that collapsed to one would silently remove
    // retry support for whichever version the SDK's base_url targets.
    const v1 = IDEMPOTENT_OPS.filter(([, p]) => p.startsWith("/api/v1/"));
    const v2 = IDEMPOTENT_OPS.filter(([, p]) => p.startsWith("/api/v2/"));
    expect(v1.length, "no /api/v1/ entries").toBeGreaterThan(0);
    expect(v2.length, "no /api/v2/ entries").toBeGreaterThan(0);

    const v1Suffixes = new Set(v1.map(([m, p]) => `${m} ${p.replace(/^\/api\/v1/, "")}`));
    const v2Suffixes = new Set(v2.map(([m, p]) => `${m} ${p.replace(/^\/api\/v2/, "")}`));
    expect(v1Suffixes).toEqual(v2Suffixes);
  });

  test("tuple shape: upper-case METHOD, absolute path", () => {
    for (const entry of IDEMPOTENT_OPS) {
      expect(entry).toHaveLength(2);
      const [method, path] = entry;
      expect(method).toBe(method.toUpperCase());
      expect(path.startsWith("/")).toBe(true);
    }
  });
});
