/**
 * Selky's 2026-12-17 integrator feedback (item H): every call site was
 * injecting a custom ``fetchImpl`` on the TypeScript SDK just to layer in
 * ``{ cache: 'no-store', redirect: 'error' }``. ``redirect: 'error'`` has
 * been the default since the transport hardening (``transport-security.test``
 * line 46 pins it); ``no-cache`` was not. Both are surfaced here as
 * first-class ``GonosClient`` options with the safe defaults, so an
 * integrator can keep them off the custom fetchImpl.
 *
 * - ``followRedirects: boolean = false`` — a redirect on an API call to
 *   the Gonos endpoint is a sign something is wrong (DNS poisoning, stale
 *   base URL, HTTP→HTTPS misconfig) and the caller should see the 3xx
 *   rather than a silent follow. Exposed so a caller with an unusual
 *   proxy can opt in deliberately.
 *
 * - ``noCache: boolean = true`` — sends ``Cache-Control: no-store`` on
 *   every request. A background-check response passing through a caching
 *   intermediary is a confidentiality problem even if the cache is
 *   private, because the integrator's deployment may not own the caching
 *   tier (CDN, corporate proxy, service mesh). The opt-out exists for
 *   fixture-replay test layers; in production there is no legitimate
 *   reason to turn it off.
 */

import { createServer, type Server } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { GonosClient, GonosError } from "../src/index.js";

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server");
  return `http://127.0.0.1:${address.port}`;
};
const stop = (server: Server) =>
  new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });

const DUMMY_KEY = "gn_test_synthetic_local_fixture";

