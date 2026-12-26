import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Webhook } from "standardwebhooks";

import { verifyIdentitySandboxWebhook, verifyWebhookSignature } from "../src/webhooks.js";

/**
 * Mint a ``whsec_``-shaped test secret. ``seed`` fixes the key bytes for a
 * test that needs a stable value across calls (e.g. the rotation test); an
 * omitted ``seed`` picks fresh bytes so independent tests do not collide.
 * Mirrors the backend's ``generate_webhook_secret`` shape after the
 * gonos#3064 cutover.
 */
function makeWhsec(seed?: Buffer): string {
  const keyBytes = seed ?? randomBytes(32);
  return "whsec_" + keyBytes.toString("base64");
}

/**
 * Sign via the Standard Webhooks library using the ``whsec_``-prefixed
 * secret as a string. The library strips the prefix and base64-decodes the
 * remainder to recover the raw HMAC key — the spec shape Gonos emits after
 * the gonos#3064 cutover.
 */
function signStandard(msgId: string, timestamp: Date, payload: string, secret: string): string {
  return new Webhook(secret).sign(msgId, timestamp, payload);
}

function headers(msgId: string, timestamp: Date, signature: string): Record<string, string> {
  return {
    "webhook-id": msgId,
    "webhook-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
    "webhook-signature": signature,
  };
}

// Stable per-test secret — any 32-byte seed padded to length.
const SECRET = makeWhsec(Buffer.from("plain-test-webhook-secret-32byte", "utf-8"));
const PAYLOAD = '{"event":"check.completed","id":"abc"}';

describe("verifyWebhookSignature", () => {
  const now = new Date();

  it("accepts a correctly-signed request", () => {
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET);
    const result = verifyWebhookSignature({
      payload: PAYLOAD,
      headers: headers("msg_1", now, sig),
      secret: SECRET,
    });
    expect(result).toEqual({ verified: true });
  });

  it.each(["", "whsec_", "whsec_===", "whsec_!", "whsec_YQ==="])("rejects an invalid signing key (%#)", (secret) => {
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET);
    expect(verifyWebhookSignature({
      payload: PAYLOAD,
      headers: headers("msg_1", now, sig),
      secret,
    })).toEqual({ verified: false, reason: "Invalid webhook signing secret configuration" });
  });

  it("accepts Fetch Headers and single Node header values without changing the signature", () => {
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET);
    const signed = headers("msg_1", now, sig);
    for (const input of [new Headers(signed), Object.fromEntries(Object.entries(signed).map(([key, value]) => [key, [value]]))]) {
      expect(verifyWebhookSignature({ payload: PAYLOAD, headers: input, secret: SECRET })).toEqual({ verified: true });
    }
  });

  it("rejects ambiguous authentication headers", () => {
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET);
    const signed = headers("msg_1", now, sig);
    for (const input of [
      { ...signed, "Webhook-Id": "msg_1" },
      { ...signed, "webhook-id": ["msg_1", "msg_1"] },
      new Headers({ ...signed, "webhook-id": "msg_1, msg_1" }),
    ]) {
      expect(verifyWebhookSignature({ payload: PAYLOAD, headers: input, secret: SECRET }).verified).toBe(false);
    }
  });

  it("rejects a tampered payload with a discoverable reason", () => {
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET);
    const result = verifyWebhookSignature({
      payload: PAYLOAD + " ",
      headers: headers("msg_1", now, sig),
      secret: SECRET,
    });
    expect(result.verified).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/signature/i);
  });

  it("rejects a wrong secret", () => {
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET);
    const result = verifyWebhookSignature({
      payload: PAYLOAD,
      headers: headers("msg_1", now, sig),
      secret: makeWhsec(Buffer.from("different-secret-32bytes-aaaaaaa", "utf-8")),
    });
    expect(result.verified).toBe(false);
  });

  it("rejects a stale timestamp (replay attack)", () => {
    const stale = new Date(Date.now() - 3600_000);
    const sig = signStandard("msg_1", stale, PAYLOAD, SECRET);
    const result = verifyWebhookSignature({
      payload: PAYLOAD,
      headers: headers("msg_1", stale, sig),
      secret: SECRET,
    });
    expect(result.verified).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/timestamp|old|expired/i);
  });

  it("rejects a future-dated timestamp (fixed C2 from gonos#646 review)", () => {
    const future = new Date(Date.now() + 3600_000);
    const sig = signStandard("msg_1", future, PAYLOAD, SECRET);
    const result = verifyWebhookSignature({
      payload: PAYLOAD,
      headers: headers("msg_1", future, sig),
      secret: SECRET,
    });
    expect(result.verified).toBe(false);
  });

  it("accepts a Buffer payload (raw bytes off the request stream)", () => {
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET);
    const result = verifyWebhookSignature({
      payload: Buffer.from(PAYLOAD, "utf-8"),
      headers: headers("msg_1", now, sig),
      secret: SECRET,
    });
    expect(result).toEqual({ verified: true });
  });

  it("normalizes upper-case header keys (Node / Express hand-built cases)", () => {
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET);
    const result = verifyWebhookSignature({
      payload: PAYLOAD,
      headers: {
        "Webhook-Id": "msg_1",
        "Webhook-Timestamp": String(Math.floor(now.getTime() / 1000)),
        "Webhook-Signature": sig,
      },
      secret: SECRET,
    });
    expect(result).toEqual({ verified: true });
  });

  it("rejects a request missing headers with a reason", () => {
    const result = verifyWebhookSignature({ payload: PAYLOAD, headers: {}, secret: SECRET });
    expect(result.verified).toBe(false);
  });

  it("accepts a rotation multi-sig header (new + old)", () => {
    // Gonos emits ``v1,<new> v1,<old>`` during rotation grace. A receiver
    // still on the OLD secret must verify, and a receiver cut over to the
    // NEW secret must verify — the whole point of the grace window.
    const newSecret = makeWhsec(Buffer.from("new-secret-32bytes-aaaaaaaaaaaaa", "utf-8"));
    const oldSecret = makeWhsec(Buffer.from("old-secret-32bytes-aaaaaaaaaaaaa", "utf-8"));
    const newSig = signStandard("msg_1", now, PAYLOAD, newSecret);
    const oldSig = signStandard("msg_1", now, PAYLOAD, oldSecret);
    const combined = `${newSig} ${oldSig}`;
    expect(
      verifyWebhookSignature({
        payload: PAYLOAD,
        headers: headers("msg_1", now, combined),
        secret: oldSecret,
      }).verified,
    ).toBe(true);
    expect(
      verifyWebhookSignature({
        payload: PAYLOAD,
        headers: headers("msg_1", now, combined),
        secret: newSecret,
      }).verified,
    ).toBe(true);
  });

  it("confirms the pre-cutover TextEncoder+format:raw shape is byte-disjoint from the spec shape", () => {
    // Direct library-contract assertion that the two key-material shapes
    // disagree: the pre-cutover shape (``TextEncoder().encode(secret)`` with
    // ``format:"raw"``) HMACs with the UTF-8 bytes of the whole
    // ``whsec_...`` string, while the spec shape HMACs with
    // ``base64_decode(strip("whsec_", secret))``. This test pins that
    // invariant for the library we depend on; the behavioural verifier is
    // exercised by the "accepts a correctly-signed request" / Buffer /
    // upper-case header / rotation tests above, which all go red if
    // ``src/webhooks.ts`` reverts to the pre-cutover shape.
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET);
    let threw = false;
    try {
      new Webhook(new TextEncoder().encode(SECRET), { format: "raw" }).verify(
        PAYLOAD,
        headers("msg_1", now, sig),
      );
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });

  it("re-exports the raw Webhook class for callers who prefer throw semantics", async () => {
    const mod = await import("../src/webhooks.js");
    expect(mod.Webhook).toBeDefined();
    expect(mod.WebhookVerificationError).toBeDefined();
  });
});

