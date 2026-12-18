/**
 * Tests for the ADR 0185 webhook pagination triad:
 * ``WebhooksResource.list()`` returns ``Paginated<T>``,
 * ``WebhooksResource.stream()`` is a lazy iterator, and
 * ``WebhooksResource.listAll()`` collects with an opt-in
 * ``maxItems`` cap.
 *
 * Reference impl per ADR 0185 Follow-ups #1 — any follow-up that
 * mirrors the triad to another resource should pass the same test
 * shape.
 */

import { describe, expect, test } from "vitest";

import { GonosClient } from "../src/client.js";
import type { WebhookEndpointResponse } from "../src/api-types.js";

const API_KEY = "gn_test_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
const BASE_URL = "https://sandbox-api.gonos.co";

function endpoint(i: number): WebhookEndpointResponse {
  return {
    id: `wh_${i}`,
    url: `https://example.com/hook-${i}`,
    events: ["check.completed"],
    secret_preview: `whsec_...${i}`,
    organization_id: "org_test",
    created_at: "2026-12-18T00:00:00Z",
    status: "active",
    deliver_in_sandbox: false,
    subscribes_to_all: false,
  } as unknown as WebhookEndpointResponse;
}

function page(items: WebhookEndpointResponse[], num: number, total_pages: number) {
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

type FetchCall = { url: string; init: RequestInit };

function makeClient(responder: (call: FetchCall) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: FetchCall = {
      url: typeof input === "string" ? input : input.toString(),
      init: init ?? {},
    };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;
  const client = new GonosClient({
    apiKey: API_KEY,
    baseUrl: BASE_URL,
    fetchImpl: impl,
    retryPolicy: { maxRetries: 0, baseBackoffMs: 1, maxElapsedMs: 30_000 },
  });
  return { client, calls };
}

function okJson(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("webhooks.list — ADR 0185 shape", () => {
  test("returns the full Paginated<T> page", async () => {
    const p = page([endpoint(1), endpoint(2)], 1, 1);
    const { client, calls } = makeClient(() => okJson(p));
    const result = await client.webhooks.list();
    expect(result).toEqual(p);
    expect(calls).toHaveLength(1);
    // Defaults applied in the query string.
    expect(calls[0]!.url).toContain("page=1");
    expect(calls[0]!.url).toContain("per_page=25");
  });

  test("passes through explicit page / per_page", async () => {
    const { client, calls } = makeClient(() => okJson(page([endpoint(1)], 3, 5)));
    await client.webhooks.list({ page: 3, per_page: 10 });
    expect(calls[0]!.url).toContain("page=3");
    expect(calls[0]!.url).toContain("per_page=10");
  });
});

describe("webhooks.stream — lazy iteration", () => {
  test("walks every page until has_next=false", async () => {
    const pages = [
      page([endpoint(1), endpoint(2)], 1, 3),
      page([endpoint(3), endpoint(4)], 2, 3),
      page([endpoint(5)], 3, 3),
    ];
    let callIdx = 0;
    const { client, calls } = makeClient(() => {
      return okJson(pages[callIdx++]);
    });
    const collected: WebhookEndpointResponse[] = [];
    for await (const item of client.webhooks.stream()) {
      collected.push(item);
    }
    expect(collected.map((e) => e.id)).toEqual(["wh_1", "wh_2", "wh_3", "wh_4", "wh_5"]);
    expect(calls).toHaveLength(3);
  });

  test("breaking mid-iteration stops fetching further pages", async () => {
    // ADR 0185: stream is page-sequential, no fetch-ahead. Breaking
    // after one item from page 1 must leave page 2 un-fetched.
    const p1 = page([endpoint(1), endpoint(2)], 1, 5);
    let callCount = 0;
    const { client, calls } = makeClient(() => {
      callCount++;
      return okJson(p1);
    });
    for await (const item of client.webhooks.stream()) {
      expect(item.id).toBe("wh_1");
      break;
    }
    expect(callCount).toBe(1);
    expect(calls).toHaveLength(1);
  });

  test("starts at params.page when given", async () => {
    const pages = [
      page([endpoint(3), endpoint(4)], 2, 3),
      page([endpoint(5)], 3, 3),
    ];
    let callIdx = 0;
    const { client, calls } = makeClient(() => okJson(pages[callIdx++]));
    const collected: string[] = [];
    for await (const item of client.webhooks.stream({ page: 2 })) {
      collected.push(item.id);
    }
    expect(collected).toEqual(["wh_3", "wh_4", "wh_5"]);
    expect(calls[0]!.url).toContain("page=2");
    expect(calls[1]!.url).toContain("page=3");
  });
});

describe("webhooks.listAll — bounded collect", () => {
  test("collects every page below the default cap", async () => {
    const pages = [
      page([endpoint(1), endpoint(2)], 1, 2),
      page([endpoint(3)], 2, 2),
    ];
    let callIdx = 0;
    const { client } = makeClient(() => okJson(pages[callIdx++]));
    const all = await client.webhooks.listAll();
    expect(all.map((e) => e.id)).toEqual(["wh_1", "wh_2", "wh_3"]);
  });

  test("raises on cap overshoot with collected prefix on the error", async () => {
    // A buggy server that returns has_next=true forever. Cap=3
    // means after the 4th item we raise. The 4th item is on page 2.
    const pages = [
      page([endpoint(1), endpoint(2)], 1, 99),
      page([endpoint(3), endpoint(4)], 2, 99),
    ];
    let callIdx = 0;
    const { client } = makeClient(() => okJson(pages[callIdx++]));
    const err = (await client.webhooks
      .listAll({ maxItems: 3 })
      .catch((e) => e)) as Error & { collected?: unknown[] };
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("maxItems=3");
    expect(err.collected).toHaveLength(4); // 4 items collected before the raise
  });

  test("maxItems: null opts out of the cap", async () => {
    // Legitimate 100-row collection that would hit any reasonable
    // default cap only on a bogus server; here we return a finite
    // pages-ended chain to prove the opt-out doesn't infinite-loop.
    const pages = [
      page(Array.from({ length: 25 }, (_, i) => endpoint(i)), 1, 2),
      page(Array.from({ length: 25 }, (_, i) => endpoint(i + 25)), 2, 2),
    ];
    let callIdx = 0;
    const { client } = makeClient(() => okJson(pages[callIdx++]));
    const all = await client.webhooks.listAll({ maxItems: null });
    expect(all).toHaveLength(50);
  });
});
