/**
 * TypeScript mirror of Selky's 2026-12-17 integrator feedback item K
 * (gonos#3479, ``test_webhook_ping_and_dual_secret_1643_item_k.py``):
 *
 *   1. Ping shortcut — ``isGonosWebhookPing(headers)`` so every
 *      integrator stops hand-rolling the ``X-Gonos-Ping`` detection.
 *      The admin UI sends ``X-Gonos-Ping: true`` on test deliveries;
 *      receivers may skip side effects without rejecting the event.
 *
 *   2. Dual-secret rotation — ``verifyWebhookSignature({ secrets: [...] })``
 *      so the common rotation shape (one env var swaps out, another
 *      survives one release) doesn't need two try/catch sites at the
 *      receiver.
 *
 * Both halves asserted in this file so a future author who touches one
 * primitive sees the other's assertions still pass under the same patch
 * (CLAUDE.md "a negative assertion needs a positive one in the same
 * test" generalised to the pair).
 */

import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Webhook } from "standardwebhooks";

import { isGonosWebhookPing, verifyWebhookSignature } from "../src/webhooks.js";

function makeWhsec(seed: Buffer): string {
  return "whsec_" + seed.toString("base64");
}

function pad32(s: string): Buffer {
  return Buffer.from(s.padEnd(32, "-").slice(0, 32), "utf-8");
}

const SECRET_PRIMARY = makeWhsec(pad32("primary-rotation"));
const SECRET_FALLBACK = makeWhsec(pad32("fallback-rotation"));
const SECRET_WRONG = makeWhsec(randomBytes(32));
const PAYLOAD = '{"event":"check.completed","id":"abc"}';

function signStandard(msgId: string, ts: Date, payload: string, secret: string): string {
  return new Webhook(secret).sign(msgId, ts, payload);
}

function headers(msgId: string, ts: Date, sig: string): Record<string, string> {
  return {
    "webhook-id": msgId,
    "webhook-timestamp": String(Math.floor(ts.getTime() / 1000)),
    "webhook-signature": sig,
  };
}

// ─── Ping shortcut ────────────────────────────────────────────────────────

describe("isGonosWebhookPing", () => {
  it("accepts the exact wire shape the admin UI sends", () => {
    // Pins the ``X-Gonos-Ping: true`` string the server emits.
    expect(isGonosWebhookPing({ "X-Gonos-Ping": "true" })).toBe(true);
  });

  it("accepts alternate truthy values", () => {
    // A receiver proxy may normalise header values; the SDK matches
    // what the Python side matches so cross-language behaviour agrees.
    expect(isGonosWebhookPing({ "X-Gonos-Ping": "1" })).toBe(true);
    expect(isGonosWebhookPing({ "X-Gonos-Ping": "yes" })).toBe(true);
  });

  it("is case-insensitive on the header name", () => {
    // HTTP demands this. Node + Express lowercase, some edge frameworks
    // preserve — both have to work.
    expect(isGonosWebhookPing({ "x-gonos-ping": "true" })).toBe(true);
    expect(isGonosWebhookPing({ "X-GONOS-PING": "true" })).toBe(true);
  });

  it("returns false on missing header", () => {
    // Negative arm paired with the positive above, same test module —
    // a receiver whose check returns false must handle every real-world
    // webhook delivery without a second guard.
    expect(isGonosWebhookPing({})).toBe(false);
    expect(isGonosWebhookPing({ "webhook-id": "msg_1" })).toBe(false);
  });

  it("returns false on empty or falsy values", () => {
    expect(isGonosWebhookPing({ "X-Gonos-Ping": "" })).toBe(false);
    expect(isGonosWebhookPing({ "X-Gonos-Ping": "false" })).toBe(false);
    expect(isGonosWebhookPing({ "X-Gonos-Ping": "0" })).toBe(false);
  });

  it("accepts a Fetch Headers input", () => {
    const h = new Headers({ "X-Gonos-Ping": "true" });
    expect(isGonosWebhookPing(h)).toBe(true);
  });

  it("rejects ambiguous array-valued ping headers", () => {
    // Multiple ping headers in one delivery is caller error, not a
    // liveness hint — match the signature-header discipline.
    expect(isGonosWebhookPing({ "x-gonos-ping": ["true", "true"] })).toBe(false);
  });

  it("rejects non-object input without crashing", () => {
    // Bare strings, nulls — nothing crashes, nothing accepts.
    expect(isGonosWebhookPing("x-gonos-ping: true" as unknown)).toBe(false);
    expect(isGonosWebhookPing(null as unknown)).toBe(false);
    expect(isGonosWebhookPing(undefined as unknown)).toBe(false);
  });
});

// ─── Dual-secret rotation ─────────────────────────────────────────────────