describe("verifyIdentitySandboxWebhook", () => {
  it("accepts the signed synthetic envelope and rejects changed, stale or live envelopes", () => {
    const at = new Date();
    const event = {
      event_id: "event-identity",
      event_type: "identity.sandbox.lifecycle",
      schema_version: 1,
      organization_id: "org-identity",
      verification_id: "verification-identity",
      attempt_id: "attempt-identity",
      revision: 3,
      lifecycle: "result_recorded",
      status: "verified",
      occurred_at: at.toISOString(),
      synthetic: true,
      environment: "sandbox",
    };
    const signed = (body: unknown, timestamp = at, messageId = event.event_id) => {
      const payload = JSON.stringify(body);
      return {
        payload,
        headers: headers(messageId, timestamp, signStandard(messageId, timestamp, payload, SECRET)),
        secret: SECRET,
      };
    };
    const fixture = signed(event);
    expect(verifyIdentitySandboxWebhook(fixture)).toEqual(event);
    expect(verifyIdentitySandboxWebhook({ ...fixture, headers: new Headers(fixture.headers) })).toEqual(event);
    const nodeHeaders = Object.fromEntries(
      Object.entries(fixture.headers).map(([name, value]) => [name.toUpperCase(), [value]]),
    );
    expect(verifyIdentitySandboxWebhook({ ...fixture, headers: nodeHeaders })).toEqual(event);
    expect(verifyIdentitySandboxWebhook({ ...fixture, headers: {
      ...fixture.headers, "webhook-id": [event.event_id, event.event_id],
    } })).toBeNull();
    expect(verifyIdentitySandboxWebhook({ ...fixture, headers: {
      ...fixture.headers, "Webhook-Id": event.event_id,
    } })).toBeNull();
    const duplicateHeaders = new Headers(fixture.headers);
    duplicateHeaders.append("webhook-id", event.event_id);
    expect(verifyIdentitySandboxWebhook({ ...fixture, headers: duplicateHeaders })).toBeNull();
    expect(verifyIdentitySandboxWebhook({ ...fixture, secret: "whsec_" })).toBeNull();
    expect(verifyIdentitySandboxWebhook({ ...fixture, payload: fixture.payload + " " })).toBeNull();
    expect(verifyIdentitySandboxWebhook(signed({ ...event, environment: "live" }))).toBeNull();
    expect(verifyIdentitySandboxWebhook(signed({ ...event, synthetic: false }))).toBeNull();
    expect(verifyIdentitySandboxWebhook(signed({ ...event, schema_version: 2 }))).toBeNull();
    expect(verifyIdentitySandboxWebhook(signed({ ...event, revision: -1 }))).toBeNull();
    expect(verifyIdentitySandboxWebhook(signed(event, at, "foreign-id"))).toBeNull();
    expect(verifyIdentitySandboxWebhook(signed(event, new Date(at.getTime() - 600_000)))).toBeNull();
  });
});
