/**
 * Coverage test for ADR 0185 impl 2 — the pagination triad is now
 * uniform across every list-returning resource.
 *
 * ``webhooks-pagination.test.ts`` tests the helper's own semantics
 * exhaustively (list defaults, stream break-stops, listAll cap +
 * collected prefix + null opt-out). This file is thinner: one
 * sanity check per resource proving the triad is wired, since the
 * helper itself is already covered.
 */

import { describe, expect, test } from "vitest";

import { GonosClient } from "../src/client.js";

const API_KEY = "gn_test_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
const BASE_URL = "https://sandbox-api.gonos.co";

function sequenceFetch(pages: unknown[]): typeof fetch {
  const copy = [...pages];
  return (async () => {
    const body = copy.length > 0 ? copy.shift() : pages[pages.length - 1];
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

function page<T>(items: T[], num: number, total_pages: number) {
  return {
    items,
    total: total_pages * 25,
    page: num,
    per_page: 25,
    pages: total_pages,
    has_next: num < total_pages,
    has_prev: num > 1,
  };
}

function makeClient(pages: unknown[]) {
  return new GonosClient({
    apiKey: API_KEY,
    baseUrl: BASE_URL,
    fetchImpl: sequenceFetch(pages),
    retryPolicy: { maxRetries: 0, baseBackoffMs: 1, maxElapsedMs: 30_000 },
  });
}

describe("pagination triad wired on every list-returning resource", () => {
  test("checks.stream walks pages", async () => {
    const client = makeClient([
      page([{ id: "ch_1" }, { id: "ch_2" }], 1, 2),
      page([{ id: "ch_3" }], 2, 2),
    ]);
    const ids: string[] = [];
    for await (const c of client.checks.stream()) ids.push((c as { id: string }).id);
    expect(ids).toEqual(["ch_1", "ch_2", "ch_3"]);
  });

  test("checks.listAll raises on cap overshoot with collected prefix", async () => {
    const client = makeClient([
      page([{ id: "ch_1" }, { id: "ch_2" }], 1, 99),
      page([{ id: "ch_3" }], 2, 99),
    ]);
    const err = (await client.checks.listAll({ maxItems: 2 }).catch((e) => e)) as Error & {
      collected?: unknown[];
    };
    expect(err.message).toContain("checks.listAll");
    expect(err.message).toContain("maxItems=2");
    expect(err.collected).toHaveLength(3);
  });

  test("disputes.stream walks pages", async () => {
    const client = makeClient([
      page([{ id: "dp_1" }], 1, 1),
    ]);
    const ids: string[] = [];
    for await (const d of client.disputes.stream()) ids.push((d as { id: string }).id);
    expect(ids).toEqual(["dp_1"]);
  });

  test("consent.stream walks pages", async () => {
    const client = makeClient([
      page([{ id: "cs_1" }], 1, 1),
    ]);
    const ids: string[] = [];
    for await (const c of client.consent.stream()) ids.push((c as { id: string }).id);
    expect(ids).toEqual(["cs_1"]);
  });

  test("adverse_actions.stream walks pages", async () => {
    const client = makeClient([
      page([{ id: "aa_1" }], 1, 1),
    ]);
    const ids: string[] = [];
    for await (const a of client.adverse_actions.stream())
      ids.push((a as { id: string }).id);
    expect(ids).toEqual(["aa_1"]);
  });

  test("exports.stream walks pages", async () => {
    const client = makeClient([
      page([{ id: "ex_1" }], 1, 1),
    ]);
    const ids: string[] = [];
    for await (const e of client.exports.stream()) ids.push((e as { id: string }).id);
    expect(ids).toEqual(["ex_1"]);
  });

  test("candidates.listAll gained the ADR 0185 maxItems cap (was uncapped in 0.8.0)", async () => {
    const client = makeClient([
      page([{ id: "cd_1" }, { id: "cd_2" }], 1, 99),
      page([{ id: "cd_3" }], 2, 99),
    ]);
    const err = (await client.candidates.listAll({ maxItems: 2 }).catch((e) => e)) as Error & {
      collected?: unknown[];
    };
    expect(err.message).toContain("candidates.listAll");
    expect(err.collected).toHaveLength(3);
  });
});
