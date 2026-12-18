import { describe, expect, it, vi } from "vitest";

import {
  ApiError,
  AuthenticationError,
  BadGatewayError,
  EnvironmentMismatchError,
  GonosClient,
  type CheckCreateParams,
  NotFoundError,
  RateLimitError,
  RequestTimeoutError,
  ValidationError,
} from "../src/index.js";

interface MockResponse {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function mockClient(responder: (call: RecordedCall) => MockResponse) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const call: RecordedCall = { url, method: init.method ?? "GET", headers, body };
    calls.push(call);
    const r = responder(call);
    const respHeaders = new Headers(r.headers ?? {});
    if (!respHeaders.has("Content-Type")) respHeaders.set("Content-Type", "application/json");
    // 204/205/304 must have a null body per the Fetch spec.
    const responseBody = r.body === undefined ? null : JSON.stringify(r.body);
    return new Response(responseBody, { status: r.status, headers: respHeaders });
  }) as unknown as typeof fetch;

  const client = new GonosClient({
    apiKey: "gn_test_abc",
    baseUrl: "https://api.example.com",
    fetchImpl,
    // ADR 0184 made ``maxRetries=3`` the default, so a mock responder
    // that returns the same retriable status on every call now produces
    // 4 fetches (initial + 3 retries) rather than 1. These tests assert
    // the pre-retry single-shot semantics (status mapping, header
    // parsing, timeout behaviour) and deliberately opt out — the retry
    // behaviour itself is covered by ``retry-loop-integration.test.ts``.
    retryPolicy: { maxRetries: 0, baseBackoffMs: 1, maxElapsedMs: 30_000 },
  });
  return { client, calls };
}

// Synthetic fixture representing a prior explicit certification, not a real approval.
const CERTIFIED_EMPLOYMENT = {
  permissible_purpose: "employment",
  purpose_certification: true,
  certification_text_hash: "sha256:" + "a".repeat(64),
} as const;

