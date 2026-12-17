import { describe, expect, it, vi } from "vitest";
import { GonosClient, getIdentitySandboxHostedUrl } from "../src/index.js";

const verificationId = "03960070-9e77-4bc2-8f60-31ca58436563";
const requestId = "019b9f33-2d20-7af9-a6d1-80a5e77daffd";
const endpointId = "c91c74e3-d17a-4c6e-a020-a0e25f1d96ce";
const origin = "https://sandbox-api.gonos.co";
const callback = "https://customer.example/onboarding/identity";
const token = "A".repeat(43);
const hostedUrl = `${origin}/identity-sandbox/start#${token}`;
const grant = {
  synthetic: true as const,
  environment: "sandbox" as const,
  verification_id: verificationId,
  expires_at: "2026-12-15T00:00:00Z",
  token,
  hosted_url: hostedUrl,
};

describe("Identity sandbox", () => {
  it("sends the setup and runtime contract through the normal client", async () => {
    const fetchImpl = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();
    fetchImpl.mockResolvedValueOnce(Response.json({
      verification_id: verificationId, synthetic: true,
    }, { status: 201 }));
    fetchImpl.mockResolvedValueOnce(Response.json({ verification_id: verificationId, revision: 3 }));
    fetchImpl.mockResolvedValueOnce(Response.json(grant, { status: 201 }));
    fetchImpl.mockResolvedValueOnce(Response.json({ return_url: callback }));
    fetchImpl.mockResolvedValueOnce(Response.json({ proof_url: callback, challenge: "public" }));
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 204 }));
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 204 }));

    const client = new GonosClient({ apiKey: "gn_test_fixture", fetchImpl });
    const identity = client.identitySandbox;
    await expect(identity.create({ request_id: requestId })).resolves.toMatchObject({
      verification_id: verificationId,
    });
    await expect(identity.get(verificationId)).resolves.toMatchObject({ revision: 3 });
    await expect(identity.issueHandoff(verificationId)).resolves.toEqual(grant);
    await expect(identity.redeemHandoff(verificationId, token)).resolves.toMatchObject({
      return_url: callback,
    });
    await expect(identity.challengeReturnUrl(callback)).resolves.toMatchObject({
      challenge: "public",
    });
    await expect(identity.registerReturnUrl(callback)).resolves.toBeUndefined();
    await expect(identity.setWebhookEnrollment(endpointId, true)).resolves.toBeUndefined();

    const requests = fetchImpl.mock.calls.map(([input, options]) => ({
      url: input.toString(),
      method: options?.method,
      body: options?.body ? JSON.parse(String(options.body)) : undefined,
      key: new Headers(options?.headers).get("x-api-key"),
    }));
    const base = `${origin}/api/v1/sandbox/identity-verifications`;
    expect(requests.map(({ key, ...request }) => request)).toEqual([
      { url: base, method: "POST", body: { request_id: requestId } },
      { url: `${base}/${verificationId}`, method: "GET" },
      { url: `${base}/${verificationId}/handoffs`, method: "POST" },
      { url: `${base}/${verificationId}/handoffs/redeem`, method: "POST", body: { token } },
      { url: `${base}/return-url/challenge`, method: "POST", body: { return_url: callback } },
      { url: `${base}/return-url`, method: "PUT", body: { return_url: callback } },
      { url: `${base}/webhook-endpoints/${endpointId}`, method: "PUT", body: { enabled: true } },
    ]);
    expect(requests.every(({ key }) => key === "gn_test_fixture")).toBe(true);
  });

  it("uses only the exact trusted hosted URL and never exposes a refused grant in errors", () => {
    expect(getIdentitySandboxHostedUrl(grant, origin)).toBe(hostedUrl);
    const rejected = [
      undefined,
      hostedUrl.replace(origin, "https://bad.example"),
      hostedUrl.replace("https://", "https://user@"),
      hostedUrl.replace("/start#", "/other#"),
      hostedUrl.replace("/start#", "/start?query=value#"),
      hostedUrl.replace(token, "B".repeat(43)),
    ];
    for (const candidate of rejected) {
      expect(() => getIdentitySandboxHostedUrl({ ...grant, hosted_url: candidate }, origin))
        .toThrow("Identity sandbox returned an invalid hosted handoff");
    }
    expect(() => getIdentitySandboxHostedUrl(grant, origin + "/path")).toThrow("exact HTTPS origin");
  });
});