describe("GonosClient follow_redirects default", () => {
  it("defaults to redirect: 'error' (no silent follow)", async () => {
    const fetchImpl = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>().mockResolvedValue(new Response("{}"));
    const client = new GonosClient({ apiKey: DUMMY_KEY, baseUrl: "https://api.example.test", fetchImpl });
    await client.request({ path: "/api/v1/environment" });
    expect(fetchImpl.mock.calls[0]?.[1]?.redirect).toBe("error");
  });

  it("with followRedirects: true the SDK handles redirects itself via 'manual'", async () => {
    // The opt-in does NOT translate to ``redirect: "follow"`` — that would
    // let undici silently forward ``X-API-Key`` to a redirected origin
    // (only the standard-named credential headers are stripped). Instead
    // the SDK uses ``"manual"`` and enforces same-origin before
    // repeating the request. See the ``X-API-Key never reaches a
    // cross-origin redirect target`` server test below for the full
    // defense.
    const fetchImpl = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>().mockResolvedValue(new Response("{}"));
    const client = new GonosClient({
      apiKey: DUMMY_KEY,
      baseUrl: "https://api.example.test",
      fetchImpl,
      followRedirects: true,
    });
    await client.request({ path: "/api/v1/environment" });
    expect(fetchImpl.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("explicit followRedirects: false matches the default", async () => {
    const fetchImpl = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>().mockResolvedValue(new Response("{}"));
    const client = new GonosClient({
      apiKey: DUMMY_KEY,
      baseUrl: "https://api.example.test",
      fetchImpl,
      followRedirects: false,
    });
    await client.request({ path: "/api/v1/environment" });
    expect(fetchImpl.mock.calls[0]?.[1]?.redirect).toBe("error");
  });
});

describe("GonosClient no_cache default", () => {
  it("defaults to sending Cache-Control: no-store on every request", async () => {
    const fetchImpl = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>().mockResolvedValue(new Response("{}"));
    const client = new GonosClient({ apiKey: DUMMY_KEY, baseUrl: "https://api.example.test", fetchImpl });
    await client.request({ path: "/api/v1/environment" });
    const sent = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers as HeadersInit | undefined);
    expect(sent.get("Cache-Control")).toBe("no-store");
  });

  it("omits Cache-Control when noCache: false (fixture-replay opt-out)", async () => {
    const fetchImpl = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>().mockResolvedValue(new Response("{}"));
    const client = new GonosClient({
      apiKey: DUMMY_KEY,
      baseUrl: "https://api.example.test",
      fetchImpl,
      noCache: false,
    });
    await client.request({ path: "/api/v1/environment" });
    const sent = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers as HeadersInit | undefined);
    expect(sent.get("Cache-Control")).toBeNull();
  });

  it("explicit noCache: true matches the default", async () => {
    const fetchImpl = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>().mockResolvedValue(new Response("{}"));
    const client = new GonosClient({
      apiKey: DUMMY_KEY,
      baseUrl: "https://api.example.test",
      fetchImpl,
      noCache: true,
    });
    await client.request({ path: "/api/v1/environment" });
    const sent = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers as HeadersInit | undefined);
    expect(sent.get("Cache-Control")).toBe("no-store");
  });

  it("even with followRedirects:true, X-API-Key never reaches a cross-origin redirect target", async () => {
    // Critical regression. ``fetch`` strips ``Authorization`` / ``Cookie`` /
    // ``Proxy-Authorization`` on cross-origin redirects, but NOT
    // ``X-API-Key`` (not a standard credential header), so a naïve
    // ``redirect: "follow"`` on the opt-in path would exfiltrate the
    // Gonos credential to the redirected origin. This test stands up a
    // real pair of HTTP origins (same shape as
    // ``transport-security.test``'s existing redirect test) and asserts
    // the destination origin never saw the request — i.e. the SDK
    // refused the cross-origin follow.
    let destinationCalls = 0;
    let destinationSawApiKey: string | undefined;
    const target = createServer((req, res) => {
      destinationCalls++;
      destinationSawApiKey = req.headers["x-api-key"] as string | undefined;
      res.end("{}");
    });
    const destination = await listen(target);
    const origin = createServer((_req, res) => {
      res.writeHead(307, { location: destination + "/fixture" });
      res.end();
    });
    const url = await listen(origin);
    try {
      const client = new GonosClient({
        apiKey: "gn_test_SECRET_fixture_key",
        baseUrl: url,
        followRedirects: true,
      });
      await expect(
        client.request({ path: "/api/v1/fixture", method: "POST", body: { fixture: true } }),
      ).rejects.toThrow(GonosError);
      expect(destinationCalls).toBe(0);
      expect(destinationSawApiKey).toBeUndefined();
    } finally {
      await Promise.all([stop(origin), stop(target)]);
    }
  });

  it("with followRedirects:true, a same-origin redirect IS followed", async () => {
    // Positive arm of the pair above: the opt-in is worth having for an
    // in-origin reverse proxy that emits a 3xx on its own routing table.
    // Hop count stays bounded (maxHops = 5); the server here does exactly
    // one hop and then responds.
    let hopCount = 0;
    const server = createServer((req, res) => {
      if (req.url === "/api/v1/fixture") {
        hopCount++;
        res.writeHead(307, { location: "/api/v1/fixture/final" });
        res.end();
      } else {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, hops: hopCount }));
      }
    });
    const url = await listen(server);
    try {
      const client = new GonosClient({
        apiKey: "gn_test_SECRET_fixture_key",
        baseUrl: url,
        followRedirects: true,
      });
      const result = await client.request<{ ok: boolean; hops: number }>({
        path: "/api/v1/fixture",
        method: "POST",
        body: { fixture: true },
      });
      expect(result).toEqual({ ok: true, hops: 1 });
    } finally {
      await stop(server);
    }
  });

  it("with followRedirects:false (default), even a same-origin 3xx surfaces as an error", async () => {
    // Pins the existing posture: by default the SDK treats a 3xx as a
    // transport-misconfiguration signal, same-origin or not.
    const server = createServer((_req, res) => {
      res.writeHead(307, { location: "/api/v1/fixture/final" });
      res.end();
    });
    const url = await listen(server);
    try {
      const client = new GonosClient({ apiKey: "gn_test_SECRET", baseUrl: url });
      await expect(client.request({ path: "/api/v1/fixture" })).rejects.toThrow();
    } finally {
      await stop(server);
    }
  });

  it("caller cannot override the managed Cache-Control header via per-request headers", async () => {
    // Mirrors the existing ``puts exactly one SDK credential and canonical
    // media headers on a real request`` invariant in transport-security.test:
    // a per-request header that collides with an SDK-managed one loses to
    // the SDK's value, so a request passed through a wrapper cannot silently
    // weaken the SDK's confidentiality posture.
    const fetchImpl = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>().mockResolvedValue(new Response("{}"));
    const client = new GonosClient({ apiKey: DUMMY_KEY, baseUrl: "https://api.example.test", fetchImpl });
    await client.request({
      path: "/api/v1/environment",
      headers: { "Cache-Control": "max-age=3600", "cache-control": "public" },
    });
    const sent = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers as HeadersInit | undefined);
    expect(sent.get("Cache-Control")).toBe("no-store");
  });
});