describe("GonosClient transport", () => {
  it.each(["before headers", "during the body"])("enforces the deadline %s", async (phase) => {
    vi.useFakeTimers();
    try {
      const readBody = vi.fn(() => new Promise(() => {}));
      const fetchImpl = vi.fn<typeof fetch>(() =>
        phase === "before headers"
          ? new Promise(() => {})
          : Promise.resolve(Object.assign(new Response("{}"), { json: readBody })),
      );
      const client = new GonosClient({ apiKey: "gn_test_fixture", timeoutMs: 20, fetchImpl, retryPolicy: { maxRetries: 0, baseBackoffMs: 1, maxElapsedMs: 30_000 } });
      const request = client.request({ path: "/api/v1/environment" });
      const result = expect(request).rejects.toBeInstanceOf(RequestTimeoutError);

      await vi.advanceTimersByTimeAsync(20);
      await result;
      expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      if (phase === "during the body") expect(readBody).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([null, "not JSON", "null", "[]", '"failure"', '{"detail":[],"error":503}'])(
    "keeps the 502 status and correlation ID for response %s",
    async (body) => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(body, { status: 502, headers: { "X-Correlation-ID": "ref-502" } }),
      );
      const client = new GonosClient({ apiKey: "gn_test_fixture", fetchImpl, retryPolicy: { maxRetries: 0, baseBackoffMs: 1, maxElapsedMs: 30_000 } });
      await expect(client.request({ path: "/api/v1/environment" })).rejects.toMatchObject({
        name: BadGatewayError.name,
        status_code: 502,
        detail: null,
        correlation_id: "ref-502",
      });
    },
  );
});

describe("GonosClient environment routing", () => {
  it.each([
    ["gn_test_fixture", undefined, "https://sandbox-api.gonos.co"],
    ["gn_live_fixture", undefined, "https://api.gonos.co"],
    ["legacy_fixture", undefined, "https://api.gonos.co"],
    ["gn_test_fixture", "https://api.sandbox.example/gonos/", "https://api.sandbox.example/gonos"],
    ["gn_live_fixture", "http://localhost:8000/", "http://localhost:8000"],
    ["gn_test_fixture", "https://sandbox-api.gonos.co/", "https://sandbox-api.gonos.co"],
    ["legacy_fixture", "https://sandbox-api.gonos.co/", "https://sandbox-api.gonos.co"],
  ])("routes %s with configured URL %s", async (apiKey, baseUrl, expectedBaseUrl) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new GonosClient({ apiKey, baseUrl, fetchImpl });

    await client.request({ path: "/api/v1/environment" });
    expect(fetchImpl).toHaveBeenCalledWith(
      `${expectedBaseUrl}/api/v1/environment`,
      expect.any(Object),
    );
  });

  it.each([
    ["gn_test_", "https://API.gonos.co/", "https://api.gonos.co", "https://sandbox-api.gonos.co", "sandbox"],
    ["gn_live_", "https://sandbox-api.gonos.co./proxy", "https://sandbox-api.gonos.co.", "https://api.gonos.co", "live"],
  ] as const)("rejects %s with mismatched URL %s before calling fetch", (
    keyPrefix, baseUrl, configuredOrigin, expectedBaseUrl, expectedMode,
  ) => {
    const apiKey = `${keyPrefix}fixture-secret`;
    const fetchImpl = vi.fn<typeof fetch>();

    expect(() => new GonosClient({ apiKey, baseUrl, fetchImpl })).toThrow(EnvironmentMismatchError);
    try {
      new GonosClient({ apiKey, baseUrl, fetchImpl });
    } catch (error) {
      expect(error).toMatchObject({
        key_prefix: keyPrefix,
        configured_base_url: configuredOrigin,
        expected_base_url: expectedBaseUrl,
        expected_mode: expectedMode,
      });
      expect(String(error)).not.toContain(apiKey);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("integration helpers", () => {
  it("health verifies the key and maps the environment response", async () => {
    const { client, calls } = mockClient(() => ({
      status: 200,
      body: { mode: "sandbox", organization: { id: "org_123" } },
    }));
    const health = await client.health();

    expect(health).toEqual({
      ok: true,
      environment: "sandbox",
      organization_id: "org_123",
      latency_ms: expect.any(Number),
    });
    expect(calls[0]).toMatchObject({
      method: "GET",
      url: "https://api.example.com/api/v1/environment",
      headers: { "x-api-key": "gn_test_abc" },
    });
  });

  it("health preserves authentication failures", async () => {
    const { client } = mockClient(() => ({
      status: 401,
      body: { detail: "Authentication failed", correlation_id: "ref-auth" },
    }));
    await expect(client.health()).rejects.toBeInstanceOf(AuthenticationError);
  });

  it("listAll follows has_next and preserves filters across pages", async () => {
    const { client, calls } = mockClient(({ url }) => {
      const page = Number(new URL(url).searchParams.get("page"));
      return {
        status: 200,
        body: { page, items: [{ id: `candidate-${page}` }], has_next: page === 2 },
      };
    });
    expect(await client.candidates.listAll({ page: 2, per_page: 1, external_id: "external-1" }))
      .toEqual([{ id: "candidate-2" }, { id: "candidate-3" }]);
    expect(calls.map(({ url }) => {
      const query = new URL(url).searchParams;
      return [query.get("page"), query.get("per_page"), query.get("external_id")];
    })).toEqual([["2", "1", "external-1"], ["3", "1", "external-1"]]);
  });

  it("stream fetches no additional pages when the caller stops", async () => {
    const { client, calls } = mockClient(() => ({
      status: 200,
      body: { items: [{ id: "candidate-1" }], has_next: true },
    }));
    const candidates = client.candidates.stream();
    expect(calls).toHaveLength(0);
    expect((await candidates.next()).value).toEqual({ id: "candidate-1" });
    await candidates.return(undefined);
    expect(calls).toHaveLength(1);
  });

  it("uses the public analytics and usage routes and preserves an empty summary", async () => {
    const { client, calls } = mockClient(({ url }) => ({
      status: 200,
      body: new URL(url).pathname === "/api/v1/usage/summary" ? null : { items: [], total: 0 },
    }));

    await client.analytics.get_dashboard();
    expect(await client.analytics.get_timeseries({ from_date: "2026-01-01", to_date: "2026-01-31" }))
      .toEqual({ items: [], total: 0 });
    expect(await client.usage.getSummary({ billing_period: "2026-01" })).toBeNull();
    expect(calls.map(({ url }) => url)).toEqual([
      "https://api.example.com/api/v1/analytics/dashboard",
      "https://api.example.com/api/v1/analytics/timeseries?from_date=2026-01-01&to_date=2026-01-31",
      "https://api.example.com/api/v1/usage/summary?billing_period=2026-01",
    ]);
  });
});

describe("explicit check certification", () => {
  it("retrieves canonical text without creating or certifying an order", async () => {
    const body = { purpose: "employment", text: "Synthetic fixture text", hash: CERTIFIED_EMPLOYMENT.certification_text_hash, accepted_hashes: [CERTIFIED_EMPLOYMENT.certification_text_hash] };
    const { client, calls } = mockClient(() => ({ status: 200, body }));
    expect(await client.checks.getCertification("employment")).toEqual(body);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", url: "https://api.example.com/api/v1/certifications/employment" });
    expect(calls[0]?.body).toBeUndefined();
  });

  it.each([
    { candidate_id: "cand_fixture" },
    { candidate_id: "cand_fixture", permissible_purpose: "employment", certification_text_hash: CERTIFIED_EMPLOYMENT.certification_text_hash },
    { candidate_id: "cand_fixture", permissible_purpose: "employment", purpose_certification: false, certification_text_hash: CERTIFIED_EMPLOYMENT.certification_text_hash },
    { candidate_id: "cand_fixture", permissible_purpose: "employment", purpose_certification: true },
    { candidate_id: "cand_fixture", permissible_purpose: "employment", purpose_certification: true, certification_text_hash: " " },
    { candidate_id: "cand_fixture", permissible_purpose: "tenant_screening" },
  ])("rejects missing or unconfirmed certification without sending a request (%#)", input => {
    const { client, calls } = mockClient(() => ({ status: 201, body: {} }));
    expect(() => client.checks.create(input as CheckCreateParams)).toThrow();
    expect(calls).toHaveLength(0);
  });

  it("allows an explicit non-employment purpose and does not synthesize an employment hash", async () => {
    const { client, calls } = mockClient(() => ({ status: 201, body: { id: "check_fixture" } }));
    await client.checks.create({
      candidate_id: "cand_fixture", permissible_purpose: "tenant_screening", purpose_certification: true,
    });
    expect(calls[0]?.body).toEqual({
      candidate_id: "cand_fixture", package: "standard", permissible_purpose: "tenant_screening", purpose_certification: true,
    });
  });
});

describe("GonosClient resources", () => {
  it("candidates.create POSTs to /api/v1/candidates with the API key", async () => {
    const { client, calls } = mockClient(() => ({
      status: 201,
      body: {
        id: "cand_1",
        first_name: "Jane",
        last_name: "Doe",
        organization_id: "org_1",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    }));

    const candidate = await client.candidates.create({
      first_name: "Jane",
      last_name: "Doe",
      email: "jane@example.com",
    });

    expect(candidate.id).toBe("cand_1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("https://api.example.com/api/v1/candidates");
    expect(calls[0]!.headers["x-api-key"]).toBe("gn_test_abc");
    expect(calls[0]!.body).toEqual({
      first_name: "Jane",
      last_name: "Doe",
      email: "jane@example.com",
    });
  });

  it("candidates.upsert PUTs to /candidates/by-external-id/{external_id} with URL-encoded id", async () => {
    const { client, calls } = mockClient(() => ({
      status: 200,
      body: {
        id: "cand_42",
        first_name: "Jane",
        last_name: "Doe",
        external_id: "worker/42 special",
        organization_id: "org_1",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    }));

    const candidate = await client.candidates.upsert({
      external_id: "worker/42 special",
      first_name: "Jane",
      last_name: "Doe",
    });

    expect(candidate.id).toBe("cand_42");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("PUT");
    // URL-encoded external_id survives the round-trip — critical for keys
    // containing slashes, spaces, or other non-URL-safe bytes.
    expect(calls[0]!.url).toBe(
      "https://api.example.com/api/v1/candidates/by-external-id/worker%2F42%20special",
    );
    // Body carries only the fields, NOT the external_id (URL is authoritative
    // per the backend contract).
    expect(calls[0]!.body).toEqual({ first_name: "Jane", last_name: "Doe" });
  });

  it("checks.create defaults the package and forwards the idempotency key", async () => {
    const { client, calls } = mockClient(() => ({
      status: 201,
      body: {
        id: "chk_1",
        candidate_id: "cand_1",
        organization_id: "org_1",
        status: "created",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    }));

    await client.checks.create({ ...CERTIFIED_EMPLOYMENT, candidate_id: "cand_1", idempotency_key: "key-123" });

    expect(calls[0]!.url).toBe("https://api.example.com/api/v1/checks");
    expect(calls[0]!.headers["idempotency-key"]).toBe("key-123");
    expect(calls[0]!.body).toMatchObject({
      candidate_id: "cand_1",
      package: "standard",
      permissible_purpose: "employment",
      purpose_certification: true,
    });
  });

  it("checks.list builds the query string", async () => {
    const { client, calls } = mockClient(() => ({
      status: 200,
      body: { items: [], total: 0, page: 2, per_page: 50, pages: 0 },
    }));

    const page = await client.checks.list({ page: 2, per_page: 50, status: "completed" });

    expect(page.page).toBe(2);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/api/v1/checks");
    expect(url.searchParams.get("page")).toBe("2");
    expect(url.searchParams.get("per_page")).toBe("50");
    expect(url.searchParams.get("status")).toBe("completed");
  });

  it("reports.get uses the API's check report subresource", async () => {
    const { client, calls } = mockClient(() => ({
      status: 200,
      body: {
        id: "rpt_1",
        check_id: "chk/1 special",
        status: "final",
        disposition: "clear",
        created_at: "2026-01-01T00:00:00Z",
      },
    }));

    const report = await client.reports.get("chk/1 special");
    expect(report.id).toBe("rpt_1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toBe(
      "https://api.example.com/api/v1/checks/chk%2F1%20special/report",
    );
  });

  it("delete returns void on 204 without throwing", async () => {
    const { client, calls } = mockClient(() => ({ status: 204 }));
    await expect(client.candidates.delete("cand_1")).resolves.toBeDefined();
    expect(calls[0]!.method).toBe("DELETE");
  });
});

describe("error mapping", () => {
  it("maps 404 to NotFoundError", async () => {
    const { client } = mockClient(() => ({
      status: 404,
      body: { error: "not_found", detail: "no such candidate" },
    }));
    await expect(client.candidates.get("missing")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("maps 422 to ValidationError", async () => {
    const { client } = mockClient(() => ({
      status: 422,
      body: { error: "validation_error", detail: "bad input" },
    }));
    await expect(
      client.candidates.create({ first_name: "", last_name: "" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("maps 429 to RateLimitError and parses Retry-After", async () => {
    const { client } = mockClient(() => ({
      status: 429,
      body: { error: "rate_limited" },
      headers: { "Retry-After": "30" },
    }));
    await client.checks.list().then(
      () => {
        throw new Error("expected rejection");
      },
      (err: unknown) => {
        expect(err).toBeInstanceOf(RateLimitError);
        expect((err as RateLimitError).retry_after).toBe(30);
      },
    );
  });
});

describe("ApiError.kind", () => {
  it("passes through the three published kinds", () => {
    for (const k of ["user", "retryable", "ops"] as const) {
      expect(new ApiError({ status_code: 400, error: "e", kind: k }).kind).toBe(k);
    }
  });

  it("defaults to ops when absent — an older API deploy must not leak", () => {
    expect(new ApiError({ status_code: 400, error: "e" }).kind).toBe("ops");
  });

  it("defaults to ops for an unrecognized kind this SDK predates", () => {
    expect(new ApiError({ status_code: 400, error: "e", kind: "spicy" }).kind).toBe("ops");
  });
});

// #733 (0.1.1) — the three shipping blocker fixes + one nit.
describe("#733 blocker fixes", () => {
  describe("consent.create sends every API-required field", () => {
    it("forwards disclosure_version and permissible_purpose (the 0.1.0-dropped fields)", async () => {
      const { client, calls } = mockClient(() => ({
        status: 201,
        body: { id: "cs_1", status: "pending" },
      }));
      await client.consent.create({
        candidate_id: "cand_1",
        check_id: "chk_1",
        disclosure_version: "v2.0",
        permissible_purpose: "employment",
        disclosure_type: "standalone",
        locale: "en",
      });
      expect(calls[0].body).toEqual({
        candidate_id: "cand_1",
        check_id: "chk_1",
        disclosure_version: "v2.0",
        permissible_purpose: "employment",
        disclosure_type: "standalone",
        locale: "en",
      });
    });

    it("forwards optional mobile deep-link + i18n fields when supplied", async () => {
      const { client, calls } = mockClient(() => ({ status: 201, body: { id: "cs_1" } }));
      await client.consent.create({
        candidate_id: "cand_1",
        check_id: "chk_1",
        disclosure_version: "v2.0",
        permissible_purpose: "employment",
        disclosure_type: "standalone",
        return_url: "acme://consent-complete/?session_id=x",
        locale: "es",
        candidate_state: "CA",
        metadata: { source: "onboarding" },
      });
      expect(calls[0].body).toMatchObject({
        return_url: "acme://consent-complete/?session_id=x",
        locale: "es",
        candidate_state: "CA",
        metadata: { source: "onboarding" },
      });
    });

    it("omits optional fields from the body when not supplied", async () => {
      // ``locale`` + ``disclosure_type`` are REQUIRED per the typed
      // request contract — testing their omission would contradict the
      // SDK's declared shape. This test now asserts only the fields
      // that ARE optional stay off the body.
      const { client, calls } = mockClient(() => ({ status: 201, body: { id: "cs_1" } }));
      await client.consent.create({
        candidate_id: "cand_1",
        check_id: "chk_1",
        disclosure_version: "v2.0",
        permissible_purpose: "employment",
        disclosure_type: "standalone",
        locale: "en",
      });
      const body = calls[0].body as Record<string, unknown>;
      expect(body).not.toHaveProperty("return_url");
      expect(body).not.toHaveProperty("candidate_state");
      expect(body).not.toHaveProperty("metadata");
    });
  });

  describe("checks.create — certification_text_hash + disposition", () => {
    it("forwards certification_text_hash in the body when supplied", async () => {
      const { client, calls } = mockClient(() => ({ status: 201, body: { id: "chk_1" } }));
      await client.checks.create({
        ...CERTIFIED_EMPLOYMENT,
        candidate_id: "cand_1",
        certification_text_hash: "sha256:" + "a".repeat(64),
      });
      expect(calls[0].body).toMatchObject({
        certification_text_hash: "sha256:" + "a".repeat(64),
      });
    });

    it("folds disposition into X-Gonos-Test-Disposition when the key is sandbox", async () => {
      const { client, calls } = mockClient(() => ({ status: 201, body: { id: "chk_1" } }));
      // mockClient uses ``gn_test_abc`` — a sandbox key, so disposition is accepted.
      await client.checks.create({ ...CERTIFIED_EMPLOYMENT, candidate_id: "cand_1", disposition: "clear" });
      expect(calls[0].headers["x-gonos-test-disposition"]).toBe("clear");
    });

    it("throws SDK-side when disposition is set on a live key", () => {
      const client = new GonosClient({
        apiKey: "gn_live_abc",
        baseUrl: "https://api.example.com",
      });
      expect(() =>
        client.checks.create({ ...CERTIFIED_EMPLOYMENT, candidate_id: "cand_1", disposition: "hit" }),
      ).toThrow(/sandbox-only/);
    });
  });

  describe("ApiError preserves field_errors and fix_suggestion from 422 bodies", () => {
    it("populates both from the response payload", async () => {
      const { client } = mockClient(() => ({
        status: 422,
        body: {
          error: "validation_error",
          detail: "check_id: field required",
          errors: [
            { field: "check_id", message: "field required", type: "missing" },
          ],
          fix_suggestion: "Include check_id in the request body.",
        },
      }));
      await client.candidates.create({ first_name: "J", last_name: "D" }).then(
        () => {
          throw new Error("expected rejection");
        },
        (err: unknown) => {
          expect(err).toBeInstanceOf(ValidationError);
          const v = err as ValidationError;
          expect(v.field_errors).toEqual([
            { field: "check_id", message: "field required", type: "missing" },
          ]);
          expect(v.fix_suggestion).toBe("Include check_id in the request body.");
        },
      );
    });

    it("defaults to empty array and null when the body omits them (older API deploy)", () => {
      const e = new ApiError({ status_code: 500, error: "server_error" });
      expect(e.field_errors).toEqual([]);
      expect(e.fix_suggestion).toBeNull();
    });
  });
});

// Selky's follow-up DX feedback after the 0.2.0 integration.
describe("0.4.0 DX gap fixes", () => {
  describe("WebhookEventType export enables exhaustive switch", () => {
    it("is a compile-time union of every server-emitted event", async () => {
      // Runtime assertion: import the type via a type-position expression and
      // verify the SDK exports it. If someone drops the export, this test
      // fails at compile time (before the runtime check even runs).
      const mod = await import("../src/index.js");
      // The union is a type — nothing to check at runtime. But the module's
      // ambient type declaration exports it, which tsc validates during
      // ``npm run build``. If ``WebhookEventType`` were removed from the
      // barrel, the compilation of this test file would fail.
      type _AssertExport = import("../src/index.js").WebhookEventType;
      const sentinel: _AssertExport = "consent_session.completed";
      expect(sentinel).toBe("consent_session.completed");
      // Sanity: module namespace exists.
      expect(typeof mod).toBe("object");
    });
  });

  describe("Idempotency-Key coverage on the endpoints Selky flagged", () => {
    it("candidates.upsert folds idempotency_key into the header", async () => {
      const { client, calls } = mockClient(() => ({
        status: 200,
        body: { id: "cand_1", first_name: "J", last_name: "D" },
      }));
      await client.candidates.upsert({
        external_id: "ext-1",
        first_name: "Jane",
        last_name: "Doe",
        idempotency_key: "cli-key-1",
      });
      expect(calls[0].headers["idempotency-key"]).toBe("cli-key-1");
      // Body should NOT carry idempotency_key — it's a header, not a field.
      expect(calls[0].body).not.toHaveProperty("idempotency_key");
    });

    it("candidates.create folds idempotency_key into the header", async () => {
      const { client, calls } = mockClient(() => ({
        status: 201,
        body: { id: "cand_2", first_name: "J", last_name: "D" },
      }));
      await client.candidates.create({
        first_name: "Jane",
        last_name: "Doe",
        idempotency_key: "cli-key-2",
      });
      expect(calls[0].headers["idempotency-key"]).toBe("cli-key-2");
      expect(calls[0].body).not.toHaveProperty("idempotency_key");
    });

    it("consent.create folds idempotency_key into the header", async () => {
      const { client, calls } = mockClient(() => ({
        status: 201,
        body: { id: "cs_1", status: "pending" },
      }));
      await client.consent.create({
        candidate_id: "cand_1",
        check_id: "chk_1",
        disclosure_version: "v2.0",
        permissible_purpose: "employment",
        disclosure_type: "standalone",
        locale: "en",
        idempotency_key: "cli-key-3",
      });
      expect(calls[0].headers["idempotency-key"]).toBe("cli-key-3");
      expect(calls[0].body).not.toHaveProperty("idempotency_key");
    });

    it("omits the header when idempotency_key is not supplied", async () => {
      const { client, calls } = mockClient(() => ({ status: 201, body: { id: "cs_1" } }));
      await client.consent.create({
        candidate_id: "cand_1",
        check_id: "chk_1",
        disclosure_version: "v2.0",
        permissible_purpose: "employment",
        disclosure_type: "standalone",
        locale: "en",
      });
      expect(calls[0].headers["idempotency-key"]).toBeUndefined();
    });
  });
});

// 0.4.1 — security + correctness fixes from the 2026-08-08 SDK review.
describe("0.4.1 security fixes", () => {
  describe("header precedence — SDK headers cannot be overridden by caller", () => {
    it("caller cannot override X-API-Key via opts.headers on client.request", async () => {
      const { client, calls } = mockClient(() => ({ status: 200, body: {} }));
      await client.request({
        method: "GET",
        path: "/api/v1/anything",
        // Simulates the attack: an integrator forwards HTTP request
        // headers from an untrusted upstream source into client.request.
        headers: { "X-API-Key": "gn_live_attacker_key" },
      });
      // The client's own key wins; the attacker header is dropped.
      expect(calls[0].headers["x-api-key"]).toBe("gn_test_abc");
      expect(calls[0].headers["x-api-key"]).not.toBe("gn_live_attacker_key");
    });

    it("caller cannot override Content-Type or Accept", async () => {
      const { client, calls } = mockClient(() => ({ status: 200, body: {} }));
      await client.request({
        method: "POST",
        path: "/api/v1/anything",
        body: { x: 1 },
        headers: {
          "Content-Type": "text/xml",
          Accept: "text/xml",
        },
      });
      expect(calls[0].headers["content-type"]).toBe("application/json");
      expect(calls[0].headers["accept"]).toBe("application/json");
    });

    it("caller headers OTHER than the SDK-managed set still pass through", async () => {
      const { client, calls } = mockClient(() => ({ status: 200, body: {} }));
      await client.request({
        method: "GET",
        path: "/api/v1/anything",
        headers: { "X-Correlation-Id": "trace-abc" },
      });
      expect(calls[0].headers["x-correlation-id"]).toBe("trace-abc");
    });
  });

  describe("Retry-After parsing (RFC 7231 — both formats)", () => {
    it("parses delta-seconds integer form", async () => {
      const { client } = mockClient(() => ({
        status: 429,
        body: { error: "rate_limited" },
        headers: { "Retry-After": "120" },
      }));
      await client.checks.list().then(
        () => {
          throw new Error("expected rejection");
        },
        (err: unknown) => {
          expect(err).toBeInstanceOf(RateLimitError);
          expect((err as RateLimitError).retry_after).toBe(120);
        },
      );
    });

    it("parses HTTP-date form as seconds-until-that-date (previously returned NaN)", async () => {
      const inFiveMinutes = new Date(Date.now() + 5 * 60 * 1000).toUTCString();
      const { client } = mockClient(() => ({
        status: 429,
        body: { error: "rate_limited" },
        headers: { "Retry-After": inFiveMinutes },
      }));
      await client.checks.list().then(
        () => {
          throw new Error("expected rejection");
        },
        (err: unknown) => {
          const rl = err as RateLimitError;
          // Should be approximately 300 seconds (with a few-second tolerance for
          // clock drift between mock construction and the parse).
          expect(rl.retry_after).toBeGreaterThan(295);
          expect(rl.retry_after).toBeLessThan(305);
        },
      );
    });

    it("returns 60 (conservative default) when Retry-After is absent", async () => {
      const { client } = mockClient(() => ({ status: 429, body: {} }));
      await client.checks.list().then(
        () => {
          throw new Error("expected rejection");
        },
        (err: unknown) => {
          expect((err as RateLimitError).retry_after).toBe(60);
        },
      );
    });

    it("returns 60 when Retry-After is unparseable garbage", async () => {
      const { client } = mockClient(() => ({
        status: 429,
        body: {},
        headers: { "Retry-After": "not-a-date-or-integer" },
      }));
      await client.checks.list().then(
        () => {
          throw new Error("expected rejection");
        },
        (err: unknown) => {
          expect((err as RateLimitError).retry_after).toBe(60);
        },
      );
    });
  });

  describe("URL encoding — path parameters", () => {
    it("candidates.get encodes IDs containing special characters", async () => {
      const { client, calls } = mockClient(() => ({ status: 200, body: {} }));
      // Malicious ID trying to break out of the path segment.
      await client.candidates.get("cand_1/../../billing/invoices/secret");
      expect(calls[0].url).toContain(
        "cand_1%2F..%2F..%2Fbilling%2Finvoices%2Fsecret",
      );
      // The literal traversal string must NOT appear in the URL as-is —
      // if it did, HTTP-server path normalization could route the request
      // to a different resource.
      expect(calls[0].url).not.toContain("cand_1/../..");
    });

    it("checks.submit encodes IDs with special characters", async () => {
      const { client, calls } = mockClient(() => ({ status: 200, body: {} }));
      await client.checks.submit("chk 1?a=b");
      expect(calls[0].url).toContain("chk%201%3Fa%3Db");
    });

    it("consent.get encodes IDs with special characters", async () => {
      const { client, calls } = mockClient(() => ({ status: 200, body: {} }));
      await client.consent.get("cs 1&b=c");
      expect(calls[0].url).toContain("cs%201%26b%3Dc");
    });

    it("consent.status reads recovery state and consent.resume issues a link", async () => {
      const { client, calls } = mockClient(({ method }) => ({
        status: 200,
        body: method === "GET"
          ? { status: "awaiting_signature", can_resume: true }
          : { hosted_url: "https://sandbox.gonos.co/consent-flow?token=synthetic" },
      }));
      const status = await client.consent.status("cs/1");
      expect(status.can_resume).toBe(true);
      const session = await client.consent.resume("cs/1", { idempotency_key: "one-action" });
      expect(session.hosted_url).toContain("consent-flow");
      expect(calls[0].url).toContain("/consent-sessions/cs%2F1/status");
      expect(calls[0].method).toBe("GET");
      expect(calls[1].url).toContain("/consent-sessions/cs%2F1/resume");
      expect(calls[1].method).toBe("POST");
      expect(calls[1].headers["idempotency-key"]).toBe("one-action");
    });
  });
});

// 0.6.0 — DX gaps from Selky's typed-resource swap (#754) and #654's
// migration of resource param signatures to the generated openapi bodies.
describe("0.6.0 resource-body migration (#654 + #754)", () => {
  describe("disputes.create sends the spec's field names (bug fix)", () => {
    it("forwards reason + reason_detail + disputed_item_ids as the server expects", async () => {
      // Prior hand-written signature sent `disputed_items` + `explanation`,
      // neither of which the spec defines — every call 422'd. This test
      // pins the correct wire shape.
      const { client, calls } = mockClient(() => ({
        status: 201,
        body: { id: "disp_1", status: "submitted" },
      }));
      await client.disputes.create({
        check_id: "chk_1",
        report_id: "rpt_1",
        reason: "inaccurate_information",
        reason_detail: "SSN mismatch",
        disputed_item_ids: ["itm_1", "itm_2"],
      });
      expect(calls[0]!.body).toEqual({
        check_id: "chk_1",
        report_id: "rpt_1",
        reason: "inaccurate_information",
        reason_detail: "SSN mismatch",
        disputed_item_ids: ["itm_1", "itm_2"],
      });
    });
  });

  describe("exports.create no longer sends the non-existent `filters` field (bug fix)", () => {
    it("body carries export_type + format only — the spec's shape", async () => {
      // Prior hand-written signature accepted `filters`, which the server
      // ignored silently, so a caller expecting a scoped export got a full
      // one and no signal.
      const { client, calls } = mockClient(() => ({
        status: 201,
        body: { id: "exp_1", status: "queued" },
      }));
      await client.exports.create({ export_type: "candidates", format: "csv" });
      expect(calls[0]!.body).toEqual({ export_type: "candidates", format: "csv" });
    });
  });

  describe("candidates.create forwards spec-defined fields the old signature dropped", () => {
    it("passes middle_name, address_line2, preferred_language through to the body", async () => {
      const { client, calls } = mockClient(() => ({
        status: 201,
        body: {
          id: "cand_2",
          first_name: "Jane",
          last_name: "Doe",
          organization_id: "org_1",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      }));
      await client.candidates.create({
        first_name: "Jane",
        last_name: "Doe",
        middle_name: "Elizabeth",
        address_line1: "1 Main",
        address_line2: "Apt 2",
        address_city: "SF",
        address_state: "CA",
        address_zip: "94103",
        preferred_language: "es",
      });
      expect(calls[0]!.body).toMatchObject({
        middle_name: "Elizabeth",
        address_line2: "Apt 2",
        preferred_language: "es",
      });
    });
  });

  describe("checks.create forwards spec-defined fields added after the hand-written type froze", () => {
    it("passes salary_amount + salary_currency + insurance_subtype through to the body", async () => {
      const { client, calls } = mockClient(() => ({
        status: 201,
        body: { id: "chk_2" },
      }));
      await client.checks.create({
        ...CERTIFIED_EMPLOYMENT,
        candidate_id: "cand_1",
        salary_amount: 75000,
        salary_currency: "USD",
        insurance_subtype: "commercial_auto",
      });
      expect(calls[0]!.body).toMatchObject({
        salary_amount: 75000,
        salary_currency: "USD",
        insurance_subtype: "commercial_auto",
      });
    });

    it("explicit undefined package retains its SDK default without inferring purpose", async () => {
      // Callers frequently build the params object conditionally
      // (``{ candidate_id, package: maybePkg ?? undefined }``). Spreading
      // over defaults would otherwise leak ``package: undefined`` into the
      // body and the server would 422 on the required field.
      const { client, calls } = mockClient(() => ({ status: 201, body: { id: "chk_3" } }));
      await client.checks.create({
        ...CERTIFIED_EMPLOYMENT,
        candidate_id: "cand_1",
        package: undefined,
      });
      expect(calls[0]!.body).toMatchObject({
        package: "standard",
        permissible_purpose: "employment",
        purpose_certification: true,
      });
    });
  });
});

// 0.5.0 — feedback loop + cleanup.
describe("0.5.0 changes", () => {
  it("every SDK error message includes the feedback URL", async () => {
    const { client } = mockClient(() => ({
      status: 404,
      body: { error: "not_found", detail: "check not found" },
    }));
    await client.checks.get("chk_missing").then(
      () => {
        throw new Error("expected rejection");
      },
      (err: unknown) => {
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).message).toContain(
          "github.com/gonosco/gonos-sdk/issues/new",
        );
      },
    );
  });

  it("SDK-side thrown errors (not API errors) also include the feedback URL", () => {
    const client = new GonosClient({
      apiKey: "gn_live_abc",
      baseUrl: "https://api.example.com",
    });
    try {
      client.checks.create({ ...CERTIFIED_EMPLOYMENT, candidate_id: "cand_1", disposition: "hit" });
      throw new Error("expected sync throw");
    } catch (err) {
      expect((err as Error).message).toContain(
        "github.com/gonosco/gonos-sdk/issues/new",
      );
    }
  });

  it("STATUS_TO_ERROR maps 400 and 422 to ValidationError via the table (no more inline special-case)", async () => {
    // Confirms that after removing the inline ``if (status === 400 || 422)``
    // branch, both statuses still route through the table to ValidationError.
    for (const status of [400, 422] as const) {
      const { client } = mockClient(() => ({
        status,
        body: { error: "validation_error", detail: "bad thing" },
      }));
      await client.candidates.get("cand_1").then(
        () => {
          throw new Error("expected rejection");
        },
        (err: unknown) => {
          expect(err).toBeInstanceOf(ValidationError);
          expect((err as ValidationError).status_code).toBe(status);
        },
      );
    }
  });
});

// 0.5.3 — webhook resource expansion. Mirror gonos#3070 (Python SDK) so
// TypeScript integrators can verify endpoints, replay failed deliveries,
// and inspect the delivery log without dropping to raw HTTP.
describe("0.5.3 webhook resource expansion (gonos#3130)", () => {
  it("creates, lists, and deletes endpoints on the webhook collection", async () => {
    const input = {
      url: "https://example.com/hooks",
      events: ["check.completed" as const],
      deliver_in_sandbox: false,
      subscribes_to_all: false,
    };
    const endpoint = { id: "ep 1/x", ...input };
    // ADR 0185 made webhooks.list() return the full Paginated<T>
    // page rather than the bare items array; seed the full shape so
    // the test matches the API contract.
    const page = {
      items: [endpoint],
      total: 1,
      page: 1,
      per_page: 25,
      pages: 1,
      has_next: false,
      has_prev: false,
    };
    const { client, calls } = mockClient(({ method }) => {
      if (method === "POST") return { status: 201, body: endpoint };
      if (method === "DELETE") return { status: 204 };
      return { status: 200, body: page };
    });

    expect(await client.webhooks.create(input)).toEqual(endpoint);
    expect(await client.webhooks.list()).toEqual(page);
    await client.webhooks.delete(endpoint.id);
    expect(calls.map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
      ["POST", "/api/v1/webhooks"],
      ["GET", "/api/v1/webhooks"],
      ["DELETE", "/api/v1/webhooks/ep%201%2Fx"],
    ]);
    expect(calls[0]!.body).toEqual(input);
  });

  it("webhooks.verify POSTs to /webhooks/{id}/verify with the encoded ID", async () => {
    const { client, calls } = mockClient(() => ({
      status: 200,
      body: { verified: true },
    }));
    const result = await client.webhooks.verify("ep 1/weird");
    expect(result).toEqual({ verified: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(
      "https://api.example.com/api/v1/webhooks/ep%201%2Fweird/verify",
    );
    expect(calls[0]!.url).not.toContain("ep 1/weird");
  });

  it("webhooks.testPing POSTs to /webhooks/{id}/test", async () => {
    const { client, calls } = mockClient(() => ({
      status: 200,
      body: { delivered: true },
    }));
    const result = await client.webhooks.testPing("ep_1");
    expect(result).toEqual({ delivered: true });
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("https://api.example.com/api/v1/webhooks/ep_1/test");
  });

  it("webhooks.listDeliveries omits the query string when no filters supplied", async () => {
    const { client, calls } = mockClient(() => ({
      status: 200,
      body: { items: [] },
    }));
    await client.webhooks.listDeliveries();
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/api/v1/webhooks/deliveries");
    expect(url.search).toBe("");
  });

  it("webhooks.listDeliveries builds the query string from supplied filters", async () => {
    const { client, calls } = mockClient(() => ({
      status: 200,
      body: { items: [], total: 0, page: 2, per_page: 25 },
    }));
    await client.webhooks.listDeliveries({
      event_type: "check.completed",
      status: "failed",
      page: 2,
      per_page: 25,
    });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/api/v1/webhooks/deliveries");
    expect(url.searchParams.get("event_type")).toBe("check.completed");
    expect(url.searchParams.get("status")).toBe("failed");
    expect(url.searchParams.get("page")).toBe("2");
    expect(url.searchParams.get("per_page")).toBe("25");
  });

  it("webhooks.getDelivery GETs /webhooks/deliveries/{id} with the encoded ID", async () => {
    const { client, calls } = mockClient(() => ({
      status: 200,
      body: { id: "dlv_1", status: "delivered" },
    }));
    const result = await client.webhooks.getDelivery("dlv 1/x");
    expect(result).toMatchObject({ id: "dlv_1" });
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toBe(
      "https://api.example.com/api/v1/webhooks/deliveries/dlv%201%2Fx",
    );
  });

  it("webhooks.replayDelivery POSTs to /webhooks/deliveries/{id}/replay", async () => {
    const { client, calls } = mockClient(() => ({
      status: 200,
      body: { id: "dlv_1", status: "pending" },
    }));
    const result = await client.webhooks.replayDelivery("dlv_1");
    expect(result).toMatchObject({ status: "pending" });
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(
      "https://api.example.com/api/v1/webhooks/deliveries/dlv_1/replay",
    );
  });

  it("webhooks.replayDelivery propagates 422 as ValidationError (e.g. NOT_FAILED)", async () => {
    const { client } = mockClient(() => ({
      status: 422,
      body: {
        error: "validation_error",
        error_code: "NOT_FAILED",
        detail: "delivery is not in a failed state",
      },
    }));
    await client.webhooks.replayDelivery("dlv_live").then(
      () => {
        throw new Error("expected rejection");
      },
      (err: unknown) => {
        expect(err).toBeInstanceOf(ValidationError);
      },
    );
  });
});

it("discovers webhook events and reads or updates one endpoint", async () => {
  const { client, calls } = mockClient(() => ({ status: 200, body: { items: [] } }));
  await client.webhooks.listEventTypes({ page: 2 });
  await client.webhooks.update("ep /one", { events: ["consent_session.completed"] });
  await client.webhooks.listEndpointDeliveries("ep /one", { event_type: "check.failed", status: "failed" });
  expect(calls.map(({ url, method }) => [method, new URL(url).pathname, new URL(url).search])).toEqual([
    ["GET", "/api/v1/webhooks/events", "?page=2"],
    ["PATCH", "/api/v1/webhooks/ep%20%2Fone", ""],
    ["GET", "/api/v1/webhooks/ep%20%2Fone/deliveries", "?event_type=check.failed&status=failed"],
  ]);
  expect(calls[1]!.body).toEqual({ events: ["consent_session.completed"] });
});
