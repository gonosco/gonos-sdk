import { createServer, type Server } from "node:http";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { ApiError, GonosClient, GonosError } from "../src/index.js";

const DUMMY_KEY = "gn_test_synthetic_local_fixture";
const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server");
  return `http://127.0.0.1:${address.port}`;
};
const stop = (server: Server) => new Promise<void>((resolve, reject) => {
  server.close(error => error ? reject(error) : resolve());
  server.closeAllConnections();
});

describe("credential-bearing HTTP transport", () => {
  it.each([
    "http://api.example.test", "ftp://api.example.test",
    "https://name:secret@api.example.test", "https://api.example.test?a=1",
    "https://api.example.test/#fragment", "not a URL",
  ])("rejects unsafe API base configuration (%#)", (baseUrl) => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(() => new GonosClient({ apiKey: DUMMY_KEY, baseUrl, fetchImpl })).toThrow(GonosError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["api/v1/environment", "https://other.example.test/api", "//other.example.test/api", "/api/../health", "/api/%2e%2e/health", "/api/health#fragment"])(
    "rejects a non-resource or ambiguous request path (%#)", async path => {
      const fetchImpl = vi.fn<typeof fetch>();
      const client = new GonosClient({ apiKey: DUMMY_KEY, fetchImpl });
      await expect(client.request({ path })).rejects.toBeInstanceOf(GonosError);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("preserves an explicit trusted HTTPS proxy prefix", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
    const client = new GonosClient({ apiKey: DUMMY_KEY, baseUrl: "https://proxy.example.test/gonos/", fetchImpl });
    await client.request({ path: "/api/v1/environment", query: { q: "a b" } });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://proxy.example.test/gonos/api/v1/environment?q=a+b");
    expect(fetchImpl.mock.calls[0]?.[1]?.redirect).toBe("error");
  });

  it("does not expose the key through object inspection", () => {
    const client = new GonosClient({ apiKey: DUMMY_KEY });
    expect(Object.keys(client)).not.toContain("apiKey");
    expect(inspect(client, { showHidden: true, depth: 1 })).not.toContain(DUMMY_KEY);
  });

  it("puts exactly one SDK credential and canonical media headers on a real request", async () => {
    let received: Record<string, string | string[] | undefined> | undefined;
    const server = createServer((req, res) => {
      received = req.headers;
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
    const url = await listen(server);
    try {
      const client = new GonosClient({ apiKey: DUMMY_KEY, baseUrl: url });
      await client.request({
        path: "/api/v1/environment",
        headers: {
          "x-api-key": "synthetic-untrusted", "X-API-KEY": "synthetic-other",
          "content-type": "text/plain", accept: "text/plain", "X-Correlation-Id": "fixture",
        },
      });
      expect(received?.["x-api-key"]).toBe(DUMMY_KEY);
      expect(received?.["content-type"]).toBe("application/json");
      expect(received?.accept).toBe("application/json");
      expect(received?.["x-correlation-id"]).toBe("fixture");
    } finally {
      await stop(server);
    }
  });

  it("does not follow credential-bearing redirects to another origin", async () => {
    let destinationCalls = 0;
    const target = createServer((_req, res) => {
      destinationCalls++;
      res.end("{}");
    });
    const destination = await listen(target);
    const origin = createServer((_req, res) => {
      res.writeHead(307, { location: destination + "/fixture" });
      res.end();
    });
    const url = await listen(origin);
    try {
      const client = new GonosClient({ apiKey: DUMMY_KEY, baseUrl: url });
      await expect(client.request({ path: "/api/v1/fixture", method: "POST", body: { fixture: true } })).rejects.toThrow();
      expect(destinationCalls).toBe(0);
    } finally {
      await Promise.all([stop(origin), stop(target)]);
    }
  });

  describe("request-body PII is not echoed into error surfaces (A1 diagnostics)", () => {
    const PII = {
      SSN: "123-45-6789",
      DOB: "1985-07-04",
      EXTERNAL_ID: "pii-regression-7f3a9c-must-not-echo",
    } as const;

    const surfacesOf = (err: unknown): Record<string, string> => ({
      "error.message": err instanceof Error ? err.message : String(err),
      "JSON.stringify(error)": JSON.stringify(err),
      "util.inspect(error)": inspect(err, { depth: null, showHidden: true }),
      "error.stack": err instanceof Error ? err.stack ?? "" : "",
    });
    const findLeaks = (err: unknown, values: Record<string, string>): string[] => {
      const hits: string[] = [];
      for (const [label, s] of Object.entries(surfacesOf(err))) {
        for (const [name, v] of Object.entries(values)) {
          if (s.includes(v)) hits.push(`${label} contains ${name}`);
        }
      }
      return hits;
    };

    it("sanity: findLeaks catches a deliberately-contaminated ApiError", () => {
      // Prove the predicate has teeth. If someone weakens findLeaks later,
      // this sanity test fails first — forcing the real-SDK test below to
      // keep its falsifying power. (Mutation probe on client.ts itself is
      // refused by the PII-leak-prevention hook, correctly: that edit would
      // be indistinguishable from an actual regression.)
      const leaky = new ApiError({
        status_code: 400,
        error: "validation_error",
        detail: `SSN ${PII.SSN} with DOB ${PII.DOB} and external_id ${PII.EXTERNAL_ID} is invalid`,
      });
      const hits = findLeaks(leaky, PII);
      expect(hits).toEqual(expect.arrayContaining([
        expect.stringContaining("SSN"),
        expect.stringContaining("DOB"),
        expect.stringContaining("EXTERNAL_ID"),
      ]));
    });

    it("the SDK does not echo request-body contents when the server returns a generic error", async () => {
      let serverReceived = "";
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          serverReceived = Buffer.concat(chunks).toString("utf8");
          res.writeHead(400, {
            "content-type": "application/json",
            "x-correlation-id": "pii-fixture",
          });
          res.end(JSON.stringify({
            error: "validation_error",
            detail: "Invalid applicant payload.",
            error_code: "VALIDATION_FAILED",
          }));
        });
      });
      const url = await listen(server);
      try {
        const client = new GonosClient({ apiKey: DUMMY_KEY, baseUrl: url });
        let caught: unknown;
        try {
          await client.request({
            path: "/api/v1/candidates",
            method: "POST",
            body: {
              ssn: PII.SSN,
              dob: PII.DOB,
              external_id: PII.EXTERNAL_ID,
            },
          });
        } catch (e) {
          caught = e;
        }

        // Non-vacuity guard: the SDK must have actually sent the PII on
        // the wire. Without this, a wiring break could make findLeaks
        // return empty for the wrong reason.
        expect(serverReceived).toContain(PII.SSN);
        expect(serverReceived).toContain(PII.EXTERNAL_ID);

        expect(caught).toBeInstanceOf(ApiError);
        const err = caught as ApiError;
        expect(err.message).toContain("Invalid applicant payload.");
        expect(err.correlation_id).toBe("pii-fixture");

        expect(findLeaks(err, PII)).toEqual([]);
      } finally {
        await stop(server);
      }
    });
  });
});
