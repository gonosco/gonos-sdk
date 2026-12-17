import { createServer, type Server } from "node:http";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { GonosClient, GonosError } from "../src/index.js";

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
    const fetchImpl = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();
    expect(() => new GonosClient({ apiKey: DUMMY_KEY, baseUrl, fetchImpl })).toThrow(GonosError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["api/v1/environment", "https://other.example.test/api", "//other.example.test/api", "/api/../health", "/api/%2e%2e/health", "/api/health#fragment"])(
    "rejects a non-resource or ambiguous request path (%#)", async path => {
      const fetchImpl = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();
      const client = new GonosClient({ apiKey: DUMMY_KEY, fetchImpl });
      await expect(client.request({ path })).rejects.toBeInstanceOf(GonosError);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("preserves an explicit trusted HTTPS proxy prefix", async () => {
    const fetchImpl = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>().mockResolvedValue(Response.json({ ok: true }));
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
});