describe("verifyWebhookSignature rotation", () => {
  const now = new Date();

  it("verifies when the primary signed the event", () => {
    // The common case: a webhook signed with the current primary
    // verifies when the receiver passes [primary, fallback].
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET_PRIMARY);
    const result = verifyWebhookSignature({
      payload: PAYLOAD,
      headers: headers("msg_1", now, sig),
      secrets: [SECRET_PRIMARY, SECRET_FALLBACK],
    });
    expect(result).toEqual({ verified: true });
  });

  it("verifies when the fallback signed the event (rotation-window replay)", () => {
    // The reason the list exists: an in-flight webhook signed with the
    // PREVIOUS secret still verifies during the rotation window if the
    // receiver passes it as a fallback.
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET_FALLBACK);
    const result = verifyWebhookSignature({
      payload: PAYLOAD,
      headers: headers("msg_1", now, sig),
      secrets: [SECRET_PRIMARY, SECRET_FALLBACK],
    });
    expect(result).toEqual({ verified: true });
  });

  it("rejects when neither candidate signed the event", () => {
    // Negative arm, same patch as the positive above — a webhook signed
    // with an unrelated secret fails verification even when the caller
    // supplies a list.
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET_WRONG);
    const result = verifyWebhookSignature({
      payload: PAYLOAD,
      headers: headers("msg_1", now, sig),
      secrets: [SECRET_PRIMARY, SECRET_FALLBACK],
    });
    expect(result.verified).toBe(false);
  });

  it("fails with the invalid-secret reason when the list is empty", () => {
    // Rotation-time misconfig (both env vars unset) must fail loudly and
    // uniformly with the single-secret shape rather than returning
    // "no matching signature" which reads as a server auth bug.
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET_PRIMARY);
    const result = verifyWebhookSignature({
      payload: PAYLOAD,
      headers: headers("msg_1", now, sig),
      secrets: [],
    });
    expect(result.verified).toBe(false);
    expect(result.verified === false && result.reason).toMatch(/secret/i);
  });

  it("fails with the invalid-secret reason when any candidate is invalid", () => {
    // ``[primary, ""]`` is misconfig — the fallback env var was unset —
    // and reads the same as an empty list for the receiver.
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET_PRIMARY);
    const result = verifyWebhookSignature({
      payload: PAYLOAD,
      headers: headers("msg_1", now, sig),
      secrets: [SECRET_PRIMARY, ""],
    });
    expect(result.verified).toBe(false);
    expect(result.verified === false && result.reason).toMatch(/secret/i);
  });

  it("fails closed when secrets is not an array (Set, generator, string)", () => {
    // TS types forbid it; JS callers can pass anything, and a review of
    // the first draft found that ``Set.every`` doesn't exist and would
    // throw an uncaught TypeError from inside the verifier. The Python
    // mirror's ``tuple(secrets or ())`` fail-closes with the same
    // invalid-secret reason, and this test pins the matching shape.
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET_PRIMARY);
    const hdrs = headers("msg_1", now, sig);
    const nonArrayInputs: unknown[] = [
      new Set([SECRET_PRIMARY, SECRET_FALLBACK]),
      SECRET_PRIMARY, // a stray string looks list-like but isn't
      (function* () {
        yield SECRET_PRIMARY;
      })(),
    ];
    for (const bad of nonArrayInputs) {
      const result = verifyWebhookSignature({
        payload: PAYLOAD,
        headers: hdrs,
        secrets: bad as readonly string[],
      });
      expect(result.verified).toBe(false);
      expect(result.verified === false && result.reason).toMatch(/secret/i);
    }
  });

  it("throws TypeError when both secret and secrets are supplied", () => {
    // A rotation-time copy-paste that leaves the old ``secret`` kwarg
    // in alongside the new ``secrets`` must fail at call time, not
    // silently prefer one.
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET_PRIMARY);
    expect(() =>
      verifyWebhookSignature({
        payload: PAYLOAD,
        headers: headers("msg_1", now, sig),
        secret: SECRET_PRIMARY,
        secrets: [SECRET_PRIMARY, SECRET_FALLBACK],
      }),
    ).toThrow(TypeError);
  });

  it("throws TypeError when neither secret nor secrets is supplied", () => {
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET_PRIMARY);
    expect(() =>
      verifyWebhookSignature({
        payload: PAYLOAD,
        headers: headers("msg_1", now, sig),
      }),
    ).toThrow(TypeError);
  });

  it("preserves the single-secret path byte-for-byte", () => {
    // Belt-and-braces alongside the existing ``webhooks.test`` suite —
    // asserted here so the parity is anchored to the file touched in
    // this PR.
    const sig = signStandard("msg_1", now, PAYLOAD, SECRET_PRIMARY);
    const result = verifyWebhookSignature({
      payload: PAYLOAD,
      headers: headers("msg_1", now, sig),
      secret: SECRET_PRIMARY,
    });
    expect(result).toEqual({ verified: true });
  });
});
